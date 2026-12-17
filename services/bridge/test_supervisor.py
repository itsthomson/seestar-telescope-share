"""No telescope, network, Docker daemon or real subprocesses are used here."""
from __future__ import annotations

import importlib.util
import base64
import io
import json
import os
from pathlib import Path
import signal
import sqlite3
import tempfile
import threading
import unittest
from types import SimpleNamespace
from uuid import UUID
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent


def load(name):
    spec = importlib.util.spec_from_file_location(name, ROOT / f"{name}.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


supervisor = load("supervisor")
adapter = load("run_adapter")


class Process:
    sequence = 100

    def __init__(self):
        Process.sequence += 1
        self.pid = Process.sequence
        self.code = None

    def poll(self):
        return self.code

    def wait(self, timeout):
        return self.code


class RecoveryDevice:
    """The upstream socket identity, lock and retirement contract."""
    def __init__(self):
        self._socket_write_lock = threading.Lock()
        self.s = object()
        self.is_connected = True
        self.is_watch_events = True
        self._consecutive_sync_timeouts = 999  # Deliberately independent.
        self.events = []
        self.on_drop = None
        self.on_reconnect = None

    def _drop_socket(self, captured):
        if self._socket_write_lock.locked():
            raise AssertionError("upstream drop reacquires a non-reentrant lock")
        if self.on_drop:
            self.on_drop(captured)
        with self._socket_write_lock:
            self.events.append(("drop", captured))
            if self.s is captured:
                self.s = None
                self.is_connected = False

    def reconnect(self, wait=True):
        if self._socket_write_lock.locked():
            raise AssertionError("reconnect must not run under the socket lock")
        if self.on_reconnect:
            self.on_reconnect()
        self.events.append(("reconnect", wait))
        self.s = object()
        self.is_connected = True
        return True


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.env = {"SEESTAR_EMAIL": "observer@example.invalid", "SEESTAR_PASSWORD": "example-only-password", "GATEWAY_TOKEN": "private-gateway-token"}

    def test_private_commands_and_least_privilege_environment(self):
        components = supervisor.Components(self.env, Path("/data/wormhole"), Path("/tmp/config.toml"))
        transport, alpaca = components.launch_arguments()
        self.assertIn("127.0.0.1", transport[1])
        self.assertIn("8081:80", transport[1])
        self.assertIn("4700:4700", transport[1])
        self.assertIn("4445:445", transport[1])
        self.assertIn("32323:32323", transport[1])
        self.assertEqual(transport[1][transport[1].index("--idle") + 1], "0")
        self.assertEqual(transport[1][transport[1].index("--log-format") + 1], "json")
        self.assertEqual(transport[1][transport[1].index("--log-level") + 1], "info")
        self.assertEqual(transport[2]["SEESTAR_PASSWORD"], self.env["SEESTAR_PASSWORD"])
        self.assertNotIn(self.env["SEESTAR_PASSWORD"], " ".join(transport[1]))
        self.assertNotIn("GATEWAY_TOKEN", transport[2])
        self.assertNotIn("SEESTAR_PASSWORD", alpaca[2])
        self.assertNotIn("GATEWAY_TOKEN", alpaca[2])
        self.assertEqual(alpaca[2]["SEESTAR_ALP_CONFIG_PATH"], "/tmp/config.toml")
        self.assertEqual(alpaca[2]["GATEWAY_JOURNAL"], "/data/gateway.sqlite")

    def test_wireguard_missing_configuration_stays_healthy_without_any_component_spawn(self):
        cases = ({}, {"STARFRONT_TELESCOPE_IP": "10.2.3.4"}, {"WG_CONFIG_FILE": "/missing/profile.conf"},
                 {"STARFRONT_TELESCOPE_IP": "private-invalid-ip", "STARFRONT_WIREGUARD_CONFIG_B64": "invalid"})
        for values in cases:
            env = {"TELESCOPE_TRANSPORT": "starfront-wireguard", **values}
            with patch.object(supervisor.subprocess, "run") as validate, patch.object(supervisor.subprocess, "Popen") as spawn:
                components = supervisor.Components(env, Path("/data/wormhole"), Path("/tmp/config.toml"), spawn)
                self.assertFalse(components.start())
                self.assertFalse(components.stop())
                self.assertEqual(components.status()["state"], "unconfigured")
                self.assertEqual(components.status()["reason"], "starfront_network_required")
                self.assertFalse(components.status()["ready"])
                self.assertEqual(set(components.status()["components"]), {"starfront-wireguard", "adapter"})
                self.assertFalse(any(value["running"] for value in components.status()["components"].values()))
                spawn.assert_not_called()
                validate.assert_not_called()

    def test_single_ack_experiment_is_exact_true_and_cloud_child_only(self):
        for value in (None, "false", "TRUE", "1", " true", "true ", True, "true"):
            env = dict(self.env)
            if value is not None:
                env["TELESCOPE_RDT_SINGLE_ACK"] = value
            components = supervisor.Components(env, Path("/data/wormhole"), Path("/tmp/config.toml"))
            transport, adapter_process = components.launch_arguments()
            if value == "true":
                self.assertEqual(transport[2]["TELESCOPE_RDT_SINGLE_ACK"], "true")
            else:
                self.assertNotIn("TELESCOPE_RDT_SINGLE_ACK", transport[2])
            self.assertNotIn("TELESCOPE_RDT_SINGLE_ACK", adapter_process[2])
            self.assertNotIn("TELESCOPE_RDT_SINGLE_ACK", supervisor.gateway_environment(env))
        env = {**self.env, "TELESCOPE_TRANSPORT": "starfront-wireguard", "TELESCOPE_RDT_SINGLE_ACK": "true",
               "WG_CONFIG_FILE": "/private/profile", "STARFRONT_TELESCOPE_IP": "10.2.3.4"}
        components = supervisor.Components(env, Path("/data/wormhole"), Path("/tmp/config.toml"))
        with patch.object(components, "configuration_reason", return_value=None):
            self.assertTrue(all("TELESCOPE_RDT_SINGLE_ACK" not in child[2] for child in components.launch_arguments()))

    def test_tcp_only_policy_is_exact_true_and_confined_to_the_cloud_child(self):
        for value in (None, "false", "TRUE", "1", " true", "true ", True, "true"):
            env = dict(self.env)
            if value is not None:
                env["TELESCOPE_CLOUD_TCP_ONLY"] = value
            components = supervisor.Components(env, Path("/data/wormhole"), Path("/tmp/config.toml"))
            transport, adapter_process = components.launch_arguments()
            if value == "true":
                self.assertEqual(transport[2]["TELESCOPE_CLOUD_TCP_ONLY"], "true")
            else:
                self.assertNotIn("TELESCOPE_CLOUD_TCP_ONLY", transport[2])
            self.assertNotIn("TELESCOPE_CLOUD_TCP_ONLY", adapter_process[2])
            self.assertNotIn("TELESCOPE_CLOUD_TCP_ONLY", supervisor.gateway_environment(env))
            self.assertNotIn("TELESCOPE_CLOUD_TCP_ONLY", " ".join(transport[1]))
        env = {**self.env, "TELESCOPE_TRANSPORT": "starfront-wireguard", "TELESCOPE_CLOUD_TCP_ONLY": "true",
               "WG_CONFIG_FILE": "/private/profile", "STARFRONT_TELESCOPE_IP": "10.2.3.4"}
        components = supervisor.Components(env, Path("/data/wormhole"), Path("/tmp/config.toml"))
        with patch.object(components, "configuration_reason", return_value=None):
            self.assertTrue(all("TELESCOPE_CLOUD_TCP_ONLY" not in child[2] for child in components.launch_arguments()))

    def test_udp_relay_only_policy_is_exact_true_and_confined_to_the_cloud_child(self):
        for value in (None, "false", "TRUE", "1", " true", "true ", True, "true"):
            env = dict(self.env)
            if value is not None:
                env["TELESCOPE_CLOUD_UDP_RELAY_ONLY"] = value
            components = supervisor.Components(env, Path("/data/wormhole"), Path("/tmp/config.toml"))
            transport, adapter_process = components.launch_arguments()
            if value == "true":
                self.assertEqual(transport[2]["TELESCOPE_CLOUD_UDP_RELAY_ONLY"], "true")
            else:
                self.assertNotIn("TELESCOPE_CLOUD_UDP_RELAY_ONLY", transport[2])
            self.assertNotIn("TELESCOPE_CLOUD_UDP_RELAY_ONLY", adapter_process[2])
            self.assertNotIn("TELESCOPE_CLOUD_UDP_RELAY_ONLY", supervisor.gateway_environment(env))
            self.assertNotIn("TELESCOPE_CLOUD_UDP_RELAY_ONLY", " ".join(transport[1]))
        env = {**self.env, "TELESCOPE_TRANSPORT": "starfront-wireguard", "TELESCOPE_CLOUD_UDP_RELAY_ONLY": "true",
               "TELESCOPE_CLOUD_TCP_ONLY": "true", "WG_CONFIG_FILE": "/private/profile", "STARFRONT_TELESCOPE_IP": "10.2.3.4"}
        components = supervisor.Components(env, Path("/data/wormhole"), Path("/tmp/config.toml"))
        with patch.object(components, "configuration_reason", return_value=None):
            self.assertTrue(all("TELESCOPE_CLOUD_UDP_RELAY_ONLY" not in child[2] for child in components.launch_arguments()))

    def test_native_tcp_start_port_is_allowlisted_and_cloud_child_only(self):
        for port in ("80", "443", "21047", "8080", "8000"):
            with self.subTest(port=port):
                env = {**self.env, "TELESCOPE_CLOUD_TCP_ONLY": "true", "TELESCOPE_CLOUD_TCP_START_PORT": port}
                components = supervisor.Components(env, Path("/data/wormhole"), Path("/tmp/config.toml"))
                transport, adapter_process = components.launch_arguments()
                self.assertIsNone(components.configuration_reason())
                self.assertEqual(transport[2]["TELESCOPE_CLOUD_TCP_START_PORT"], port)
                self.assertNotIn("TELESCOPE_CLOUD_TCP_START_PORT", adapter_process[2])
                self.assertNotIn("TELESCOPE_CLOUD_TCP_START_PORT", supervisor.gateway_environment(env))
                self.assertNotIn("TELESCOPE_CLOUD_TCP_START_PORT", " ".join(transport[1]))
        for value in (None, ""):
            env = dict(self.env)
            if value is not None:
                env["TELESCOPE_CLOUD_TCP_START_PORT"] = value
            components = supervisor.Components(env, Path("/data/wormhole"), Path("/tmp/config.toml"))
            self.assertNotIn("TELESCOPE_CLOUD_TCP_START_PORT", components.launch_arguments()[0][2])

    def test_invalid_native_tcp_start_port_fails_before_spawning(self):
        for value in ("0", "444", "65535", "0443", "+443", "443 ", " 443", "native-secret", 443, True):
            with self.subTest(value=value):
                env = {**self.env, "TELESCOPE_CLOUD_TCP_ONLY": "true", "TELESCOPE_CLOUD_TCP_START_PORT": value}
                spawn = unittest.mock.Mock()
                components = supervisor.Components(env, Path("/data/wormhole"), Path("/tmp/config.toml"), spawn)
                self.assertEqual(components.status()["state"], "unconfigured")
                self.assertEqual(components.status()["reason"], "invalid_cloud_tcp_start_port")
                self.assertFalse(components.start())
                with self.assertRaisesRegex(supervisor.ConfigurationError, "^invalid_cloud_tcp_start_port$"):
                    components.launch_arguments()
                spawn.assert_not_called()

    def test_native_tcp_start_port_requires_exact_tcp_only_policy(self):
        for tcp_only in (None, "false", "TRUE", "1", True):
            env = {**self.env, "TELESCOPE_CLOUD_TCP_START_PORT": "443"}
            if tcp_only is not None:
                env["TELESCOPE_CLOUD_TCP_ONLY"] = tcp_only
            components = supervisor.Components(env, Path("/data/wormhole"), Path("/tmp/config.toml"))
            self.assertEqual(components.configuration_reason(), "invalid_cloud_tcp_start_port")

    def test_wireguard_never_receives_the_cloud_tcp_start_port(self):
        env = {**self.env, "TELESCOPE_TRANSPORT": "starfront-wireguard", "TELESCOPE_CLOUD_TCP_ONLY": "true",
               "TELESCOPE_CLOUD_TCP_START_PORT": "443", "WG_CONFIG_FILE": "/private/profile", "STARFRONT_TELESCOPE_IP": "10.2.3.4"}
        components = supervisor.Components(env, Path("/data/wormhole"), Path("/tmp/config.toml"))
        with patch.object(components, "configuration_reason", return_value=None):
            self.assertTrue(all("TELESCOPE_CLOUD_TCP_START_PORT" not in child[2] for child in components.launch_arguments()))
        self.assertNotIn("TELESCOPE_CLOUD_TCP_START_PORT", supervisor.gateway_environment(env))

    def test_conflicting_cloud_path_policies_fail_before_spawning(self):
        env = {**self.env, "TELESCOPE_CLOUD_TCP_ONLY": "true", "TELESCOPE_CLOUD_UDP_RELAY_ONLY": "true"}
        spawn = unittest.mock.Mock()
        components = supervisor.Components(env, Path("/data/wormhole"), Path("/tmp/config.toml"), spawn)
        self.assertEqual(components.status()["state"], "unconfigured")
        self.assertEqual(components.status()["reason"], "conflicting_cloud_path_policy")
        self.assertFalse(components.start())
        with self.assertRaisesRegex(supervisor.ConfigurationError, "conflicting_cloud_path_policy"):
            components.launch_arguments()
        spawn.assert_not_called()

    def test_socket_observer_is_default_off_exact_true_and_cloud_child_only(self):
        for value in (None, "false", "TRUE", "1", " true", "true ", True, "true"):
            env = dict(self.env)
            if value is not None:
                env["TELESCOPE_CLOUD_SOCKET_DIAGNOSTIC"] = value
            components = supervisor.Components(env, Path("/data/wormhole"), Path("/tmp/config.toml"))
            transport, adapter_process = components.launch_arguments()
            if value == "true":
                self.assertEqual(transport[2]["TELESCOPE_CLOUD_SOCKET_DIAGNOSTIC"], "true")
            else:
                self.assertNotIn("TELESCOPE_CLOUD_SOCKET_DIAGNOSTIC", transport[2])
            self.assertNotIn("TELESCOPE_CLOUD_SOCKET_DIAGNOSTIC", adapter_process[2])
            self.assertNotIn("TELESCOPE_CLOUD_SOCKET_DIAGNOSTIC", supervisor.gateway_environment(env))
        env = {**self.env, "TELESCOPE_TRANSPORT": "starfront-wireguard", "TELESCOPE_CLOUD_SOCKET_DIAGNOSTIC": "true",
               "WG_CONFIG_FILE": "/private/profile", "STARFRONT_TELESCOPE_IP": "10.2.3.4"}
        components = supervisor.Components(env, Path("/data/wormhole"), Path("/tmp/config.toml"))
        with patch.object(components, "configuration_reason", return_value=None):
            self.assertTrue(all("TELESCOPE_CLOUD_SOCKET_DIAGNOSTIC" not in child[2] for child in components.launch_arguments()))

    def test_wireguard_secret_is_private_temporary_and_never_reused_when_removed(self):
        secret = b"test-only-wireguard-private-key-material"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            env = {"TELESCOPE_TRANSPORT": "starfront-wireguard", "BRIDGE_DATA_DIR": str(root / "data"),
                   "STARFRONT_TELESCOPE_IP": "10.2.3.4", "STARFRONT_WIREGUARD_CONFIG_B64": base64.b64encode(secret).decode()}
            with patch.object(supervisor, "PRIVATE_ROOT", root / "private"), patch.object(os, "getuid", return_value=65532):
                identity, config = supervisor.prepare(env)
                profile = Path(env["WG_CONFIG_FILE"])
                self.assertEqual(profile.read_bytes(), secret)
                self.assertEqual(profile.stat().st_mode & 0o777, 0o600)
                self.assertFalse(profile.is_relative_to(identity.parent))
                components = supervisor.Components(env, identity, config)
                transport, adapter_process = components.launch_arguments()
                self.assertEqual(transport[0], "starfront-wireguard")
                self.assertEqual(transport[1], ["/usr/local/bin/starfront-wireguard"])
                self.assertEqual(transport[2]["WG_CONFIG_FILE"], str(profile))
                self.assertEqual(transport[2]["STARFRONT_TELESCOPE_IP"], "10.2.3.4")
                for child in (transport, adapter_process):
                    self.assertNotIn("STARFRONT_WIREGUARD_CONFIG_B64", child[2])
                    self.assertNotIn("SEESTAR_EMAIL", child[2])
                    self.assertNotIn("SEESTAR_PASSWORD", child[2])
                    self.assertNotIn(secret.decode(), str(child))
                self.assertNotIn(secret.decode(), str(components.status()))
                fresh = {"TELESCOPE_TRANSPORT": "starfront-wireguard", "BRIDGE_DATA_DIR": str(root / "data"), "STARFRONT_TELESCOPE_IP": "10.2.3.4"}
                supervisor.prepare(fresh)
                self.assertNotIn("WG_CONFIG_FILE", fresh)
                self.assertEqual(supervisor.Components(fresh, identity, config).status()["state"], "unconfigured")

    def test_wireguard_validation_precedes_listeners_and_adapter_and_rejects_bad_profiles(self):
        with tempfile.TemporaryDirectory() as directory:
            profile = Path(directory) / "profile.conf"
            profile.write_bytes(b"test-only-profile")
            env = {"TELESCOPE_TRANSPORT": "starfront-wireguard", "STARFRONT_TELESCOPE_IP": "10.2.3.4", "WG_CONFIG_FILE": str(profile)}
            created = []
            components = None

            def spawn(command, **options):
                process = Process()
                if not created:
                    self.assertEqual(command, ["/usr/local/bin/starfront-wireguard"])
                    process.stderr = io.BytesIO(b'{"event":"wireguard_transport","phase":"listening","private_key":"secret"}\n')
                else:
                    self.assertTrue(components.transport_ready.is_set())
                    self.assertEqual(command[-1], "/app/run_adapter.py")
                created.append(process)
                return process

            components = supervisor.Components(env, Path("/data/wormhole"), Path("/tmp/config.toml"), spawn)
            components.state = "starting"
            with patch.object(supervisor.subprocess, "run", return_value=SimpleNamespace(returncode=0)) as validate, patch.object(supervisor, "emit"):
                components._start()
            self.assertEqual(validate.call_args.args[0], ["/usr/local/bin/starfront-wireguard", "--check-config"])
            self.assertEqual(components.status()["state"], "running")
            self.assertEqual(len(created), 2)
            created.clear()
            components.state = "starting"
            components.processes.clear()
            with patch.object(supervisor.subprocess, "run", return_value=SimpleNamespace(returncode=2)), patch.object(supervisor, "emit"):
                components._start()
            self.assertFalse(created)
            self.assertEqual(components.status()["reason"], "starfront_network_required")
            self.assertEqual(components.status()["state"], "unconfigured")

    def test_root_only_mounted_profile_is_read_before_uid_drop_and_copied_privately_after(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "mounted.conf"
            secret = b"test-only-root-mounted-private-profile"
            source.write_bytes(secret)
            source.chmod(0o600)
            env = {"TELESCOPE_TRANSPORT": "starfront-wireguard", "BRIDGE_DATA_DIR": str(root / "data"),
                   "STARFRONT_TELESCOPE_IP": "10.2.3.4", "WG_CONFIG_FILE": str(source)}
            uid = [0]
            order = []
            read_profile, write_private = supervisor.wireguard_profile, supervisor.write_private

            def read(values):
                self.assertEqual(uid[0], 0, "root-only mounted secret must be read before privilege drop")
                order.append("read")
                return read_profile(values)

            def drop(value):
                self.assertEqual(value, supervisor.UID)
                uid[0] = value
                order.append("drop")

            def write(path, value):
                self.assertEqual(uid[0], supervisor.UID)
                order.append("write")
                return write_private(path, value)

            with patch.object(supervisor, "PRIVATE_ROOT", root / "runtime"), \
                    patch.object(os, "getuid", side_effect=lambda: uid[0]), \
                    patch.object(os, "chown") as chown, patch.object(os, "setgroups"), \
                    patch.object(os, "setgid"), patch.object(os, "setuid", side_effect=drop), \
                    patch.object(supervisor, "wireguard_profile", side_effect=read), \
                    patch.object(supervisor, "write_private", side_effect=write):
                supervisor.prepare(env)
            self.assertEqual(order[:3], ["read", "drop", "write"])
            copied = Path(env["WG_CONFIG_FILE"])
            self.assertNotEqual(copied, source)
            self.assertEqual(copied.read_bytes(), secret)
            self.assertEqual(copied.stat().st_mode & 0o777, 0o600)
            self.assertEqual(source.read_bytes(), secret)
            self.assertEqual(source.stat().st_mode & 0o777, 0o600)
            self.assertNotIn(source, [call.args[0] for call in chown.call_args_list])

    def test_wireguard_readiness_never_accepts_cloud_or_validation_records(self):
        ready = threading.Event()
        records = b'{"msg":"session_state","phase":"ready"}\n{"event":"wireguard_transport","phase":"validated"}\n'
        with patch.object(supervisor, "emit") as output:
            supervisor.consume_transport_logs(io.BytesIO(records), ready, "starfront-wireguard")
        self.assertFalse(ready.is_set())
        self.assertEqual(output.call_count, 1)
        with patch.object(supervisor, "emit") as output:
            supervisor.consume_transport_logs(io.BytesIO(b'{"event":"wireguard_transport","phase":"listening","endpoint":"secret","private_key":"secret"}\n'), ready, "starfront-wireguard")
        self.assertTrue(ready.is_set())
        self.assertNotIn("secret", str(output.call_args_list))
        for invalid in ([], {}, None, "private-secret"):
            self.assertIsNone(supervisor.wireguard_record(json.dumps({"event": "wireguard_transport", "phase": invalid}).encode()))
            self.assertNotIn("reason", supervisor.wireguard_record(json.dumps({"event": "wireguard_transport", "phase": "failed", "reason": invalid}).encode()))

    def test_unconfigured_status_and_start_routes_are_fixed_and_non_mutating(self):
        components = supervisor.Components({"TELESCOPE_TRANSPORT": "starfront-wireguard"}, Path("/data/wormhole"), Path("/tmp/config.toml"))
        handler_type = supervisor.control_handler(components)
        handler = handler_type.__new__(handler_type)
        handler.headers = {"Content-Length": "0"}
        replies = []
        handler.reply = lambda status, body: replies.append((status, body))
        handler.path = "/start"
        with patch.object(supervisor.threading, "Thread") as worker:
            handler.do_POST()
        worker.assert_not_called()
        self.assertEqual(replies[-1][0], 200)
        self.assertEqual(replies[-1][1]["reason"], "starfront_network_required")
        handler.path = "/status"
        handler.do_GET()
        self.assertEqual(replies[-1][0], 200)
        self.assertEqual(replies[-1][1]["state"], "unconfigured")
        self.assertFalse(replies[-1][1]["ready"])

    def test_wireguard_shutdown_stops_adapter_before_scoped_forwarder(self):
        with tempfile.TemporaryDirectory() as directory:
            profile = Path(directory) / "profile.conf"
            profile.write_bytes(b"test-only-profile")
            env = {"TELESCOPE_TRANSPORT": "starfront-wireguard", "STARFRONT_TELESCOPE_IP": "10.2.3.4", "WG_CONFIG_FILE": str(profile)}
            components = supervisor.Components(env, Path("/data/wormhole"), Path("/tmp/config.toml"))
            processes = {"adapter": Process(), "starfront-wireguard": Process()}
            components.processes = dict(processes)
            signals = []

            def stop(pid, sig):
                signals.append((pid, sig))
                next(process for process in processes.values() if process.pid == pid).code = 0

            with patch.object(os, "killpg", side_effect=stop), patch.object(supervisor, "emit"):
                components._stop()
            self.assertEqual(signals, [(processes["adapter"].pid, signal.SIGTERM), (processes["starfront-wireguard"].pid, signal.SIGINT)])
            self.assertEqual(components.state, "stopped")

    def test_gateway_environment_never_receives_transport_configuration(self):
        env = {**self.env, "TELESCOPE_TRANSPORT": "starfront-wireguard", "STARFRONT_WIREGUARD_CONFIG_B64": "secret",
               "WG_CONFIG_FILE": "/private/profile", "STARFRONT_TELESCOPE_IP": "10.2.3.4", "STARFRONT_WIREGUARD_IMAGE_PORT": "true",
               "TELESCOPE_EXPECTED_SERIAL_SHA256": "1" * 64}
        gateway = supervisor.gateway_environment(env)
        self.assertEqual(gateway, {"GATEWAY_TOKEN": self.env["GATEWAY_TOKEN"], "TELESCOPE_TRANSPORT": "starfront-wireguard", "TELESCOPE_EXPECTED_SERIAL_SHA256": "1" * 64})

    def test_partial_start_is_cleaned_up_and_secrets_do_not_enter_status(self):
        created = []

        def spawn(command, **options):
            if created:
                raise RuntimeError(self.env["SEESTAR_PASSWORD"])
            process = Process()
            created.append(process)
            return process

        components = supervisor.Components(self.env, Path("/data/wormhole"), Path("/tmp/config.toml"), spawn)
        components.state = "starting"

        def stop(pid, sig):
            self.assertEqual(sig, signal.SIGINT)
            created[0].code = 0

        with patch.object(os, "killpg", side_effect=stop), patch.object(supervisor, "emit") as output:
            components._start()
        self.assertEqual(components.state, "failed")
        self.assertFalse(components.status()["components"]["wormhole"]["running"])
        self.assertNotIn(self.env["SEESTAR_PASSWORD"], str(components.status()))
        self.assertNotIn(self.env["SEESTAR_PASSWORD"], str(output.call_args_list))

    def test_transport_logs_project_fixed_fields_and_discard_secret_text(self):
        raw = {"msg": "session_state", "phase": "backoff", "layer": "cloud", "reason": "busy",
               "retry_ms": 5000, "local_clients": "wait", "error": self.env["SEESTAR_PASSWORD"],
               "account": self.env["SEESTAR_EMAIL"], "telescope": "private-serial", "extra": {"password": "secret"}}
        projected = supervisor.transport_record(json.dumps(raw).encode())
        self.assertEqual(projected, {"kind": "session_state", "phase": "backoff", "layer": "cloud",
                                     "reason": "busy", "retry_ms": 5000, "local_clients": "wait"})
        self.assertNotIn(self.env["SEESTAR_PASSWORD"], str(projected))
        for field in ("msg", "phase", "layer", "reason", "local_clients"):
            for value in ([], {}, self.env["SEESTAR_PASSWORD"]):
                reply = supervisor.transport_record(json.dumps({**raw, field: value}).encode())
                self.assertNotIn(self.env["SEESTAR_PASSWORD"], str(reply))
        self.assertIsNone(supervisor.transport_record(b"not json"))
        self.assertIsNone(supervisor.transport_record(b'"not an object"'))

    def test_transport_counter_records_keep_only_pinned_schema_fields(self):
        context = {"client": "private-address", "telescope": "private-serial", "error": "private-error",
                   "channel": 17, "local_port": 8081, "account": self.env["SEESTAR_EMAIL"]}
        cases = [
            ({"msg": "transport_discard_summary", "rule": "R094", "count": 7},
             {"kind": "transport_discard_summary", "rule": "R094", "count": 7}),
            ({"msg": "tunnel_refused", "rule": "R069", "discarded_bytes": 8192},
             {"kind": "tunnel_refused", "rule": "R069", "discarded_bytes": 8192}),
            ({"msg": "channel_close", "port": 4700, "duration_ms": 45.123456,
              "local_to_device_bytes": 13602, "device_to_local_bytes": 43669, "reason": "ended"},
             {"kind": "channel_close", "port": 4700, "duration_ms": 45.123,
              "local_to_device_bytes": 13602, "device_to_local_bytes": 43669, "reason": "ended"}),
            ({"msg": "channel_closed", "layer": "tunnel", "port": 80,
              "reason": "peer_close", "cause": "peer_io_failed"},
             {"kind": "channel_closed", "layer": "tunnel", "port": 80,
              "reason": "peer_close", "cause": "peer_io_failed"}),
            ({"msg": "relay_summary", "phase": "rendezvous", "relay_phase": "selected",
              "relay_requests": 3, "relay_ready_results": 1, "relay_selected": True},
             {"kind": "relay_summary", "phase": "rendezvous", "relay_phase": "selected",
              "relay_requests": 3, "relay_ready_results": 1, "relay_selected": True}),
        ]
        for raw, expected in cases:
            self.assertEqual(supervisor.transport_record(json.dumps({**raw, **context}).encode()), expected)

    def test_transport_counter_projection_rejects_malformed_or_unbounded_values(self):
        cases = [
            ("transport_discard_summary", "rule", "R094"),
            ("transport_discard_summary", "count", 1),
            ("tunnel_refused", "discarded_bytes", 1),
            ("channel_close", "port", 4700),
            ("channel_close", "duration_ms", 1.5),
            ("channel_close", "local_to_device_bytes", 1),
            ("channel_closed", "cause", "ended"),
            ("channel_closed", "direction", "device_to_local"),
            ("relay_failure_summary", "relay_phase", "selected"),
            ("relay_progress", "relay_requests", 1),
            ("relay_summary", "relay_selected", True),
        ]
        for kind, key, valid in cases:
            self.assertIn(key, supervisor.transport_record(json.dumps({"msg": kind, key: valid}).encode()))
            for invalid in ([], {}, "private-password", None, -1, 1 << 4096):
                reply = supervisor.transport_record(json.dumps({"msg": kind, key: invalid}).encode())
                self.assertNotIn(key, reply)
                self.assertNotIn("private-password", str(reply))
        for key in ("count", "discarded_bytes", "port", "duration_ms", "local_to_device_bytes", "relay_requests"):
            kind = "relay_summary" if key == "relay_requests" else "transport_discard_summary" if key == "count" else "tunnel_refused" if key == "discarded_bytes" else "channel_close"
            self.assertNotIn(key, supervisor.transport_record(json.dumps({"msg": kind, key: True}).encode()))
        for duration in (float("nan"), float("inf"), float("-inf")):
            self.assertNotIn("duration_ms", supervisor.transport_record(json.dumps({"msg": "channel_close", "duration_ms": duration}).encode()))
        self.assertEqual(supervisor.transport_record(b'{"msg":"relay_failure_summary","reason":"relay pending; private peer input"}'),
                         {"kind": "relay_failure_summary"})
        self.assertIsNone(supervisor.transport_record(b'{"msg":"packet","payload":"private-packet"}'))

    def test_transport_progress_keeps_only_fixed_labels_bounded_counters_and_booleans(self):
        raw = {"msg": "transport_progress", "transport": "udp", "rdt_state": "established",
               "tunnel_state": "active", "rdt_receive_gap": True, "rdt_gap_acknowledged": False, "rdt_peer_version": 5,
               **{key: 12 for key in supervisor.PROGRESS_COUNTERS}}
        private = {"peer": "private-host", "payload": "private-packet", "account": self.env["SEESTAR_EMAIL"],
                   "device": "private-serial", "error": self.env["SEESTAR_PASSWORD"]}
        expected = {"kind": "transport_progress", **{key: value for key, value in raw.items() if key != "msg"}}
        self.assertEqual(supervisor.transport_record(json.dumps({**raw, **private}).encode()), expected)
        for key in raw:
            if key == "msg":
                continue
            for invalid in ([], {}, "private-value", None, -1, 1_000_000_000_001):
                projected = supervisor.transport_record(json.dumps({**raw, key: invalid}).encode())
                self.assertNotIn(key, projected)
                self.assertNotIn("private-value", str(projected))
        for key in supervisor.PROGRESS_COUNTERS:
            projected = supervisor.transport_record(json.dumps({**raw, key: True}).encode())
            self.assertNotIn(key, projected)
        for invalid in (-1, 256, True, "5", None):
            projected = supervisor.transport_record(json.dumps({**raw, "rdt_peer_version": invalid}).encode())
            self.assertNotIn("rdt_peer_version", projected)

    def test_udp_receive_failure_diagnostic_never_exposes_network_context(self):
        raw = {"msg": "udp_receive_failed", "error": self.env["SEESTAR_PASSWORD"],
               "account": self.env["SEESTAR_EMAIL"], "peer": "private-address", "payload": "private-packet"}
        self.assertEqual(supervisor.transport_record(json.dumps(raw).encode()), {"kind": "udp_receive_failed"})

    def test_socket_observer_projects_only_bounded_counters_and_final_flag(self):
        raw = {"msg": "udp_socket_progress", "final": True,
               **{key: 1417 if key == "udp_socket_buffer_bytes" else 12 for key in supervisor.SOCKET_PROGRESS_COUNTERS}}
        private = {"peer": "private-host", "payload": "private-packet", "account": self.env["SEESTAR_EMAIL"],
                   "device": "private-serial", "error": self.env["SEESTAR_PASSWORD"], "id": "private-epoch"}
        expected = {"kind": "udp_socket_progress", **{key: value for key, value in raw.items() if key != "msg"}}
        self.assertEqual(supervisor.transport_record(json.dumps({**raw, **private}).encode()), expected)
        for key in supervisor.SOCKET_PROGRESS_COUNTERS:
            for invalid in (True, False, [], {}, "private-value", None, -1, 1.5, 1_000_000_000_001):
                projected = supervisor.transport_record(json.dumps({**raw, key: invalid}).encode())
                self.assertNotIn(key, projected)
                self.assertNotIn("private-value", str(projected))
        for invalid in (0, 1, "true", [], None):
            self.assertNotIn("final", supervisor.transport_record(json.dumps({**raw, "final": invalid}).encode()))

    def test_missing_socket_observations_do_not_become_zero_or_mark_transport_ready(self):
        self.assertEqual(supervisor.transport_record(b'{"msg":"udp_socket_progress","final":false}'),
                         {"kind": "udp_socket_progress", "final": False})
        ready = threading.Event()
        stream = io.BytesIO(b'{"msg":"udp_socket_progress","phase":"ready","final":false,"udp_socket_rx_packets":1}\n')
        with patch.object(supervisor, "emit") as emitted:
            supervisor.consume_transport_logs(stream, ready)
        self.assertFalse(ready.is_set())
        self.assertEqual(emitted.call_count, 1)

    def test_replay_counter_and_ack_policy_are_fixed_bounded_private_projections(self):
        self.assertEqual(supervisor.transport_record(b'{"msg":"transport_progress","dtls_replay_drops":12,"rdt_ack_policy":"single","private":"secret"}'),
                         {"kind": "transport_progress", "dtls_replay_drops": 12, "rdt_ack_policy": "single"})
        for value in (True, -1, 1_000_000_000_001, "private-payload", [], None):
            raw = {"msg": "transport_progress", "dtls_replay_drops": value, "rdt_ack_policy": value}
            self.assertEqual(supervisor.transport_record(json.dumps(raw).encode()), {"kind": "transport_progress"})

    def test_transport_ready_requires_a_real_session_ready_state_and_large_lines_are_drained(self):
        ready = threading.Event()
        lines = [
            {"msg": "phase_transition", "phase": "ready", "telescope": "secret"},
            {"msg": "session_state", "phase": "dialing"},
            {"msg": "layer_failed", "phase": "ready"},
        ]
        prefix = b"".join(json.dumps(row).encode() + b"\n" for row in lines)
        with patch.object(supervisor, "emit") as output:
            supervisor.consume_transport_logs(io.BytesIO(prefix + b"x" * 40_000 + b"\n"), ready)
        self.assertFalse(ready.is_set())
        self.assertEqual(output.call_count, 2)
        with patch.object(supervisor, "emit") as output:
            supervisor.consume_transport_logs(io.BytesIO(b"x" * 40_000 + b"\n" + b'{"msg":"session_phase_complete","phase":"ready","layer":"tunnel","telescope":"secret"}\n'), ready)
        self.assertTrue(ready.is_set())
        self.assertEqual(output.call_count, 1)
        self.assertNotIn("secret", str(output.call_args_list))

    def test_adapter_is_started_only_after_eager_transport_is_ready(self):
        created = []
        components = None

        def spawn(command, **options):
            process = Process()
            if not created:
                self.assertEqual(options["stderr"], supervisor.subprocess.PIPE)
                process.stderr = io.BytesIO(b'{"msg":"session_phase_complete","phase":"ready","layer":"tunnel"}\n')
            else:
                self.assertTrue(components.transport_ready.is_set())
                self.assertEqual(command[-1], "/app/run_adapter.py")
                self.assertEqual(options["stderr"], supervisor.subprocess.DEVNULL)
            created.append(process)
            return process

        components = supervisor.Components(self.env, Path("/data/wormhole"), Path("/tmp/config.toml"), spawn)
        components.state = "starting"
        with patch.object(supervisor, "emit"):
            components._start()
        self.assertEqual(components.state, "running")
        self.assertEqual(len(created), 2)

    def test_restarted_transport_cannot_inherit_a_previous_readers_ready_record(self):
        components = supervisor.Components(self.env, Path("/data/wormhole"), Path("/tmp/config.toml"))
        previous_ready = components.transport_ready
        previous_ready.set()
        with patch.object(supervisor.threading, "Thread"):
            self.assertTrue(components.start())
        self.assertIsNot(components.transport_ready, previous_ready)
        with patch.object(supervisor, "emit"):
            supervisor.consume_transport_logs(io.BytesIO(b'{"msg":"session_phase_complete","phase":"ready","layer":"tunnel"}\n'), previous_ready)
        self.assertFalse(components.transport_ready.is_set())

    def test_transport_acquisition_failure_and_stop_do_not_start_adapter(self):
        process = Process()
        process.stderr = io.BytesIO(b'{"msg":"session_state","phase":"busy"}\n')
        components = supervisor.Components(self.env, Path("/data/wormhole"), Path("/tmp/config.toml"), lambda *args, **kwargs: process)
        components.state = "starting"
        with patch.object(supervisor, "emit"), patch.object(os, "killpg") as kill:
            components._start()
        self.assertEqual(components.state, "failed")
        self.assertNotIn("adapter", components.processes)
        kill.assert_called_once_with(process.pid, signal.SIGINT)

        components.state = "stopping"
        self.assertFalse(components._wait_transport_ready(Process(), SimpleNamespace(is_alive=lambda: True)))

    def test_shutdown_orders_adapter_before_transport_and_uses_sigint(self):
        components = supervisor.Components(self.env, Path("/data/wormhole"), Path("/tmp/config.toml"))
        processes = {"adapter": Process(), "wormhole": Process()}
        components.processes = dict(processes)
        components.state = "stopping"
        signals = []

        def stop(pid, sig):
            signals.append((pid, sig))
            next(process for process in processes.values() if process.pid == pid).code = 0

        with patch.object(os, "killpg", side_effect=stop), patch.object(supervisor, "emit"):
            components._stop()
        self.assertEqual(signals, [(processes["adapter"].pid, signal.SIGTERM), (processes["wormhole"].pid, signal.SIGINT)])
        self.assertEqual(components.state, "stopped")
        self.assertTrue(all(not value["running"] for value in components.status()["components"].values()))

    def test_failed_children_fence_start_until_cleanup_without_queued_restart(self):
        queued = []

        class Worker:
            def __init__(self, target, args=(), **_):
                self.target, self.args = target, args

            def start(self):
                queued.append(self)

            def run(self):
                self.target(*self.args)

        components = supervisor.Components(self.env, Path("/data/wormhole"), Path("/tmp/config.toml"))
        old = {"wormhole": Process(), "adapter": Process()}
        old["adapter"].code = 1
        components.processes, components.state = dict(old), "running"

        def terminate(pid, _):
            next(process for process in old.values() if process.pid == pid).code = 0

        with patch.object(supervisor.threading, "Thread", Worker), patch.object(supervisor.os, "killpg", side_effect=terminate), patch.object(supervisor, "emit"):
            self.assertTrue(components.monitor())
            cleanup = queued[0]
            with self.assertRaisesRegex(supervisor.LifecycleBusy, "^bridge_cleanup_pending$"):
                components.start()
            self.assertEqual(len(queued), 1, "a rejected connect must not enqueue restart")
            self.assertEqual(components.processes, old)
            cleanup.run()
            self.assertEqual(components.processes, {})
            self.assertEqual(components.state, "failed")
            self.assertTrue(components.start(), "a new explicit retry is allowed after cleanup")
            self.assertEqual(queued[-1].target, components._start)

    def test_delayed_failed_cleanup_cannot_touch_replacement_after_explicit_stop(self):
        queued, created, signals = [], [], []

        class Worker:
            def __init__(self, target, args=(), **_):
                self.target, self.args = target, args

            def start(self):
                queued.append(self)

            def run(self):
                self.target(*self.args)

        def spawn(*_, **__):
            process = Process()
            process.stderr = io.BytesIO()
            created.append(process)
            return process

        components = supervisor.Components(self.env, Path("/data/wormhole"), Path("/tmp/config.toml"), spawn)
        old = {"wormhole": Process(), "adapter": Process()}
        old["adapter"].code = 1
        components.processes, components.state = dict(old), "running"

        def terminate(pid, sig):
            signals.append((pid, sig))
            next(process for process in [*old.values(), *created] if process.pid == pid).code = 0

        with patch.object(supervisor.threading, "Thread", Worker), patch.object(supervisor.os, "killpg", side_effect=terminate), patch.object(components, "_wait_transport_ready", return_value=True), patch.object(supervisor, "emit"):
            self.assertTrue(components.monitor())
            delayed_cleanup = queued[0]
            self.assertTrue(components.stop())
            # Deliberately run the stop worker before the failure worker.
            queued[1].run()
            self.assertEqual(components.state, "stopped")
            self.assertTrue(components.start())
            queued[2].run()
            replacement, exit_codes = dict(components.processes), dict(components.exit_codes)
            self.assertEqual(components.state, "running")
            self.assertEqual(set(replacement), {"wormhole", "adapter"})
            delayed_cleanup.run()
            self.assertEqual(components.processes, replacement)
            self.assertEqual(components.exit_codes, exit_codes)
            self.assertEqual(components.state, "running")
            self.assertTrue(all(process.poll() is None for process in replacement.values()))
            self.assertEqual(signals, [(old["wormhole"].pid, signal.SIGINT)])

    def test_connect_while_stopping_returns_busy_and_never_queues_restart(self):
        components = supervisor.Components(self.env, Path("/data/wormhole"), Path("/tmp/config.toml"))
        components.state = "stopping"
        handler_type = supervisor.control_handler(components)
        handler = handler_type.__new__(handler_type)
        handler.headers, handler.path = {"Content-Length": "0"}, "/start"
        replies = []
        handler.reply = lambda status, body: replies.append((status, body))
        with patch.object(supervisor.threading, "Thread") as worker, patch.object(supervisor, "emit"):
            handler.do_POST()
            self.assertEqual(replies[-1][0], 409)
            self.assertEqual(replies[-1][1]["error"], "bridge_stopping")
            self.assertEqual(replies[-1][1]["state"], "stopping")
            self.assertFalse(replies[-1][1]["ready"])
            components._stop()
        worker.assert_not_called()
        self.assertEqual(components.state, "stopped")
        self.assertEqual(components.processes, {})

    def test_connect_while_failed_cleanup_is_pending_returns_busy(self):
        components = supervisor.Components(self.env, Path("/data/wormhole"), Path("/tmp/config.toml"))
        components.processes, components.state = {"wormhole": Process()}, "failed"
        handler_type = supervisor.control_handler(components)
        handler = handler_type.__new__(handler_type)
        handler.headers, handler.path = {"Content-Length": "0"}, "/start"
        replies = []
        handler.reply = lambda status, body: replies.append((status, body))
        with patch.object(supervisor.threading, "Thread") as worker:
            handler.do_POST()
        worker.assert_not_called()
        self.assertEqual(replies[-1][0], 409)
        self.assertEqual(replies[-1][1]["error"], "bridge_cleanup_pending")
        self.assertEqual(replies[-1][1]["state"], "failed")
        self.assertFalse(replies[-1][1]["ready"])

    def test_startup_exception_cannot_overwrite_an_already_queued_stop(self):
        queued = []

        class Worker:
            def __init__(self, target, args=(), **_):
                self.target, self.args = target, args

            def start(self):
                queued.append(self)

        components = None

        def spawn(*_, **__):
            self.assertTrue(components.stop())
            raise RuntimeError("synthetic startup failure after explicit stop")

        components = supervisor.Components(self.env, Path("/data/wormhole"), Path("/tmp/config.toml"), spawn)
        components.state = "starting"
        with patch.object(supervisor.threading, "Thread", Worker), patch.object(supervisor, "emit"):
            components._start()
            self.assertEqual(components.state, "stopping")
            with self.assertRaisesRegex(supervisor.LifecycleBusy, "^bridge_stopping$"):
                components.start()
            self.assertEqual(len(queued), 1)
            self.assertEqual(queued[0].target, components._stop)
            queued[0].target(*queued[0].args)
        self.assertEqual(components.state, "stopped")

    def test_explicit_reconnect_is_one_serialized_attempt_and_repeats_do_not_queue(self):
        queued, created, signals = [], [], []

        class Worker:
            def __init__(self, target, args=(), **_):
                self.target, self.args = target, args

            def start(self):
                queued.append(self)

            def run(self):
                self.target(*self.args)

        def spawn(*_, **__):
            process = Process()
            process.stderr = io.BytesIO()
            created.append(process)
            return process

        components = supervisor.Components(self.env, Path("/data/wormhole"), Path("/tmp/config.toml"), spawn)
        old = {"wormhole": Process(), "adapter": Process()}
        components.processes, components.state = dict(old), "running"
        previous_ready = components.transport_ready
        previous_ready.set()

        def terminate(pid, sig):
            signals.append((pid, sig))
            next(process for process in [*old.values(), *created] if process.pid == pid).code = 0

        with patch.object(supervisor.threading, "Thread", Worker), patch.object(supervisor.os, "killpg", side_effect=terminate), patch.object(components, "_wait_transport_ready", return_value=True), patch.object(supervisor, "emit"):
            self.assertTrue(components.reconnect())
            self.assertFalse(components.reconnect())
            self.assertFalse(components.start())
            self.assertEqual(len(queued), 1)
            self.assertEqual(components.state, "starting")
            self.assertFalse(components.status()["ready"])
            self.assertIsNot(components.transport_ready, previous_ready)
            self.assertFalse(components.transport_ready.is_set())
            queued[0].run()
        self.assertEqual(signals, [(old["adapter"].pid, signal.SIGTERM), (old["wormhole"].pid, signal.SIGINT)])
        self.assertEqual(components.state, "running")
        self.assertEqual(len(created), 2)
        self.assertEqual(set(components.processes), {"wormhole", "adapter"})
        self.assertTrue(all(process in created and process.poll() is None for process in components.processes.values()))

    def test_stop_cancels_reconnect_before_or_during_teardown_without_restart(self):
        for cancel_during_teardown in (False, True):
            with self.subTest(cancel_during_teardown=cancel_during_teardown):
                queued = []

                class Worker:
                    def __init__(self, target, args=(), **_):
                        self.target, self.args = target, args

                    def start(self):
                        queued.append(self)

                    def run(self):
                        self.target(*self.args)

                components = supervisor.Components(self.env, Path("/data/wormhole"), Path("/tmp/config.toml"))
                old = {"wormhole": Process(), "adapter": Process()}
                components.processes, components.state = dict(old), "running"

                def terminate(pid, _):
                    next(process for process in old.values() if process.pid == pid).code = 0
                    if cancel_during_teardown and pid == old["adapter"].pid:
                        self.assertTrue(components.stop())

                with patch.object(supervisor.threading, "Thread", Worker), patch.object(supervisor.os, "killpg", side_effect=terminate), patch.object(components, "spawn") as spawn, patch.object(supervisor, "emit"):
                    self.assertTrue(components.reconnect())
                    if not cancel_during_teardown:
                        self.assertTrue(components.stop())
                    queued[0].run()
                    self.assertEqual(components.state, "stopping")
                    self.assertEqual(len(queued), 2)
                    queued[1].run()
                spawn.assert_not_called()
                self.assertEqual(components.state, "stopped")
                self.assertEqual(components.processes, {})

    def test_cancelled_old_reconnect_cannot_start_a_new_starting_attempt(self):
        queued, created = [], []

        class Worker:
            def __init__(self, target, args=(), **_):
                self.target, self.args = target, args

            def start(self):
                queued.append(self)

            def run(self):
                self.target(*self.args)

        def spawn(*_, **__):
            process = Process()
            process.stderr = io.BytesIO()
            created.append(process)
            return process

        components = supervisor.Components(self.env, Path("/data/wormhole"), Path("/tmp/config.toml"), spawn)
        old = {"wormhole": Process(), "adapter": Process()}
        components.processes, components.state = dict(old), "running"

        def terminate(pid, _):
            next(process for process in [*old.values(), *created] if process.pid == pid).code = 0

        with patch.object(supervisor.threading, "Thread", Worker), patch.object(supervisor.os, "killpg", side_effect=terminate), patch.object(components, "_wait_transport_ready", return_value=True), patch.object(supervisor, "emit"):
            self.assertTrue(components.reconnect())
            self.assertTrue(components.stop())
            queued[1].run()  # Stop wins before the old reconnect worker starts.
            self.assertTrue(components.start())
            current_ready = components.transport_ready
            queued[0].run()  # A different attempt is also called "starting".
            self.assertEqual(created, [])
            self.assertIs(components.transport_ready, current_ready)
            self.assertEqual(components.state, "starting")
            self.assertEqual(len(queued), 3)
            queued[2].run()
        self.assertEqual(len(created), 2)
        self.assertEqual(components.state, "running")

    def test_reconnect_nonrunning_route_rejects_without_queuing(self):
        for state, code in (("stopped", "bridge_not_running"), ("failed", "bridge_not_running"), ("stopping", "bridge_stopping")):
            components = supervisor.Components(self.env, Path("/data/wormhole"), Path("/tmp/config.toml"))
            components.state = state
            handler_type = supervisor.control_handler(components)
            handler = handler_type.__new__(handler_type)
            handler.headers, handler.path = {"Content-Length": "0"}, "/reconnect"
            replies = []
            handler.reply = lambda status, body: replies.append((status, body))
            with self.subTest(state=state), patch.object(supervisor.threading, "Thread") as worker:
                handler.do_POST()
            worker.assert_not_called()
            self.assertEqual(replies[-1][0], 409)
            self.assertEqual(replies[-1][1]["error"], code)
            self.assertEqual(replies[-1][1]["state"], state)

    def test_cancelled_old_start_cannot_overwrite_children_during_a_new_reconnect(self):
        queued, created = [], []

        class Worker:
            def __init__(self, target, args=(), **_):
                self.target, self.args = target, args

            def start(self):
                queued.append(self)

            def run(self):
                self.target(*self.args)

        def spawn(*_, **__):
            process = Process()
            process.stderr = io.BytesIO()
            created.append(process)
            return process

        components = supervisor.Components(self.env, Path("/data/wormhole"), Path("/tmp/config.toml"), spawn)

        def terminate(pid, _):
            next(process for process in created if process.pid == pid).code = 0

        with patch.object(supervisor.threading, "Thread", Worker), patch.object(supervisor.os, "killpg", side_effect=terminate), patch.object(components, "_wait_transport_ready", return_value=True), patch.object(supervisor, "emit"):
            self.assertTrue(components.start())
            cancelled_start = queued[0]
            self.assertTrue(components.stop())
            queued[1].run()
            self.assertTrue(components.start())
            queued[2].run()
            replacement = dict(components.processes)
            self.assertEqual(components.state, "running")
            self.assertTrue(components.reconnect())
            current_ready = components.transport_ready
            cancelled_start.run()
            self.assertEqual(components.state, "starting")
            self.assertIs(components.transport_ready, current_ready)
            self.assertEqual(components.processes, replacement)
            self.assertEqual(len(created), 2)
            # Only the newly authorized reconnect replaces those children.
            components.worker.run()
        self.assertEqual(components.state, "running")
        self.assertEqual(len(created), 4)
        self.assertTrue(all(process not in replacement.values() for process in components.processes.values()))

    def test_reconnect_teardown_failure_cannot_admit_a_replacement(self):
        queued = []

        class Worker:
            def __init__(self, target, args=(), **_):
                self.target, self.args = target, args

            def start(self):
                queued.append(self)

        components = supervisor.Components(self.env, Path("/data/wormhole"), Path("/tmp/config.toml"))
        old = {"wormhole": Process(), "adapter": Process()}
        components.processes, components.state = dict(old), "running"
        with patch.object(supervisor.threading, "Thread", Worker), patch.object(components, "_terminate_components", side_effect=RuntimeError("synthetic teardown failure")), patch.object(components, "spawn") as spawn, patch.object(supervisor, "emit"):
            self.assertTrue(components.reconnect())
            queued[0].target(*queued[0].args)
            self.assertEqual(components.state, "failed")
            self.assertEqual(components.processes, old)
            with self.assertRaisesRegex(supervisor.LifecycleBusy, "^bridge_cleanup_pending$"):
                components.start()
            self.assertEqual(len(queued), 1)
        spawn.assert_not_called()

    def test_startup_does_not_claim_control_install_shutdown_hook_or_infer_site(self):
        class Device:
            event_callbacks = ["old callback"]

            def send_message_param_sync(self, *_):
                self.fail("must not send startup commands")

        device = Device()
        self.assertIsNone(adapter.passive_startup(device))
        adapter.no_event_actions(device, {"battery_capacity": 1})
        self.assertEqual(device.event_callbacks, [])
        config = supervisor.adapter_config(self.env)
        self.assertIn('ip_address = "127.0.0.1"', config)
        self.assertIn('interop_pem = ""', config)
        self.assertIn('[device]\nverify_injection = false', config)
        self.assertIn('timezone = "America/Chicago"', config)
        self.assertNotIn(self.env["SEESTAR_PASSWORD"], config)

    def test_configuration_errors_never_echo_values(self):
        invalid = "private-invalid-coordinate"
        with self.assertRaisesRegex(supervisor.ConfigurationError, "^invalid_site_coordinate$"):
            supervisor.adapter_config({"SEESTAR_SITE_LAT": invalid})
        with self.assertRaisesRegex(supervisor.ConfigurationError, "^invalid_site_coordinate$"):
            supervisor.adapter_config({"SEESTAR_SITE_LAT": "nan"})
        with self.assertRaisesRegex(supervisor.ConfigurationError, "^invalid_seestar_password$"):
            supervisor.validate_credentials({**self.env, "SEESTAR_PASSWORD": "x"})
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "private"
            supervisor.write_private(target, b"test-only-data")
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)

    def test_implicit_state_reads_are_narrowed_without_rewriting_explicit_queries(self):
        for value in ({"method": "get_device_state"}, {"method": "get_device_state", "params": {}}, {"method": "get_device_state", "params": {"keys": []}}):
            self.assertEqual(adapter.narrow_state_request(value)["params"], {"keys": ["device", "location_lon_lat"]})
        explicit = {"method": "get_device_state", "params": {"keys": ["camera"]}}
        self.assertIs(adapter.narrow_state_request(explicit), explicit)
        other = {"method": "get_view_state"}
        self.assertIs(adapter.narrow_state_request(other), other)

    def test_periodic_heartbeat_never_reads_guider_but_explicit_coordinates_remain(self):
        class Device:
            heartbeat = adapter.safe_heartbeat

            def __init__(self):
                self.sent = []

            def json_message(self, method, **fields):
                self.sent.append({"method": method, **fields})

            def read_coordinates(self, command_id):
                self.json_message("scope_get_equ_coord", id=command_id)

        device = Device()
        device.heartbeat()
        device.read_coordinates(420)
        device.read_coordinates(1001)
        device.heartbeat()
        self.assertEqual(device.sent, [
            {"method": "test_connection", "id": 420},
            {"method": "scope_get_equ_coord", "id": 420},
            {"method": "scope_get_equ_coord", "id": 1001},
            {"method": "test_connection", "id": 420},
        ])

    def test_sync_timeout_health_is_atomic_private_and_contains_no_payloads(self):
        secret = "never-store-this-private-value"
        device = SimpleNamespace(is_connected=True, get_msg_thread=SimpleNamespace(is_alive=lambda: False), heartbeat_msg_thread=SimpleNamespace(is_alive=lambda: True), _consecutive_sync_timeouts=3)
        response = {"result": "Error: Exceeded allotted wait time for result", "private": secret}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "adapter-health.json"
            sync = adapter.observed_sync(lambda *_: response, path)
            self.assertIs(sync(device, {"method": secret, "params": {"password": secret}}), response)
            text = path.read_text()
            saved = json.loads(text)
            self.assertNotIn(secret, text)
            self.assertEqual(saved["lastSyncMethod"], "other")
            self.assertEqual(saved["resultKind"], "timeout")
            self.assertTrue(saved["is_connected"])
            self.assertFalse(saved["get_msg_thread_alive"])
            self.assertTrue(saved["heartbeat_msg_thread_alive"])
            self.assertEqual(saved["_consecutive_sync_timeouts"], 3)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual([item.name for item in path.parent.iterdir()], [path.name])

    def test_only_first_native_success_and_every_native_failure_write_health(self):
        device = SimpleNamespace()
        replies = iter([{"code": 0, "result": "private-token"}, {"code": 0, "result": "private-token"}, {"code": 109, "error": "private-token"}])
        sync = adapter.observed_sync(lambda *_: next(replies))
        with patch.object(adapter, "write_health") as write:
            sync(device, {"method": "test_connection"})
            sync(device, {"method": "pi_get_time"})
            sync(device, {"method": "get_setting"})
        self.assertEqual(write.call_count, 2)
        self.assertEqual(write.call_args_list[0].args[1:3], ("test_connection", "native"))
        self.assertEqual(write.call_args_list[1].args[1:3], ("get_setting", "native"))
        self.assertNotIn("private-token", str(write.call_args_list))
        self.assertEqual(device._seestar_share_last_sync_method, "get_setting")

    def test_receiver_exception_is_redacted_retained_and_reraised(self):
        secret = "never-store-this-private-value"
        device = SimpleNamespace(is_connected=True, get_msg_thread=SimpleNamespace(is_alive=lambda: True))

        def crash(_):
            exec(compile("raise KeyError(private)", "/opt/seestar-alp/device/seestar_device.py", "exec"), {"private": secret})

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "adapter-health.json"
            receive = adapter.observed_receiver(crash, path)
            with self.assertRaises(KeyError) as raised:
                receive(device)
            self.assertIn(secret, str(raised.exception))
            first = json.loads(path.read_text())
            self.assertEqual(first["exception"], {"class": "KeyError", "file": "seestar_device.py", "line": 1})
            sync = adapter.observed_sync(lambda *_: {"result": "Error: Exceeded allotted wait time for result"}, path)
            sync(device, {"method": "get_device_state"})
            text = path.read_text()
            latest = json.loads(text)
            self.assertEqual(latest["exception"], first["exception"])
            self.assertEqual(latest["resultKind"], "timeout")
            self.assertNotIn(secret, text)

    def test_failed_health_write_does_not_change_sync_result(self):
        reply = {"code": 0, "result": "server connected!"}
        device = SimpleNamespace()
        with tempfile.TemporaryDirectory() as directory:
            parent_file = Path(directory) / "not-a-directory"
            parent_file.write_text("existing")
            sync = adapter.observed_sync(lambda *_: reply, parent_file / "health.json")
            self.assertIs(sync(device, {"method": "test_connection"}), reply)
            self.assertEqual(parent_file.read_text(), "existing")

    def test_timeout_receiver_stack_is_bounded_locations_without_locals_or_private_names(self):
        secret = "never-output-private-token"
        frame = SimpleNamespace(
            f_code=SimpleNamespace(co_filename="/private/credentials.py", co_name=secret),
            f_lineno=12, f_locals={"password": secret}, f_back=None,
        )
        known = SimpleNamespace(
            f_code=SimpleNamespace(co_filename="/opt/seestar-alp/device/seestar_device.py", co_name="get_socket_msg"),
            f_lineno=832, f_locals={"password": secret}, f_back=frame,
        )
        device = SimpleNamespace(get_msg_thread=SimpleNamespace(ident=123, is_alive=lambda: True))
        with patch.object(adapter.sys, "_current_frames", return_value={123: known}):
            saved = adapter.health_snapshot(device, "get_device_state", "timeout")
        self.assertEqual(saved["receiverStack"], [
            {"file": "seestar_device.py", "function": "get_socket_msg", "line": 832},
            {"file": "unknown", "function": "other", "line": 12},
        ])
        self.assertNotIn(secret, json.dumps(saved))
        frame.f_back = frame
        with patch.object(adapter.sys, "_current_frames", return_value={123: frame}):
            self.assertEqual(len(adapter.receiver_stack(device)), 12)
        self.assertNotIn("receiverStack", adapter.health_snapshot(device, "test_connection", "native"))

    def test_health_exposes_only_loaded_auth_configuration_booleans(self):
        private_key_path = "/private/do-not-output-client-key.pem"
        with patch.dict(adapter.HEALTH_CONFIG, {"interopConfigured": None, "verifyInjection": None}):
            adapter.configure_health(SimpleNamespace(seestar_interop_pem=private_key_path, verify_injection=False))
            snapshot = adapter.health_snapshot(SimpleNamespace())
            self.assertIs(snapshot["interopConfigured"], True)
            self.assertIs(snapshot["verifyInjection"], False)
            self.assertNotIn(private_key_path, json.dumps(snapshot))
            adapter.configure_health(SimpleNamespace(seestar_interop_pem="", verify_injection=True))
            self.assertIs(adapter.health_snapshot(SimpleNamespace())["interopConfigured"], False)
            self.assertIs(adapter.health_snapshot(SimpleNamespace())["verifyInjection"], True)

    def test_non_string_method_does_not_break_health_instrumentation(self):
        reply = {"code": 0, "result": 0}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "health.json"
            sync = adapter.observed_sync(lambda *_: reply, path)
            self.assertIs(sync(SimpleNamespace(), {"method": ["untrusted"]}), reply)
            self.assertEqual(json.loads(path.read_text())["lastSyncMethod"], "other")

    def recovery_journal(self, directory, states=(), commands=()):
        path = Path(directory) / "gateway.sqlite"
        with sqlite3.connect(path) as db:
            db.execute("CREATE TABLE runs(id TEXT PRIMARY KEY,state TEXT NOT NULL,record TEXT NOT NULL,created_at REAL NOT NULL)")
            db.execute("CREATE TABLE commands(response TEXT NOT NULL,created_at REAL NOT NULL)")
            for index, state in enumerate(states):
                db.execute("INSERT INTO runs VALUES(?,?,?,?)", (str(index), state, json.dumps({"state": state}), 0))
            for response, created_at in commands:
                db.execute("INSERT INTO commands VALUES(?,?)", (json.dumps(response), created_at))
        return path

    def recovery_sync(self, recovery, replies=None, device=None):
        device = device or RecoveryDevice()
        replies = iter(replies) if replies is not None else None
        calls = []

        def rpc(current, request):
            calls.append(request)
            return next(replies) if replies is not None else {"method": request["method"], "result": adapter.SYNC_TIMEOUT}

        return device, adapter.observed_sync(rpc, recovery=recovery), calls

    def test_idle_recovery_requires_three_exact_passive_timeouts_and_never_replays(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(adapter, "write_health"):
            journal = self.recovery_journal(directory, states=("completed", "stopped"))
            recovery = adapter.IdleControlRecovery(journal)
            device, sync, calls = self.recovery_sync(recovery)
            old = device.s
            for _ in range(2):
                self.assertEqual(sync(device, {"method": "test_connection"})["result"], adapter.SYNC_TIMEOUT)
            self.assertEqual(device.events, [])
            result = sync(device, {"method": "get_device_state"})
            self.assertEqual(result["result"], adapter.SYNC_TIMEOUT)
            self.assertEqual(calls[-1]["params"], {"keys": ["device", "location_lon_lat"]})
            self.assertEqual(device.events, [("drop", old), ("reconnect", False)])
            self.assertEqual(len(calls), 3)
            self.assertEqual(recovery.attempts, 1)
            self.assertEqual(device._consecutive_sync_timeouts, 999)
            self.assertIsNot(device.s, old)

    def test_matched_native_errors_reset_the_independent_timeout_streak(self):
        timeout = {"method": "test_connection", "result": adapter.SYNC_TIMEOUT}
        error = {"method": "test_connection", "code": 109, "error": "not logged"}
        with tempfile.TemporaryDirectory() as directory, patch.object(adapter, "write_health"):
            recovery = adapter.IdleControlRecovery(self.recovery_journal(directory))
            device, sync, calls = self.recovery_sync(recovery, [timeout, timeout, error, timeout, timeout, timeout])
            for _ in range(3):
                sync(device, {"method": "test_connection"})
            self.assertEqual(device._seestar_share_read_timeouts, 0)
            for _ in range(2):
                sync(device, {"method": "test_connection"})
            self.assertEqual(device.events, [])
            sync(device, {"method": "test_connection"})
            self.assertEqual(recovery.attempts, 1)
            self.assertEqual(len(calls), 6)

    def test_recovery_refuses_active_unknown_or_stopped_watcher(self):
        for state, watching in (("working", True), ("unknown", True), ("unexpected", True), (None, False)):
            with self.subTest(state=state, watching=watching), tempfile.TemporaryDirectory() as directory, patch.object(adapter, "write_health"):
                recovery = adapter.IdleControlRecovery(self.recovery_journal(directory, states=() if state is None else (state,)))
                device, sync, _ = self.recovery_sync(recovery)
                device.is_watch_events = watching
                for _ in range(4):
                    sync(device, {"method": "test_connection"})
                self.assertEqual(device.events, [])
                self.assertEqual(recovery.attempts, 0)

    def test_recovery_cooldown_and_process_budget_cover_replacement_sockets(self):
        clock = [100.0]
        with tempfile.TemporaryDirectory() as directory, patch.object(adapter, "write_health"):
            recovery = adapter.IdleControlRecovery(self.recovery_journal(directory), clock=lambda: clock[0])
            device, sync, _ = self.recovery_sync(recovery)
            for _ in range(3):
                sync(device, {"method": "test_connection"})
            clock[0] = 159.9
            for _ in range(3):
                sync(device, {"method": "test_connection"})
            self.assertEqual(recovery.attempts, 1)
            clock[0] = 160
            sync(device, {"method": "test_connection"})
            self.assertEqual(recovery.attempts, 2)
            clock[0] = 220
            for _ in range(3):
                sync(device, {"method": "test_connection"})
            self.assertEqual(recovery.attempts, 3)
            clock[0] = 1000
            other, sync_other, _ = self.recovery_sync(recovery)
            for _ in range(4):
                sync_other(other, {"method": "test_connection"})
            self.assertEqual(other.events, [])
            self.assertEqual(recovery.attempts, 3)

    def test_missing_invalid_or_busy_journal_fails_closed_without_creation(self):
        for kind in ("missing", "invalid", "busy", "malformed_record"):
            with self.subTest(kind=kind), tempfile.TemporaryDirectory() as directory, patch.object(adapter, "write_health"):
                path = Path(directory) / "gateway.sqlite"
                held = None
                if kind == "invalid":
                    path.write_text("not sqlite")
                elif kind in {"busy", "malformed_record"}:
                    self.recovery_journal(directory)
                    held = sqlite3.connect(path)
                    if kind == "busy":
                        held.execute("BEGIN IMMEDIATE")
                    else:
                        held.execute("INSERT INTO runs VALUES('bad','stopped','{}',0)")
                        held.commit()
                recovery = adapter.IdleControlRecovery(path)
                device, sync, _ = self.recovery_sync(recovery)
                for _ in range(3):
                    sync(device, {"method": "test_connection"})
                self.assertEqual(device.events, [])
                self.assertEqual(recovery.attempts, 0)
                if kind == "missing":
                    self.assertFalse(path.exists())
                if held:
                    held.close()

    def test_recent_unresolved_intent_blocks_but_old_receipts_do_not(self):
        unknown = {"status": "unknown", "execution": "submission_unconfirmed"}
        accepted = {"status": "accepted", "execution": "acknowledged"}
        releasing = {"status": "releasing", "execution": "acknowledged"}
        cases = [
            ((), [(unknown, 820)], False),  # Exactly 180 seconds remains guarded.
            ((), [(unknown, 819)], True),
            (("unknown",), [(unknown, 0)], False),
            (("working",), [(accepted, 0)], False),
            (("completed",), [(accepted, 0), (releasing, 0)], True),
            ((), [({"status": None}, 0)], False),
        ]
        for states, commands, allowed in cases:
            with self.subTest(states=states, commands=commands), tempfile.TemporaryDirectory() as directory, patch.object(adapter, "write_health"):
                recovery = adapter.IdleControlRecovery(self.recovery_journal(directory, states, commands), wall_clock=lambda: 1000)
                device, sync, _ = self.recovery_sync(recovery)
                for _ in range(3):
                    sync(device, {"method": "test_connection"})
                self.assertEqual(recovery.attempts, int(allowed))

    def test_journal_reservation_serializes_admission_only_until_socket_is_dropped(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(adapter, "write_health"):
            path = self.recovery_journal(directory)
            recovery = adapter.IdleControlRecovery(path)
            device, sync, _ = self.recovery_sync(recovery)
            order = []

            def during_drop(_):
                with sqlite3.connect(path, timeout=0) as contender:
                    with self.assertRaises(sqlite3.OperationalError):
                        contender.execute("BEGIN IMMEDIATE")
                order.append("admission_reserved")

            def during_reconnect():
                with sqlite3.connect(path, timeout=0) as contender:
                    contender.execute("BEGIN IMMEDIATE")
                    contender.execute("INSERT INTO commands VALUES(?,?)", (json.dumps({"status": "unknown"}), 1000))
                order.append("reservation_released")

            device.on_drop, device.on_reconnect = during_drop, during_reconnect
            for _ in range(3):
                sync(device, {"method": "test_connection"})
            self.assertEqual(order, ["admission_reserved", "reservation_released"])
            self.assertEqual([event[0] for event in device.events], ["drop", "reconnect"])

    def test_changed_socket_or_explicit_release_during_rpc_prevents_recovery(self):
        for change in ("socket", "release"):
            with self.subTest(change=change), tempfile.TemporaryDirectory() as directory, patch.object(adapter, "write_health"):
                recovery = adapter.IdleControlRecovery(self.recovery_journal(directory))
                device = RecoveryDevice()
                count = [0]

                def rpc(current, request):
                    count[0] += 1
                    if count[0] == 3:
                        if change == "socket":
                            with current._socket_write_lock:
                                current.s = object()
                        else:
                            current.is_watch_events = False
                    return {"method": request["method"], "result": adapter.SYNC_TIMEOUT}

                sync = adapter.observed_sync(rpc, recovery=recovery)
                for _ in range(3):
                    sync(device, {"method": "test_connection"})
                self.assertEqual(device.events, [])
                self.assertEqual(recovery.attempts, 0)

    def test_socket_replacement_or_release_at_drop_never_reopens_or_closes_replacement(self):
        for change in ("socket", "release"):
            with self.subTest(change=change), tempfile.TemporaryDirectory() as directory, patch.object(adapter, "write_health"):
                recovery = adapter.IdleControlRecovery(self.recovery_journal(directory))
                device, sync, _ = self.recovery_sync(recovery)
                old, replacement = device.s, object()

                def before_drop(_):
                    if change == "socket":
                        with device._socket_write_lock:
                            device.s = replacement
                    else:
                        device.is_watch_events = False

                device.on_drop = before_drop
                for _ in range(3):
                    sync(device, {"method": "test_connection"})
                self.assertEqual(device.events, [("drop", old)])
                if change == "socket":
                    self.assertIs(device.s, replacement)
                    self.assertTrue(device.is_connected)

    def test_mutating_broad_or_non_timeout_replies_do_not_trigger_idle_recovery(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(adapter, "write_health"):
            recovery = adapter.IdleControlRecovery(self.recovery_journal(directory))
            device, sync, _ = self.recovery_sync(recovery)
            for request in ({"method": "set_view_plan"}, {"method": "scope_get_equ_coord"}, {"method": "get_setting"}, {"method": "iscope_get_app_state"}, {"method": "get_device_state", "params": {"keys": ["mount"]}}, {"method": "is_func_work", "params": {"keys": ["other"]}}):
                for _ in range(3):
                    sync(device, request)
            other, sync_other, _ = self.recovery_sync(recovery, [{"result": "timeout"}] * 3)
            for _ in range(3):
                sync_other(other, {"method": "test_connection"})
            self.assertEqual(device.events, [])
            self.assertEqual(other.events, [])
            self.assertEqual(recovery.attempts, 0)

    def test_binary_imager_start_connect_reconnect_and_stacked_send_never_open_4800(self):
        opened = []

        class SocketBase:
            def __init__(self, port):
                self.port = port

            def start(self):
                return self.connect()

            def connect(self):
                opened.append(self.port)
                return True

            def reconnect(self):
                return self.connect()

            def send_message(self, data):
                return self.connect()

        class BinaryImager(SocketBase):
            pass

        class Controller(SocketBase):
            pass

        adapter.disable_binary_imager(BinaryImager)
        binary = BinaryImager(4800)
        self.assertIsNone(binary.start())
        self.assertFalse(binary.connect())
        self.assertFalse(binary.reconnect())
        self.assertFalse(binary.send_message('{"id":23,"method":"get_stacked_img"}\r\n'))
        self.assertEqual(opened, [])
        self.assertTrue(Controller(4700).start())
        self.assertEqual(opened, [4700])

    def epoch_device(self):
        class Signal:
            def __init__(self):
                self.observers = []

            def connect(self, callback, weak):
                self.observers.append(callback)

            def send(self, event):
                for callback in self.observers:
                    callback(event)

        class Device:
            def __init__(self):
                self._socket_write_lock = threading.Lock()
                self.event_state_lock = threading.Lock()
                self.s = object()
                self.is_connected = True
                self.event_state = {}
                self.eventbus = Signal()
                self.incoming = []

            def get_socket_msg(self):
                data = self.incoming.pop(0)
                return data(self) if callable(data) else data

            def get_event_state(self, params):
                return {"original": True, "params": params}

            def json_result(self, method, code, result):
                return {"method": method, "code": code, "result": result}

        Device.__init__ = adapter.observed_device_init(Device.__init__)
        Device.get_socket_msg = adapter.observed_socket_read(Device.get_socket_msg)
        Device.get_event_state = adapter.observed_event_state(Device.get_event_state)
        return Device()

    def receive_viewplan(self, device, event):
        device.incoming.append('{"Event":"ViewPlan"}\r\n')
        device.get_socket_msg()
        device.eventbus.send(event)
        with device.event_state_lock:
            device.event_state["ViewPlan"] = event

    def receive_cached_event(self, device, event):
        device.incoming.append(json.dumps(event) + "\r\n")
        device.get_socket_msg()
        device.eventbus.send(event)
        with device.event_state_lock:
            device.event_state[event["Event"]] = event
        return device.get_event_state({"event_name": event["Event"]})["result"]

    def test_target_and_view_interval_floors_survive_same_identity_working_refreshes(self):
        device = self.epoch_device()
        device.incoming.append('{}\r\n'); device.get_socket_msg()
        target = {"Event": "Target", "target_id": 17, "camera_mode": "tele", "state": "working"}
        view = {"Event": "View", "target_name": "SS-owned", "state": "working", "stage": "AutoFocus"}
        initial_target = self.receive_cached_event(device, target)
        initial_view = self.receive_cached_event(device, view)
        refreshed_target = self.receive_cached_event(device, {**target, "progress": 2})
        refreshed_view = self.receive_cached_event(device, {**view, "stage": "Stack"})
        for initial, refreshed, field in (
                (initial_target, refreshed_target, "_gatewayTargetIntervalSequence"),
                (initial_view, refreshed_view, "_gatewayViewIntervalSequence")):
            self.assertEqual(initial[field], initial["_gatewayEventSequence"])
            self.assertEqual(refreshed[field], initial[field])
            self.assertGreater(refreshed["_gatewayEventSequence"], initial[field])
        self.assertEqual(refreshed_target["_gatewayViewIntervalSequence"], initial_view["_gatewayViewIntervalSequence"])
        self.assertEqual(refreshed_view["_gatewayTargetIntervalSequence"], initial_target["_gatewayTargetIntervalSequence"])
        stack = self.receive_cached_event(device, {"Event": "Stack", "state": "working", "stacked_frame": 1})
        self.assertEqual(stack["_gatewayTargetIntervalSequence"], initial_target["_gatewayTargetIntervalSequence"])
        self.assertEqual(stack["_gatewayViewIntervalSequence"], initial_view["_gatewayViewIntervalSequence"])
        self.assertIsNone(stack["_gatewayPlanIntervalSequence"])

    def test_unobserved_target_view_and_working_roundtrips_raise_interval_floors(self):
        cases = (({"Event": "ViewPlan", "plan": {"plan_name": "SS-owned"}, "state": "working"},
                  "_gatewayPlanIntervalSequence", ({"plan": {"plan_name": "SS-foreign"}}, {"state": "cancel"})),
                 ({"Event": "Target", "target_id": 17, "camera_mode": "tele", "state": "working"},
                  "_gatewayTargetIntervalSequence", ({"target_id": 18}, {"camera_mode": "wide"}, {"state": "cancel"})),
                 ({"Event": "View", "target_name": "SS-owned", "state": "working"},
                  "_gatewayViewIntervalSequence", ({"target_name": "SS-foreign"}, {"state": "cancel"})))
        for original, field, changes in cases:
            for change in changes:
                with self.subTest(event=original["Event"], change=change):
                    device = self.epoch_device()
                    device.incoming.append('{}\r\n'); device.get_socket_msg()
                    first = self.receive_cached_event(device, original)
                    # No HTTP polling occurs between these two raw receipts.
                    for event in ({**original, **change}, dict(original)):
                        device.incoming.append(json.dumps(event) + "\r\n"); device.get_socket_msg()
                        device.eventbus.send(event)
                        with device.event_state_lock:
                            device.event_state[event["Event"]] = event
                    returned = device.get_event_state({"event_name": original["Event"]})["result"]
                    self.assertGreater(returned[field], first[field])
                    self.assertEqual(returned[field], returned["_gatewayEventSequence"])

    def test_interval_floors_are_bound_to_exact_cached_receipt_and_identity(self):
        device = self.epoch_device()
        device.incoming.append('{}\r\n'); device.get_socket_msg()
        original = {"Event": "Target", "target_id": 17, "camera_mode": "tele", "state": "working"}
        self.receive_cached_event(device, original)
        newer = {**original, "target_id": 18}
        device.incoming.append(json.dumps(newer) + "\r\n"); device.get_socket_msg()
        device.eventbus.send(newer)
        before_write = device.get_event_state({"event_name": "Target"})["result"]
        self.assertIsNone(before_write["_gatewayTargetIntervalSequence"])
        with device.event_state_lock:
            device.event_state["Target"] = newer
        published = device.get_event_state({"event_name": "Target"})["result"]
        self.assertEqual(published["_gatewayTargetIntervalSequence"], published["_gatewayEventSequence"])
        # A delayed publication of an older object cannot inherit a newer floor.
        with device.event_state_lock:
            device.event_state["Target"] = original
        self.assertIsNone(device.get_event_state({"event_name": "Target"})["result"]["_gatewayTargetIntervalSequence"])
        with device.event_state_lock:
            device.event_state["Target"] = newer
        newer["target_id"] = 17
        self.assertIsNone(device.get_event_state({"event_name": "Target"})["result"]["_gatewayTargetIntervalSequence"])

    def test_interval_floors_fail_closed_for_reconnect_untrusted_and_invalid_receipts(self):
        for original, field in (({"Event": "ViewPlan", "plan": {"plan_name": "SS-owned"}, "state": "working"},
                                 "_gatewayPlanIntervalSequence"),
                                ({"Event": "Target", "target_id": 17, "camera_mode": "tele", "state": "working"},
                                 "_gatewayTargetIntervalSequence"),
                                ({"Event": "View", "target_name": "SS-owned", "state": "working"},
                                 "_gatewayViewIntervalSequence")):
            with self.subTest(event=original["Event"]):
                device = self.epoch_device()
                device.incoming.append('{}\r\n'); device.get_socket_msg()
                first = self.receive_cached_event(device, original)
                old_epoch = first["_gatewayEventConnectionId"]
                with device._socket_write_lock:
                    device.s = object()
                self.assertIsNone(device.get_event_state({"event_name": original["Event"]})["result"][field])
                # The first boundary batch on a replacement socket is untrusted.
                untrusted = self.receive_cached_event(device, dict(original))
                self.assertIsNone(untrusted[field])
                fresh = self.receive_cached_event(device, dict(original))
                self.assertEqual(fresh[field], fresh["_gatewayEventSequence"])
                self.assertNotEqual(fresh["_gatewayEventConnectionId"], old_epoch)
                # A callback left over from an old read cannot revive a floor.
                context = adapter.receipt_context(device)
                context.event_epoch = old_epoch
                late = dict(original)
                device.eventbus.send(late)
                with device.event_state_lock:
                    device.event_state[late["Event"]] = late
                self.assertIsNone(device.get_event_state({"event_name": late["Event"]})["result"][field])
                context.event_epoch = fresh["_gatewayEventConnectionId"]
                restored = self.receive_cached_event(device, dict(original))
                self.assertGreater(restored[field], fresh[field])
                malformed = self.receive_cached_event(device, {**original, "state": []})
                self.assertIsNone(malformed[field])
                restored_again = self.receive_cached_event(device, dict(original))
                self.assertGreater(restored_again[field], restored[field])

    def test_all_tracked_selectors_share_one_current_interval_context(self):
        device = self.epoch_device()
        device.incoming.append('{}\r\n'); device.get_socket_msg()
        events = ({"Event": "ViewPlan", "plan": {"plan_name": "SS-owned"}, "state": "working"},
                  {"Event": "Target", "target_id": 17, "camera_mode": "tele", "state": "working"},
                  {"Event": "View", "target_name": "SS-owned", "state": "working", "stage": "Stack"},
                  {"Event": "Stack", "state": "frame_complete", "stacked_frame": 1})
        for event in events:
            self.receive_cached_event(device, event)
        fields = tuple(adapter.INTERVAL_FIELDS.values())
        def contexts():
            snapshots = [device.get_event_state({"event_name": name})["result"] for name in adapter.TRACKED_EVENTS]
            return [tuple(snapshot[field] for field in fields) for snapshot in snapshots]
        self.assertEqual(contexts(), [(1, 2, 3)] * 4)
        for event in events[:3]:
            self.receive_cached_event(device, {**event, "stage": "AutoFocus"})
        self.assertEqual(contexts(), [(1, 2, 3)] * 4)
        # A gateway that missed both plan transitions still sees the new floor
        # in every selector, even in an unchanged cached Stack response.
        for name in ("SS-foreign", "SS-owned"):
            self.receive_cached_event(device, {**events[0], "plan": {"plan_name": name}})
        context = contexts()
        self.assertEqual(context, [(9, 2, 3)] * 4)
        with device._socket_write_lock:
            device.s = object()
        self.assertEqual(contexts(), [(None, None, None)] * 4)

    def test_reconnect_during_interval_snapshot_clears_the_whole_context(self):
        device = self.epoch_device()
        device.incoming.append('{}\r\n'); device.get_socket_msg()
        event = {"Event": "View", "target_name": "SS-owned", "state": "working"}
        self.receive_cached_event(device, event)
        original_snapshot = adapter.connection_snapshot
        calls = []
        def changing_snapshot(current):
            calls.append(True)
            if len(calls) == 2:
                with current._socket_write_lock:
                    current.s = object()
            return original_snapshot(current)
        with patch.object(adapter, "connection_snapshot", changing_snapshot):
            result = device.get_event_state({"event_name": "View"})["result"]
        self.assertEqual(len(calls), 2)
        self.assertNotEqual(result["_gatewayConnectionId"], result["_gatewayEventConnectionId"])
        self.assertTrue(all(result[field] is None for field in adapter.INTERVAL_FIELDS.values()))

    def test_viewplan_receipt_binds_actual_event_and_socket_without_retagging_cache(self):
        device = self.epoch_device()
        initial = device.get_event_state({"event_name": "ViewPlan"})["result"]
        self.assertEqual(str(UUID(initial["_gatewayConnectionId"])), initial["_gatewayConnectionId"])
        self.assertIsNone(initial["_gatewayEventConnectionId"])
        device.incoming.append('{"method":"test_connection"}\r\n')
        device.get_socket_msg()
        self.receive_viewplan(device, {"Event": "ViewPlan", "state": "working", "plan": {"plan_name": "SS-owned"}})
        current = device.get_event_state({"event_name": "ViewPlan"})["result"]
        self.assertEqual(current["_gatewayConnectionId"], current["_gatewayEventConnectionId"])
        with device._socket_write_lock:
            device.s = object()
        reconnected = device.get_event_state({"event_name": "ViewPlan"})["result"]
        self.assertNotEqual(reconnected["_gatewayConnectionId"], current["_gatewayConnectionId"])
        self.assertEqual(reconnected["_gatewayEventConnectionId"], current["_gatewayEventConnectionId"])
        self.assertNotEqual(reconnected["_gatewayConnectionId"], reconnected["_gatewayEventConnectionId"])
        self.assertEqual(device.get_event_state({"event_name": "Camera"}), {"original": True, "params": {"event_name": "Camera"}})

    def test_owned_event_receipts_have_ordered_sequences_and_never_retag_an_old_connection(self):
        device = self.epoch_device()
        device.incoming.append('{}\r\n')
        device.get_socket_msg()
        observed = {}
        for name in ("ViewPlan", "Target", "Stack", "View"):
            event = {"Event": name, "state": "working"}
            device.incoming.append(json.dumps(event) + "\r\n")
            device.get_socket_msg()
            device.eventbus.send(event)
            with device.event_state_lock:
                device.event_state[name] = event
            result = device.get_event_state({"event_name": name})["result"]
            self.assertEqual(result["_gatewayEventConnectionId"], result["_gatewayConnectionId"])
            observed[name] = result
        self.assertLess(observed["ViewPlan"]["_gatewayEventSequence"], observed["Target"]["_gatewayEventSequence"])
        self.assertLess(observed["Target"]["_gatewayEventSequence"], observed["Stack"]["_gatewayEventSequence"])
        with device._socket_write_lock:
            device.s = object()
        for name, old in observed.items():
            result = device.get_event_state({"event_name": name})["result"]
            self.assertNotEqual(result["_gatewayEventConnectionId"], result["_gatewayConnectionId"])
            self.assertEqual(result["_gatewayEventSequence"], old["_gatewayEventSequence"])

        # A same-connection newer receipt cannot bless the older cached object.
        device.incoming.append('{}\r\n')
        device.get_socket_msg()
        device.incoming.append('{}\r\n')
        device.get_socket_msg()
        newer = {"Event": "Stack", "stacked_frame": 2}
        device.eventbus.send(newer)
        before_write = device.get_event_state({"event_name": "Stack"})["result"]
        self.assertIsNone(before_write["_gatewayEventConnectionId"])
        self.assertIsNone(before_write["_gatewayEventSequence"])
        with device.event_state_lock:
            device.event_state["Stack"] = newer
        after_write = device.get_event_state({"event_name": "Stack"})["result"]
        self.assertEqual(after_write["_gatewayEventConnectionId"], after_write["_gatewayConnectionId"])
        self.assertGreater(after_write["_gatewayEventSequence"], observed["View"]["_gatewayEventSequence"])

    def test_viewplan_callback_before_cache_write_does_not_mark_older_cached_event_fresh(self):
        device = self.epoch_device()
        device.incoming.append('{}\r\n')
        device.get_socket_msg()
        self.receive_viewplan(device, {"Event": "ViewPlan", "state": "working"})
        newer = {"Event": "ViewPlan", "state": "complete"}
        device.incoming.append('{}\r\n')
        device.get_socket_msg()
        device.eventbus.send(newer)
        before_cache_write = device.get_event_state({"event_name": "ViewPlan"})["result"]
        self.assertEqual(before_cache_write["state"], "working")
        self.assertIsNone(before_cache_write["_gatewayEventConnectionId"])
        with device.event_state_lock:
            device.event_state["ViewPlan"] = newer
        after_cache_write = device.get_event_state({"event_name": "ViewPlan"})["result"]
        self.assertEqual(after_cache_write["state"], "complete")
        self.assertEqual(after_cache_write["_gatewayConnectionId"], after_cache_write["_gatewayEventConnectionId"])

    def test_reconnect_during_read_and_cross_socket_partial_line_are_untrusted(self):
        device = self.epoch_device()
        device.incoming.append('{}\r\n')
        device.get_socket_msg()

        def changed_socket(current):
            with current._socket_write_lock:
                current.s = object()
            return '{"Event":"ViewPlan"}\r\n'

        device.incoming.append(changed_socket)
        device.get_socket_msg()
        event = {"Event": "ViewPlan", "state": "working"}
        device.eventbus.send(event)
        device.event_state["ViewPlan"] = event
        self.assertIsNone(device.get_event_state({"event_name": "ViewPlan"})["result"]["_gatewayEventConnectionId"])
        device.incoming.append('{"Event":')
        device.get_socket_msg()
        with device._socket_write_lock:
            device.s = object()
        device.incoming.append('"ViewPlan"}\r\n')
        device.get_socket_msg()
        mixed = {"Event": "ViewPlan", "state": "complete"}
        device.eventbus.send(mixed)
        device.event_state["ViewPlan"] = mixed
        self.assertIsNone(device.get_event_state({"event_name": "ViewPlan"})["result"]["_gatewayEventConnectionId"])
        self.receive_viewplan(device, {"Event": "ViewPlan", "state": "working"})
        fresh = device.get_event_state({"event_name": "ViewPlan"})["result"]
        self.assertEqual(fresh["_gatewayConnectionId"], fresh["_gatewayEventConnectionId"])

    def test_event_from_completed_old_socket_read_is_not_relabelled_after_reconnect(self):
        device = self.epoch_device()
        device.incoming.extend(['{}\r\n', '{"Event":"ViewPlan"}\r\n'])
        device.get_socket_msg()
        device.get_socket_msg()
        old_epoch = device.get_event_state({"event_name": "ViewPlan"})["result"]["_gatewayConnectionId"]
        with device._socket_write_lock:
            device.s = object()
        event = {"Event": "ViewPlan", "state": "complete"}
        device.eventbus.send(event)
        device.event_state["ViewPlan"] = event
        observed = device.get_event_state({"event_name": "ViewPlan"})["result"]
        self.assertEqual(observed["_gatewayEventConnectionId"], old_epoch)
        self.assertNotEqual(observed["_gatewayConnectionId"], old_epoch)


if __name__ == "__main__":
    unittest.main()
