"""Independent-media tests use synthetic cached events and native replies only."""
import threading
import unittest

from gateway import DevicePlanReader, GatewayError
import test_media_coordination as media


class IsolatedMediaCoordinationTests(unittest.TestCase):
    timestamp = staticmethod(media.MediaCoordinationTests.timestamp)
    cache_action = media.MediaCoordinationTests.cache_action
    native_method = media.MediaCoordinationTests.native_method
    prove = media.MediaCoordinationTests.prove
    begin = media.MediaCoordinationTests.begin
    background = media.MediaCoordinationTests.background

    def setUp(self):
        media.MediaCoordinationTests.setUp(self)
        self.reader.media_isolated = True

    def test_sixty_second_media_budget_never_borrows_control_heartbeat(self):
        self.prove()
        token = self.begin()
        original = self.reader.last_actual_native_check_at
        self.assertEqual(self.timers[0].seconds, 60)
        for _ in range(2):
            self.monotonic += 20
            self.wall += 20
            self.prove()
        self.assertEqual(self.calls, ["test_connection"] * 3)
        self.assertNotEqual(self.reader.last_actual_native_check_at, original)
        self.assertTrue(self.reader.media_valid(token))
        self.reader.finish_media(token)
        self.assertTrue(self.reader.media_result_valid(token))

    def test_publication_requires_actual_success_within_five_seconds(self):
        self.prove()
        token = self.begin()
        self.monotonic += 20
        self.wall += 20
        self.assertTrue(self.reader.media_valid(token))
        self.assertFalse(self.reader.media_result_valid(token))
        self.assertEqual(len(self.calls), 1)
        self.prove()
        self.assertTrue(self.reader.media_result_valid(token))
        self.monotonic -= 1
        self.assertFalse(self.reader.media_result_valid(token))

    def test_independent_deadline_and_run_end_cancel_without_control_poll(self):
        for duration in (60, 17):
            self.run["endsAt"] = self.timestamp(self.wall + duration)
            self.prove()
            cancelled = threading.Event()
            token = self.begin(cancelled)
            self.assertEqual(self.timers[-1].seconds, duration)
            self.monotonic += duration
            self.wall += duration
            self.timers[-1].fire()
            self.assertTrue(cancelled.is_set())
            self.assertFalse(self.reader.media_valid(token))
            self.assertFalse(self.reader.media_result_valid(token))
        self.assertEqual(self.calls, ["test_connection"] * 2)

    def test_actual_control_failure_cancels_image_and_revokes_publication(self):
        self.prove()
        token = self.begin()
        checked = self.reader.last_actual_native_check_at
        self.monotonic += 10
        self.wall += 10
        self.native = lambda: {"code": 1, "result": "server connected!"}
        with self.assertRaises(GatewayError):
            self.prove()
        self.assertTrue(token["cancelled"].is_set())
        self.assertEqual(self.order[-1], "closed")
        self.assertEqual(self.reader.last_actual_native_check_at, checked)
        self.assertFalse(self.reader.media_result_valid(token))

    def test_stop_cancels_media_even_while_independent_control_probe_waits(self):
        self.prove()
        token = self.begin()
        entered, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)
        def blocked():
            entered.set()
            if not release.wait(1):
                raise AssertionError("test did not release native probe")
            return {"code": 0, "result": "server connected!"}
        self.native = blocked
        worker, done, result = self.background(self.prove)
        try:
            self.assertTrue(entered.wait(.5))
            stopper, stopped, stopped_result = self.background(lambda: self.reader.cancel_media("stop"))
            self.assertTrue(stopped.wait(.25))
            self.assertTrue(stopped_result[0][0])
            self.assertTrue(token["cancelled"].is_set())
            self.assertFalse(done.is_set())
            release.set()
            self.assertTrue(done.wait(.5))
            self.assertTrue(result[0][0])
            self.assertFalse(self.reader.media_result_valid(token))
            stopper.join(.5)
        finally:
            release.set()
            worker.join(1)

    def test_only_boolean_true_selects_isolated_mode(self):
        for value in (False, None, 1, "true", "false"):
            reader = DevicePlanReader("http://127.0.0.1:5555", media_isolated=value)
            self.assertFalse(reader.media_isolated)
        self.assertTrue(DevicePlanReader("http://127.0.0.1:5555", media_isolated=True).media_isolated)

