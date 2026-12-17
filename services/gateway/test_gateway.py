from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from email.utils import format_datetime
from io import BytesIO, StringIO
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from urllib.parse import parse_qs
from uuid import uuid4
from unittest.mock import patch
from zoneinfo import ZoneInfo

from gateway import AlpacaReader, BinaryResponse, BridgeLifecycle, DevicePlanReader, Gateway, GatewayError, Journal, LiveController, MAX_ARCHIVE_BODY, STARFRONT_MONITOR_IDS, SYNC_TIMEOUT, SafetyMonitor, adapter_health_snapshot, TelescopeImages, assert_observable, altitude, make_handler, precess_j2000, validate_command

TOKEN = "test-only-token-" + "x" * 40


def command(generation=1, kind="start", **changes):
    value = {
        "requestId": str(uuid4()), "leaseGeneration": generation,
        "type": kind, "expiresAt": (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat(),
    }
    if kind == "start":
        value.update(target={"id": "m31", "name": "Andromeda", "raHours": 0.712, "decDegrees": 41.269}, durationSeconds=900)
    value.update(changes)
    return value


class StubReader:
    def __init__(self):
        self.calls = 0

    def device_state(self):
        self.calls += 1
        return {"result": {"state": "idle"}}


class MemorySocket:
    """Exercise BaseHTTPRequestHandler's real parser without opening a port."""
    def __init__(self, request):
        self.input = BytesIO(request)
        self.output = bytearray()

    def makefile(self, *_):
        return self.input

    def sendall(self, data):
        self.output.extend(data)

    def settimeout(self, _):
        pass


def http_request(app, method, path, body=b"", authorized=True):
    headers = [f"{method} {path} HTTP/1.1", "Host: localhost", "Content-Type: application/json", f"Content-Length: {len(body)}"]
    if authorized:
        headers.append("Authorization: Bearer " + TOKEN)
    connection = MemorySocket(("\r\n".join(headers) + "\r\n\r\n").encode() + body)
    make_handler(app)(connection, ("127.0.0.1", 10000), object())
    raw_headers, raw_body = bytes(connection.output).split(b"\r\n\r\n", 1)
    lines = raw_headers.decode().split("\r\n")
    status = int(lines[0].split()[1])
    parsed_headers = dict(line.split(": ", 1) for line in lines[1:])
    return status, parsed_headers, json.loads(raw_body) if parsed_headers["Content-Type"].startswith("application/json") else raw_body


class GatewayTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = str(Path(self.tmp.name) / "journal.sqlite")
        self.reader = StubReader()
        self.app = Gateway(TOKEN, self.reader, Journal(self.path), live_requested=True)

    def tearDown(self):
        self.tmp.cleanup()

    def send(self, value):
        return self.app.handle("POST", "/commands", "Bearer " + TOKEN, json.dumps(value).encode())

    def test_authentication_required_even_for_health(self):
        for bad in (None, "", "Bearer wrong", "Basic " + TOKEN, "Bearer " + TOKEN + "x"):
            with self.subTest(header=bad), self.assertRaises(GatewayError) as error:
                self.app.handle("GET", "/health", bad)
            self.assertEqual(error.exception.status, 401)
        code, health = self.app.handle("GET", "/health", "Bearer " + TOKEN)
        self.assertEqual(code, 200)
        self.assertFalse(health["ready"])

    def test_status_exposes_no_false_roof_or_live_readiness(self):
        code, status = self.app.handle("GET", "/status", "Bearer " + TOKEN)
        self.assertEqual(code, 200)
        self.assertTrue(status["connected"])
        self.assertEqual(status["roof"], {"state": "unknown", "observedAt": None})
        self.assertFalse(status["liveControlEnabled"])
        self.assertFalse(status["ready"])
        self.assertTrue(status["liveControlRequested"])

    def test_no_commands_are_sent_without_a_configured_live_adapter(self):
        for kind in ("start", "stop", "release"):
            with self.subTest(kind=kind):
                code, result = self.send(command(kind=kind))
                self.assertEqual(code, 503)
                self.assertFalse(result["accepted"])
                self.assertEqual(result["execution"], "not_sent")
                self.assertEqual(result["error"]["code"], "live_adapter_unconfigured")
        self.assertEqual(self.reader.calls, 0)

    def test_request_id_is_durable_and_payload_bound(self):
        item = command()
        first = self.send(item)
        self.app.journal = Journal(self.path)
        self.assertEqual(first, self.send(item))
        altered = {**item, "durationSeconds": 1800}
        with self.assertRaises(GatewayError) as error:
            self.send(altered)
        self.assertEqual(error.exception.code, "idempotency_conflict")

    def test_generation_fence_survives_restart(self):
        self.send(command(generation=9))
        self.app.journal = Journal(self.path)
        code, result = self.send(command(generation=8))
        self.assertEqual(code, 409)
        self.assertEqual(result["error"]["code"], "stale_lease")

    def test_concurrent_duplicate_commands_are_journaled_once(self):
        item = command(generation=10)
        with ThreadPoolExecutor(max_workers=8) as executor:
            results = list(executor.map(lambda _: self.send(item), range(16)))
        self.assertTrue(all(result == results[0] for result in results))
        with self.app.journal.connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM commands").fetchone()[0], 1)

    def test_expired_and_unbounded_deadlines_are_rejected(self):
        for delta in (-10, 3700):
            item = command(expiresAt=(datetime.now(timezone.utc) + timedelta(seconds=delta)).isoformat())
            code, result = self.send(item)
            self.assertEqual(code, 409)
            self.assertEqual(result["error"]["code"], "expired_command")

    def test_validation_refuses_arbitrary_rpc_or_invalid_coordinates(self):
        values = [command(type="reboot"), command(type=[]), command(leaseGeneration=True), command(leaseGeneration=0), command(durationSeconds=3601), command(durationSeconds=-1), command(method="scope_goto"), command(expiresAt="2026-11-25T10:00:00"), command(requestId="not-a-uuid"), command(kind="stop", durationSeconds=900)]
        for ra, dec in ((24, 0), (-1, 0), (1, 91), (float("nan"), 2), (10**400, 2)):
            item = command()
            item["target"].update(raHours=ra, decDegrees=dec)
            values.append(item)
        for item in values:
            with self.subTest(item=item), self.assertRaises(GatewayError):
                validate_command(item)

    def test_invalid_json_does_not_enter_journal(self):
        for body in (b"{}garbage", b'{"n":NaN}', b"[]", b"null"):
            with self.assertRaises(GatewayError):
                self.app.handle("POST", "/commands", "Bearer " + TOKEN, body)
        with self.app.journal.connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM commands").fetchone()[0], 0)

    def test_http_auth_status_and_command_failure_contract(self):
        status, _, _ = http_request(self.app, "GET", "/health", authorized=False)
        self.assertEqual(status, 401)
        status, headers, result = http_request(self.app, "GET", "/status")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertFalse(result["ready"])
        status, _, result = http_request(self.app, "POST", "/commands", json.dumps(command()).encode())
        self.assertEqual(status, 503)
        self.assertEqual(result["execution"], "not_sent")


class AlpacaTests(unittest.TestCase):
    def setUp(self):
        self.requests = []
        self.envelope = {"ErrorNumber": 0, "Value": {"result": {"state": "idle"}}}
        owner = self

        class StubOpener:
            def open(self, request, timeout):
                owner.requests.append((request.selector, parse_qs(request.data.decode())))
                return BytesIO(json.dumps(owner.envelope).encode())

        self.reader = AlpacaReader("http://127.0.0.1:5555")
        self.reader._opener = StubOpener()

    def test_primary_source_api_transport_and_read_allowlist(self):
        value = self.reader.device_state()
        self.assertEqual(value, self.envelope["Value"])
        path, body = self.requests[0]
        self.assertEqual(path, "/api/v1/telescope/1/action")
        self.assertEqual(body["Action"], ["method_sync"])
        self.assertEqual(json.loads(body["Parameters"][0]), {"method": "get_device_state", "params": {"keys": ["device", "location_lon_lat"]}})

    def test_upstream_errors_do_not_leak_arbitrary_messages(self):
        self.envelope = {"ErrorNumber": 42, "ErrorMessage": "secret-password-for-test", "Value": None}
        with self.assertRaises(GatewayError) as error:
            self.reader.device_state()
        self.assertNotIn("secret-password", error.exception.message)
        self.assertEqual(error.exception.code, "upstream_device_error")

    def test_real_alpaca_driver_error_without_value_is_not_an_invalid_envelope(self):
        self.envelope = {"ServerTransactionID": 1, "ClientTransactionID": 1, "ErrorNumber": 1280, "ErrorMessage": "private provider diagnostic"}
        with self.assertRaises(GatewayError) as error:
            self.reader.last_image()
        self.assertEqual(error.exception.code, "upstream_device_error")
        self.assertNotIn("private provider", error.exception.message)

    def test_real_empty_device_archive_is_a_normal_empty_state(self):
        self.envelope = {"ErrorNumber": 0, "Value": {"jsonrpc": "2.0", "method": "get_albums", "result": {"path": "MyWorks", "list": []}, "error": None, "code": 0, "id": 5}}
        with self.assertRaises(GatewayError) as error:
            self.reader.last_image()
        self.assertEqual(error.exception.code, "archive_empty")
        self.assertEqual(error.exception.status, 404)
        self.assertEqual(len(self.requests), 1)
        _, form = self.requests[0]
        self.assertEqual(form["Action"], ["method_sync"])
        self.assertEqual(json.loads(form["Parameters"][0]), {"method": "get_albums"})

    def test_nonempty_archive_uses_the_allowlisted_image_helper(self):
        owner = self
        class Opener:
            def open(self, request, timeout):
                form = parse_qs(request.data.decode())
                owner.requests.append((request.selector, form))
                if form["Action"] == ["method_sync"]:
                    value = {"result": {"path": "MyWorks", "list": [{"files": [{"name": "M31", "thn": "M31_thn.jpg"}]}]}}
                else:
                    value = {"url": "http://127.0.0.1/MyWorks/M31.jpg", "name": "M31"}
                return BytesIO(json.dumps({"ErrorNumber": 0, "Value": value}).encode())
        self.reader._opener = Opener()
        result = self.reader.last_image()
        self.assertEqual(result["name"], "M31")
        self.assertEqual(self.requests[1][1]["Action"], ["get_last_image"])
        self.assertEqual(json.loads(self.requests[1][1]["Parameters"][0]), {"is_subframe": False, "is_thumb": False})

    def test_owned_named_album_uses_actual_file_shape_and_scoped_request(self):
        run_id = str(uuid4())
        name = "SS-" + run_id
        files = [{"name": "Light_subframe.fit", "thn": "Light_subframe_thn.jpg", "type": 1},
                 {"name": "video.mp4", "thn": "video_thn.jpg", "type": 5},
                 {"name": "nested-directory", "thn": "cover.jpg", "type": 0}]
        self.envelope = {"ErrorNumber": 0, "Value": {"result": {"path": "MyWorks/" + name, "list": [
            {"files": files}, {"files": [{"name": "Stacked_actual.fit", "thn": "Stacked_actual_thn.jpg", "type": 3}]}]}}}
        result = self.reader.run_image({"id": run_id})
        self.assertEqual(result, {"url": "http://127.0.0.1/MyWorks/" + name + "/Stacked_actual.jpg", "name": name})
        self.assertEqual(len(self.requests), 1)
        self.assertEqual(self.requests[0][1]["Action"], ["method_sync"])
        self.assertEqual(json.loads(self.requests[0][1]["Parameters"][0]), {"method": "get_albums", "params": {"name": name}})
        self.envelope["Value"]["result"]["list"] = [{"files": [{"name": "Saved_real.jpg", "thn": "cover.jpg", "type": 10}]}]
        self.assertEqual(self.reader.run_image({"id": run_id})["url"], "http://127.0.0.1/MyWorks/" + name + "/Saved_real.jpg")

    def test_unknown_named_album_fallback_and_uuid_substrings_never_gain_ownership(self):
        run_id = str(uuid4())
        name = "SS-" + run_id
        for path in ("MyWorks", "MyWorks/SS-" + str(uuid4()), "MyWorks/" + name + "-foreign", "MyWorks/prefix-" + name):
            files = [{"name": name, "thn": name + "/Stacked_thn.jpg", "type": 0}, {"name": "foreign.jpg", "thn": "foreign_thn.jpg", "type": 3}]
            self.envelope = {"ErrorNumber": 0, "Value": {"result": {"path": path, "list": [{"files": files}]}}}
            with self.subTest(path=path), self.assertRaises(GatewayError) as error:
                self.reader.run_image({"id": run_id})
            self.assertEqual(error.exception.code, "image_unavailable")

    def test_owned_named_album_empty_or_subframes_only_does_not_fabricate_a_capture(self):
        run_id = str(uuid4())
        for groups in ([], [{"group_name": "today", "files": []}], [{"files": [{"name": "Light_frame.fit", "thn": "Light_frame_thn.jpg", "type": 1}]}]):
            self.envelope = {"ErrorNumber": 0, "Value": {"result": {"path": "MyWorks/SS-" + run_id, "list": groups}}}
            with self.subTest(groups=groups), self.assertRaises(GatewayError) as error:
                self.reader.run_image({"id": run_id})
            self.assertEqual(error.exception.code, "image_unavailable")

    def test_cloud_observing_start_does_not_claim_an_internal_master_role(self):
        run_id = str(uuid4())
        calls = []
        def action(name, parameters=None):
            calls.append((name, parameters))
            if name == "method_sync" and parameters.get("params", {}).get("master_cli") is True:
                raise GatewayError("upstream_device_error", "Internal master claims are refused.", 502)
            if name == "start_mosaic": return {"schedule_id": run_id, "state": "working"}
            raise AssertionError("Unexpected cloud observing setup call")
        self.reader.action = action
        result = self.reader.start({"id": run_id, "target": command()["target"], "durationSeconds": 300})
        self.assertEqual(result["schedule_id"], run_id)
        self.assertEqual([name for name, _ in calls], ["start_mosaic"])

    def test_empty_or_malformed_success_envelopes_are_not_connected(self):
        for envelope in ({}, {"ErrorNumber": 0, "Value": None}, {"ErrorNumber": 0, "Value": "not-json"}, {"ErrorNumber": 0, "Value": {"error": "device offline"}}):
            self.envelope = envelope
            with self.subTest(envelope=envelope), self.assertRaises(GatewayError):
                self.reader.device_state()

    def test_exact_native_timeout_is_distinct_from_identity_validation(self):
        self.envelope["Value"] = {"method": "get_device_state", "result": SYNC_TIMEOUT}
        with self.assertRaises(GatewayError) as error:
            self.reader.device_state()
        self.assertEqual(error.exception.code, "telescope_timeout")
        self.assertTrue(self.reader.device_reply_shape["syncTimedOut"])
        self.assertEqual(self.reader.device_reply_shape["resultType"], "string")
        self.envelope["Value"] = {"method": "get_device_state", "code": 0, "result": {"device": {"firmware_ver_int": 2975}}}
        self.assertEqual(self.reader.device_state()["result"]["device"]["firmware_ver_int"], 2975)
        self.assertFalse(self.reader.device_reply_shape["syncTimedOut"])

    def test_configuration_cannot_smuggle_credentials_or_query(self):
        for base in ("file:///etc/passwd", "http://user:password@localhost", "http://localhost?token=x", "http://localhost/foo"):
            with self.subTest(base=base), self.assertRaises(ValueError):
                AlpacaReader(base)


class LiveTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.journal = Journal(str(Path(self.tmp.name) / "journal.sqlite"))
        owner = self
        class Reader:
            def __init__(self):
                self.start_calls = self.stop_calls = 0
                self.current = {"schedule_id": "old", "state": "stopped"}
                self.identity = {"result": {"device": {"firmware_ver_int": 2732, "product_model": "Seestar S30 Pro"}, "location_lon_lat": [-99.3817, 31.5475], "mount": {"equ_mode": False}}}
                self.fail_start = False
            def connected(self): return True
            def device_state(self): return self.identity
            def schedule(self, run=None): return self.current
            def stopped(self): return self.current["state"] in {"stopped", "complete"}
            def events(self): return {"scheduler": {"schedule_id": self.current["schedule_id"], "cur_scheduler_item": {"action": "goto target"}, "is_stacking": False}, "Stack": {"stacked_frame": 1}}
            def start(self, run):
                self.start_calls += 1
                self.current = {"schedule_id": run["id"], "state": "working"}
                if self.fail_start: raise GatewayError("upstream_unavailable", "Timeout", 503)
                return self.current
            def stop(self, run_id):
                self.stop_calls += 1
                self.current = {"schedule_id": run_id, "state": "stopped"}
            def run_image(self, run):
                return {"url": "http://127.0.0.1/SS-" + run["id"] + "/Stacked_test.jpg"}
        class Safety:
            state = "open"
            def status(self): return {"state": self.state, "observedAt": datetime.now(timezone.utc).isoformat(), "reason": "roof_unsafe"}
        class Images:
            ready = False
            def __init__(self): self.saved, self.archive_calls = {}, []
            def snapshot(self):
                raise AssertionError("Live binary imaging must never be opened")
            def latest_archive(self, metadata):
                self.archive_calls.append(metadata)
                if not self.ready: raise GatewayError("image_unavailable", "Not ready", 404)
                return BinaryResponse(b"\xff\xd8actual-test-image\xff\xd9", "image/jpeg", "actual.jpg")
            def save(self, run_id, data, extension="jpg"): self.saved[run_id] = data
            def read(self, run_id, capture=False):
                if run_id not in self.saved: raise GatewayError("image_unavailable", "Not found", 404)
                return self.saved[run_id], "image/jpeg", "seestar-" + run_id + ".jpg"
        self.reader, self.safety, self.images = Reader(), Safety(), Images()
        self.controller = LiveController(self.reader, self.journal, self.safety, self.images, live_enabled=True)
        self.app = Gateway(TOKEN, self.reader, self.journal, True, self.controller)
        self.astronomy = patch("gateway.assert_observable")
        self.astronomy.start()

    def tearDown(self):
        self.astronomy.stop()
        self.tmp.cleanup()

    def send(self, item): return self.app.handle("POST", "/commands", "Bearer " + TOKEN, json.dumps(item).encode())

    def test_live_start_is_acknowledged_once_and_durable(self):
        item = command(runId=str(uuid4()))
        first = self.send(item)
        self.assertEqual(first[0], 202)
        self.assertTrue(first[1]["accepted"])
        self.assertEqual(self.reader.start_calls, 1)
        self.controller.journal = Journal(self.journal.filename)
        self.assertEqual(self.send(item), first)
        self.assertEqual(self.reader.start_calls, 1)
        run = self.journal.run(item["runId"])
        self.assertEqual(run["state"], "unknown")
        self.assertFalse(run["captureAvailable"])

    def test_lost_acknowledgement_never_replays_and_blocks_new_starts(self):
        self.reader.fail_start = True
        item = command(runId=str(uuid4()))
        result = self.send(item)
        self.assertEqual(result[1]["status"], "unknown")
        self.assertEqual(result, self.send(item))
        self.assertEqual(self.reader.start_calls, 1)

    def test_local_scheduler_stop_is_not_physical_confirmation(self):
        item = command(runId=str(uuid4()))
        self.send(item)
        self.reader.stopped = lambda: False
        result = self.send(command(kind="stop"))
        self.assertEqual(result[1]["status"], "unknown")
        self.assertEqual(self.journal.run(item["runId"])["state"], "unknown")
        rejected = self.send(command(generation=2, runId=str(uuid4())))
        self.assertEqual(rejected[1]["error"]["code"], "observing_run_active")
        self.assertEqual(self.reader.start_calls, 1)

    def test_closed_roof_blocks_start_but_does_not_block_stop(self):
        self.safety.state = "closed"
        result = self.send(command())
        self.assertEqual(result[1]["execution"], "not_sent")
        self.assertEqual(self.reader.start_calls, 0)
        self.safety.state = "open"
        item = command(runId=str(uuid4()))
        self.send(item)
        self.safety.state = "closed"
        result = self.send(command(kind="stop"))
        self.assertEqual(result[1]["status"], "completed")
        self.assertEqual(self.reader.stop_calls, 1)

    def test_deadline_monitor_stops_owned_run_without_web_requests(self):
        item = command(runId=str(uuid4()))
        self.send(item)
        run = self.journal.run(item["runId"])
        run["endsAt"] = (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat()
        self.journal.save_run(run)
        self.controller.tick()
        self.assertEqual(self.reader.stop_calls, 1)
        self.assertEqual(self.journal.run(run["id"])["state"], "stopped")

    def test_absolute_lease_deadline_caps_duration_despite_transport_delay(self):
        deadline = datetime.now(timezone.utc) + timedelta(seconds=120)
        item = command(runId=str(uuid4()), durationSeconds=900, expiresAt=deadline.isoformat())
        self.send(item)
        run = self.journal.run(item["runId"])
        self.assertLessEqual(datetime.fromisoformat(run["endsAt"]), deadline)
        self.assertLessEqual(run["durationSeconds"], 120)

    def test_restart_reconciles_without_replaying_motion(self):
        item = command(runId=str(uuid4()))
        self.send(item)
        restarted = LiveController(self.reader, Journal(self.journal.filename), self.safety, self.images, live_enabled=True)
        restarted.tick()
        self.assertEqual(self.reader.start_calls, 1)
        self.assertEqual(restarted.journal.run(item["runId"])["state"], "slewing")

    def test_completed_run_uuid_cannot_be_reused_for_a_new_capture(self):
        item = command(runId=str(uuid4()))
        self.send(item)
        self.reader.current["state"] = "complete"
        self.controller.tick()
        result = self.send(command(runId=item["runId"]))
        self.assertEqual(result[1]["error"]["code"], "run_id_reused")
        self.assertEqual(self.reader.start_calls, 1)

    def test_active_runs_have_actual_frame_counts_but_no_image_channel(self):
        item = command(runId=str(uuid4()))
        self.send(item)
        self.images.ready = True
        self.controller.tick()
        status = self.controller.status()
        self.assertEqual(status["recentRuns"][0]["frames"], 1)
        self.assertFalse(status["recentRuns"][0]["captureAvailable"])
        self.assertEqual(self.images.archive_calls, [])
        self.assertEqual(self.images.saved, {})
        with self.assertRaises(GatewayError):
            self.app.handle("GET", "/preview?runId=" + item["runId"], "Bearer " + TOKEN)

    def test_terminal_run_image_is_persisted_then_served_only_for_its_uuid(self):
        item = command(runId=str(uuid4()))
        self.send(item)
        self.reader.current["state"] = "complete"
        self.controller.tick()
        self.assertFalse(self.journal.run(item["runId"])["captureAvailable"])
        self.images.ready = True
        self.controller.tick()
        self.assertTrue(self.journal.run(item["runId"])["captureAvailable"])
        self.assertEqual(len(self.images.archive_calls), 1)
        code, image = self.app.handle("GET", "/preview?runId=" + item["runId"], "Bearer " + TOKEN)
        self.assertEqual(code, 200)
        self.assertTrue(image.data.startswith(b"\xff\xd8"))
        for query in ("/preview?runId=" + str(uuid4()), "/preview?runId=../../etc/passwd", "/preview?url=http://example.com"):
            with self.assertRaises(GatewayError): self.app.handle("GET", query, "Bearer " + TOKEN)

    def test_delayed_archive_backfill_is_bounded_and_pauses_for_an_active_job(self):
        item = command(runId=str(uuid4()))
        self.send(item)
        self.reader.current["state"] = "complete"
        self.controller.tick()
        self.controller.tick()
        self.controller.tick()
        self.assertEqual(len(self.images.archive_calls), 1)
        run = self.journal.run(item["runId"])
        run["archiveCheckedAt"] -= 16
        self.journal.save_run(run)
        self.images.ready = True
        second = command(runId=str(uuid4()))
        self.send(second)
        self.controller.tick()
        self.assertEqual(len(self.images.archive_calls), 1)
        self.assertFalse(self.journal.run(item["runId"])["captureAvailable"])
        self.reader.current["state"] = "complete"
        self.controller.tick()
        self.controller.tick()
        self.controller.tick()
        self.assertTrue(self.journal.run(item["runId"])["captureAvailable"])

    def test_unverified_identity_does_not_report_connected(self):
        self.reader.identity = {"result": "Error: Exceeded allotted wait time"}
        status = self.controller.status()
        self.assertFalse(status["connected"])
        self.assertFalse(status["ready"])
        self.assertEqual(status["reason"], "device_authentication_unconfirmed")

    def test_identity_failure_logs_only_fixed_shapes_and_is_rate_limited(self):
        secret = "private-payload-must-never-be-logged"
        self.reader.identity = {"result": {"device": {"firmware_ver_int": secret}, "credentials": secret}, "raw": secret}
        output = StringIO()
        with patch("gateway.adapter_health_snapshot", return_value={"available": False}), patch("sys.stdout", output), patch("gateway.time.monotonic", side_effect=[10, 11, 71]):
            for _ in range(3):
                self.assertFalse(self.controller.status()["connected"])
        logs = [json.loads(value) for value in output.getvalue().splitlines()]
        self.assertEqual(len(logs), 2)
        self.assertNotIn(secret, output.getvalue())
        self.assertEqual(logs[0]["reason"], "device_authentication_unconfirmed")
        self.assertEqual(logs[0]["identityReply"]["firmwareType"], "string")
        self.assertFalse(logs[0]["identityReply"]["firmwarePositiveInteger"])

    def test_process_health_is_public_but_contains_no_telemetry(self):
        self.assertEqual(self.app.handle("GET", "/healthz", None), (200, {"ok": True}))
        with self.assertRaises(GatewayError): self.app.handle("GET", "/status", None)

    def test_global_roof_ignores_legacy_assignment_and_obsolete_api_cannot_change_it(self):
        self.journal.save_setting("roof_id", "legacy-invalid-value")
        monitor = SafetyMonitor(3)
        reply = {"Value": False}
        class Opener:
            def open(self, *_args, **_kwargs):
                return BytesIO(json.dumps(reply).encode())
        monitor._opener = Opener()
        self.controller = LiveController(self.reader, self.journal, monitor, self.images, live_enabled=True)
        self.app.controller = self.controller
        status, result = self.app.handle("GET", "/safety/roof", "Bearer " + TOKEN)
        self.assertEqual(status, 200)
        self.assertEqual(result["scope"], "observatory")
        self.assertEqual(result["monitorIds"], list(STARFRONT_MONITOR_IDS))
        self.assertEqual(result["roof"]["state"], "closed")
        self.assertIsNone(result["roof"]["monitorId"])
        self.assertEqual(len(result["roof"]["monitors"]), 16)
        self.assertIsNotNone(result["roof"]["checkedAt"])
        restarted = LiveController(self.reader, Journal(self.journal.filename), SafetyMonitor(), self.images, live_enabled=True)
        self.assertIsNone(restarted.safety.roof_id)
        for payload in (b'{"roofId":1}', b'{"roofId":true}', b'{"roofId":99}', b'{"roofId":3,"safe":true}'):
            with self.assertRaises(GatewayError) as error:
                self.app.handle("POST", "/safety/roof", "Bearer " + TOKEN, payload)
            self.assertEqual(error.exception.status, 410)
            self.assertEqual(error.exception.code, "roof_assignment_obsolete")
        self.assertEqual(self.journal.setting("roof_id"), "legacy-invalid-value")
        self.assertFalse(self.controller.status()["ready"])
        result = self.send(command(runId=str(uuid4())))
        self.assertEqual(result[1]["error"]["code"], "roof_unsafe")
        self.assertEqual(self.reader.start_calls, 0)

    def test_obsolete_assignment_api_also_cannot_change_an_unconfirmed_capture(self):
        self.send(command(runId=str(uuid4())))
        with self.assertRaises(GatewayError) as error:
            self.controller.configure_roof({"roofId": 3})
        self.assertEqual(error.exception.code, "roof_assignment_obsolete")
        self.assertIsNone(self.journal.setting("roof_id"))


class SafetyTests(unittest.TestCase):
    def feed(self, safe=True, date=None, age=None, reply=None):
        monitor = SafetyMonitor(1)
        reply = {"ErrorNumber": 0, "Value": safe} if reply is None else reply
        headers = {}
        if date is not None: headers["Date"] = date
        if age is not None: headers["Age"] = age
        class Response(BytesIO):
            def __init__(self):
                super().__init__(json.dumps(reply).encode())
                self.headers = headers
        class Opener:
            def __init__(self): self.requests = []
            def open(self, request, timeout):
                self.request, self.timeout = request, timeout
                self.requests.append(request)
                return Response()
        monitor._opener = Opener()
        result = monitor.status()
        self.assertEqual(sorted(int(request.selector.split("/")[4]) for request in monitor._opener.requests), list(STARFRONT_MONITOR_IDS))
        self.assertIn("/issafe?", monitor._opener.request.full_url)
        self.assertIn("_=", monitor._opener.request.full_url)
        self.assertEqual(monitor._opener.request.get_header("Cache-control"), "no-cache, no-store")
        self.assertEqual(monitor._opener.request.get_header("Pragma"), "no-cache")
        self.assertEqual(monitor._opener.timeout, 4)
        return result

    def test_actual_current_bool_response_needs_no_sensor_timestamp(self):
        self.assertEqual(self.feed()["state"], "open")
        self.assertEqual(self.feed(False)["state"], "closed")
        # Exact production shape: Value false and no TimeStamp/ErrorNumber.
        result = self.feed(reply={"Value": False})
        self.assertEqual(result["reason"], "roof_unsafe")
        self.assertEqual(result["observedAt"], result["checkedAt"])
        self.assertLess(abs(datetime.fromisoformat(result["checkedAt"].replace("Z", "+00:00")).timestamp() - time.time()), 2)
        self.assertNotIn("sensorUpdatedAt", result)
        self.assertEqual(result["scope"], "observatory")
        self.assertEqual(result["monitorIds"], list(STARFRONT_MONITOR_IDS))

    def test_current_safety_bool_never_accepts_truthy_strings_or_driver_errors(self):
        for safe in ("True", "False", "yes", None, 0, 1, [], [{"Name": "IsSafe", "Value": "True"}]):
            with self.subTest(safe=safe): self.assertEqual(self.feed(safe)["state"], "unknown")
        for reply in ({"ErrorNumber": 1280, "Value": True}, {"ErrorNumber": False, "Value": True}, {"ErrorNumber": "0", "Value": True}, {}):
            with self.subTest(reply=reply): self.assertEqual(self.feed(reply=reply)["state"], "unknown")

    def test_http_freshness_rejects_cached_future_or_stale_responses_when_provided(self):
        now = datetime.now(timezone.utc)
        self.assertEqual(self.feed(date=format_datetime(now, usegmt=True))["state"], "open")
        for date in (format_datetime(now - timedelta(seconds=90), usegmt=True), format_datetime(now + timedelta(seconds=30), usegmt=True)):
            result = self.feed(date=date)
            self.assertEqual(result["state"], "unknown")
            self.assertEqual(result["reason"], "roof_feed_stale")
            self.assertIsNone(result["observedAt"])
            self.assertIsNotNone(result["checkedAt"])
        self.assertEqual(self.feed(age="90")["state"], "unknown")
        self.assertEqual(self.feed(date="invalid HTTP date")["state"], "unknown")
        self.assertEqual(self.feed(age="invalid age")["state"], "unknown")

    def test_global_safety_requires_all_open_and_any_current_false_wins_over_unknown(self):
        cases = [({}, "open", "safe"), ({1: False}, "closed", "roof_unsafe"),
                 ({1: "unavailable"}, "unknown", "roof_feed_unavailable"),
                 ({1: "unavailable", 20: False}, "closed", "roof_unsafe"),
                 ({1: "stale"}, "unknown", "roof_feed_stale"),
                 ({1: "stale", 20: False}, "closed", "roof_unsafe"),
                 ({1: "unavailable", 20: "stale"}, "unknown", "roof_feed_stale")]
        for outcomes, expected, reason in cases:
            class Response(BytesIO):
                def __init__(self, value):
                    super().__init__(json.dumps({"Value": True if value == "stale" else value}).encode())
                    self.headers = {"Date": format_datetime(datetime.now(timezone.utc) - timedelta(minutes=2), usegmt=True)} if value == "stale" else {}
            class Opener:
                def open(self, request, timeout):
                    monitor_id = int(request.selector.split("/")[4])
                    value = outcomes.get(monitor_id, True)
                    if value == "unavailable": raise OSError("Fixture outage")
                    return Response(value)
            monitor = SafetyMonitor()
            monitor._opener = Opener()
            with self.subTest(outcomes=outcomes):
                result = monitor.status()
                self.assertEqual((result["state"], result["reason"]), (expected, reason))
                self.assertEqual({item["monitorId"] for item in result["monitors"]}, set(STARFRONT_MONITOR_IDS))
                self.assertEqual(result["checkedAt"], min(item["checkedAt"] for item in result["monitors"]))

    def test_all_monitors_poll_concurrently_and_overlapping_status_calls_coalesce(self):
        monitor = SafetyMonitor(1)  # Legacy argument cannot narrow coverage.
        barrier = threading.Barrier(len(STARFRONT_MONITOR_IDS))
        called = []
        oldest = datetime.now(timezone.utc) - timedelta(seconds=20)
        def read(monitor_id):
            called.append(monitor_id)
            barrier.wait(timeout=3)
            stamp = (oldest + timedelta(milliseconds=monitor_id)).isoformat()
            return {"state": "open", "reason": "safe", "monitorId": monitor_id,
                    "checkedAt": stamp, "observedAt": stamp}
        monitor._read_monitor = read
        with ThreadPoolExecutor(max_workers=8) as pool:
            results = list(pool.map(lambda _: monitor.status(), range(8)))
        self.assertEqual(sorted(called), list(STARFRONT_MONITOR_IDS))
        self.assertTrue(all(result["state"] == "open" for result in results))
        self.assertEqual(results[0]["checkedAt"], (oldest + timedelta(milliseconds=1)).isoformat())
        monitor._cached_at -= 4
        monitor.status()
        self.assertEqual(len(called), 32)

    def test_catalog_night_and_horizon_gates_are_independent(self):
        target = {"id": "m31", "raHours": .712, "decDegrees": 41.269}
        nighttime = datetime(2026, 11, 26, 4, tzinfo=timezone.utc).timestamp()
        assert_observable(target, nighttime, nighttime + 300)
        with self.assertRaises(GatewayError): assert_observable({**target, "raHours": 1}, nighttime, nighttime + 300)
        with self.assertRaises(GatewayError): assert_observable(target, nighttime + 12 * 3600, nighttime + 12 * 3600 + 300)


class DevicePlanTests(unittest.TestCase):
    def setUp(self):
        self.reader = DevicePlanReader("http://127.0.0.1:5555")
        self.run_id = str(uuid4())
        self.connection = str(uuid4())
        self.run = {"id": self.run_id, "planConnectionId": self.connection}
        self.event = {"_gatewayConnectionId": self.connection, "_gatewayEventConnectionId": None}
        self.reader.action = lambda name, params=None: {"result": self.event} if name == "get_event_state" and params.get("event_name") in {"ViewPlan", "Target", "View", "Stack"} else self.fail("Unexpected adapter action")

    def test_device_timer_is_armed_within_the_absolute_lease_deadline(self):
        calls = []
        self.reader.check_clock = lambda: datetime.now(ZoneInfo("America/Chicago"))
        def method(name, params=None):
            calls.append((name, params))
            if isinstance(params, dict) and params.get("master_cli") is True:
                raise GatewayError("upstream_device_error", "Internal master claims are refused.", 502)
            if name in {"get_setting", "iscope_get_app_state"}:
                self.fail("Preparation must not use broad getters that stall the real S30 Pro")
            return {"result": 0, "code": 0}
        self.reader.method = method
        deadline = datetime.now(timezone.utc) + timedelta(minutes=5)
        run = {"id": self.run_id, "target": command()["target"], "endsAt": deadline.isoformat()}
        prepared = self.reader.prepare(run)
        self.assertEqual(calls, [])
        self.assertGreater(prepared["durationSeconds"], 60)
        self.assertLessEqual(datetime.fromisoformat(prepared["endsAt"]), deadline - timedelta(seconds=30))
        self.assertEqual(prepared["exposureSeconds"], 0)
        self.reader.start(prepared)
        self.assertEqual(calls[-2], ("set_setting", {"viewplan_gohome": False}))
        self.assertEqual(calls[-1][0], "set_view_plan")
        plan = calls[-1][1]
        self.assertEqual(plan["plan_name"], "SS-" + self.run_id)
        self.assertEqual(plan["list"][0]["alias_name"], plan["plan_name"])
        self.assertEqual(plan["list"][0]["target_name"], plan["plan_name"])
        self.assertEqual(prepared["planConnectionId"], self.connection)
        self.assertEqual(prepared["eventBaselineSequence"], 0)
        self.assertEqual(len(plan["list"]), 1)
        self.assertEqual(plan["list"][0]["camera_mode"], "tele")
        self.assertFalse(plan["viewplan_gohome"])
        self.assertNotIn("start_mosaic", str(calls))

    def test_prepare_persists_fixed_cache_baseline_without_native_getters(self):
        self.reader.check_clock = lambda: datetime.now(ZoneInfo("America/Chicago"))
        calls = []
        marks = {"_gatewayConnectionId": self.connection, "_gatewayEventConnectionId": self.connection}
        sequences = {"ViewPlan": 4, "Target": 7, "View": 9, "Stack": 8}
        def action(name, params=None):
            self.assertEqual(name, "get_event_state")
            event = params["event_name"]; calls.append(event)
            return {"result": {**marks, "Event": event, "_gatewayEventSequence": sequences[event]}}
        self.reader.action = action
        self.reader.method = lambda *_: self.fail("Baseline must not issue a native getter")
        run = {"id": self.run_id, "target": command()["target"],
               "endsAt": (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()}
        prepared = self.reader.prepare(run)
        self.assertEqual(prepared["eventBaselineSequence"], 9)
        self.assertEqual(prepared["planConnectionId"], self.connection)
        self.assertEqual(calls, ["ViewPlan", "Target", "View", "Stack", "ViewPlan"])

    def test_prepare_rejects_epoch_change_and_malformed_current_receipt_before_submission(self):
        self.reader.check_clock = lambda: datetime.now(ZoneInfo("America/Chicago"))
        for damaged in ("epoch", "receipt"):
            reads = 0
            def action(name, params=None):
                nonlocal reads
                reads += 1
                event = params["event_name"]
                return {"result": {"Event": event, "_gatewayConnectionId": str(uuid4()) if damaged == "epoch" and reads == 5 else self.connection,
                    "_gatewayEventConnectionId": self.connection, "_gatewayEventSequence": True if damaged == "receipt" and event == "Target" else reads}}
            self.reader.action = action
            self.reader.method = lambda *_: self.fail("Rejected baseline must not submit native work")
            run = {"id": self.run_id, "target": command()["target"],
                   "endsAt": (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()}
            with self.subTest(damaged=damaged), self.assertRaises(GatewayError): self.reader.prepare(run)
            self.assertNotIn("eventBaselineSequence", run)

    def plan_fixture(self):
        plan = {"Event": "ViewPlan", "_gatewayConnectionId": self.connection, "_gatewayEventConnectionId": self.connection,
                "_gatewayEventSequence": 1, "state": "working", "plan": {"plan_name": "SS-" + self.run_id, "list": [{"state": "working"}]}}
        self.event = plan
        view = {"state": "working", "target_name": "SS-" + self.run_id, "stage": "Stack", "Stack": {"state": "working", "stacked_frame": 3}}
        self.working = True
        self.calls = []
        self.run["devicePlan"] = {"list": [{"target_id": 10}]}
        markers = {"_gatewayConnectionId": self.connection, "_gatewayEventConnectionId": self.connection,
                   "_gatewayPlanIntervalSequence": 1, "_gatewayTargetIntervalSequence": 2, "_gatewayViewIntervalSequence": 3}
        plan.update({key: value for key, value in markers.items() if "IntervalSequence" in key})
        view.update(Event="View", _gatewayEventSequence=3, **markers)
        cached = {"View": view, "Target": {**markers, "Event": "Target", "state": "working", "camera_mode": "tele", "target_id": 10, "_gatewayEventSequence": 2},
                  "Stack": {**markers, "Event": "Stack", "state": "working", "stacked_frame": 3, "_gatewayEventSequence": 4}}
        self.reader._event = lambda name: self.event if name == "ViewPlan" else cached[name]
        def method(name, params=None):
            self.calls.append((name, params))
            if name == "test_connection": return {"code": 0, "result": "server connected!"}
            if name == "iscope_get_app_state": self.fail("The real device's broad getter blocks; it must never be called")
            if name == "is_func_work":
                self.assertEqual(params, {"keys": ["ViewPlan"]})
                return {"code": 0, "result": self.working}
            if name == "get_view_state": return {"code": 0, "result": {"View": view}}
            if name == "stop_func":
                plan["state"] = "cancel"
                self.working = False
                view.update(state="cancel", Stack={"state": "cancel"})
            return {"result": 0, "code": 0}
        self.reader.method = method
        return plan, view

    def test_plan_state_is_physical_and_target_failures_are_not_completion(self):
        plan, view = self.plan_fixture()
        self.assertEqual(self.reader.schedule(self.run)["schedule_id"], self.run_id)
        self.assertTrue(self.reader.events()["scheduler"]["is_stacking"])
        with self.assertRaises(GatewayError): self.reader.stop(str(uuid4()))
        self.reader.stop(self.run_id)
        self.assertTrue(self.reader.stopped())
        self.assertEqual(self.reader.schedule(self.run)["state"], "stopped")
        plan["state"] = "complete"
        plan["plan"]["list"][0] = {"state": "fail", "code": 513}
        result = self.reader.schedule(self.run)
        self.assertEqual(result["state"], "stopped")
        self.assertEqual(result["targetCode"], 513)
        self.assertEqual(result["targetState"], "fail")
        plan["plan"]["list"][0] = {"state": "complete"}
        self.assertEqual(self.reader.schedule(self.run)["state"], "complete")
        plan["code"] = 513
        result = self.reader.schedule(self.run)
        self.assertEqual(result["state"], "stopped")
        self.assertEqual(result["planCode"], 513)
        plan.update(code=0, state="idle")
        with self.assertRaises(GatewayError): self.reader.schedule(self.run)

    def test_idle_preflight_ignores_previous_owned_event_but_blocks_external_work(self):
        plan, view = self.plan_fixture()
        self.assertEqual(self.reader.schedule()["state"], "working")
        self.working = False
        view.update(state="cancel", Stack={"state": "cancel"})
        self.assertEqual(self.reader.schedule()["state"], "stopped")
        plan["plan"]["plan_name"] = "an external native plan"
        self.working = True
        self.assertEqual(self.reader.schedule()["state"], "working")
        self.assertEqual([call[0] for call in self.calls], ["is_func_work", "get_view_state"] * 3)

    def test_missing_and_stale_plan_events_cannot_become_completion(self):
        plan, view = self.plan_fixture()
        self.working = False
        view.update(state="cancel", Stack={"state": "cancel"})
        self.event = {"_gatewayConnectionId": self.connection, "_gatewayEventConnectionId": None}
        with self.assertRaises(GatewayError): self.reader.schedule(self.run)
        plan.update(state="complete", _gatewayConnectionId=str(uuid4()))
        plan["plan"]["list"] = [{"state": "complete", "code": 0}]
        self.event = plan
        with self.assertRaises(GatewayError): self.reader.schedule(self.run)
        plan["_gatewayEventConnectionId"] = plan["_gatewayConnectionId"]
        self.assertEqual(self.reader.schedule(self.run)["state"], "complete")

    def test_reconnected_working_event_and_foreign_plan_cannot_claim_owned_run(self):
        plan, view = self.plan_fixture()
        plan["_gatewayConnectionId"] = plan["_gatewayEventConnectionId"] = str(uuid4())
        with self.assertRaises(GatewayError): self.reader.schedule(self.run)
        plan["_gatewayConnectionId"] = plan["_gatewayEventConnectionId"] = self.connection
        plan["plan"]["plan_name"] = "SS-" + str(uuid4())
        with self.assertRaises(GatewayError): self.reader.schedule(self.run)

    def test_cached_terminal_event_requires_fresh_physical_idle_and_target_progress_identity(self):
        plan, view = self.plan_fixture()
        self.reader.schedule(self.run)
        view["target_name"] = "another telescope target"
        self.assertEqual(self.reader.events()["Stack"], {})
        plan.update(state="complete")
        plan["plan"]["list"] = [{"state": "complete", "code": 0}]
        with self.assertRaises(GatewayError): self.reader.schedule(self.run)
        self.working = False
        with self.assertRaises(GatewayError): self.reader.schedule(self.run)
        view.update(state="cancel", Stack={"state": "cancel"})
        self.assertEqual(self.reader.schedule(self.run)["state"], "complete")

    def test_clock_check_never_sets_the_device_clock(self):
        now = datetime.now(ZoneInfo("America/Chicago"))
        clock = dict(zip(("year", "mon", "day", "hour", "min", "sec"), (now.year, now.month, now.day, now.hour, now.minute, now.second)))
        clock["time_zone"] = "America/Chicago"
        calls = []
        self.reader.method = lambda name, params=None: calls.append(name) or {"result": clock}
        self.reader.check_clock()
        self.assertEqual(calls, ["pi_get_time"])
        clock["time_zone"] = "UTC"
        with self.assertRaises(GatewayError): self.reader.check_clock()
        clock["time_zone"] = "America/Chicago"
        clock["year"] -= 1
        with self.assertRaises(GatewayError): self.reader.check_clock()

    def test_precession_preserves_j2000_and_returns_finite_present_coordinates(self):
        epoch = datetime(2000, 1, 1, 12, tzinfo=timezone.utc).timestamp()
        ra, dec = precess_j2000(.712, 41.269, epoch)
        self.assertAlmostEqual(ra, .712, places=9)
        self.assertAlmostEqual(dec, 41.269, places=9)
        ra, dec = precess_j2000(.712, 41.269, time.time())
        self.assertTrue(0 <= ra < 24 and -90 <= dec <= 90)


class ExpiredStopRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.reader = DevicePlanReader("http://127.0.0.1:5555")
        self.run_id, self.connection = str(uuid4()), str(uuid4())
        self.run = {"id": self.run_id, "state": "unknown", "frames": 1,
                    "captureAvailable": False, "previewAvailable": False,
                    "startedAt": (datetime.now(timezone.utc) - timedelta(minutes=6)).isoformat(),
                    "endsAt": (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat(),
                    "planConnectionId": str(uuid4())}
        self.event = {"_gatewayConnectionId": self.connection, "_gatewayEventConnectionId": None}
        self.epochs = []
        self.working = False
        self.view = {"state": "complete", "target_name": "SS-" + self.run_id,
                     "Stack": {"state": "complete", "stacked_frame": 1}}
        self.calls, self.overrides = [], {}

        def action(name, params=None):
            self.assertEqual((name, params), ("get_event_state", {"event_name": "ViewPlan"}))
            event = dict(self.event)
            if self.epochs:
                event["_gatewayConnectionId"] = self.epochs.pop(0)
            return {"result": event}

        def method(name, params=None):
            self.calls.append((name, params))
            if name in self.overrides:
                return self.overrides[name]
            if name == "is_func_work":
                self.assertEqual(params, {"keys": ["ViewPlan"]})
                return {"code": 0, "result": self.working}
            if name == "get_view_state":
                return {"code": 0, "result": {"View": self.view}}
            self.assertIn(name, {"stop_func", "iscope_stop_view"})
            return {"code": 0, "result": 0}

        self.reader.action, self.reader.method = action, method

    def stop_calls(self):
        return [call for call in self.calls if call[0] in {"stop_func", "iscope_stop_view"}]

    def test_explicit_abort_requires_acknowledgements_and_retains_event_truth(self):
        before = dict(self.event)
        self.assertEqual(self.reader.abort_expired(self.run), "explicit_verified_abort")
        self.assertEqual(self.stop_calls(), [("stop_func", {"name": "ViewPlan"}), ("iscope_stop_view", None)])
        self.assertEqual([call[0] for call in self.calls].count("is_func_work"), 2)
        self.assertEqual([call[0] for call in self.calls].count("get_view_state"), 2)
        self.assertEqual(self.event, before)
        self.assertIsNone(self.reader._plan)
        self.assertEqual(self.run["state"], "unknown")

    def test_explicit_abort_rejects_unexpired_wrong_target_active_view_and_epoch_change(self):
        cases = ("unexpired", "wrong_target", "missing_target", "working", "worker", "invalid_worker", "malformed_worker", "malformed_view", "foreign_plan", "epoch")
        for case in cases:
            with self.subTest(case=case):
                self.setUp()
                if case == "unexpired":
                    self.run["endsAt"] = (datetime.now(timezone.utc) + timedelta(minutes=1)).isoformat()
                elif case == "wrong_target": self.view["target_name"] = "another target"
                elif case == "missing_target": self.view.pop("target_name")
                elif case == "working": self.working = True
                elif case == "worker": self.view["AutoGoto"] = {"state": "working"}
                elif case == "invalid_worker": self.view["AutoFocus"] = {"state": "unknown"}
                elif case == "malformed_worker": self.view["AutoFocus"] = {"state": []}
                elif case == "malformed_view": self.view["state"] = []
                elif case == "foreign_plan":
                    self.event.update(Event="ViewPlan", _gatewayEventConnectionId=self.connection,
                                      plan={"plan_name": "SS-" + str(uuid4())})
                elif case == "epoch": self.epochs = [self.connection, str(uuid4())]
                with self.assertRaises(GatewayError): self.reader.abort_expired(self.run)
                self.assertEqual(self.stop_calls(), [])

    def test_full_stop_may_clear_target_but_cannot_change_to_another_target(self):
        for target in (None, "", "another target"):
            with self.subTest(target=target):
                self.setUp()
                original = self.reader.method
                def method(name, params=None):
                    response = original(name, params)
                    if name == "iscope_stop_view": self.view["target_name"] = target
                    return response
                self.reader.method = method
                if target == "another target":
                    with self.assertRaises(GatewayError): self.reader.abort_expired(self.run)
                else:
                    self.assertEqual(self.reader.abort_expired(self.run), "explicit_verified_abort")

    def test_missing_native_codes_failed_stops_and_post_stop_reconnect_fail_closed(self):
        cases = (("is_func_work", {"result": False}), ("get_view_state", None),
                 ("stop_func", {"code": 1, "result": 0}), ("stop_func", {"code": False, "result": 0}),
                 ("iscope_stop_view", {"code": 0}), ("iscope_stop_view", {"code": 0, "result": False}))
        for method, response in cases:
            with self.subTest(method=method, response=response):
                self.setUp()
                self.overrides[method] = response
                with self.assertRaises(GatewayError): self.reader.abort_expired(self.run)
                self.assertEqual(self.run["state"], "unknown")
        self.setUp()
        self.epochs = [self.connection, self.connection, str(uuid4())]
        with self.assertRaises(GatewayError): self.reader.abort_expired(self.run)
        self.assertEqual(len(self.stop_calls()), 2)

    def test_gateway_stop_entry_point_records_abort_not_completion_and_replays_no_physical_action(self):
        with tempfile.TemporaryDirectory() as directory:
            journal = Journal(str(Path(directory) / "gateway.sqlite"))
            journal.save_run(self.run)
            controller = LiveController(self.reader, journal, None, None)
            app = Gateway(TOKEN, self.reader, journal, controller=controller)
            payload = json.dumps(command(kind="stop")).encode()
            result = app.handle("POST", "/commands", "Bearer " + TOKEN, payload)
            self.assertEqual((result[0], result[1]["status"]), (200, "completed"))
            saved = journal.run(self.run_id)
            self.assertEqual(saved["state"], "stopped")
            self.assertEqual(saved["stopSource"], "explicit_verified_abort")
            self.assertFalse(saved["captureAvailable"])
            self.assertNotIn("nativeState", saved)
            self.assertEqual(app.handle("POST", "/commands", "Bearer " + TOKEN, payload), result)
            self.assertEqual(len(self.stop_calls()), 2)

    def test_monitor_shutdown_and_failed_explicit_checks_never_infer_completion(self):
        with tempfile.TemporaryDirectory() as directory:
            journal = Journal(str(Path(directory) / "gateway.sqlite"))
            journal.save_run(self.run)
            controller = LiveController(self.reader, journal, None, None)
            controller.tick()
            controller.shutdown()
            self.assertEqual(journal.run(self.run_id)["state"], "unknown")
            self.assertEqual(self.stop_calls(), [])
            self.view["target_name"] = "another target"
            app = Gateway(TOKEN, self.reader, journal, controller=controller)
            result = app.handle("POST", "/commands", "Bearer " + TOKEN, json.dumps(command(kind="stop")).encode())
            self.assertEqual((result[0], result[1]["status"]), (503, "unknown"))
            self.assertEqual(journal.run(self.run_id)["state"], "unknown")
            self.assertEqual(self.stop_calls(), [])


class ArchiveImageTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.images = TelescopeImages(str(Path(self.tmp.name) / "journal.sqlite"))
        self.body = b"\xff\xd8real-archive-fixture\xff\xd9"
        self.headers = {"Content-Type": "image/jpeg", "Last-Modified": "Wed, 25 Nov 2026 23:45:00 GMT"}
        self.requests = []
        owner = self
        class Response(BytesIO):
            def __init__(self):
                super().__init__(owner.body)
                self.headers = owner.headers
        class Opener:
            def open(self, request, timeout):
                owner.requests.append((request.full_url, timeout))
                return Response()
        self.images._opener = Opener()

    def tearDown(self): self.tmp.cleanup()

    def test_archive_uses_only_the_forced_private_port_and_safe_file_headers(self):
        result = self.images.latest_archive({"url": "http://127.0.0.1//Seestar/Andromeda Galaxy/Stacked_M31.jpg", "name": "bad\r\nheader"})
        self.assertEqual(self.requests[0][0], "http://127.0.0.1:8081/Seestar/Andromeda%20Galaxy/Stacked_M31.jpg")
        self.assertEqual(result.data, self.body)
        self.assertEqual(result.content_type, "image/jpeg")
        self.assertEqual(result.headers["X-Seestar-Image-Name"], "Stacked_M31.jpg")
        self.assertEqual(result.headers["X-Seestar-Image-Source"], "telescope-archive")
        self.assertEqual(result.headers["Last-Modified"], self.headers["Last-Modified"])
        self.headers.pop("Last-Modified")
        self.assertNotIn("Last-Modified", self.images.latest_archive({"url": "http://localhost/Seestar/frame.jpg"}).headers)

    def test_archive_never_fetches_arbitrary_hosts_or_escaped_paths(self):
        urls = ["https://127.0.0.1/a.jpg", "http://example.com/a.jpg", "http://127.0.0.1.evil.invalid/a.jpg", "http://127.0.0.1:8099/a.jpg", "http://user:pass@127.0.0.1/a.jpg", "http://127.0.0.1/../a.jpg", "http://127.0.0.1/%2e%2e/a.jpg", "http://127.0.0.1/%252e%252e/a.jpg", "http://127.0.0.1/a.jpg?secret=anything", "http://127.0.0.1/a.jpg#fragment", "http://127.0.0.1/a%0d%0a.jpg", "http://127.0.0.1/a%5c..%5cb.jpg", "http://127.0.0.1/not-a-jpeg.html"]
        for url in urls:
            with self.subTest(url=url), self.assertRaises(GatewayError): self.images.latest_archive({"url": url})
        self.assertEqual(self.requests, [])
        with self.assertRaises(ValueError): TelescopeImages(str(Path(self.tmp.name) / "other.sqlite"), telescope_origin="http://external.invalid")

    def test_archive_rejects_nonimages_and_bounds_transfer_size(self):
        for data in (b"<html>private error</html>", b"\xff\xd8truncated", b"\xff\xd8" + b"x" * MAX_ARCHIVE_BODY + b"\xff\xd9"):
            self.body = data
            with self.assertRaises(GatewayError): self.images.latest_archive({"url": "http://127.0.0.1/Seestar/frame.jpg"})
        self.body = b"\xff\xd8ok\xff\xd9"
        self.headers["Content-Length"] = str(MAX_ARCHIVE_BODY + 1)
        with self.assertRaises(GatewayError): self.images.latest_archive({"url": "http://127.0.0.1/Seestar/frame.jpg"})

    def test_latest_image_endpoint_is_authenticated_local_only_and_requires_no_roof(self):
        journal = Journal(str(Path(self.tmp.name) / "commands.sqlite"))
        reader = StubReader()
        def forbidden(*_args, **_kwargs): raise AssertionError("Idle latest image must never read the native telescope")
        reader.last_image = reader.method = reader.connected = reader.run_image = forbidden
        class Safety:
            def status(self): raise AssertionError("Archive image must not require roof telemetry")
        controller = LiveController(reader, journal, Safety(), self.images, live_enabled=False)
        app = Gateway(TOKEN, reader, journal, controller=controller)
        status, _, _ = http_request(app, "GET", "/latest-image", authorized=False)
        self.assertEqual(status, 401)
        status, _, _ = http_request(app, "GET", "/latest-image")
        self.assertEqual(status, 404)
        run_id = str(uuid4())
        self.images.save(run_id, self.body)
        run = {"id": run_id, "state": "stacking", "startedAt": datetime.now(timezone.utc).isoformat(), "captureAvailable": True}
        journal.save_run(run)
        self.assertEqual(http_request(app, "GET", "/latest-image")[0], 404)
        run["state"] = "completed"
        journal.save_run(run)
        status, headers, body = http_request(app, "GET", "/latest-image")
        self.assertEqual(status, 200)
        self.assertEqual(body, self.body)
        self.assertEqual(headers["Content-Type"], "image/jpeg")
        self.assertEqual(headers["X-Seestar-Image-Name"], "seestar-" + run_id + ".jpg")
        self.assertEqual(self.requests, [])
        self.assertEqual(len(journal.runs()), 1)
        with journal.connect() as db: self.assertEqual(db.execute("SELECT COUNT(*) FROM commands").fetchone()[0], 0)


class BridgeLifecycleTests(unittest.TestCase):
    def test_lifecycle_client_uses_the_real_supervisor_empty_body_contract(self):
        import importlib.util
        from urllib.error import HTTPError
        source = Path(__file__).resolve().parents[1] / "bridge" / "supervisor.py"
        spec = importlib.util.spec_from_file_location("bridge_lifecycle_contract", source)
        supervisor = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(supervisor)
        class Components:
            state = "running"
            start_calls = stop_calls = 0
            def status(self): return {"state": self.state}
            def start(self):
                self.start_calls += 1
                self.state = "starting"
                return True
            def stop(self):
                self.stop_calls += 1
                self.state = "stopping"
                return True
        components = Components()
        requests = []
        class Opener:
            def open(self, request, timeout):
                body = request.data if request.data is not None else b""
                requests.append((request.get_method(), request.selector, request.data))
                raw = (f"{request.get_method()} {request.selector} HTTP/1.1\r\nHost: localhost\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n").encode() + body
                connection = MemorySocket(raw)
                supervisor.control_handler(components)(connection, ("127.0.0.1", 10000), object())
                headers, content = bytes(connection.output).split(b"\r\n\r\n", 1)
                status = int(headers.split(b" ")[1])
                if status >= 400:
                    raise HTTPError(request.full_url, status, "Rejected by actual supervisor handler", None, None)
                return BytesIO(content)
        client = BridgeLifecycle("http://127.0.0.1:8099")
        client._opener = Opener()
        self.assertEqual(client.request(), {"state": "running"})
        self.assertEqual(client.request("stop"), {"state": "stopping"})
        self.assertEqual(client.request("start"), {"state": "starting"})
        self.assertEqual(components.stop_calls, 1)
        self.assertEqual(components.start_calls, 1)
        self.assertEqual(requests, [("GET", "/status", None), ("POST", "/stop", b""), ("POST", "/start", b"")])




class DiagnosticHealthTests(unittest.TestCase):
    def test_private_health_snapshot_validates_fields_and_never_copies_extra_data(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "health.json"
            path.write_text(json.dumps({
                "is_connected": True, "get_msg_thread_alive": False,
                "heartbeat_msg_thread_alive": True, "_consecutive_sync_timeouts": 3,
                "lastSyncMethod": "get_device_state", "resultKind": "timeout",
                "interopConfigured": True, "verifyInjection": False,
                "exception": {"class": "KeyError", "file": "seestar_device.py", "line": 78,
                              "message": "private-error-message"},
                "password": "private-provider-password",
            }))
            safe = adapter_health_snapshot(path)
            self.assertEqual(safe["resultKind"], "timeout")
            self.assertEqual(safe["exception"], {"class": "KeyError", "file": "seestar_device.py", "line": 78})
            self.assertFalse(safe["get_msg_thread_alive"])
            self.assertNotIn("private", json.dumps(safe))
            path.write_text("not JSON")
            self.assertEqual(adapter_health_snapshot(path), {"available": False})
            path.write_text(" " * 8193)
            self.assertEqual(adapter_health_snapshot(path), {"available": False})


if __name__ == "__main__":
    unittest.main()
