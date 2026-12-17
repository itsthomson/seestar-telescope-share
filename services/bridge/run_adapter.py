"""Launch the pinned adapter without its implicit control or shutdown hooks.

The gateway owns explicit control. Merely reading status must not claim master
control, rename the client or install an automatic telescope shutdown callback.
The periodic heartbeat uses the protocol's pure connection test, avoiding an
unrequested live guider query. Explicit coordinate queries are unchanged.
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import runpy
import sqlite3
import sys
import tempfile
import threading
import time
from uuid import uuid4

HEALTH_PATH = Path("/tmp/seestar-bridge/adapter-health.json")
HEALTH_LOCK = threading.Lock()
HEALTH_CONFIG = {"interopConfigured": None, "verifyInjection": None}
CONNECTION_LOCK = threading.RLock()
HEALTH_METHODS = frozenset({
    "test_connection", "get_device_state", "pi_get_time", "get_setting",
    "get_view_state", "iscope_get_app_state", "scope_get_equ_coord",
    "set_setting", "set_view_plan", "stop_func", "iscope_stop_view",
})
HEALTH_EXCEPTIONS = frozenset({
    "KeyError", "TypeError", "ValueError", "RuntimeError", "AttributeError",
    "IndexError", "OSError", "TimeoutError", "ConnectionError",
    "BrokenPipeError", "ConnectionResetError", "UnicodeDecodeError",
    "JSONDecodeError", "AssertionError",
})
HEALTH_FILES = frozenset({
    "seestar_device.py", "run_adapter.py", "threading.py", "socket.py",
    "decoder.py", "__init__.py",
})
HEALTH_STACK_FILES = HEALTH_FILES | frozenset({"seestar_imaging.py", "socket_base.py", "base.py"})
HEALTH_STACK_FUNCTIONS = frozenset({
    "get_socket_msg", "receive_message_thread_fn", "send_message_param_sync",
    "send_message", "send_message_param", "_send_json", "_wait_for_reconnect",
    "connection_snapshot", "event_received", "event_handler", "get_event_state",
    "is_connected", "request_stacked_image", "update_view_state",
    "_update_eq_mode_from_device_state", "_snapshot_wanted", "_reset_snapshot_locked",
    "receive", "read", "events", "send", "wait", "run", "_bootstrap_inner", "_bootstrap",
})
TRACKED_EVENTS = frozenset({"ViewPlan", "Target", "Stack", "View"})
INTERVAL_FIELDS = {"ViewPlan": "_gatewayPlanIntervalSequence", "Target": "_gatewayTargetIntervalSequence",
                   "View": "_gatewayViewIntervalSequence"}
SYNC_TIMEOUT = "Error: Exceeded allotted wait time for result"


def recovery_read(request) -> bool:
    """Only the bridge's known passive, narrow control reads count."""
    if not isinstance(request, dict):
        return False
    method, params = request.get("method"), request.get("params")
    if isinstance(method, str) and method in {"test_connection", "pi_get_time", "get_view_state"}:
        return params is None or params == {}
    if method == "is_func_work":
        return params == {"keys": ["ViewPlan"]}
    if method == "get_device_state" and isinstance(params, dict) and set(params) == {"keys"}:
        keys = params["keys"]
        return isinstance(keys, list) and bool(keys) and all(key in ("device", "location_lon_lat") for key in keys)
    return False


def watched_socket(device):
    lock = getattr(device, "_socket_write_lock", None)
    if lock is None:
        return None
    with lock:
        if getattr(device, "is_watch_events", False) is True and getattr(device, "is_connected", False) is True:
            return getattr(device, "s", None)
    return None


class IdleControlRecovery:
    """Bounded socket retirement, never command replay or tunnel restart."""
    def __init__(self, journal_path=None, clock=time.monotonic, wall_clock=time.time):
        self.journal_path = journal_path
        self.clock = clock
        self.wall_clock = wall_clock
        self.lock = threading.Lock()
        self.attempts = 0
        self.last_attempt = None

    def _idle_reservation(self):
        # mode=rw cannot create a missing journal. BEGIN IMMEDIATE reserves the
        # same writer slot used by gateway command admission, including WAL.
        # This process only reads and rolls back; it never changes the journal.
        if not self.journal_path:
            return None
        db = None
        try:
            uri = Path(self.journal_path).resolve().as_uri() + "?mode=rw"
            db = sqlite3.connect(uri, uri=True, timeout=0)
            db.execute("BEGIN IMMEDIATE")
            for state, record in db.execute("SELECT state,record FROM runs"):
                value = json.loads(record)
                if state not in {"completed", "stopped"} or not isinstance(value, dict) or value.get("state") != state:
                    raise ValueError("nonterminal_run")
            for record, created_at in db.execute("SELECT response,created_at FROM commands"):
                value = json.loads(record)
                if not isinstance(value, dict) or value.get("status") not in {"accepted", "completed", "rejected", "releasing", "unknown"}:
                    raise ValueError("invalid_command")
                if type(created_at) not in (int, float) or not math.isfinite(created_at):
                    raise ValueError("invalid_command_time")
                # A durable run always precedes physical motion. An old
                # abandoned command with no run cannot represent capture, but
                # a recent intent may still be between admission and save_run.
                pending = value.get("status") == "unknown" or value.get("execution") == "submission_unconfirmed"
                if pending and created_at >= self.wall_clock() - 180:
                    raise ValueError("unconfirmed_command")
            return db
        except Exception:
            if db is not None:
                db.close()
            return None

    def observe(self, device, request, result, captured_socket):
        # Upstream's sync receiver has already matched the native response id.
        # Require its method too, and honor an explicit caller id when present.
        native = (isinstance(result, dict) and type(result.get("code")) is int
                  and isinstance(request, dict) and result.get("method") == request.get("method")
                  and ("id" not in request or result.get("id") == request["id"]))
        timeout = isinstance(result, dict) and result.get("result") == SYNC_TIMEOUT and "code" not in result
        with self.lock:
            if native or not timeout or not recovery_read(request) or captured_socket is None:
                device._seestar_share_read_timeouts = 0
                return
            if watched_socket(device) is not captured_socket:
                device._seestar_share_read_timeouts = 0
                return
            if getattr(device, "_seestar_share_timeout_socket", None) is not captured_socket:
                device._seestar_share_timeout_socket = captured_socket
                device._seestar_share_read_timeouts = 0
            streak = min(getattr(device, "_seestar_share_read_timeouts", 0) + 1, 3)
            device._seestar_share_read_timeouts = streak
            now = self.clock()
            if streak < 3 or self.attempts >= 3 or (self.last_attempt is not None and now - self.last_attempt < 60):
                return
            db = self._idle_reservation()
            if db is None:
                return
            dropped = False
            try:
                # Capture/check under the upstream write lock, then release it:
                # _drop_socket acquires that same non-reentrant lock itself.
                if watched_socket(device) is not captured_socket:
                    return
                self.attempts += 1
                self.last_attempt = now
                device._seestar_share_read_timeouts = 0
                device._drop_socket(captured_socket)
                dropped = True
            finally:
                db.rollback()
                db.close()
        # No recovery or journal lock is held during the bounded network open.
        # Release means stop; a concurrent reconnect owns its replacement socket.
        if dropped:
            with device._socket_write_lock:
                reconnect = (getattr(device, "is_watch_events", False) is True
                             and getattr(device, "s", None) is None
                             and getattr(device, "is_connected", False) is False)
            if reconnect:
                device.reconnect(wait=False)


IDLE_RECOVERY = IdleControlRecovery(os.environ.get("GATEWAY_JOURNAL"))


def health_method(value):
    return value if isinstance(value, str) and value in HEALTH_METHODS else "other"


def configure_health(config) -> None:
    key_path = getattr(config, "seestar_interop_pem", None)
    legacy = getattr(config, "verify_injection", None)
    HEALTH_CONFIG["interopConfigured"] = bool(key_path) if isinstance(key_path, str) else None
    HEALTH_CONFIG["verifyInjection"] = legacy if type(legacy) is bool else None


def thread_alive(value) -> bool:
    try:
        return value is not None and value.is_alive() is True
    except Exception:
        return False


def safe_exception(error) -> dict:
    name = type(error).__name__
    frame = error.__traceback__
    while frame is not None and frame.tb_next is not None:
        frame = frame.tb_next
    filename = Path(frame.tb_frame.f_code.co_filename).name if frame else "unknown"
    line = frame.tb_lineno if frame else 0
    return {
        "class": name if name in HEALTH_EXCEPTIONS else "Exception",
        "file": filename if filename in HEALTH_FILES else "unknown",
        "line": line if type(line) is int and 0 <= line <= 1_000_000 else 0,
    }


def receiver_stack(device) -> list[dict]:
    """Bounded code locations only. Frame locals and source text never leave this process."""
    thread = getattr(device, "get_msg_thread", None)
    ident = getattr(thread, "ident", None)
    if type(ident) is not int:
        return []
    frame = sys._current_frames().get(ident)
    result = []
    try:
        while frame is not None and len(result) < 12:
            code = frame.f_code
            filename = Path(code.co_filename).name
            function = code.co_name
            line = frame.f_lineno
            result.append({
                "file": filename if filename in HEALTH_STACK_FILES else "unknown",
                "function": function if function in HEALTH_STACK_FUNCTIONS else "other",
                "line": line if type(line) is int and 0 <= line <= 1_000_000 else 0,
            })
            frame = frame.f_back
    finally:
        del frame
    return result


def health_snapshot(device, method=None, kind=None, error=None) -> dict:
    if isinstance(method, str):
        device._seestar_share_last_sync_method = health_method(method)
    if kind in {"timeout", "native"}:
        device._seestar_share_last_sync_kind = kind
    if error is not None:
        device._seestar_share_receiver_failure = safe_exception(error)
    counter = getattr(device, "_consecutive_sync_timeouts", 0)
    value = {
        "time": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "is_connected": getattr(device, "is_connected", False) is True,
        "get_msg_thread_alive": thread_alive(getattr(device, "get_msg_thread", None)),
        "heartbeat_msg_thread_alive": thread_alive(getattr(device, "heartbeat_msg_thread", None)),
        "_consecutive_sync_timeouts": min(counter, 1_000_000) if type(counter) is int and counter >= 0 else 0,
        "lastSyncMethod": getattr(device, "_seestar_share_last_sync_method", None),
        "resultKind": getattr(device, "_seestar_share_last_sync_kind", None),
        **HEALTH_CONFIG,
    }
    failure = getattr(device, "_seestar_share_receiver_failure", None)
    if failure is not None:
        value["exception"] = failure
    if kind == "timeout":
        value["receiverStack"] = receiver_stack(device)
    return value


def write_health(device, method=None, kind=None, error=None, path=HEALTH_PATH) -> None:
    # Diagnostics must never change telescope behavior or propagate an I/O
    # failure. This file contains a fixed schema, never requests or responses.
    temporary = None
    try:
        with HEALTH_LOCK:
            payload = health_snapshot(device, method, kind, error)
            path = Path(path)
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", prefix=".adapter-health-", dir=path.parent, delete=False) as output:
                temporary = Path(output.name)
                os.fchmod(output.fileno(), 0o600)
                json.dump(payload, output, separators=(",", ":"))
                output.flush()
            os.replace(temporary, path)
            temporary = None
    except Exception:
        pass
    finally:
        if temporary is not None:
            try:
                temporary.unlink()
            except OSError:
                pass


def observed_sync(original, path=HEALTH_PATH, recovery=IDLE_RECOVERY):
    def sync(device, request):
        method = request.get("method") if isinstance(request, dict) else None
        device._seestar_share_last_sync_method = health_method(method)
        narrowed = narrow_state_request(request)
        captured_socket = watched_socket(device) if recovery_read(narrowed) else None
        try:
            result = original(device, narrowed)
        except Exception as error:
            write_health(device, method=method, error=error, path=path)
            raise
        native = isinstance(result, dict) and type(result.get("code")) is int
        timeout = isinstance(result, dict) and result.get("result") == SYNC_TIMEOUT
        if timeout:
            write_health(device, method, "timeout", path=path)
        elif native:
            device._seestar_share_last_sync_kind = "native"
            first_success = result["code"] == 0 and not getattr(device, "_seestar_share_seen_sync_success", False)
            if first_success:
                device._seestar_share_seen_sync_success = True
            if first_success or result["code"] != 0:
                write_health(device, method, "native", path=path)
        else:
            write_health(device, method=method, path=path)
        try:
            recovery.observe(device, narrowed, result, captured_socket)
        except Exception:
            # Recovery and journal I/O cannot change the original RPC outcome.
            pass
        return result
    return sync


def observed_receiver(original, path=HEALTH_PATH):
    def receive(device):
        try:
            return original(device)
        except Exception as error:
            write_health(device, error=error, path=path)
            raise
    return receive


def passive_startup(device) -> None:
    return None


def no_event_actions(device, initial_state) -> None:
    device.event_callbacks = []


def safe_heartbeat(device) -> None:
    """Keep id420's periodic liveness probe independent of the mount/guider."""
    device.json_message("test_connection", id=420)


def disable_binary_imager(protocol_class) -> None:
    """This S30 Pro bridge uses saved HTTP JPEGs, never binary port4800."""
    def disabled_start(protocol):
        return None

    def disabled_connect(protocol):
        return False

    def disabled_send(protocol, data):
        return False

    protocol_class.start = disabled_start
    protocol_class.connect = disabled_connect
    protocol_class.send_message = disabled_send


def connection_snapshot(device):
    # Match the pinned adapter's actual socket publication/retirement lock.
    # Epochs identify Python socket objects, never file descriptors or process
    # lifetime: a reconnect cannot inherit an earlier socket's cached events.
    with device._socket_write_lock:
        current = device.s if device.is_connected is True else None
        with CONNECTION_LOCK:
            previous = getattr(device, "_seestar_share_epoch_socket", None)
            if current is not previous:
                device._seestar_share_epoch_socket = current
                device._seestar_share_connection_id = str(uuid4()) if current is not None else None
            return current, getattr(device, "_seestar_share_connection_id", None)


def receipt_context(device):
    with CONNECTION_LOCK:
        context = getattr(device, "_seestar_share_receipt_context", None)
        if context is None:
            context = threading.local()
            device._seestar_share_receipt_context = context
        return context


def observed_socket_read(original):
    def read(device):
        before, epoch = connection_snapshot(device)
        data = original(device)
        after, after_epoch = connection_snapshot(device)
        context = receipt_context(device)
        # If publication changed while the read was outstanding, its bytes
        # cannot be attributed safely. Do not infer their source from the new
        # self.s. A missing read also cannot attribute inline-auth leftovers.
        origin = epoch if before is after and epoch == after_epoch and before is not None else None
        if not isinstance(data, str) or not data:
            context.event_epoch = None
            return data
        if origin != getattr(context, "buffer_epoch", None):
            context.buffer_epoch = origin
            context.untrusted_until_boundary = True
        untrusted = getattr(context, "untrusted_until_boundary", True)
        context.event_epoch = origin if origin is not None and not untrusted else None
        # The pinned receiver carries partial lines between reads. Ignore the
        # entire first boundary-containing batch after a change, so a partial
        # old event cannot be attributed to the new socket. Later same-socket
        # batches can be tagged. This deliberately fails closed.
        if untrusted and "\r\n" in data:
            context.untrusted_until_boundary = False
        return data
    return read


def event_interval_identity(event, epoch):
    """Identity and working interval for a trusted named event receipt."""
    if (not isinstance(epoch, str) or not epoch or not isinstance(event, dict)
            or not isinstance(event.get("state"), str)
            or event["state"] not in {"idle", "working", "complete", "cancel", "fail"}):
        return None
    if event.get("Event") == "ViewPlan":
        plan = event.get("plan")
        name = plan.get("plan_name") if isinstance(plan, dict) else None
        if isinstance(name, str) and name:
            return epoch, name, event["state"] == "working"
    elif event.get("Event") == "Target":
        target, camera = event.get("target_id"), event.get("camera_mode")
        if type(target) is int and isinstance(camera, str) and camera:
            return epoch, target, camera, event["state"] == "working"
    elif event.get("Event") == "View":
        name = event.get("target_name")
        if isinstance(name, str) and name:
            return epoch, name, event["state"] == "working"
    return None


def observed_device_init(original):
    def initialize(device, *args, **kwargs):
        original(device, *args, **kwargs)

        def event_received(event, **_):
            name = event.get("Event") if isinstance(event, dict) else None
            if not isinstance(name, str) or name not in TRACKED_EVENTS:
                return
            context = receipt_context(device)
            # Take the socket lock before CONNECTION_LOCK, as the epoch
            # snapshot does elsewhere. A completed old read cannot continue
            # an interval belonging to the newly published socket.
            _, current_epoch = connection_snapshot(device)
            with CONNECTION_LOCK:
                # The pinned receiver sends this exact object through Blinker
                # before storing it under event_state. Bind each named
                # marker to that object; concurrent readers of the older cache
                # must not inherit the newer receipt marker.
                sequence = getattr(device, "_seestar_share_event_sequence", 0) + 1
                device._seestar_share_event_sequence = sequence
                receipts = getattr(device, "_seestar_share_event_receipts", None)
                if receipts is None:
                    receipts = {}
                    device._seestar_share_event_receipts = receipts
                event_epoch = getattr(context, "event_epoch", None)
                identity, floor = None, None
                if name in INTERVAL_FIELDS:
                    intervals = getattr(device, "_seestar_share_event_intervals", None)
                    if intervals is None:
                        intervals = {}
                        device._seestar_share_event_intervals = intervals
                    identity = event_interval_identity(event, event_epoch) if event_epoch == current_epoch else None
                    previous = intervals.get(name)
                    if identity is not None:
                        floor = previous[1] if previous is not None and previous[0] == identity else sequence
                    # Untrusted and malformed receipts break continuity too.
                    intervals[name] = (identity, floor)
                receipts[name] = (event, event_epoch, sequence, identity, floor)

        device._seestar_share_viewplan_observer = event_received
        device.eventbus.connect(event_received, weak=True)
    return initialize


def observed_event_state(original):
    def events(device, params=None):
        name = params.get("event_name") if isinstance(params, dict) else None
        if not isinstance(name, str) or name not in TRACKED_EVENTS:
            return original(device, params)
        _, snapshot_epoch = connection_snapshot(device)
        # For these event selectors, take the same cache lock as the pinned
        # get_event_state implementation and copy its value. Other selectors
        # retain the original scheduler/mount update behavior.
        with device.event_state_lock:
            cached = device.event_state.get(name)
            result = dict(cached) if isinstance(cached, dict) else {}
            with CONNECTION_LOCK:
                receipt = getattr(device, "_seestar_share_event_receipts", {}).get(name)
                fresh_object = receipt is not None and cached is receipt[0]
                event_epoch = receipt[1] if fresh_object else None
                sequence = receipt[2] if fresh_object else None
                intervals = getattr(device, "_seestar_share_event_intervals", {})
                floors = {field: (value[1] if value is not None and value[0] is not None
                                         and value[0][0] == snapshot_epoch else None)
                          for selector, field in INTERVAL_FIELDS.items()
                          for value in (intervals.get(selector),)}
                if name in INTERVAL_FIELDS:
                    field = INTERVAL_FIELDS[name]
                    if (not fresh_object or event_epoch != snapshot_epoch
                            or receipt[3] != event_interval_identity(result, event_epoch)
                            or receipt[4] != floors[field]):
                        floors[field] = None
        _, current_epoch = connection_snapshot(device)
        result["_gatewayConnectionId"] = current_epoch
        result["_gatewayEventConnectionId"] = event_epoch
        result["_gatewayEventSequence"] = sequence
        if current_epoch != snapshot_epoch:
            floors = {field: None for field in INTERVAL_FIELDS.values()}
        result.update(floors)
        return device.json_result("get_event_state", 0, result)
    return events


def narrow_state_request(request):
    """The adapter's implicit all-sections read can open/close the focuser."""
    if isinstance(request, dict) and request.get("method") == "get_device_state":
        params = request.get("params")
        keys = params.get("keys") if isinstance(params, dict) else None
        if not isinstance(keys, list) or not any(isinstance(key, str) for key in keys):
            return {**request, "params": {"keys": ["device", "location_lon_lat"]}}
    return request


def main() -> None:
    root = "/opt/seestar-alp"
    os.chdir(root)
    sys.path.insert(0, root)
    from device.seestar_device import Seestar
    from device.seestar_util import Util
    from device.config import Config
    from device.protocols.imager import SeestarImagerProtocol

    configure_health(Config)
    disable_binary_imager(SeestarImagerProtocol)
    Seestar.__init__ = observed_device_init(Seestar.__init__)
    Seestar.get_socket_msg = observed_socket_read(Seestar.get_socket_msg)
    Seestar.get_event_state = observed_event_state(Seestar.get_event_state)
    Seestar.guest_mode_init = passive_startup
    Seestar.event_callbacks_init = no_event_actions
    # Override only this periodic method. Do not rewrite json_message or any
    # explicit scope_get_equ_coord requests needed by real observing actions.
    Seestar.heartbeat = safe_heartbeat
    Seestar.send_message_param_sync = observed_sync(Seestar.send_message_param_sync)
    Seestar.receive_message_thread_fn = observed_receiver(Seestar.receive_message_thread_fn)
    # Never infer a remote observatory's site from the Railway server's IP.
    Util.get_current_gps_coordinates = staticmethod(lambda: None)
    sys.argv = [os.path.join(root, "root_app.py")]
    runpy.run_path(sys.argv[0], run_name="__main__")


if __name__ == "__main__":
    main()
