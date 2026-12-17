from copy import deepcopy
from datetime import datetime, timedelta, timezone
from io import BytesIO
import hashlib
import json
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

from gateway import BridgeLifecycle, DevicePlanReader, Gateway, GatewayError, Journal, LiveController, TelescopeImages, utc_now


class WireGuardGatewayTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.journal = Journal(self.temp.name + "/gateway.sqlite")
        self.reader = DevicePlanReader("http://127.0.0.1:5555")
        self.images = TelescopeImages(self.journal.filename)
        self.epoch = str(uuid4())
        self.serial = "synthetic-owned-device-1234"
        self.digest = hashlib.sha256(self.serial.encode()).hexdigest()
        self.bridge = SimpleNamespace(request=lambda action="status": {"state": "running", "transport": "starfront-wireguard"})
        self.safety = SimpleNamespace(status=lambda: {"state": "open"})
        self.controller = LiveController(self.reader, self.journal, self.safety, self.images,
                                         bridge=self.bridge, live_enabled=True, transport_mode="starfront-wireguard",
                                         expected_serial_sha256=self.digest)
        self.controller._log_connection_failure = lambda *_: None
        self.app = Gateway("test-only-token-" + "x" * 40, self.reader, self.journal, controller=self.controller)
        self.calls = []
        self.reader.connected = lambda: True
        self.reader.connection_id = lambda: self.epoch
        self.native = {"code": 0, "result": {"device": {"sn": self.serial, "product_model": "Seestar S30 Pro", "firmware_ver_int": 2975},
                                               "location_lon_lat": [-99.3817, 31.5475]}}
        self.reader.device_state = lambda: self.calls.append("identity") or deepcopy(self.native)
        self.reader.check_clock = lambda: self.calls.append("clock")
        self.reader.schedule = lambda *_: {"state": "stopped"}
        self.reader.prepare = lambda run: {**run, "planConnectionId": self.epoch}
        self.reader.start = lambda run: self.calls.append("start")
        self.reader.probe_active_connection = lambda *_: self.calls.append("heartbeat")

    def command(self, kind="start"):
        return {"type": kind, "requestId": str(uuid4()), "runId": str(uuid4()), "leaseGeneration": 1,
                "expiresAt": (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat(),
                **({"durationSeconds": 240, "target": {"id": "m45", "raHours": 3.79, "decDegrees": 24.117}} if kind == "start" else {})}

    def test_missing_network_is_healthy_fixed_status_without_any_telescope_call_and_keeps_roof_feed(self):
        actions = []
        def bridge(action="status"):
            actions.append(action)
            return {"state": "unconfigured", "reason": "starfront_network_required", "transport": "starfront-wireguard", "ready": False}
        self.bridge.request = bridge
        def forbidden(*_args, **_kwargs): self.fail("Unconfigured transport must not contact a telescope or cloud")
        self.reader.connected = self.reader.device_state = self.reader.schedule = self.reader.start = forbidden
        status = self.controller._read_status()
        self.assertEqual((status["connected"], status["ready"], status["liveControlEnabled"]), (False, False, False))
        self.assertEqual(status["reason"], "starfront_network_required")
        self.assertEqual(status["detail"], "Starfront network configuration is required.")
        for roof_state in ("open", "closed", "unknown"):
            snapshot = {"state": roof_state, "observedAt": utc_now(), "reason": "safe" if roof_state == "open" else "roof_unsafe"}
            self.safety.status = lambda: dict(snapshot)
            refreshed = self.controller._read_status()
            self.assertEqual(refreshed["roof"], snapshot)
            self.assertFalse(refreshed["ready"])
        self.assertEqual(self.app.handle("GET", "/healthz", None), (200, {"ok": True}))
        self.assertFalse(self.app.handle("GET", "/health", "Bearer " + self.app.token)[1]["liveControlEnabled"])
        self.controller.tick(); self.controller._backfill_image()
        for kind in ("start", "stop", "release"):
            payload = self.command(kind)
            code, result = self.controller.command(payload)
            self.assertEqual(code, 503)
            self.assertEqual(result["error"]["code"], "starfront_network_required")
        for kind in ("connect", "disconnect"):
            with self.assertRaises(GatewayError) as raised:
                self.app.handle("POST", "/session", "Bearer " + self.app.token, json.dumps({"type": kind}).encode())
            self.assertEqual(raised.exception.code, "starfront_network_required")
        self.assertTrue(all(action == "status" for action in actions))
        self.assertEqual(self.calls, [])

    def test_missing_supervisor_or_not_running_wireguard_never_falls_back_to_an_adapter(self):
        self.reader.connected = lambda: self.fail("No adapter read before WireGuard readiness")
        self.controller.bridge = None
        self.assertEqual(self.controller._read_status()["reason"], "starfront_network_required")
        self.controller.bridge = self.bridge
        for state in ("starting", "stopped", "failed", "unknown"):
            self.bridge.request = lambda action="status": {"state": state}
            with self.subTest(state=state), self.assertRaises(GatewayError): self.controller._device()
            self.controller.tick()
        for bridge_status in ({"state": "running"}, {"state": "running", "transport": "cloud"}):
            self.bridge.request = lambda action="status": dict(bridge_status)
            with self.subTest(bridge=bridge_status), self.assertRaises(GatewayError): self.controller._device()
            self.controller.tick()

    def test_configured_wireguard_can_reconnect_after_release_without_native_reads(self):
        state, actions = {"value": "running"}, []
        def bridge(action="status"):
            actions.append(action)
            if action == "stop": state["value"] = "stopped"
            elif action == "start": state["value"] = "starting"
            return {"state": state["value"], "transport": "starfront-wireguard"}
        self.bridge.request = bridge
        self.reader.connected = lambda: self.fail("Lifecycle reconnect must not perform native reads")
        for kind, expected_state in (("disconnect", "stopped"), ("connect", "starting")):
            code, result = self.app.handle("POST", "/session", "Bearer " + self.app.token,
                                           json.dumps({"type": kind}).encode())
            self.assertIn(code, {200, 202})
            self.assertEqual(result["bridge"]["state"], expected_state)
        self.assertEqual(actions, ["status", "stop", "status", "start"])
        self.assertEqual(self.calls, [])
        for invalid in ({"state": "unknown", "transport": "starfront-wireguard"},
                        {"state": "stopped", "transport": "cloud"}, {"state": "stopped"}):
            actions.clear()
            self.bridge.request = lambda action="status": actions.append(action) or dict(invalid)
            with self.subTest(status=invalid), self.assertRaises(GatewayError):
                self.app.handle("POST", "/session", "Bearer " + self.app.token, b'{"type":"connect"}')
            self.assertEqual(actions, ["status"])

    def test_missing_malformed_expected_hash_blocks_before_native_reads(self):
        self.reader.connected = lambda: self.fail("Expected identity must be configured before native reads")
        for digest in (None, "", "bad", "A" * 64, "0" * 63):
            controller = LiveController(self.reader, self.journal, self.safety, self.images, self.bridge,
                                        transport_mode="starfront-wireguard", expected_serial_sha256=digest)
            with self.subTest(digest=digest), self.assertRaises(GatewayError) as raised: controller._device()
            self.assertEqual(raised.exception.code, "telescope_identity_unconfirmed")
        self.assertEqual(self.calls, [])

    def test_neighbor_at_same_site_and_model_cannot_receive_start_or_clock_writes(self):
        self.native["result"]["device"]["sn"] = "synthetic-neighbor-device"
        with self.assertRaises(GatewayError) as raised: self.controller._device()
        self.assertEqual(raised.exception.code, "telescope_identity_mismatch")
        with patch("gateway.assert_observable"):
            status, result = self.controller.command(self.command())
        self.assertEqual(status, 503)
        self.assertEqual(result["error"]["code"], "telescope_identity_mismatch")
        self.assertEqual(self.calls, ["identity", "identity"])
        self.assertEqual(self.journal.runs(), [])
        self.assertNotIn("synthetic-neighbor", json.dumps(result))
        public = self.controller._read_status()
        self.assertFalse(public["connected"]); self.assertFalse(public["ready"]); self.assertFalse(public["liveControlEnabled"])

    def test_native_serial_and_ack_must_be_usable_and_exact(self):
        for value in (None, True, [], "", " ", "a" * 65, "\u2603", self.serial.upper()):
            self.native["result"]["device"]["sn"] = value
            with self.subTest(value=value), self.assertRaises(GatewayError): self.controller._device()
        self.native["result"]["device"]["sn"] = self.serial
        for code in (None, False, 1):
            if code is None: self.native.pop("code", None)
            else: self.native["code"] = code
            with self.subTest(code=code), self.assertRaises(GatewayError): self.controller._device()
        self.assertNotIn("clock", self.calls)

    def test_matching_identity_binds_private_run_and_survives_restart_on_exact_epoch(self):
        with patch("gateway.assert_observable"):
            status, _ = self.controller.command(self.command())
        self.assertEqual(status, 202)
        run = self.journal.runs()[0]
        self.assertEqual(run["identitySerialHash"], self.digest)
        self.assertEqual(set(run["deviceIdentity"]), {"model", "firmware", "controlMode", "clockTimeZone"})
        self.assertNotIn("identitySerialHash", self.controller.public_run(run))
        self.reader.device_state = lambda: self.fail("Active identity must use the verified same-epoch snapshot")
        restarted = LiveController(self.reader, self.journal, self.safety, self.images, self.bridge,
                                    transport_mode="starfront-wireguard", expected_serial_sha256=self.digest)
        identity = restarted._device()
        self.assertNotIn(self.serial, json.dumps(identity)); self.assertNotIn(self.digest, json.dumps(identity))
        self.assertEqual(self.calls, ["identity", "clock", "heartbeat", "start", "heartbeat"])
        for invalid in (None, "0" * 64, "\u2603" * 64):
            run["identitySerialHash"] = invalid; self.journal.save_run(run)
            before = len(self.calls)
            with self.assertRaises(GatewayError): restarted._stop_run(run, explicit=True)
            self.assertEqual(len(self.calls), before)
        run["identitySerialHash"] = self.digest; self.journal.save_run(run)
        self.reader.connection_id = lambda: str(uuid4())
        with self.assertRaises(GatewayError): restarted._device()

    def test_lifecycle_preserves_only_fixed_configuration_metadata(self):
        class Opener:
            def open(self, *_args, **_kwargs):
                return BytesIO(json.dumps({"state": "unconfigured", "transport": "starfront-wireguard",
                                           "reason": "starfront_network_required", "ready": False,
                                           "privateKey": "must-not-leak", "scopeIP": "must-not-leak"}).encode())
        bridge = BridgeLifecycle("http://127.0.0.1:8099"); bridge._opener = Opener()
        self.assertEqual(bridge.request(), {"state": "unconfigured", "transport": "starfront-wireguard",
                                            "reason": "starfront_network_required", "ready": False})

    def test_explicit_expired_stop_after_reconnect_reverifies_bound_hardware_without_repairing_snapshot(self):
        old_epoch = str(uuid4())
        original = {"id": str(uuid4()), "state": "unknown", "startedAt": (datetime.now(timezone.utc) - timedelta(minutes=6)).isoformat(),
                    "endsAt": (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat(),
                    "planConnectionId": old_epoch, "identityConnectionId": old_epoch, "identitySerialHash": self.digest,
                    "deviceIdentity": {"model": "Seestar S30 Pro", "firmware": 2975, "controlMode": "device-plan", "clockTimeZone": "America/Chicago"},
                    "captureAvailable": False, "frames": 12}
        methods = []
        self.reader._plan_event = lambda: {"_gatewayConnectionId": self.epoch, "_gatewayEventConnectionId": None}
        def method(name, params=None):
            methods.append((name, params))
            if name == "get_device_state":
                self.assertEqual(params, {"keys": ["device"]})
                return deepcopy(self.native)
            if name == "is_func_work": return {"code": 0, "result": False}
            if name == "get_view_state":
                return {"code": 0, "result": {"View": {"state": "cancel", "target_name": "SS-" + original["id"], "Stack": {"state": "cancel"}}}}
            self.assertIn(name, {"stop_func", "iscope_stop_view"})
            return {"code": 0, "result": 0}
        self.reader.method = method
        self.journal.save_run(original)
        with self.assertRaises(GatewayError): self.controller._stop_run(dict(original))
        self.assertEqual(methods, [])
        self.assertTrue(self.controller._stop_run(dict(original), explicit=True))
        saved = self.journal.run(original["id"])
        self.assertEqual((saved["state"], saved["stopSource"]), ("stopped", "explicit_verified_abort"))
        self.assertEqual(saved["planConnectionId"], old_epoch)
        self.assertEqual(saved["identityConnectionId"], old_epoch)
        self.assertEqual(saved["deviceIdentity"], original["deviceIdentity"])
        self.assertEqual(saved["frames"], 12); self.assertFalse(saved["captureAvailable"])
        self.assertEqual([name for name, _ in methods], ["get_device_state", "is_func_work", "get_view_state", "stop_func", "iscope_stop_view", "is_func_work", "get_view_state"])

        # Reconnection can also happen after the initial identity gate but
        # before schedule proof. That fallback still needs a fresh SN/epoch.
        current = {**original, "planConnectionId": self.epoch, "identityConnectionId": self.epoch}
        self.journal.save_run(current); methods.clear()
        def lost_schedule(*_): raise GatewayError("plan_event_unconfirmed", "Synthetic missing event.", 503)
        self.reader.schedule = lost_schedule
        self.assertTrue(self.controller._stop_run(dict(current), explicit=True))
        self.assertEqual(methods[0], ("get_device_state", {"keys": ["device"]}))
        self.assertEqual(len([name for name, _ in methods if name in {"stop_func", "iscope_stop_view"}]), 2)

        for case in ("wrong_serial", "missing_code", "bad_code", "bool_code", "active", "foreign", "missing_hash", "wrong_hash", "missing_expected", "unexpired", "identity_epoch", "stop_epoch"):
            with self.subTest(case=case):
                run = deepcopy(original); methods.clear()
                self.controller.expected_serial_sha256 = None if case == "missing_expected" else self.digest
                if case == "missing_hash": run.pop("identitySerialHash")
                if case == "wrong_hash": run["identitySerialHash"] = "0" * 64
                if case == "unexpired": run["endsAt"] = (datetime.now(timezone.utc) + timedelta(minutes=1)).isoformat()
                self.journal.save_run(run)
                self.reader.connection_id = lambda: self.epoch
                self.reader._plan_event = lambda: {"_gatewayConnectionId": str(uuid4()) if case == "stop_epoch" else self.epoch, "_gatewayEventConnectionId": None}
                if case == "identity_epoch":
                    epoch_calls = []
                    self.reader.connection_id = lambda: epoch_calls.append(1) or (self.epoch if len(epoch_calls) <= 2 else str(uuid4()))
                def rejected(name, params=None):
                    result = method(name, params)
                    if name == "get_device_state":
                        if case == "wrong_serial": result["result"]["device"]["sn"] = "synthetic-neighbor-device"
                        elif case == "missing_code": result.pop("code")
                        elif case == "bad_code": result["code"] = 1
                        elif case == "bool_code": result["code"] = False
                    elif name == "is_func_work" and case == "active": result["result"] = True
                    elif name == "get_view_state" and case == "foreign": result["result"]["View"]["target_name"] = "someone else's target"
                    return result
                self.reader.method = rejected
                with self.assertRaises(GatewayError): self.controller._stop_run(run, explicit=True)
                self.assertFalse(any(name in {"stop_func", "iscope_stop_view"} for name, _ in methods))
                self.assertEqual(self.journal.run(run["id"])["state"], "unknown")


if __name__ == "__main__":
    unittest.main()
