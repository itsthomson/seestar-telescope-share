"""Diagnostics reuse observed state and cannot disclose native response data."""
from io import StringIO
import json
import unittest
from unittest.mock import patch

from gateway import LiveController


class StatusSummaryTests(unittest.TestCase):
    def test_completed_status_is_bounded_redacted_and_emitted_at_most_once_per_minute(self):
        controller = LiveController(None, None, None, None)
        private = "private-test-account-target-run-key"
        status = {"connected": True, "ready": False, "liveControlEnabled": False,
                  "bridge": {"state": "running", "secret": private},
                  "run": {"state": "unknown", "frames": 12, "id": private, "target": private},
                  "roof": {"state": "closed", "raw": private}, "state": {"sn": private}}
        output = StringIO()
        with patch("gateway.time.monotonic", side_effect=[0, 59, 60]), patch("sys.stdout", output):
            controller._log_status_summary(status)
            controller._log_status_summary(status)
            controller._log_status_summary(status)
        lines = output.getvalue().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertNotIn(private, output.getvalue())
        self.assertEqual(json.loads(lines[0]), {
            "event": "gateway_status_summary", "connected": True, "ready": False,
            "liveControlEnabled": False, "bridgeState": "running", "runState": "unknown",
            "roofState": "closed", "frames": 12})

    def test_unexpected_values_never_become_labels_or_successful_booleans(self):
        for frames in (True, -1, 1_000_000, "private"):
            controller = LiveController(None, None, None, None)
            output = StringIO()
            with patch("sys.stdout", output):
                controller._log_status_summary({"connected": 1, "ready": "true", "liveControlEnabled": [],
                    "bridge": {"state": ["private"]}, "run": {"state": {"private": 1}, "frames": frames},
                    "roof": {"state": "private"}})
            value = json.loads(output.getvalue())
            self.assertFalse(value["connected"])
            self.assertFalse(value["ready"])
            self.assertFalse(value["liveControlEnabled"])
            self.assertEqual(value["bridgeState"], "unknown")
            self.assertEqual(value["runState"], "unknown")
            self.assertEqual(value["roofState"], "unknown")
            self.assertEqual(value["frames"], 0)

    def test_failed_monitor_tick_emits_fixed_diagnostic_without_exception_text(self):
        controller = LiveController(None, None, None, None)
        def failed_tick():
            controller._stopping.set()
            raise RuntimeError("private-native-error-payload")
        output = StringIO()
        with patch.object(controller, "tick", failed_tick), patch("sys.stdout", output):
            controller.start_monitor()
            controller._thread.join(1)
        self.assertFalse(controller._thread.is_alive())
        self.assertEqual(controller._last_error, "monitor_unavailable")
        value = json.loads(output.getvalue())
        self.assertEqual(value["reason"], "monitor_unavailable")
        self.assertNotIn("private-native-error-payload", output.getvalue())


if __name__ == "__main__":
    unittest.main()
