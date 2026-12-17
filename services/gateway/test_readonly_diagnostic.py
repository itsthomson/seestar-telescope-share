"""One-shot operator diagnostics use mocks only and never reach a telescope."""
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO, StringIO
import json
from pathlib import Path
import sqlite3
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
from urllib.parse import parse_qs
from uuid import uuid4

from gateway import (AlpacaReader, DevicePlanReader, GatewayError, Journal, LiveController,
                     READONLY_DIAGNOSTIC_TIMEOUT, parse_readonly_diagnostic_id, utc_now)


class ReadonlyDiagnosticTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.path = str(Path(self.temporary.name) / "gateway.sqlite")
        self.journal = Journal(self.path)
        self.identifier = str(uuid4())
        self.epoch = str(uuid4())
        self.private = "private-account-serial-target-payload"

    def tearDown(self):
        self.temporary.cleanup()

    def controller(self, identifier="configured", **changes):
        reader = DevicePlanReader("http://127.0.0.1:5555", timeout=123)
        reader.connection_id = Mock(return_value=self.epoch)
        reader.method = Mock(side_effect=[
            {"code": 0, "result": {"path": self.private, "list": []}},
            {"code": 0, "result": "server connected!"},
        ])
        configured = self.identifier if identifier == "configured" else identifier
        controller = LiveController(reader, self.journal, None, None, bridge=Mock(),
                                    readonly_diagnostic_id=configured, **changes)
        controller._identity = {"model": "Seestar S30 Pro", "firmware": 2975,
                                "controlMode": "device-plan", "clockTimeZone": "America/Chicago"}
        controller._identity_epoch = self.epoch
        controller._identity_at = time.time()
        controller._status_at = time.time()
        controller._status_cache = {"connected": True, "bridge": {"state": "running", "transport": "cloud"}}
        return controller

    def execute(self, controller):
        output = StringIO()
        with patch("sys.stdout", output):
            controller._run_readonly_diagnostic()
        return output.getvalue()

    def test_default_is_off_even_with_a_healthy_native_connection(self):
        controller = self.controller(identifier=None)
        self.assertEqual(self.execute(controller), "")
        controller.reader.connection_id.assert_not_called()
        controller.reader.method.assert_not_called()
        with self.journal.connect() as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM readonly_diagnostics").fetchone()[0], 0)
        self.assertIsNone(parse_readonly_diagnostic_id(""))

    def test_malformed_operator_id_fails_closed_without_echoing_input(self):
        for invalid in (" ", self.identifier.upper(), "private-invalid-input", 1, [], {}):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError) as error:
                self.controller(identifier=invalid)
            self.assertNotIn("private-invalid-input", str(error.exception))

    def test_configuration_and_completed_status_preconditions_send_no_native_rpc(self):
        changes = (
            lambda c: setattr(c, "transport_mode", "starfront-wireguard"),
            lambda c: setattr(c, "live_enabled", True),
            lambda c: setattr(c, "preview_reader", object()),
            lambda c: setattr(c, "reader", AlpacaReader("http://127.0.0.1:5555")),
            lambda c: setattr(c, "_status_cache", None),
            lambda c: c._status_cache.update(connected=False),
            lambda c: setattr(c, "bridge", None),
            lambda c: c._status_cache.update(bridge={"state": "starting"}),
            lambda c: c._status_cache.update(bridge={"state": "running", "transport": "starfront-wireguard"}),
            lambda c: setattr(c, "_status_at", time.time() - 16),
            lambda c: setattr(c, "_status_at", time.time() + 60),
            lambda c: setattr(c, "_identity", None),
            lambda c: setattr(c, "_identity_epoch", None),
            lambda c: setattr(c, "_identity_at", time.time() - 61),
            lambda c: setattr(c, "_identity_at", time.time() + 60),
            lambda c: setattr(c, "_identity_epoch", str(uuid4())),
            lambda c: c._stopping.set(),
        )
        for change in changes:
            with self.subTest(change=change):
                controller = self.controller()
                native = controller.reader.method
                change(controller)
                summary = json.loads(self.execute(controller))
                self.assertEqual(summary["event"], "telescope_readonly_diagnostic_pending")
                native.assert_not_called()
                self.assertIsNone(self.journal.readonly_diagnostic(self.identifier))

    def test_identity_epoch_read_failure_never_claims_or_calls_a_native_getter(self):
        controller = self.controller()
        controller.reader.connection_id.side_effect = GatewayError("event_connection_unconfirmed", self.private)
        self.execute(controller)
        controller.reader.method.assert_not_called()
        self.assertIsNone(self.journal.readonly_diagnostic(self.identifier))

    def test_any_unresolved_run_in_full_table_blocks_the_probe_without_changing_it(self):
        old = {"id": str(uuid4()), "state": "unknown", "startedAt": "2020-01-01T00:00:00Z"}
        self.journal.save_run(old)
        for _ in range(61):
            self.journal.save_run({"id": str(uuid4()), "state": "completed", "startedAt": utc_now()})
        self.assertFalse(any(run["id"] == old["id"] for run in self.journal.runs()))
        controller = self.controller()
        pending = json.loads(self.execute(controller))
        self.assertEqual(pending["reason"], "run_unresolved")
        controller.reader.method.assert_not_called()
        self.assertEqual(self.journal.run(old["id"]), old)
        self.assertIsNone(self.journal.readonly_diagnostic(self.identifier))

    def test_pending_reason_is_fixed_redacted_and_emitted_at_most_once_per_minute(self):
        controller = self.controller()
        controller._identity_epoch = str(uuid4())
        output = StringIO()
        with patch("gateway.time.monotonic", side_effect=[0, 59, 60]), patch("sys.stdout", output):
            controller._run_readonly_diagnostic()
            controller._run_readonly_diagnostic()
            controller._run_readonly_diagnostic()
        records = [json.loads(line) for line in output.getvalue().splitlines()]
        self.assertEqual(records, [{"event": "telescope_readonly_diagnostic_pending",
                                    "reason": "identity_connection_changed"}] * 2)
        self.assertNotIn(self.identifier, output.getvalue())
        self.assertNotIn(self.private, output.getvalue())
        controller.reader.method.assert_not_called()

    def test_claim_is_committed_before_getter_and_log_contains_only_fixed_summary(self):
        controller = self.controller()
        first = {"code": 0, "result": {"path": self.private, "list": []}}

        def native(method, **kwargs):
            self.assertEqual(self.journal.readonly_diagnostic(self.identifier)["state"], "claimed")
            self.assertEqual(kwargs, {"timeout": READONLY_DIAGNOSTIC_TIMEOUT})
            return first if method == "get_albums" else {"code": 0, "result": "server connected!"}

        controller.reader.method.side_effect = native
        output = self.execute(controller)
        summary = json.loads(output)
        self.assertEqual(summary["event"], "telescope_readonly_diagnostic")
        self.assertEqual(summary["outcome"], "native_ok")
        self.assertEqual(summary["postProbe"], "native_ok")
        self.assertEqual(summary["responseJsonBytes"], len(json.dumps(first, separators=(",", ":")).encode()))
        self.assertEqual(set(summary), {"event", "getter", "outcome", "elapsedMs", "responseJsonBytes",
                                        "postProbe", "postElapsedMs", "postResponseJsonBytes", "kernelIngress"})
        self.assertNotIn(self.private, output)
        self.assertNotIn(self.epoch, output)
        self.assertNotIn(self.identifier, output)
        self.assertEqual([call.args[0] for call in controller.reader.method.call_args_list],
                         ["get_albums", "test_connection"])
        self.assertEqual(controller.reader.timeout, 123)
        record = self.journal.readonly_diagnostic(self.identifier)
        self.assertEqual(record["state"], "finished")
        self.assertEqual(record["summary"], {key: value for key, value in summary.items() if key != "event"})
        self.assertEqual(self.execute(controller), "")
        self.assertEqual(controller.reader.method.call_count, 2)

    def test_two_concurrent_controllers_claim_only_once(self):
        controllers = [self.controller(), self.controller()]
        barrier = threading.Barrier(2)

        def run(controller):
            barrier.wait()
            controller._run_readonly_diagnostic()

        with patch("sys.stdout", StringIO()) as output, ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(run, controllers))
        self.assertEqual(sum(c.reader.method.call_count for c in controllers), 2)
        self.assertEqual(len(output.getvalue().splitlines()), 1)
        self.assertEqual(self.journal.readonly_diagnostic(self.identifier)["state"], "finished")

    def test_previously_claimed_or_finished_id_never_replays_after_reloading_journal(self):
        self.assertEqual(self.journal.claim_readonly_diagnostic(self.identifier), "claimed")
        for finished in (False, True):
            if finished:
                self.journal.finish_readonly_diagnostic(self.identifier, {"outcome": "timeout"})
            self.journal = Journal(self.path)
            controller = self.controller()
            self.assertEqual(self.execute(controller), "")
            controller.reader.method.assert_not_called()

    def test_process_crash_after_claim_leaves_unknown_and_cannot_replay(self):
        controller = self.controller()
        controller.reader.method.side_effect = SystemExit(self.private)
        with self.assertRaises(SystemExit):
            self.execute(controller)
        self.assertEqual(self.journal.readonly_diagnostic(self.identifier),
                         {"state": "claimed", "summary": {"outcome": "unknown"}})
        restarted = self.controller()
        self.assertEqual(self.execute(restarted), "")
        restarted.reader.method.assert_not_called()

    def test_failed_durable_claim_sends_nothing(self):
        controller = self.controller()
        with patch.object(self.journal, "claim_readonly_diagnostic", side_effect=sqlite3.OperationalError(self.private)):
            with self.assertRaises(sqlite3.OperationalError):
                self.execute(controller)
        controller.reader.method.assert_not_called()

    def test_monitor_executes_configured_probe_after_completed_status(self):
        controller = self.controller()
        controller.tick = Mock()
        controller._read_status = Mock(return_value=controller._status_cache)
        controller._log_status_summary = Mock()
        controller._status_at = 0

        def native(method, **kwargs):
            if method == "test_connection":
                controller._stopping.set()
                return {"code": 0, "result": "server connected!"}
            return {"code": 0, "result": {}}

        controller.reader.method.side_effect = native
        with patch("sys.stdout", StringIO()):
            controller.start_monitor()
            controller._thread.join(1)
        self.assertFalse(controller._thread.is_alive())
        self.assertEqual(controller._read_status.call_count, 1)
        self.assertEqual(self.journal.readonly_diagnostic(self.identifier)["state"], "finished")
        self.assertEqual([call.args[0] for call in controller.reader.method.call_args_list],
                         ["get_albums", "test_connection"])

    def test_timeout_or_error_never_triggers_post_probe_and_never_repeats(self):
        cases = (
            (GatewayError("telescope_timeout", self.private), "timeout"),
            (TimeoutError(self.private), "timeout"),
            (GatewayError("upstream_unavailable", self.private), "unavailable"),
            (GatewayError("upstream_response_too_large", self.private), "response_too_large"),
            (GatewayError("upstream_device_error", self.private), "device_error"),
            (RuntimeError(self.private), "error"),
        )
        for error, outcome in cases:
            with self.subTest(outcome=outcome):
                self.identifier = str(uuid4())
                controller = self.controller()
                controller.reader.method.side_effect = error
                output = self.execute(controller)
                summary = json.loads(output)
                self.assertEqual(summary["outcome"], outcome)
                self.assertEqual(summary["postProbe"], "not_sent")
                self.assertEqual(summary["responseJsonBytes"], 0)
                self.assertNotIn(self.private, output)
                self.assertEqual(controller.reader.method.call_count, 1)
                self.execute(controller)
                self.assertEqual(controller.reader.method.call_count, 1)
                restarted = self.controller()
                self.execute(restarted)
                restarted.reader.method.assert_not_called()

    def test_non_native_reply_does_not_count_as_completion_or_trigger_post_probe(self):
        for reply in ({"code": False, "result": 0}, {"result": self.private}, [], None):
            self.identifier = str(uuid4())
            controller = self.controller()
            controller.reader.method.side_effect = None
            controller.reader.method.return_value = reply
            summary = json.loads(self.execute(controller))
            self.assertEqual(summary["outcome"], "invalid_response")
            self.assertEqual(summary["postProbe"], "not_sent")
            self.assertEqual(controller.reader.method.call_count, 1)

    def test_post_probe_timeout_is_recorded_once_without_retrying_either_getter(self):
        controller = self.controller()
        controller.reader.method.side_effect = [{"code": 0, "result": {}}, TimeoutError(self.private)]
        summary = json.loads(self.execute(controller))
        self.assertEqual(summary["outcome"], "native_ok")
        self.assertEqual(summary["postProbe"], "timeout")
        self.execute(controller)
        self.assertEqual(controller.reader.method.call_count, 2)

    def test_reconnect_after_getter_prevents_the_post_probe_on_unverified_epoch(self):
        controller = self.controller()
        controller.reader.connection_id.side_effect = [self.epoch, str(uuid4())]
        summary = json.loads(self.execute(controller))
        self.assertEqual(summary["outcome"], "native_ok")
        self.assertEqual(summary["postProbe"], "connection_changed")
        self.assertEqual(controller.reader.method.call_count, 1)

    def test_reconnect_during_post_probe_cannot_confirm_original_connection(self):
        controller = self.controller()
        controller.reader.connection_id.side_effect = [self.epoch, self.epoch, str(uuid4())]
        summary = json.loads(self.execute(controller))
        self.assertEqual(summary["outcome"], "native_ok")
        self.assertEqual(summary["postProbe"], "connection_changed")
        self.assertEqual(controller.reader.method.call_count, 2)

    def test_diagnostic_uses_bounded_per_call_http_timeout_without_mutating_reader(self):
        controller = self.controller()
        reader = DevicePlanReader("http://127.0.0.1:5555", timeout=123)
        reader.connection_id = Mock(return_value=self.epoch)
        replies = [{"code": 0, "result": {"path": self.private, "list": []}},
                   {"code": 0, "result": "server connected!"}]
        reader._opener = Mock()
        reader._opener.open.side_effect = [BytesIO(json.dumps({"ErrorNumber": 0, "Value": json.dumps(reply)}).encode())
                                          for reply in replies]
        controller.reader = reader
        summary = json.loads(self.execute(controller))
        self.assertEqual(summary["postProbe"], "native_ok")
        self.assertEqual(reader.timeout, 123)
        self.assertEqual(reader._opener.open.call_count, 2)
        for call, expected_method in zip(reader._opener.open.call_args_list, ("get_albums", "test_connection")):
            self.assertEqual(call.kwargs, {"timeout": 15})
            fields = parse_qs(call.args[0].data.decode())
            self.assertEqual(fields["Action"], ["method_sync"])
            self.assertEqual(json.loads(fields["Parameters"][0]), {"method": expected_method})


if __name__ == "__main__":
    unittest.main()
