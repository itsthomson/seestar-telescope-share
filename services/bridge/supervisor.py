"""Private Railway bridge supervisor. Only fixed transport labels are logged.

Only the authenticated gateway binds publicly. The transport, adapter and
lifecycle controller bind to loopback and never receive public Railway domains.
"""
from __future__ import annotations

import base64
import binascii
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

UID = GID = 65532
STOP_TIMEOUT = 135
ADAPTER_STOP_TIMEOUT = 8
TRANSPORT_READY_TIMEOUT = 180
PRIVATE_ROOT = Path("/tmp/seestar-bridge")
WIREGUARD_CONFIG_LIMIT = 65_536
NETWORK_REQUIRED = "starfront_network_required"
NATIVE_TCP_START_PORTS = {"80", "443", "21047", "8080", "8000"}


class ConfigurationError(Exception):
    """Only fixed diagnostic codes may leave this process."""


class LifecycleBusy(Exception):
    """A rejected lifecycle request must never enqueue a later restart."""


def emit(event: str, **values: Any) -> None:
    print(json.dumps({"event": event, **values}, separators=(",", ":")), flush=True)


TRANSPORT_EVENTS = {
    "session_state", "session_phase_complete", "session_release_complete",
    "layer_failed", "session_unavailable", "proxy_started", "proxy_cleanup_complete",
    "proxy failed",
    "transport_discard_summary", "channel_close", "channel_closed", "tunnel_refused",
    "relay_progress", "relay_summary", "relay_failure_summary",
    "transport_progress", "udp_receive_failed", "udp_socket_progress",
    "media_session_started", "media_session_closed",
}
TRANSPORT_PHASES = {
    "dormant", "dialing", "ready", "releasing", "backoff", "busy", "closed",
    "cloud", "rendezvous", "dtls", "rdt", "tunnel", "stack", "none",
    "session", "release", "listener", "tcp_state_query",
    "bridge",
}
TRANSPORT_REASONS = {
    "none", "idle", "transport", "transport_failed", "timeout", "capacity",
    "login_rejected", "authentication_unsupported", "invalid_frame", "peer_closed",
    "dtls_required", "canceled", "inbox_capacity", "step_budget", "packet_delivery_failed",
    "send_capacity", "local_queue_capacity", "read_failed", "write_failed",
    "handshake_failed", "invalid_license", "invalid_identifier", "busy", "release_failed",
    "ownership_uncertain", "liveness_timeout", "connection_timeout", "server_refused",
    "operation_failed", "unauthorized", "device_offline", "invalid_response",
    "release_abandoned", "rejected", "reauthentication_required", "invalid_configuration",
    "cloud_license_missing", "dns_not_found", "connection_reset", "connection_refused",
    "receive_budget", "peer_close", "ended", "local_close", "local_closed",
    "local_write_failed", "peer_replaced_setup", "setup_rejected", "peer_io_failed",
    "broken_pipe", "permission_denied", "not_a_directory", "not_found",
    "address_in_use", "address_unavailable", "symlink_rejected", "descriptor_limit",
    "no_space", "read_only",
}
# These fields mirror the pinned transport's diagnostic.go, discards.go and
# logging_lifecycle.go. Never copy its logger context, which contains addresses.
TRANSPORT_PORTS = {80, 445, 4350, 4361, 4554, 4555, 4700, 4800, 4801, 4804, 32323}
TRANSPORT_RULES = {f"R{rule:03d}" for rule in (27, 28, *range(39, 50), 65, 69, 72, *range(87, 96), 97, 131)}
RELAY_PHASES = {"not_started", "requesting", "pending", "accepted", "info_outstanding",
                "info_received", "selected", "unknown"}
RELAY_COUNTERS = {
    "relay_requests", "relay_pending_results", "relay_ready_results", "relay_refused_results",
    "relay_server_refused_results", "relay_refused_paths", "relay_info_requests",
    "relay_info_outstanding", "relay_info_received",
}
MAX_TRANSPORT_COUNTER = (1 << 53) - 1
SOCKET_PROGRESS_COUNTERS = {
    "udp_socket_rx_packets", "udp_socket_rx_copied_bytes", "udp_socket_rx_max_bytes",
    "udp_socket_rx_large_packets", "udp_socket_rx_capacity_hits", "udp_socket_rx_truncated_packets",
    "udp_socket_emit_completed", "udp_socket_emit_declined", "udp_socket_buffer_bytes",
}
PROGRESS_COUNTERS = {
    "rdt_rx_packets", "rdt_rx_bytes", "rdt_tx_packets", "rdt_tx_bytes", "rdt_delivered_bytes",
    "rdt_pending_sends", "rdt_rx_queued_bytes", "rdt_rx_queued_packets",
    "rdt_tx_queued_bytes", "rdt_tx_queued_packets", "rdt_rto_ms", "tunnel_channels",
    "tunnel_rx_bytes", "tunnel_tx_bytes", "tunnel_parser_bytes", "actor_queued_events",
    "actor_queued_effects", "secure_queued_packets", "dtls_replay_drops", "dtls_decrypt_failures",
    "rdt_gap_packets", "rdt_rx_data_packets", "rdt_rx_urgent_packets", "rdt_rx_data_retransmissions",
    "rdt_tx_ack2_packets", "rdt_tx_sack2_packets", "rdt_tx_data_ack_packets",
    "iotc_wire_rx_packets", "iotc_wire_rx_bytes", "iotc_wire_rx_large_packets", "iotc_wire_rx_max_bytes",
    "iotc_data_rx_packets", "iotc_data_rx_bytes", "iotc_data_rx_large_packets", "iotc_data_rx_max_bytes",
    "dtls_read_packets", "dtls_read_bytes", "dtls_read_large_packets", "dtls_read_max_bytes",
    "dtls_read_application_records", "dtls_read_epoch_high_records", "dtls_broken_records", "dtls_defragment_failures",
}


def transport_record(encoded: bytes) -> dict[str, Any] | None:
    """Project fixed labels and bounded counters; discard upstream free-form text."""
    try:
        raw = json.loads(encoded)
    except (ValueError, UnicodeError, RecursionError):
        return None
    if not isinstance(raw, dict) or not isinstance(raw.get("msg"), str) or raw["msg"] not in TRANSPORT_EVENTS:
        return None
    result = {"kind": raw["msg"].replace(" ", "_")}
    for key in ("phase", "layer"):
        if isinstance(raw.get(key), str) and raw[key] in TRANSPORT_PHASES:
            result[key] = raw[key]
    for key in ("reason", "cleanup_reason"):
        if isinstance(raw.get(key), str) and raw[key] in TRANSPORT_REASONS:
            result[key] = raw[key]
    if isinstance(raw.get("local_clients"), str) and raw["local_clients"] in {"wait", "forward", "accept_close"}:
        result["local_clients"] = raw["local_clients"]
    for key in ("retry_ms", "unavailable_ms", "busy_answers"):
        if type(raw.get(key)) is int and 0 <= raw[key] <= 1_000_000_000:
            result[key] = raw[key]
    kind = raw["msg"]
    if kind in {"transport_discard_summary", "tunnel_refused"}:
        if isinstance(raw.get("rule"), str) and raw["rule"] in TRANSPORT_RULES:
            result["rule"] = raw["rule"]
        key = "count" if kind == "transport_discard_summary" else "discarded_bytes"
        if type(raw.get(key)) is int and 0 <= raw[key] <= MAX_TRANSPORT_COUNTER:
            result[key] = raw[key]
    if kind in {"channel_close", "channel_closed"}:
        if type(raw.get("port")) is int and raw["port"] in TRANSPORT_PORTS:
            result["port"] = raw["port"]
        if isinstance(raw.get("cause"), str) and raw["cause"] in TRANSPORT_REASONS:
            result["cause"] = raw["cause"]
        if isinstance(raw.get("direction"), str) and raw["direction"] in {"device_to_local", "local_to_device"}:
            result["direction"] = raw["direction"]
        for key in ("local_to_device_bytes", "device_to_local_bytes"):
            if type(raw.get(key)) is int and 0 <= raw[key] <= MAX_TRANSPORT_COUNTER:
                result[key] = raw[key]
        duration = raw.get("duration_ms")
        if type(duration) in (int, float) and 0 <= duration <= 2_678_400_000 and math.isfinite(duration):
            result["duration_ms"] = round(duration, 3)
    if kind in {"relay_progress", "relay_summary", "relay_failure_summary"}:
        if isinstance(raw.get("relay_phase"), str) and raw["relay_phase"] in RELAY_PHASES:
            result["relay_phase"] = raw["relay_phase"]
        for key in RELAY_COUNTERS:
            if type(raw.get(key)) is int and 0 <= raw[key] <= 65535:
                result[key] = raw[key]
        if type(raw.get("relay_selected")) is bool:
            result["relay_selected"] = raw["relay_selected"]
    if kind == "transport_progress":
        labels = {
            "transport": {"unselected", "udp", "tcp"},
            "rdt_state": {"idle", "creating", "established", "closing", "stopped", "unknown"},
            "tunnel_state": {"unavailable", "idle", "logging_in", "active", "stopped", "unknown"},
            "rdt_ack_policy": {"auto", "single"},
        }
        for key, allowed in labels.items():
            if isinstance(raw.get(key), str) and raw[key] in allowed:
                result[key] = raw[key]
        for key in ("rdt_receive_gap", "rdt_gap_acknowledged"):
            if type(raw.get(key)) is bool:
                result[key] = raw[key]
        if type(raw.get("rdt_peer_version")) is int and 0 <= raw["rdt_peer_version"] <= 255:
            result["rdt_peer_version"] = raw["rdt_peer_version"]
        for key in PROGRESS_COUNTERS:
            if type(raw.get(key)) is int and 0 <= raw[key] <= 1_000_000_000_000:
                result[key] = raw[key]
    if kind == "udp_socket_progress":
        for key in SOCKET_PROGRESS_COUNTERS:
            if type(raw.get(key)) is int and 0 <= raw[key] <= 1_000_000_000_000:
                result[key] = raw[key]
        if type(raw.get("final")) is bool:
            result["final"] = raw["final"]
    return result


def wireguard_record(encoded: bytes) -> dict[str, Any] | None:
    try:
        raw = json.loads(encoded)
    except (ValueError, UnicodeError, RecursionError):
        return None
    if (not isinstance(raw, dict) or raw.get("event") != "wireguard_transport"
            or not isinstance(raw.get("phase"), str)
            or raw["phase"] not in {"validated", "listening", "failed", "stopping", "stopped"}):
        return None
    # The forwarder never supplies addresses or keys to platform logs.
    value = {"kind": "wireguard_transport", "phase": raw["phase"]}
    if isinstance(raw.get("reason"), str) and raw["reason"] in {"arguments_invalid", "configuration_missing", "configuration_invalid", "transport_unavailable", "listener_unavailable"}:
        value["reason"] = raw["reason"]
    return value


def consume_transport_logs(stream, ready: threading.Event | None = None, transport="cloud") -> None:
    """Drain stderr without retaining raw records or allowing a large line to grow memory."""
    try:
        while line := stream.readline(16_385):
            if len(line) > 16_384:
                while line and not line.endswith(b"\n"):
                    line = stream.readline(16_385)
                continue
            record = wireguard_record(line) if transport == "starfront-wireguard" else transport_record(line)
            if record is not None:
                established = (record["kind"] == "wireguard_transport" and record.get("phase") == "listening"
                               if transport == "starfront-wireguard" else
                               record.get("phase") == "ready" and record["kind"] in {"session_state", "session_phase_complete"})
                if ready is not None and established:
                    ready.set()
                try:
                    emit("bridge_transport", **record)
                except Exception:
                    pass
    except (OSError, ValueError):
        pass
    finally:
        stream.close()


def port(value: str) -> int:
    try:
        result = int(value)
    except (TypeError, ValueError):
        raise ConfigurationError("invalid_port") from None
    if result < 1024 or result > 65535:
        raise ConfigurationError("invalid_port")
    return result


def coordinate(value: str, bound: int) -> float:
    try:
        result = float(value)
    except (TypeError, ValueError):
        raise ConfigurationError("invalid_site_coordinate") from None
    if not math.isfinite(result) or not -bound <= result <= bound:
        raise ConfigurationError("invalid_site_coordinate")
    return result


def validate_credentials(env: dict[str, str]) -> None:
    email, password = env.get("SEESTAR_EMAIL", ""), env.get("SEESTAR_PASSWORD", "")
    if not email or len(email) > 4096 or not re.fullmatch(r"\w+([-+.]\w+)*@\w+([-.]\w+)*\.\w+([-.]\w+)*", email, re.ASCII):
        raise ConfigurationError("seestar_email_required")
    try:
        units = len(password.encode("utf-16-le")) // 2
    except UnicodeError:
        raise ConfigurationError("invalid_seestar_password") from None
    if units < 8 or units > 32:
        raise ConfigurationError("invalid_seestar_password")


def transport_mode(env: dict[str, str]) -> str:
    mode = env.get("TELESCOPE_TRANSPORT", "cloud")
    if mode not in {"cloud", "starfront-wireguard"}:
        raise ConfigurationError("invalid_telescope_transport")
    return mode


def telescope_address(env: dict[str, str]) -> bool:
    try:
        address = ipaddress.ip_address(env.get("STARFRONT_TELESCOPE_IP", ""))
        return address.version == 4 and address.is_private and not (address.is_unspecified or address.is_loopback or address.is_multicast or address.is_link_local)
    except ValueError:
        return False


def wireguard_profile(env: dict[str, str]) -> bytes | None:
    """Read bounded secret material; validation belongs to the network-free Go parser."""
    try:
        encoded = env.get("STARFRONT_WIREGUARD_CONFIG_B64", "")
        if encoded:
            if len(encoded) > 4 * (WIREGUARD_CONFIG_LIMIT // 3 + 1):
                return None
            value = base64.b64decode(encoded, validate=True)
        else:
            path = Path(env.get("WG_CONFIG_FILE", ""))
            if not path.is_absolute() or path.is_symlink() or not path.is_file():
                return None
            with path.open("rb") as source:
                value = source.read(WIREGUARD_CONFIG_LIMIT + 1)
        return value if 0 < len(value) <= WIREGUARD_CONFIG_LIMIT else None
    except (ValueError, OSError, binascii.Error):
        return None


def gateway_environment(env: dict[str, str]) -> dict[str, str]:
    private = {"STARFRONT_WIREGUARD_CONFIG_B64", "WG_CONFIG_FILE", "STARFRONT_TELESCOPE_IP", "STARFRONT_WIREGUARD_IMAGE_PORT", "TELESCOPE_RDT_SINGLE_ACK", "TELESCOPE_CLOUD_TCP_ONLY", "TELESCOPE_CLOUD_UDP_RELAY_ONLY", "TELESCOPE_CLOUD_TCP_START_PORT", "TELESCOPE_CLOUD_SOCKET_DIAGNOSTIC"}
    private |= {"TELESCOPE_CLOUD_SPLIT_MEDIA", "NATIVE_MEDIA_ISOLATED"}
    projected = {key: value for key, value in env.items() if not key.startswith("SEESTAR_") and key not in private}
    if transport_mode(env) == "cloud" and env.get("TELESCOPE_CLOUD_SPLIT_MEDIA") == "true":
        projected["NATIVE_MEDIA_ISOLATED"] = "true"
    return projected


def write_private(path: Path, data: bytes) -> None:
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "wb") as output:
            output.write(data)
    except BaseException:
        try:
            os.close(descriptor)
        except OSError:
            pass
        raise


def adapter_config(env: dict[str, str], key_path: str = "") -> str:
    # Zero is an explicit unknown here, never a request to guess the server's
    # location: run_adapter.py disables IP geolocation and startup initialization.
    latitude = coordinate(env.get("SEESTAR_SITE_LAT", "0"), 90)
    longitude = coordinate(env.get("SEESTAR_SITE_LON", "0"), 180)
    return f'''title = "Seestar Share private adapter"
[network]
ip_address = "127.0.0.1"
port = 5555
imgport = 7556
stport = 8090
sthost = "127.0.0.1"
rtsp_udp = false
timeout = 15
[webui_settings]
uiport = 5432
uitheme = "dark"
confirm = true
save_frames = false
[server]
location = "Starfront Observatory"
verbose_driver_exceptions = false
[device]
verify_injection = false
[seestar_initialization]
lat = {latitude}
long = {longitude}
timezone = "America/Chicago"
guest_mode_init = false
battery_low_limit = 0
interop_pem = {json.dumps(key_path)}
[logging]
log_level = "WARNING"
log_prefix = "/tmp/seestar-bridge/"
log_to_stdout = false
max_size_mb = 2
num_keep_logs = 1
log_events_in_info = false
[[seestars]]
name = "Starfront Seestar"
ip_address = "127.0.0.1"
device_num = 1
'''


def prepare(env: dict[str, str]) -> tuple[Path, Path]:
    mode = transport_mode(env)
    if mode == "cloud":
        validate_credentials(env)
    gateway_port = port(env.get("PORT", env.get("GATEWAY_PORT", "8080")))
    control_port = port(env.get("BRIDGE_CONTROL_PORT", "8099"))
    if gateway_port in {4700, 4445, 8081, 5555, 7556, 5432, 8090, control_port}:
        raise ConfigurationError("gateway_port_conflict")
    if control_port in {4700, 4445, 8081, 5555, 7556, 5432, 8090}:
        raise ConfigurationError("control_port_conflict")
    # Mounted secrets can be root-owned 0600. Read the bounded input before
    # dropping privileges; the private runtime copy is created by UID65532.
    profile = wireguard_profile(env) if mode == "starfront-wireguard" else None
    data = Path(env.get("BRIDGE_DATA_DIR", "/data"))
    if not data.is_absolute() or data == Path("/"):
        raise ConfigurationError("invalid_data_directory")
    data.mkdir(mode=0o700, parents=True, exist_ok=True)
    identity = data / "wormhole"
    identity.mkdir(mode=0o700, exist_ok=True)
    if os.getuid() == 0:
        for directory in (data, identity):
            os.chown(directory, UID, GID)
            directory.chmod(0o700)
        os.setgroups([])
        os.setgid(GID)
        os.setuid(UID)
    PRIVATE_ROOT.mkdir(mode=0o700, exist_ok=True)
    PRIVATE_ROOT.chmod(0o700)
    if mode == "starfront-wireguard":
        # Never inherit an older file if this deployment lost its secret.
        env.pop("WG_CONFIG_FILE", None)
        if profile is not None and telescope_address(env):
            profile_path = PRIVATE_ROOT / "starfront-wireguard.conf"
            write_private(profile_path, profile)
            env["WG_CONFIG_FILE"] = str(profile_path)
    key_path = ""
    encoded_key = env.get("SEESTAR_INTEROP_PEM_B64", "")
    if encoded_key:
        if len(encoded_key) > 32768:
            raise ConfigurationError("invalid_interop_key")
        try:
            key = base64.b64decode(encoded_key, validate=True)
        except (ValueError, binascii.Error):
            raise ConfigurationError("invalid_interop_key") from None
        if not key.startswith(b"-----BEGIN ") or len(key) > 16384:
            raise ConfigurationError("invalid_interop_key")
        # /dev/shm is memory-backed on the deployment image; never the volume.
        key_file = Path("/dev/shm/seestar-client.pem")
        write_private(key_file, key)
        key_path = str(key_file)
    config_path = PRIVATE_ROOT / "adapter.toml"
    write_private(config_path, adapter_config(env, key_path).encode())
    return identity, config_path


def common_environment() -> dict[str, str]:
    return {"PATH": "/opt/venv/bin:/usr/local/bin:/usr/bin:/bin", "TZ": "America/Chicago", "LANG": "C.UTF-8", "HOME": str(PRIVATE_ROOT), "PYTHONDONTWRITEBYTECODE": "1", "PYTHONUNBUFFERED": "1"}


class Components:
    def __init__(self, env: dict[str, str], identity: Path, config: Path, spawn=subprocess.Popen):
        self.env, self.identity, self.config = env, identity, config
        self.spawn = spawn
        self.transport = transport_mode(env)
        self.transport_name = "starfront-wireguard" if self.transport == "starfront-wireguard" else "wormhole"
        self.lock = threading.RLock()
        self.operation = threading.RLock()
        self.reason = self.configuration_reason()
        self.state = "unconfigured" if self.reason else "stopped"
        self.processes: dict[str, Any] = {}
        self.exit_codes: dict[str, int] = {}
        self.worker: threading.Thread | None = None
        self.transport_ready = threading.Event()

    def configuration_reason(self) -> str | None:
        if self.transport == "cloud" and self.env.get("TELESCOPE_CLOUD_TCP_ONLY") == "true" and self.env.get("TELESCOPE_CLOUD_UDP_RELAY_ONLY") == "true":
            return "conflicting_cloud_path_policy"
        if self.transport == "cloud":
            start_port = self.env.get("TELESCOPE_CLOUD_TCP_START_PORT", "")
            if (not isinstance(start_port, str) or start_port and
                    (start_port not in NATIVE_TCP_START_PORTS or self.env.get("TELESCOPE_CLOUD_TCP_ONLY") != "true")):
                return "invalid_cloud_tcp_start_port"
        if self.transport == "starfront-wireguard" and (not telescope_address(self.env) or not self.env.get("WG_CONFIG_FILE") or wireguard_profile(self.env) is None):
            return NETWORK_REQUIRED
        return None

    def status(self) -> dict[str, Any]:
        with self.lock:
            components = {}
            for name in (self.transport_name, "adapter"):
                process = self.processes.get(name)
                code = process.poll() if process else self.exit_codes.get(name)
                components[name] = {"running": process is not None and code is None, "exitCode": code}
            value = {"state": self.state, "transport": self.transport, "ready": self.state == "running", "components": components}
            if self.reason:
                value["reason"] = self.reason
            return value

    def launch_arguments(self) -> list[tuple[str, list[str], dict[str, str]]]:
        if self.transport == "starfront-wireguard":
            if self.configuration_reason():
                raise ConfigurationError(NETWORK_REQUIRED)
            transport_env = {**common_environment(), "WG_CONFIG_FILE": self.env["WG_CONFIG_FILE"], "STARFRONT_TELESCOPE_IP": self.env["STARFRONT_TELESCOPE_IP"]}
            if self.env.get("STARFRONT_WIREGUARD_IMAGE_PORT", "false").lower() == "true":
                transport_env["STARFRONT_WIREGUARD_IMAGE_PORT"] = "true"
            transport = ["/usr/local/bin/starfront-wireguard"]
        else:
            if reason := self.configuration_reason():
                raise ConfigurationError(reason)
            transport_env = {**common_environment(), "SEESTAR_EMAIL": self.env["SEESTAR_EMAIL"], "SEESTAR_PASSWORD": self.env["SEESTAR_PASSWORD"]}
            if self.env.get("TELESCOPE_RDT_SINGLE_ACK") == "true":
                transport_env["TELESCOPE_RDT_SINGLE_ACK"] = "true"
            if self.env.get("TELESCOPE_CLOUD_SPLIT_MEDIA") == "true":
                transport_env["TELESCOPE_CLOUD_SPLIT_MEDIA"] = "true"
            if self.env.get("TELESCOPE_CLOUD_TCP_ONLY") == "true":
                transport_env["TELESCOPE_CLOUD_TCP_ONLY"] = "true"
                if start_port := self.env.get("TELESCOPE_CLOUD_TCP_START_PORT"):
                    transport_env["TELESCOPE_CLOUD_TCP_START_PORT"] = start_port
            if self.env.get("TELESCOPE_CLOUD_UDP_RELAY_ONLY") == "true":
                transport_env["TELESCOPE_CLOUD_UDP_RELAY_ONLY"] = "true"
            if self.env.get("TELESCOPE_CLOUD_SOCKET_DIAGNOSTIC") == "true":
                transport_env["TELESCOPE_CLOUD_SOCKET_DIAGNOSTIC"] = "true"
            # Cloud overrides retain upstream's other default mappings.
            transport = ["/usr/local/bin/seestar-wormhole-cli", "proxy", "--bind", "127.0.0.1", "--state-dir", str(self.identity), "--idle", "0", "--port", "4700:4700", "--port", "4445:445", "--port", "32323:32323", "--port", "8081:80", "--log-format", "json", "--log-level", "info"]
            serial, model = self.env.get("SEESTAR_SERIAL"), self.env.get("SEESTAR_MODEL")
            if serial:
                transport += ["--serial", serial]
            if model:
                transport += ["--model", model]
        adapter_env = {**common_environment(), "SEESTAR_ALP_CONFIG_PATH": str(self.config), "GATEWAY_JOURNAL": str(self.identity.parent / "gateway.sqlite")}
        return [(self.transport_name, transport, transport_env), ("adapter", ["/opt/venv/bin/python", "/app/run_adapter.py"], adapter_env)]

    def start(self) -> bool:
        with self.lock:
            if self.state == "stopping":
                raise LifecycleBusy("bridge_stopping")
            if self.state in ("starting", "running"):
                return False
            # A failed attempt owns every tracked child until its serialized
            # cleanup removes the last one. Starting sooner could overwrite
            # these entries, leak the old transport and let delayed cleanup
            # terminate the replacement attempt. No restart is queued here.
            if self.processes:
                raise LifecycleBusy("bridge_cleanup_pending")
            self.reason = self.configuration_reason()
            if self.reason:
                self.state = "unconfigured"
                return False
            self.state = "starting"
            self.exit_codes = {}
            self.transport_ready = threading.Event()
            self.worker = threading.Thread(target=self._start, args=(self.transport_ready,), daemon=True)
            self.worker.start()
            return True

    def _start(self, attempt_ready: threading.Event | None = None) -> None:
        if attempt_ready is None:
            attempt_ready = self.transport_ready
        with self.operation:
            with self.lock:
                if self.state != "starting" or self.transport_ready is not attempt_ready:
                    return
            try:
                if self.transport == "starfront-wireguard":
                    if self.configuration_reason():
                        self._unconfigured()
                        return
                    _, command, env = self.launch_arguments()[0]
                    checked = subprocess.run([*command, "--check-config"], env=env, stdin=subprocess.DEVNULL,
                                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10, check=False)
                    if checked.returncode != 0:
                        self._unconfigured()
                        return
                for name, command, env in self.launch_arguments():
                    with self.lock:
                        if self.state != "starting" or self.transport_ready is not attempt_ready:
                            return
                        process = self.spawn(command, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE if name == self.transport_name else subprocess.DEVNULL, start_new_session=True)
                        self.processes[name] = process
                    if name == self.transport_name:
                        if getattr(process, "stderr", None) is None:
                            raise ConfigurationError("transport_diagnostics_unavailable")
                        reader = threading.Thread(target=consume_transport_logs, args=(process.stderr, attempt_ready, self.transport), daemon=True)
                        reader.start()
                        if not self._wait_transport_ready(process, reader):
                            return
                with self.lock:
                    if self.state == "starting" and self.transport_ready is attempt_ready:
                        self.state = "running"
                emit("bridge_components_started")
            except Exception:
                with self.lock:
                    # An already queued explicit stop still owns its terminal
                    # transition; a startup exception cannot reopen admission.
                    if self.state != "stopping" and self.transport_ready is attempt_ready:
                        self.state = "failed"
                self._terminate_components()
                emit("bridge_components_start_failed")

    def reconnect(self) -> bool:
        """One explicit, gateway-authorized reset of an idle running attempt."""
        with self.lock:
            if self.state == "stopping":
                raise LifecycleBusy("bridge_stopping")
            if self.state == "starting":
                return False
            if self.state != "running":
                raise LifecycleBusy("bridge_not_running")
            captured = dict(self.processes)
            self.state = "starting"
            self.transport_ready = threading.Event()
            self.worker = threading.Thread(target=self._reconnect, args=(captured, self.transport_ready), daemon=True)
            self.worker.start()
            return True

    def _reconnect(self, captured: dict[str, Any], attempt_ready: threading.Event) -> None:
        with self.operation:
            with self.lock:
                if self.state != "starting" or self.transport_ready is not attempt_ready:
                    return
            try:
                self._terminate_components(captured)
            except Exception:
                with self.lock:
                    if self.state == "starting" and self.transport_ready is attempt_ready:
                        self.state = "failed"
                emit("bridge_components_reconnect_failed")
                return
            with self.lock:
                # An explicit stop cancels the replacement; it must not turn
                # into a queued reconnect after the handback finishes.
                if self.state != "starting" or self.transport_ready is not attempt_ready:
                    return
                self.exit_codes = {}
            # Reentrant operation ownership keeps teardown and this one new
            # start indivisible with respect to other lifecycle workers.
            self._start(attempt_ready)

    def _unconfigured(self) -> None:
        with self.lock:
            self.reason = NETWORK_REQUIRED
            self.state = "unconfigured"
        emit("bridge_components_unconfigured", reason=NETWORK_REQUIRED)

    def _wait_transport_ready(self, process, reader) -> bool:
        # Cloud readiness means an acquired session; WireGuard readiness means
        # loopback listeners only. Fresh native identity still gates observing.
        deadline = time.monotonic() + TRANSPORT_READY_TIMEOUT
        while time.monotonic() < deadline:
            if self.transport_ready.wait(0.1):
                return True
            with self.lock:
                if self.state != "starting":
                    return False
            if process.poll() is not None or not reader.is_alive():
                raise ConfigurationError("transport_exited_before_ready")
        raise ConfigurationError("transport_start_timeout")

    def stop(self) -> bool:
        with self.lock:
            if self.state in ("stopped", "stopping", "unconfigured"):
                return False
            self.state = "stopping"
            self.worker = threading.Thread(target=self._stop, daemon=True)
            self.worker.start()
            return True

    def _stop(self) -> None:
        with self.operation:
            self._terminate_components()
            with self.lock:
                self.state = "stopped"
            emit("bridge_components_stopped")

    def _terminate_components(self, captured: dict[str, Any] | None = None) -> None:
        for name, sig, timeout in (("adapter", signal.SIGTERM, ADAPTER_STOP_TIMEOUT), (self.transport_name, signal.SIGINT, STOP_TIMEOUT)):
            with self.lock:
                process = (self.processes if captured is None else captured).get(name)
            if process is None:
                continue
            if process.poll() is None:
                try:
                    os.killpg(process.pid, sig)
                    process.wait(timeout=timeout)
                except (ProcessLookupError, ChildProcessError):
                    pass
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    process.wait(timeout=5)
            with self.lock:
                # Failure cleanup owns only its captured attempt, even if a
                # separate stop already drained it and a retry has started.
                if self.processes.get(name) is process:
                    self.exit_codes[name] = process.poll()
                    self.processes.pop(name, None)

    def monitor(self) -> bool:
        with self.lock:
            if self.state != "running":
                return False
            failed = [name for name, process in self.processes.items() if process.poll() is not None]
            if not failed:
                return False
            self.state = "failed"
            captured = dict(self.processes)
            worker = threading.Thread(target=self._cleanup_failed, args=(captured,), daemon=True)
            self.worker = worker
        emit("bridge_component_exited", component=failed[0])
        # Tear down the other component instead of leaving an inaccessible
        # proxy occupying the official app's remote session.
        worker.start()
        return True

    def _cleanup_failed(self, captured: dict[str, Any]) -> None:
        with self.operation:
            self._terminate_components(captured)


def control_handler(components: Components):
    class Handler(BaseHTTPRequestHandler):
        server_version = "SeestarBridge"
        sys_version = ""

        def log_message(self, *_):
            return

        def reply(self, status: int, body: dict[str, Any]) -> None:
            encoded = json.dumps(body, separators=(",", ":")).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

        def do_GET(self):
            if self.path != "/status":
                self.reply(404, {"error": "not_found"})
            else:
                self.reply(200, components.status())

        def do_POST(self):
            # Lifecycle callers use empty requests. Never accept credentials or
            # arbitrary command/configuration payloads on this local channel.
            if self.headers.get("Transfer-Encoding") or self.headers.get("Content-Length", "0") != "0":
                self.close_connection = True
                self.reply(400, {"error": "empty_body_required"})
                return
            if self.path in {"/start", "/reconnect"}:
                try:
                    changed = components.start() if self.path == "/start" else components.reconnect()
                except LifecycleBusy as error:
                    self.reply(409, {**components.status(), "error": str(error)})
                    return
            elif self.path == "/stop":
                changed = components.stop()
            else:
                self.reply(404, {"error": "not_found"})
                return
            self.reply(202 if changed else 200, components.status())

    return Handler


def main() -> int:
    env = dict(os.environ)
    try:
        identity, config = prepare(env)
        gateway_port = port(env.get("PORT", env.get("GATEWAY_PORT", "8080")))
        control_port = port(env.get("BRIDGE_CONTROL_PORT", "8099"))
        components = Components(env, identity, config)
        server = ThreadingHTTPServer(("127.0.0.1", control_port), control_handler(components))
        threading.Thread(target=server.serve_forever, daemon=True).start()
        gateway_env = gateway_environment(env)
        gateway_env.update(common_environment())
        gateway_env.update({"GATEWAY_BIND": "::", "GATEWAY_PORT": str(gateway_port), "GATEWAY_JOURNAL": str(identity.parent / "gateway.sqlite"), "ALPACA_BASE_URL": "http://127.0.0.1:5555", "ALPACA_IMAGING_ORIGIN": "http://127.0.0.1:7556", "NATIVE_ALPACA_BASE_URL": "http://127.0.0.1:32323", "TELESCOPE_HTTP_ORIGIN": "http://127.0.0.1:8081", "BRIDGE_CONTROL_ORIGIN": f"http://127.0.0.1:{control_port}"})
        gateway = subprocess.Popen(["/opt/venv/bin/python", "/app/gateway.py"], env=gateway_env, stdin=subprocess.DEVNULL, start_new_session=True)
        stopped = threading.Event()
        for sig in (signal.SIGTERM, signal.SIGINT):
            signal.signal(sig, lambda *_: stopped.set())
        if env.get("BRIDGE_AUTO_START", "true").lower() == "true":
            components.start()
        emit("bridge_supervisor_started")
        exit_code = 0
        while not stopped.wait(1):
            if gateway.poll() is not None:
                exit_code = 1
                emit("gateway_exited")
                break
            components.monitor()
        # Let the gateway perform its stop/reconciliation handler before losing
        # the telescope transport. A deployment still needs sufficient stop time.
        if gateway.poll() is None:
            os.killpg(gateway.pid, signal.SIGTERM)
            try:
                gateway.wait(timeout=25)
            except subprocess.TimeoutExpired:
                pass
        components.stop()
        worker = components.worker
        if worker:
            worker.join(timeout=STOP_TIMEOUT + ADAPTER_STOP_TIMEOUT + 10)
        server.shutdown()
        if gateway.poll() is None:
            os.killpg(gateway.pid, signal.SIGKILL)
            gateway.wait(timeout=5)
        return exit_code
    except ConfigurationError as error:
        emit("bridge_configuration_error", code=str(error))
        return 2
    except Exception:
        emit("bridge_supervisor_failed")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
