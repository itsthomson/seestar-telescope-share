from datetime import datetime, timedelta, timezone
from io import BytesIO
import json
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from uuid import uuid4

from gateway import BridgeLifecycle, DevicePlanReader, Gateway, GatewayError, Journal, LiveController


class CloudLifecycleAdmissionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.journal = Journal(self.temp.name + "/gateway.sqlite")
        self.epoch = str(uuid4())
        self.calls, self.actions = [], []
        self.bridge_state = "running"
        self.bridge = SimpleNamespace(request=self.bridge_request)
        self.reader = DevicePlanReader("http://127.0.0.1:5555")
        self.reader.connected = lambda: self.calls.append("connected") or True
        self.reader.connection_id = lambda: self.epoch
        self.reader.method = lambda name, *_: {"code": 0, "result": "server connected!"} if name == "test_connection" else self.fail("Unexpected native action")
        self.reader.device_state = lambda: self.calls.append("identity") or {
            "code": 0, "result": {"device": {"product_model": "Seestar S30 Pro", "firmware_ver_int": 2975},
                                   "location_lon_lat": [-99.3817, 31.5475]}}
        self.reader.check_clock = lambda: self.calls.append("clock")
        self.reader.schedule = lambda *_: self.calls.append("schedule") or {"state": "stopped"}
        self.reader.prepare = lambda run: {**run, "planConnectionId": self.epoch}
        self.reader.start = lambda _: self.calls.append("start")
        self.reader.stop = lambda *_: self.calls.append("stop")
        self.safety = SimpleNamespace(status=lambda: {"state": "open"})
        self.controller = LiveController(self.reader, self.journal, self.safety, SimpleNamespace(),
                                         bridge=self.bridge, live_enabled=True, transport_mode="cloud")
        self.controller._log_connection_failure = lambda *_: None
        self.app = Gateway("test-only-token-" + "x" * 40, self.reader, self.journal, controller=self.controller)
        self.astronomy = patch("gateway.assert_observable")
        self.astronomy.start()
        self.addCleanup(self.astronomy.stop)

    def bridge_request(self, action="status"):
        self.actions.append(action)
        if action in {"start", "reconnect"}:
            self.bridge_state = "starting"
        elif action == "stop" and self.bridge_state not in {"stopped", "unknown"}:
            self.bridge_state = "stopping"
        return {"state": self.bridge_state, "transport": "cloud"}

    def command(self, kind="start"):
        return {"type": kind, "requestId": str(uuid4()), "runId": str(uuid4()), "leaseGeneration": 1,
                "expiresAt": (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat(),
                **({"durationSeconds": 240, "target": {"id": "m45", "raHours": 3.79, "decDegrees": 24.117}}
                   if kind == "start" else {})}

    def session(self, kind):
        return self.app.handle("POST", "/session", "Bearer " + self.app.token,
                               json.dumps({"type": kind}).encode())

    def test_connected_adapter_cannot_admit_start_during_lifecycle_transition_or_outage(self):
        for state in ("stopping", "starting", "unknown"):
            self.bridge_state = state
            self.calls.clear()
            self.actions.clear()
            with self.subTest(state=state):
                status, result = self.controller.command(self.command())
                self.assertEqual(status, 503)
                self.assertEqual(result["error"]["code"], "telescope_disconnected")
                self.assertEqual(self.calls, [])
                self.assertEqual(self.journal.runs(), [])
                self.assertNotIn("start", self.actions)

    def test_cloud_configuration_failure_is_generic_private_and_fences_native_and_lifecycle_actions(self):
        actions = []
        raw = {"state": "unconfigured", "transport": "cloud", "reason": "conflicting_cloud_path_policy",
               "ready": True, "private": "must-not-leak"}

        class Opener:
            def open(self, request, **_kwargs):
                actions.append(request.get_method())
                return BytesIO(json.dumps(raw).encode())

        bridge = BridgeLifecycle("http://127.0.0.1:8099")
        bridge._opener = Opener()
        self.assertEqual(bridge.request(), {"state": "unconfigured", "transport": "cloud",
                                            "reason": "telescope_disconnected", "ready": False})
        self.controller.bridge = bridge
        status = self.controller._read_status()
        self.assertEqual((status["connected"], status["ready"], status["liveControlEnabled"]), (False, False, False))
        self.assertEqual(status["reason"], "telescope_disconnected")
        self.assertNotIn("Starfront network", json.dumps(status))
        self.assertNotIn("must-not-leak", json.dumps(status))
        for kind in ("start", "stop", "release"):
            with self.subTest(command=kind):
                code, result = self.controller.command(self.command(kind))
                self.assertEqual((code, result["error"]["code"]), (503, "telescope_disconnected"))
        for kind in ("connect", "disconnect"):
            with self.subTest(session=kind), self.assertRaises(GatewayError) as raised:
                self.session(kind)
            self.assertEqual(raised.exception.code, "telescope_disconnected")
        self.assertTrue(all(action == "GET" for action in actions))
        self.assertEqual(self.calls, [])
        self.assertEqual(self.journal.runs(), [])

    def test_lifecycle_unconfigured_projection_preserves_only_actual_wireguard_requirement(self):
        raw = {"state": "unconfigured", "ready": True}

        class Opener:
            def open(self, *_args, **_kwargs):
                return BytesIO(json.dumps(raw).encode())

        bridge = BridgeLifecycle("http://127.0.0.1:8099")
        bridge._opener = Opener()
        for transport, reason in (("cloud", "telescope_disconnected"),
                                  ("starfront-wireguard", "starfront_network_required")):
            raw["transport"] = transport
            # A contradictory private reason cannot turn cloud configuration
            # into a request for WireGuard or enable a native operation.
            raw["reason"] = "starfront_network_required"
            with self.subTest(transport=transport):
                self.assertEqual(bridge.request(), {"state": "unconfigured", "transport": transport,
                                                    "reason": reason, "ready": False})
        raw.pop("transport")
        self.assertEqual(bridge.request()["reason"], "starfront_network_required")

    def test_async_release_fences_next_start_even_while_adapter_still_reports_connected(self):
        status, result = self.controller.command(self.command("release"))
        self.assertEqual((status, result["status"], self.bridge_state), (202, "releasing", "stopping"))
        status, result = self.controller.command(self.command())
        self.assertEqual(status, 503)
        self.assertEqual(result["error"]["code"], "telescope_disconnected")
        self.assertEqual(self.calls, [])
        self.assertEqual(self.journal.runs(), [])

    def test_running_cloud_and_legacy_no_lifecycle_bridge_still_admit_once(self):
        for bridge in (self.bridge, None):
            self.controller.bridge = bridge
            self.calls.clear()
            payload = self.command()
            with self.subTest(lifecycle=bridge is not None):
                first = self.controller.command(payload)
                self.assertEqual(first[0], 202)
                self.assertEqual(self.controller.command(payload), first)
                self.assertEqual(self.calls.count("start"), 1)
            run = self.journal.run(payload["runId"])
            self.journal.save_run({**run, "state": "stopped"})

    def test_cloud_can_restart_stopped_lifecycle_without_native_reads(self):
        for state in ("stopped", "failed"):
            self.bridge_state = state
            self.actions.clear()
            with self.subTest(state=state):
                status, result = self.controller.command(self.command())
                self.assertEqual((status, result["error"]["code"]), (503, "bridge_starting"))
                self.assertIn("start", self.actions)
                self.assertEqual(self.calls, [])

    def test_rejected_start_uuid_never_replays_when_lifecycle_later_becomes_running(self):
        for state in ("stopped", "stopping", "unknown"):
            self.bridge_state = state
            payload = self.command()
            rejected = self.controller.command(payload)
            self.assertEqual(rejected[0], 503)
            self.bridge_state = "running"
            self.actions.clear()
            with self.subTest(state=state):
                self.assertEqual(self.controller.command(payload), rejected)
                with self.assertRaises(GatewayError) as raised:
                    self.controller.command({**payload, "durationSeconds": 180})
                self.assertEqual(raised.exception.code, "idempotency_conflict")
                self.assertEqual(self.calls, [])
                self.assertEqual(self.actions, [])
                self.assertEqual(self.journal.runs(), [])

    def test_idle_lifecycle_connect_disconnect_and_repeated_release_need_no_native_transport(self):
        for state in ("starting", "stopping", "stopped", "failed", "unknown"):
            for kind in ("connect", "disconnect", "release"):
                self.bridge_state = state
                with self.subTest(state=state, kind=kind):
                    if state == "stopping" and kind == "connect":
                        with self.assertRaises(GatewayError) as raised:
                            self.session(kind)
                        self.assertEqual((raised.exception.status, raised.exception.code), (409, "bridge_busy"))
                        continue
                    status, result = (self.controller.command(self.command(kind)) if kind == "release"
                                      else self.session(kind))
                    self.assertIn(status, {200, 202, 503})
                    if status == 503:
                        self.assertEqual(result["error"]["code"], "release_unconfirmed")
                    self.assertEqual(self.calls, [])

    def test_nonrunning_lifecycle_disables_readiness_without_native_reads(self):
        for state in ("starting", "stopping", "stopped", "failed", "unknown"):
            self.bridge_state = state
            with self.subTest(state=state):
                status = self.controller._read_status()
                self.assertEqual((status["connected"], status["ready"], status["liveControlEnabled"]),
                                 (False, False, False))
                self.assertEqual(status["reason"], "telescope_connecting" if state == "starting" else "telescope_disconnected")
                self.assertEqual(self.calls, [])

    def test_startup_warmup_is_monotonic_bounded_and_never_enables_controls(self):
        self.reader.connected = lambda: self.calls.append("connected") or False
        with patch("gateway.time.monotonic", return_value=100) as monotonic:
            for instant, expected in ((100, "telescope_connecting"), (159.999, "telescope_connecting"),
                                      (160, "telescope_disconnected"), (1000, "telescope_disconnected")):
                monotonic.return_value = instant
                status = self.controller._read_status()
                self.assertEqual(status["reason"], expected)
                self.assertEqual(status["bridge"]["state"], "running")
                self.assertEqual((status["connected"], status["ready"], status["liveControlEnabled"]), (False, False, False))
            self.assertEqual(self.actions, ["status"] * 8)
            self.assertEqual(self.calls, ["connected"] * 4)

    def test_starting_to_running_does_not_reset_the_connection_warmup(self):
        self.reader.connected = lambda: False
        with patch("gateway.time.monotonic", return_value=10) as monotonic:
            self.bridge_state = "starting"
            self.assertEqual(self.controller._read_status()["reason"], "telescope_connecting")
            self.bridge_state = "running"
            monotonic.return_value = 69
            self.assertEqual(self.controller._read_status()["reason"], "telescope_connecting")
            monotonic.return_value = 70
            self.assertEqual(self.controller._read_status()["reason"], "telescope_disconnected")

    def test_a_genuine_connection_drop_after_success_is_not_another_startup(self):
        self.assertTrue(self.controller._read_status()["connected"])
        self.reader.connected = lambda: False
        self.assertEqual(self.controller._read_status()["reason"], "telescope_disconnected")
        self.bridge_state = "unknown"
        self.controller._read_status()
        self.bridge_state = "running"
        self.assertEqual(self.controller._read_status()["reason"], "telescope_disconnected")

    def test_idle_readiness_records_actual_native_check_and_cached_polls_keep_its_time(self):
        actual = []
        self.reader.method = lambda name, *_: actual.append(name) or {"code": 0, "result": "server connected!"}
        status = self.controller._read_status()
        self.assertTrue(status["connected"])
        self.assertTrue(status["ready"])
        self.assertIsInstance(status["nativeCheckedAt"], str)
        self.assertEqual(status["nativeCheckedAt"], self.reader.last_actual_native_check_at)
        self.assertEqual(actual, ["test_connection"])
        self.controller._thread = object()
        self.controller._status_cache = status
        self.controller._status_at = now = time.time()
        with patch("gateway.time.time", return_value=now + 40):
            polled = self.controller.status()
        self.assertTrue(polled["connected"])
        self.assertEqual(polled["nativeCheckedAt"], status["nativeCheckedAt"])
        self.assertEqual(actual, ["test_connection"])
        with patch("gateway.time.time", return_value=now + 61):
            stale = self.controller.status()
        self.assertFalse(stale["connected"])
        self.assertFalse(stale["ready"])
        self.assertFalse(stale["liveControlEnabled"])

    def test_warmup_does_not_mask_identity_site_or_clock_failures(self):
        for code in ("device_authentication_unconfirmed", "site_mismatch", "device_clock_unconfirmed", "device_clock_mismatch"):
            with self.subTest(code=code), patch.object(self.controller, "_device", side_effect=GatewayError(code, "Fixed test failure", 503)):
                status = self.controller._read_status()
                self.assertEqual(status["reason"], code)
                self.assertFalse(status["ready"])

    def test_old_unfinished_run_cannot_be_hidden_by_warmup_or_reconnect(self):
        old = datetime.now(timezone.utc) - timedelta(days=1)
        self.journal.save_run({"id": str(uuid4()), "state": "unknown", "startedAt": old.isoformat()})
        for index in range(61):
            self.journal.save_run({"id": str(uuid4()), "state": "completed", "startedAt": (old + timedelta(seconds=index + 1)).isoformat()})
        self.reader.connected = lambda: False
        self.assertEqual(self.controller._read_status()["reason"], "telescope_disconnected")
        self.actions.clear()
        with self.assertRaises(GatewayError) as raised:
            self.session("connect")
        self.assertEqual((raised.exception.status, raised.exception.code), (409, "observing_run_active"))
        self.assertNotIn("start", self.actions)
        self.assertNotIn("reconnect", self.actions)

    def test_connect_acknowledgement_updates_only_actual_lifecycle_phase(self):
        self.bridge_state = "stopped"
        before = self.controller._read_status()
        before["roof"]["observedAt"] = "2026-01-01T00:00:00Z"
        self.controller._status_cache = before
        self.controller._thread = object()  # Use the real cache-only status path.
        self.actions.clear()
        code, result = self.session("connect")
        self.assertEqual((code, result["bridge"]["state"]), (202, "starting"))
        status = self.controller.status()
        self.assertEqual(status["bridge"]["state"], "starting")
        self.assertEqual(status["reason"], "telescope_connecting")
        self.assertEqual(status["roof"]["observedAt"], "2026-01-01T00:00:00Z")
        self.assertIsNone(status["state"])
        self.assertEqual((status["connected"], status["ready"], status["liveControlEnabled"]), (False, False, False))
        self.assertEqual(self.calls, [])
        self.assertEqual(self.actions, ["status", "start"])

    def test_stale_inflight_status_cannot_replace_an_acknowledged_starting_phase(self):
        def captured_before_acknowledgement(action="status"):
            self.controller._cache_lifecycle_acknowledgement({"state": "starting", "transport": "cloud"})
            return {"state": "stopped", "transport": "cloud"}
        self.bridge.request = captured_before_acknowledgement
        status = self.controller._read_status()
        self.assertEqual(status["bridge"]["state"], "starting")
        self.assertEqual(status["reason"], "telescope_connecting")
        self.assertFalse(status["ready"])
        self.assertEqual(self.calls, [])

    def test_only_explicit_idle_retry_restarts_a_fresh_unhealthy_running_attempt(self):
        self.reader.connected = lambda: False
        with patch("gateway.time.monotonic", return_value=100) as monotonic:
            self.controller._read_status()
            monotonic.return_value = 160
            failed = self.controller._read_status()
            self.assertEqual(failed["reason"], "telescope_disconnected")
            self.controller._status_cache = failed
            self.controller._status_at = time.time()
            self.controller._thread = object()
            self.actions.clear()
            code, result = self.session("connect")
            self.assertEqual((code, result["bridge"]["state"]), (202, "starting"))
            self.assertEqual(self.actions, ["status", "reconnect"])
            self.assertEqual(self.controller.status()["reason"], "telescope_connecting")

    def test_warming_healthy_or_stale_attempts_are_not_restarted(self):
        for kind in ("warming", "healthy", "stale"):
            self.bridge_state = "stopped"
            self.controller._read_status()
            self.bridge_state = "running"
            self.reader.connected = lambda: kind == "healthy"
            self.controller._status_cache = self.controller._read_status()
            self.controller._status_at = time.time()
            if kind == "stale":
                self.controller._connection_warmup_at = time.monotonic() - 61
                self.controller._status_at = time.time() - 61
            self.actions.clear()
            self.session("connect")
            self.assertNotIn("reconnect", self.actions)

    def test_connect_rejects_unconfirmed_supervisor_acknowledgement(self):
        self.bridge_state = "stopped"
        self.bridge.request = lambda action="status": {"state": "stopped" if action == "status" else "unknown", "transport": "cloud"}
        with self.assertRaises(GatewayError) as raised:
            self.session("connect")
        self.assertEqual((raised.exception.status, raised.exception.code), (503, "bridge_unavailable"))
        self.assertEqual(self.calls, [])

    def test_supervisor_busy_race_is_a_known_rejection_without_private_error_leakage(self):
        actions = []
        error_payload = {"state": "stopping", "error": "bridge_stopping", "private": "must-not-leak"}
        class Opener:
            def open(self, request, **_kwargs):
                actions.append(request.get_method())
                if request.get_method() == "GET":
                    return BytesIO(json.dumps({"state": "stopped", "transport": "cloud"}).encode())
                raise HTTPError(request.full_url, 409, "Conflict", {}, BytesIO(json.dumps(error_payload).encode()))
        bridge = BridgeLifecycle("http://127.0.0.1:8099")
        bridge._opener = Opener()
        self.controller.bridge = bridge
        with self.assertRaises(GatewayError) as raised:
            self.session("connect")
        self.assertEqual((raised.exception.status, raised.exception.code), (409, "bridge_busy"))
        self.assertNotIn("must-not-leak", str(raised.exception))
        self.assertEqual(actions, ["GET", "POST"])
        self.assertEqual(self.calls, [])

    def test_status_cannot_report_ready_with_captured_stopping_lifecycle(self):
        states = iter(("stopping", "running"))
        self.bridge.request = lambda action="status": {"state": next(states), "transport": "cloud"}
        status = self.controller._read_status()
        self.assertEqual(status["bridge"]["state"], "stopping")
        self.assertFalse(status["ready"])
        self.assertFalse(status["liveControlEnabled"])
        self.assertEqual(self.calls, [])

    def test_active_stop_or_release_cannot_confirm_handback_through_nonrunning_transport(self):
        payload = self.command()
        self.assertEqual(self.controller.command(payload)[0], 202)
        for state in ("stopping", "starting", "unknown"):
            self.bridge_state = state
            for kind in ("stop", "release"):
                self.calls.clear()
                self.actions.clear()
                with self.subTest(state=state, kind=kind):
                    status, result = self.controller.command(self.command(kind))
                    self.assertEqual(status, 503)
                    self.assertEqual(result["error"]["code"], "telescope_disconnected")
                    self.assertEqual(self.calls, [])
                    self.assertNotIn("stop", self.actions)
                    self.assertEqual(self.journal.run(payload["runId"])["state"], "unknown")

    def test_disconnect_cannot_hide_active_run_when_transport_is_stopping(self):
        payload = self.command()
        self.assertEqual(self.controller.command(payload)[0], 202)
        self.bridge_state = "stopping"
        self.calls.clear()
        self.actions.clear()
        with self.assertRaises(GatewayError) as raised:
            self.session("disconnect")
        self.assertEqual(raised.exception.code, "telescope_disconnected")
        self.assertNotIn("stop", self.actions)
        self.assertEqual(self.calls, [])
        self.assertEqual(self.journal.run(payload["runId"])["state"], "unknown")


if __name__ == "__main__":
    unittest.main()
