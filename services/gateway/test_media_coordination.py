"""Media/native coordination regressions; no sockets, files or hardware."""
from datetime import datetime, timezone
import threading
import unittest
from unittest.mock import patch
from uuid import uuid4

from gateway import DevicePlanReader, GatewayError


class MediaCoordinationTests(unittest.TestCase):
    def setUp(self):
        self.monotonic, self.wall = 100.0, 1800000000.0
        self.epoch, self.sdk_connected = str(uuid4()), True
        self.health = (b"healthy", False)
        self.calls, self.order, self.timers = [], [], []
        self.reader = DevicePlanReader("http://127.0.0.1:5555")
        self.run = {"id": str(uuid4()), "planConnectionId": self.epoch,
                    "endsAt": self.timestamp(self.wall + 600)}
        self.reader.connected = lambda: self.sdk_connected
        self.reader._media_health = lambda: self.health
        self.reader.action = self.cache_action
        self.native = lambda: {"code": 0, "result": "server connected!"}
        self.reader.method = self.native_method
        owner = self
        class Timer:
            def __init__(self, seconds, callback):
                self.seconds, self.callback = seconds, callback
                self.started, self.cancelled, self.daemon = False, False, False
                owner.timers.append(self)
            def start(self): self.started = True
            def cancel(self): self.cancelled = True
            def fire(self): self.callback()
        for target, value in (("gateway.time.monotonic", lambda: self.monotonic),
                              ("gateway.time.time", lambda: self.wall), ("gateway.threading.Timer", Timer)):
            mocked = patch(target, value); mocked.start(); self.addCleanup(mocked.stop)
        self.addCleanup(self.reader.cancel_media)

    @staticmethod
    def timestamp(value):
        return datetime.fromtimestamp(value, timezone.utc).isoformat()

    def cache_action(self, action, parameters=None, **_):
        self.assertEqual(action, "get_event_state")
        self.assertEqual(parameters, {"event_name": "ViewPlan"})
        return {"result": {"Event": "ViewPlan", "state": "working", "_gatewayConnectionId": self.epoch,
                           "_gatewayEventConnectionId": self.epoch, "_gatewayEventSequence": 1,
                           "plan": {"plan_name": "SS-" + self.run["id"]}}}

    def native_method(self, name, parameters=None, **_):
        self.calls.append(name); self.order.append(name)
        self.assertEqual(name, "test_connection")
        return self.native()

    def prove(self):
        self.reader.probe_active_connection(self.run)

    def begin(self, cancelled=None, close=None):
        return self.reader.begin_media(self.run, cancelled or threading.Event(),
                                       close or (lambda: self.order.append("closed")))

    def background(self, function):
        result, done = [], threading.Event()
        def run():
            try: result.append((True, function()))
            except BaseException as error: result.append((False, error))
            finally: done.set()
        worker = threading.Thread(target=run, daemon=True); worker.start()
        return worker, done, result

    def test_only_recent_actual_success_admits_media_and_reuse_never_advances_native_timestamp(self):
        with self.assertRaises(GatewayError): self.begin()
        self.prove()
        checked = self.reader.last_actual_native_check_at
        self.monotonic += 5; self.wall += 5
        token = self.begin()
        self.assertTrue(self.reader.media_valid(token))
        for _ in range(3):
            self.monotonic += 1; self.wall += 1; self.prove()
        self.assertEqual(self.calls, ["test_connection"])
        self.assertEqual(self.reader.last_actual_native_check_at, checked)
        self.assertEqual(self.timers[0].seconds, 30)
        self.assertTrue(self.timers[0].started)

    def test_stale_future_failed_or_wrong_epoch_proof_cannot_admit_an_image(self):
        self.prove()
        self.monotonic += 5.001
        with self.assertRaises(GatewayError): self.begin()
        self.monotonic = 99
        with self.assertRaises(GatewayError): self.begin()
        self.monotonic = 101
        self.epoch = str(uuid4())
        with self.assertRaises(GatewayError): self.begin()
        self.epoch = self.run["planConnectionId"]
        self.native = lambda: {"code": 1, "result": "server connected!"}
        with self.assertRaises(GatewayError): self.prove()
        with self.assertRaises(GatewayError): self.begin()
        self.assertEqual(self.timers, [])

    def test_independent_timer_and_run_deadline_close_the_image_without_another_poll(self):
        for duration in (30, 7):
            self.run["endsAt"] = self.timestamp(self.wall + duration)
            self.prove(); cancelled = threading.Event()
            token = self.begin(cancelled)
            timer = self.timers[-1]
            self.assertEqual(timer.seconds, duration)
            self.monotonic += duration; self.wall += duration
            self.assertFalse(self.reader.media_valid(token))
            timer.fire()
            self.assertTrue(cancelled.is_set())
            self.assertEqual(self.order[-1], "closed")
            self.assertFalse(self.reader.media_valid(token))
        self.assertEqual(len(self.calls), 2)
        self.run["endsAt"] = self.timestamp(self.wall)
        self.prove()
        with self.assertRaises(GatewayError): self.begin()

    def test_expired_window_closes_before_an_ordinary_probe_and_finished_window_requires_fresh_success(self):
        self.prove(); token = self.begin()
        self.monotonic += 30; self.wall += 30
        self.prove()
        self.assertEqual(self.order, ["test_connection", "closed", "test_connection"])
        self.assertFalse(self.reader.media_valid(token))
        fresh = self.begin()
        self.reader.finish_media(fresh)
        self.assertFalse(fresh["cancelled"].is_set())
        with self.assertRaises(GatewayError): self.begin()
        self.prove()
        self.assertTrue(self.reader.media_valid(self.begin()))

    def test_cancel_does_not_wait_for_an_inflight_probe_mutex(self):
        entered, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)
        def blocked():
            entered.set()
            if not release.wait(1): raise AssertionError("test did not release native probe")
            return {"code": 0, "result": "server connected!"}
        self.native = blocked
        worker, done, _ = self.background(self.prove)
        try:
            self.assertTrue(entered.wait(0.5))
            stopper, stopped, result = self.background(lambda: self.reader.cancel_media("stop"))
            self.assertTrue(stopped.wait(0.25), "stop cancellation waited for native probe")
            self.assertTrue(result[0][0])
            stopper.join(0.5)
            self.assertFalse(done.is_set())
        finally:
            release.set(); worker.join(1)

    def test_cancel_during_blocked_admission_precheck_cannot_resurrect_a_media_window(self):
        self.prove()
        entered, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)
        original = self.reader.connection_id
        def blocked():
            entered.set()
            if not release.wait(1): raise AssertionError("test did not release cache read")
            return original()
        self.reader.connection_id = blocked
        worker, done, result = self.background(self.begin)
        try:
            self.assertTrue(entered.wait(0.5))
            self.reader.cancel_media("stop")
            release.set(); self.assertTrue(done.wait(0.5))
            self.assertFalse(result[0][0]); self.assertIsInstance(result[0][1], GatewayError)
            self.assertEqual(self.timers, [])
        finally:
            release.set(); worker.join(1)

    def test_blocked_admission_cache_precheck_does_not_block_an_ordinary_native_probe(self):
        self.prove()
        entered, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)
        original = self.reader.connection_id
        blocked_thread = []
        def connection():
            if threading.current_thread() is blocked_thread[0]:
                entered.set()
                if not release.wait(1): raise AssertionError("test did not release cache read")
            return original()
        self.reader.connection_id = connection
        ready = threading.Event()
        def admission():
            blocked_thread.append(threading.current_thread()); ready.set()
            return self.begin()
        worker, done, _ = self.background(admission)
        try:
            self.assertTrue(ready.wait(0.5)); self.assertTrue(entered.wait(0.5))
            probe, probed, result = self.background(self.prove)
            self.assertTrue(probed.wait(0.25), "cache precheck held the native probe mutex")
            self.assertTrue(result[0][0]); probe.join(0.5)
            self.reader.cancel_media("stop")
        finally:
            release.set(); worker.join(1)

    def test_epoch_disconnect_or_new_negative_health_revokes_an_existing_media_window(self):
        for reason in ("epoch", "sdk", "health"):
            with self.subTest(reason=reason):
                self.epoch = self.run["planConnectionId"]; self.sdk_connected = True; self.health = (b"healthy", False)
                self.prove(); token = self.begin()
                if reason == "epoch": self.epoch = str(uuid4())
                elif reason == "sdk": self.sdk_connected = False
                else: self.health = (b"new-timeout", True)
                before = len(self.calls)
                with self.assertRaises(GatewayError): self.prove()
                self.assertEqual(len(self.calls), before)
                self.assertTrue(token["cancelled"].is_set())
                self.assertFalse(self.reader.media_valid(token))
                with self.assertRaises(GatewayError): self.begin()

    def test_new_negative_health_after_native_reply_prevents_admission(self):
        def native_then_failure():
            self.health = (b"new-timeout", True)
            return {"code": 0, "result": "server connected!"}
        self.native = native_then_failure
        with self.assertRaises(GatewayError): self.prove()
        self.assertIsNone(self.reader.last_actual_native_check_at)
        with self.assertRaises(GatewayError): self.begin()
        self.assertEqual(self.timers, [])

    def test_admission_rechecks_negative_health_after_waiting_for_native_probe_mutex(self):
        self.prove()
        checked = threading.Event()
        original = self.reader.connection_id
        def connection():
            value = original(); checked.set(); return value
        self.reader.connection_id = connection
        self.reader._probe_mutex.acquire()
        worker, done, result = self.background(self.begin)
        try:
            self.assertTrue(checked.wait(0.5))
            self.assertFalse(done.is_set())
            self.health = (b"timeout-while-admission-waited", True)
        finally:
            self.reader._probe_mutex.release()
        self.assertTrue(done.wait(0.5)); worker.join(0.5)
        self.assertFalse(result[0][0]); self.assertIsInstance(result[0][1], GatewayError)
        self.assertEqual(self.timers, [])

    def test_completed_image_rejects_new_negative_health_without_waiting_for_monitor(self):
        self.prove(); token = self.begin()
        self.reader.finish_media(token)
        self.assertTrue(self.reader.media_result_valid(token))
        self.health = (b"timeout-after-image-finished", True)
        self.assertFalse(self.reader.media_result_valid(token))
        self.assertEqual(self.calls, ["test_connection"])

    def test_sticky_old_negative_health_requires_real_success_and_new_failure_still_rejects_result(self):
        self.health = (b"old-timeout", True)
        with self.assertRaises(GatewayError): self.begin()
        self.prove(); token = self.begin()
        self.reader.finish_media(token)
        self.assertTrue(self.reader.media_result_valid(token))
        self.assertEqual(self.calls, ["test_connection"])
        self.health = (b"new-timeout", True)
        self.assertFalse(self.reader.media_result_valid(token))
        with self.assertRaises(GatewayError): self.begin()

    def test_result_rejects_late_completion_expired_run_changed_epoch_or_cancel(self):
        for reason in ("monotonic", "deadline", "epoch", "cancel"):
            with self.subTest(reason=reason):
                self.epoch = self.run["planConnectionId"]
                self.run["endsAt"] = self.timestamp(self.wall + 20)
                self.prove(); cancelled = threading.Event(); token = self.begin(cancelled)
                if reason == "monotonic":
                    self.monotonic += 20
                    self.assertFalse(self.reader.media_result_valid(token))
                self.reader.finish_media(token)
                if reason != "monotonic": self.assertTrue(self.reader.media_result_valid(token))
                before = len(self.calls)
                if reason == "deadline": self.wall += 20
                elif reason == "epoch":
                    self.epoch = str(uuid4()); self.reader.connection_id()
                elif reason == "cancel": cancelled.set()
                self.assertFalse(self.reader.media_result_valid(token))
                self.assertEqual(len(self.calls), before)

    def test_timely_completed_image_stays_valid_after_thirty_seconds_without_deferring_a_new_native_probe(self):
        self.prove(); token = self.begin()
        self.monotonic += 29; self.wall += 29
        self.reader.finish_media(token)
        self.monotonic += 2; self.wall += 2
        self.assertTrue(self.reader.media_result_valid(token))
        self.assertFalse(self.reader.media_valid(token))
        self.assertEqual(self.calls, ["test_connection"])
        with self.assertRaises(GatewayError): self.begin()
        checked = self.reader.last_actual_native_check_at
        self.prove()
        self.assertEqual(self.calls, ["test_connection", "test_connection"])
        self.assertNotEqual(self.reader.last_actual_native_check_at, checked)
        self.assertTrue(self.reader.media_result_valid(token))

    def test_already_closing_media_blocks_terminal_getters_until_socket_is_closed_without_probing(self):
        self.prove()
        entered, release = threading.Event(), threading.Event()
        self.addCleanup(release.set)
        def close():
            entered.set()
            if not release.wait(1): raise AssertionError("test did not release socket close")
            self.order.append("closed")
        self.begin(close=close)
        closer, _, _ = self.background(lambda: self.reader.cancel_media("terminal"))
        try:
            self.assertTrue(entered.wait(0.5))
            def physical(name, parameters=None):
                self.order.append(name)
                self.assertIn("closed", self.order)
                if name == "is_func_work": return {"code": 0, "result": False}
                if name == "get_view_state": return {"code": 0, "result": {"View": {"state": "cancel"}}}
                self.fail("terminal physical check must not insert a native heartbeat")
            self.reader.method = physical
            worker, done, result = self.background(self.reader._physical_state)
            self.assertFalse(done.wait(0.03))
            self.assertEqual(self.order, ["test_connection"])
            release.set(); self.assertTrue(done.wait(0.5))
            self.assertEqual(result, [(True, (False, {"state": "cancel"}))])
            worker.join(0.5)
            self.assertEqual(self.order, ["test_connection", "closed", "is_func_work", "get_view_state"])
        finally:
            release.set(); closer.join(1)

    def test_delayed_old_expiry_cannot_close_a_subsequently_admitted_image(self):
        self.prove(); old = self.begin(); old_timer = self.timers[-1]
        self.reader.finish_media(old)
        self.prove(); current = self.begin()
        old_timer.fire()
        self.assertTrue(self.reader.media_valid(current))
        self.assertFalse(current["cancelled"].is_set())


if __name__ == "__main__":
    unittest.main()
