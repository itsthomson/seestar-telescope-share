from copy import deepcopy
from datetime import datetime, timedelta, timezone
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

from gateway import DevicePlanReader, GatewayError, Journal, LiveController, TelescopeImages, utc_now


class ActiveMonitorTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.run_id, self.epoch = str(uuid4()), str(uuid4())
        self.identity = {"model": "Seestar S30 Pro", "firmware": 2975,
                         "controlMode": "device-plan", "clockTimeZone": "America/Chicago"}
        self.run = {"id": self.run_id, "state": "observing", "planConnectionId": self.epoch,
                    "identityConnectionId": self.epoch, "deviceIdentity": self.identity,
                    "devicePlan": {"list": [{"target_id": 17}]}, "target": {}, "frames": 0,
                    "startedAt": utc_now(), "endsAt": "2099-01-01T00:00:00Z"}
        marks = {"_gatewayConnectionId": self.epoch, "_gatewayEventConnectionId": self.epoch}
        self.cache = {
            "ViewPlan": {**marks, "Event": "ViewPlan", "state": "working", "_gatewayEventSequence": 1,
                         "plan": {"plan_name": "SS-" + self.run_id, "list": [{"state": "working"}]}},
            # Target carries the opaque integer id, not a target_name. Both
            # producer shapes are documented in seestar-spec/v1/events/Target.
            "Target": {**marks, "Event": "Target", "state": "working", "camera_mode": "tele",
                       "target_id": 17, "_gatewayEventSequence": 2},
            "View": {**marks, "Event": "View", "state": "working", "_gatewayEventSequence": 3,
                     "target_name": "SS-" + self.run_id, "stage": "AutoFocus"},
            "Stack": {**marks, "Event": "Stack", "state": "frame_complete", "stacked_frame": 1,
                      "_gatewayEventSequence": 4},
        }
        self.reader = DevicePlanReader("http://127.0.0.1:5555")
        self.intervals = {"_gatewayPlanIntervalSequence": 1, "_gatewayTargetIntervalSequence": 2, "_gatewayViewIntervalSequence": 3}
        self.reader._event = lambda name, **_: {**deepcopy(self.cache[name]), **self.intervals}
        self.reader.connected = lambda: True
        self.calls = []
        def method(name, params=None):
            self.calls.append((name, params))
            if name != "test_connection": self.fail("Active monitor must not read the native function tree or identity")
            return {"code": 0, "result": "server connected!"}
        self.reader.method = method
        self.journal = Journal(self.temp.name + "/gateway.sqlite")
        self.journal.save_run(self.run)
        self.controller = LiveController(self.reader, self.journal, SimpleNamespace(status=lambda: {"state": "open"}),
                                         TelescopeImages(self.journal.filename))

    def test_frame_one_monitor_owns_heartbeat_and_preview_uses_only_event_cache(self):
        self.assertEqual(self.reader.schedule(self.run)["state"], "working")
        self.assertEqual(self.reader.events()["Stack"]["stacked_frame"], 1)
        self.assertTrue(self.reader.events()["scheduler"]["is_stacking"])
        self.assertEqual(self.reader.preview_identity(self.run), (self.epoch, 1, tuple(self.intervals.values())))
        self.assertEqual(self.calls, [("test_connection", None)])

    def test_preview_proof_does_not_mutate_control_stop_ownership(self):
        self.run.update(ownedPlanSequence=1, ownedTargetSequence=2)
        current = {"id": str(uuid4())}
        self.reader._owned_run = current
        cache = object()
        self.reader._plan = self.reader._view = self.reader._target = self.reader._stack = cache
        self.assertEqual(self.reader.preview_identity(self.run), (self.epoch, 1, tuple(self.intervals.values())))
        self.assertIs(self.reader._owned_run, current)
        for attribute in ("_plan", "_view", "_target", "_stack"):
            self.assertIs(getattr(self.reader, attribute), cache)

    def test_same_owned_plan_and_target_refreshes_preserve_first_ownership_anchors(self):
        self.reader.schedule(self.run)
        self.assertEqual((self.run["ownedPlanSequence"], self.run["ownedTargetSequence"]), (1, 2))
        self.cache["ViewPlan"]["_gatewayEventSequence"] = 5
        self.reader.schedule(self.run)
        self.assertEqual(self.reader.events()["Stack"]["stacked_frame"], 1)
        self.cache["Target"]["_gatewayEventSequence"] = 6
        self.cache["Stack"].update(_gatewayEventSequence=7, stacked_frame=2)
        self.reader.schedule(self.run)
        self.assertEqual(self.reader.events()["Stack"]["stacked_frame"], 2)
        self.assertEqual((self.run["ownedPlanSequence"], self.run["ownedTargetSequence"]), (1, 2))
        # The same durable record keeps its anchors after a gateway restart.
        self.journal.save_run(self.run)
        restored = self.journal.run(self.run_id)
        other = DevicePlanReader("http://127.0.0.1:5555")
        other._event = self.reader._event
        other.method = self.reader.method
        self.assertEqual(other.preview_identity(restored), (self.epoch, 2, tuple(self.intervals.values())))

    def test_preview_cannot_create_missing_ownership_anchors_or_accept_old_target(self):
        with self.assertRaises(GatewayError):
            self.reader.preview_identity(self.run)
        self.assertNotIn("ownedPlanSequence", self.run)
        self.assertNotIn("ownedTargetSequence", self.run)
        # If the first observed plan update is newer than the cached Target,
        # no earlier ownership is invented from the final receipt ordering.
        self.cache["ViewPlan"]["_gatewayEventSequence"] = 5
        self.reader.schedule(self.run)
        self.assertEqual(self.reader.events()["Stack"], {})
        self.assertNotIn("ownedTargetSequence", self.run)
        self.cache["Target"]["_gatewayEventSequence"] = 6
        self.cache["View"]["_gatewayEventSequence"] = 7
        self.cache["Stack"]["_gatewayEventSequence"] = 8
        self.reader.schedule(self.run)
        self.assertEqual(self.reader.events()["Stack"]["stacked_frame"], 1)

    def test_pre_submit_baseline_handles_first_polled_plan_update_after_owned_target(self):
        self.run["eventBaselineSequence"] = 0
        self.cache["ViewPlan"]["_gatewayEventSequence"] = 5
        self.reader.schedule(self.run)
        self.assertEqual(self.reader.events()["Stack"]["stacked_frame"], 1)
        self.assertEqual((self.run["ownedPlanSequence"], self.run["ownedTargetSequence"]), (5, 2))
        self.cache["ViewPlan"]["_gatewayEventSequence"] = 8
        self.cache["Target"]["_gatewayEventSequence"] = 9
        self.cache["Stack"].update(_gatewayEventSequence=10, stacked_frame=2)
        self.reader.schedule(self.run)
        self.assertEqual(self.reader.preview_identity(self.run), (self.epoch, 2, tuple(self.intervals.values())))
        self.assertEqual((self.run["ownedPlanSequence"], self.run["ownedTargetSequence"]), (5, 2))

    def test_baseline_and_anchors_reject_stale_foreign_switched_or_reconnected_progress(self):
        self.run["eventBaselineSequence"] = 0
        self.cache["ViewPlan"]["_gatewayEventSequence"] = 5
        self.reader.schedule(self.run)
        for name, change in (("Target", {"target_id": 18}), ("Target", {"_gatewayEventSequence": 1}),
                             ("Target", {"_gatewayEventConnectionId": str(uuid4())}),
                             ("Stack", {"_gatewayEventSequence": 1}),
                             ("Stack", {"_gatewayEventConnectionId": str(uuid4())}),
                             ("View", {"target_name": "foreign"}), ("View", {"state": "cancel"}),
                             ("View", {"_gatewayEventConnectionId": str(uuid4())})):
            original = deepcopy(self.cache[name]); self.cache[name].update(change)
            with self.subTest(name=name, change=change):
                try:
                    self.reader.schedule(self.run)
                    self.assertEqual(self.reader.events()["Stack"], {})
                except GatewayError:
                    pass
                with self.assertRaises(GatewayError): self.reader.preview_identity(self.run)
            self.cache[name] = original
        for change in ({"eventBaselineSequence": True}, {"ownedPlanSequence": True},
                       {"ownedTargetSequence": 1}, {"ownedTargetSequence": False},
                       {"eventBaselineSequence": 5}, {"planConnectionId": str(uuid4())}):
            damaged = {**self.run, **change}
            with self.subTest(change=change), self.assertRaises(GatewayError):
                self.reader.preview_identity(damaged)

    def test_named_owned_view_may_arrive_before_target_but_stack_must_follow_target(self):
        self.run["eventBaselineSequence"] = 0
        self.cache["ViewPlan"]["_gatewayEventSequence"] = 5
        self.cache["View"]["_gatewayEventSequence"] = 2
        self.cache["Target"]["_gatewayEventSequence"] = 3
        self.cache["Stack"]["_gatewayEventSequence"] = 4
        self.intervals.update(_gatewayTargetIntervalSequence=3, _gatewayViewIntervalSequence=2)
        self.reader.schedule(self.run)
        self.assertEqual(self.reader.events()["Stack"]["stacked_frame"], 1)
        self.cache["Stack"]["_gatewayEventSequence"] = 2
        self.reader.schedule(self.run)
        self.assertEqual(self.reader.events()["Stack"], {})

    def test_a_switched_or_lost_target_does_not_keep_an_earlier_stacking_phase(self):
        self.run["eventBaselineSequence"] = 0
        self.cache["ViewPlan"]["_gatewayEventSequence"] = 5
        self.journal.save_run(self.run)
        with patch("gateway.assert_observable"):
            self.controller.tick()
        owned = self.journal.run(self.run_id)
        self.assertEqual((owned["state"], owned["frames"], owned["ownedTargetSequence"]), ("stacking", 1, 2))
        for change in ({"target_id": 18, "_gatewayEventSequence": 6},
                       {"_gatewayEventConnectionId": None}, {"camera_mode": "wide"}):
            self.journal.save_run(owned)
            original = deepcopy(self.cache["Target"]); self.cache["Target"].update(change)
            with self.subTest(change=change), patch("gateway.assert_observable"):
                self.controller.tick()
            uncertain = self.journal.run(self.run_id)
            self.assertEqual((uncertain["state"], uncertain["frames"], uncertain["ownedTargetSequence"]), ("unknown", 1, 2))
            self.assertTrue(self.controller._preview_cancelled.is_set())
            with self.assertRaises(GatewayError): self.reader.preview_identity(uncertain)
            self.cache["Target"] = original

    def test_observed_target_switch_and_reentry_cannot_reuse_foreign_stack(self):
        self.run["eventBaselineSequence"] = 0
        self.cache["ViewPlan"]["_gatewayEventSequence"] = 5
        self.reader.schedule(self.run)
        self.cache["Target"].update(target_id=18, _gatewayEventSequence=6)
        self.cache["View"].update(target_name="foreign", _gatewayEventSequence=7)
        self.cache["Stack"].update(stacked_frame=50, _gatewayEventSequence=8)
        self.intervals.update(_gatewayTargetIntervalSequence=6, _gatewayViewIntervalSequence=7)
        self.reader.schedule(self.run)
        self.assertEqual(self.reader.events()["Stack"], {})
        self.cache["Target"].update(target_id=17, _gatewayEventSequence=9)
        self.cache["View"].update(target_name="SS-" + self.run_id, _gatewayEventSequence=10)
        self.intervals.update(_gatewayTargetIntervalSequence=9, _gatewayViewIntervalSequence=10)
        self.reader.schedule(self.run)
        self.assertEqual(self.run["ownedTargetSequence"], 9)
        self.assertEqual(self.reader.events()["Stack"], {})
        with self.assertRaises(GatewayError): self.reader.preview_identity(self.run)
        self.cache["Stack"].update(stacked_frame=2, _gatewayEventSequence=11)
        self.reader.schedule(self.run)
        self.assertEqual(self.reader.preview_identity(self.run), (self.epoch, 2, tuple(self.intervals.values())))

    def test_missed_plan_target_view_or_working_roundtrip_cannot_reuse_foreign_stack(self):
        self.run["eventBaselineSequence"] = 0
        self.cache["ViewPlan"]["_gatewayEventSequence"] = 5
        self.reader.schedule(self.run)
        initial = deepcopy(self.cache)
        for changed in ("plan", "target", "view", "working"):
            self.cache = deepcopy(initial)
            self.intervals.update(_gatewayPlanIntervalSequence=1, _gatewayTargetIntervalSequence=2, _gatewayViewIntervalSequence=3)
            # Adapter metadata observed the entire intervening foreign or
            # stopped interval; this poll sees only the final owned re-entry.
            self.cache["Stack"].update(stacked_frame=50, _gatewayEventSequence=8)
            if changed == "plan":
                self.cache["ViewPlan"]["_gatewayEventSequence"] = 9
                self.intervals["_gatewayPlanIntervalSequence"] = 9
            elif changed == "target":
                self.cache["Target"]["_gatewayEventSequence"] = 9
                self.intervals["_gatewayTargetIntervalSequence"] = 9
            else:
                self.cache["View"]["_gatewayEventSequence"] = 9
                self.intervals["_gatewayViewIntervalSequence"] = 9
            candidate = {**self.run, "ownedTargetSequence": 2}
            with self.subTest(changed=changed):
                self.reader.schedule(candidate)
                self.assertEqual(self.reader.events()["Stack"], {})
                with self.assertRaises(GatewayError): self.reader.preview_identity(candidate)
                self.cache["Stack"].update(stacked_frame=2, _gatewayEventSequence=10)
                self.reader.schedule(candidate)
                self.assertEqual(self.reader.preview_identity(candidate), (self.epoch, 2, tuple(self.intervals.values())))

    def test_transition_context_change_between_selectors_rejects_incoherent_snapshot(self):
        self.run["eventBaselineSequence"] = 0
        self.cache["ViewPlan"]["_gatewayEventSequence"] = 5
        self.reader.schedule(self.run)
        cache_read = self.reader._event
        changed = False
        def read(name, **kwargs):
            nonlocal changed
            result = cache_read(name, **kwargs)
            if name == "Target" and not changed:
                changed = True
                self.cache["Target"]["_gatewayEventSequence"] = 9
                self.cache["View"]["_gatewayEventSequence"] = 10
                self.cache["Stack"].update(stacked_frame=50, _gatewayEventSequence=8)
                self.intervals.update(_gatewayTargetIntervalSequence=9, _gatewayViewIntervalSequence=10)
            return result
        self.reader._event = read
        with self.assertRaises(GatewayError): self.reader.schedule(self.run)
        self.assertEqual(self.run["ownedTargetSequence"], 2)
        self.reader._event = cache_read
        self.reader.schedule(self.run)
        self.assertEqual(self.reader.events()["Stack"], {})

    def test_benign_same_owned_plan_refresh_during_snapshot_keeps_progress(self):
        self.run["eventBaselineSequence"] = 0
        self.cache["ViewPlan"]["_gatewayEventSequence"] = 5
        cache_read = self.reader._event
        def read(name, **kwargs):
            result = cache_read(name, **kwargs)
            if name == "Target": self.cache["ViewPlan"]["_gatewayEventSequence"] = 6
            return result
        self.reader._event = read
        self.reader.schedule(self.run)
        self.assertEqual(self.reader.events()["Stack"]["stacked_frame"], 1)
        self.assertEqual((self.run["ownedPlanSequence"], self.run["ownedTargetSequence"]), (5, 2))

    def test_missing_or_malformed_interval_metadata_never_establishes_progress(self):
        self.run["eventBaselineSequence"] = 0
        for name in self.intervals:
            previous = self.intervals[name]
            for value in (None, True, 0, -1, "2"):
                self.intervals[name] = value
                with self.subTest(name=name, value=value), self.assertRaises(GatewayError):
                    self.reader.schedule(self.run)
            self.intervals[name] = previous
        self.assertNotIn("ownedTargetSequence", self.run)

    def test_owned_target_without_stage_is_observing_not_unknown_or_fabricated_stack(self):
        self.cache["View"] = {}; self.cache["Stack"] = {}
        with patch("gateway.assert_observable"):
            self.controller.tick()
        saved = self.journal.run(self.run_id)
        self.assertEqual(saved["state"], "observing")
        self.assertEqual(saved["frames"], 0)
        self.assertFalse(self.reader.events()["scheduler"]["is_stacking"])

    def test_old_or_foreign_target_stack_and_epoch_cannot_supply_progress(self):
        for event, change in (("Target", {"target_id": 18}), ("Target", {"camera_mode": "wide"}),
                              ("Target", {"target_id": True}), ("Target", {"_gatewayEventSequence": 1}),
                              ("Target", {"_gatewayEventConnectionId": str(uuid4())}),
                              ("Stack", {"_gatewayEventSequence": 1}),
                              ("Stack", {"_gatewayEventConnectionId": str(uuid4())}),
                              ("Stack", {"stacked_frame": True}), ("Stack", {"state": []}),
                              ("Target", {"state": {}})):
            original = deepcopy(self.cache[event]); self.cache[event].update(change)
            with self.subTest(event=event, change=change):
                self.reader.schedule(self.run)
                self.assertEqual(self.reader.events()["Stack"], {})
            self.cache[event] = original
        for change in ({"_gatewayEventConnectionId": str(uuid4())}, {"_gatewayConnectionId": str(uuid4())},
                       {"_gatewayEventSequence": None}, {"state": []}, {"plan": {"plan_name": "SS-" + str(uuid4())}}):
            original = deepcopy(self.cache["ViewPlan"]); self.cache["ViewPlan"].update(change)
            with self.subTest(change=change), self.assertRaises(GatewayError):
                self.reader.schedule(self.run)
            self.cache["ViewPlan"] = original
        self.assertTrue(all(name == "test_connection" for name, _ in self.calls))

    def test_fresh_foreign_view_cannot_be_hidden_by_an_owned_old_target(self):
        self.cache["View"].update(target_name="another target", _gatewayEventSequence=5)
        self.cache["Stack"]["_gatewayEventSequence"] = 6
        for check in (self.reader.schedule, self.reader.preview_identity):
            with self.assertRaises(GatewayError): check(self.run)
        self.cache["View"].update(target_name="SS-" + self.run_id, state="cancel", _gatewayEventSequence=7)
        self.reader.schedule(self.run)
        self.assertEqual(self.reader.events()["Stack"], {})

    def test_terminal_event_requires_fresh_strict_native_idle_proof(self):
        self.cache["ViewPlan"].update(state="complete")
        self.cache["ViewPlan"]["plan"]["list"] = [{"state": "complete", "code": 0}]
        valid = {"is_func_work": {"code": 0, "result": False},
                 "get_view_state": {"code": 0, "result": {"View": {"state": "cancel", "Stack": {"state": "cancel"}}}}}
        for method in valid:
            for code in (None, False, 1):
                replies = deepcopy(valid)
                if code is None: replies[method].pop("code")
                else: replies[method]["code"] = code
                self.reader.method = lambda name, *_: deepcopy(replies[name])
                with self.subTest(method=method, code=code), self.assertRaises(GatewayError):
                    self.reader.schedule(self.run)
        self.reader.method = lambda name, *_: deepcopy(valid[name])
        self.assertEqual(self.reader.schedule(self.run)["state"], "complete")
        self.assertTrue(self.reader.stopped())
        for child in ({"state": "working"}, {"state": "unknown"}, {"state": []}, None, []):
            valid["get_view_state"]["result"]["View"]["Stack"] = child
            with self.subTest(child=child), self.assertRaises(GatewayError): self.reader.schedule(self.run)
            self.assertFalse(self.reader.stopped())
        valid["get_view_state"]["result"]["View"]["Stack"] = {"state": "cancel"}
        valid["get_view_state"]["result"]["View"]["state"] = []
        with self.assertRaises(GatewayError): self.reader.schedule(self.run)
        self.cache["ViewPlan"]["_gatewayEventConnectionId"] = str(uuid4())
        self.reader.method = lambda *_: self.fail("A stale terminal event cannot authorize a native printer")
        with self.assertRaises(GatewayError): self.reader.schedule(self.run)

    def test_identity_snapshot_survives_gateway_restart_only_on_original_epoch(self):
        # Expired wall-clock identity age does not invoke a firmware getter
        # while the exact already-verified connection owns the active plan.
        self.controller._identity_at = 0
        self.assertEqual(self.controller._device(), self.identity)
        restarted = LiveController(self.reader, self.journal, self.controller.safety, self.controller.images)
        self.assertEqual(restarted._device(), self.identity)
        for mutation in ({"identityConnectionId": str(uuid4())}, {"deviceIdentity": {**self.identity, "firmware": True}},
                         {"deviceIdentity": {**self.identity, "extra": "not accepted"}}, {"deviceIdentity": None}):
            self.journal.save_run({**self.run, **mutation})
            before = len(self.calls)
            with self.subTest(mutation=mutation), self.assertRaises(GatewayError):
                restarted._device()
            self.assertEqual(len(self.calls), before)
        self.journal.save_run(self.run)
        self.cache["ViewPlan"]["_gatewayConnectionId"] = str(uuid4())
        before = len(self.calls)
        with self.assertRaises(GatewayError): restarted._device()
        self.assertEqual(len(self.calls), before)

    def test_idle_identity_read_and_start_admission_cannot_overlap(self):
        idle = {**self.run, "state": "stopped"}; self.journal.save_run(idle)
        entered, release, start_attempted, started = (threading.Event() for _ in range(4))
        self.addCleanup(release.set)
        self.controller.live_enabled = True
        self.controller._identity = self.identity
        self.controller._identity_epoch = self.epoch
        first = True
        def identity():
            nonlocal first
            if first:
                first = False; entered.set(); self.assertTrue(release.wait(2))
            return self.identity
        self.controller._device = identity
        self.reader.schedule = lambda *_: {"state": "stopped"}
        self.reader.prepare = lambda run: {**run, "planConnectionId": self.epoch}
        self.reader.start = lambda run: started.set()
        payload = {"type": "start", "requestId": str(uuid4()), "runId": str(uuid4()), "leaseGeneration": 1,
                   "expiresAt": (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat(),
                   "durationSeconds": 240, "target": {"id": "m45", "raHours": 3.79, "decDegrees": 24.117}}
        results = []
        status_thread = threading.Thread(target=self.controller._read_status)
        def admit():
            start_attempted.set()
            results.append(self.controller.command(payload))
        command_thread = threading.Thread(target=admit)
        with patch("gateway.assert_observable"):
            status_thread.start(); self.assertTrue(entered.wait(1))
            command_thread.start(); self.assertTrue(start_attempted.wait(1))
            self.assertFalse(started.wait(.05))
            release.set(); status_thread.join(2); command_thread.join(2)
        self.assertFalse(status_thread.is_alive()); self.assertFalse(command_thread.is_alive())
        self.assertTrue(started.is_set())
        self.assertEqual(results[0][0], 202)

    def test_native_final_save_grace_stays_inside_original_authorization(self):
        native_end = datetime.now(timezone.utc).timestamp()
        self.reader.schedule = lambda run: {"schedule_id": run["id"], "state": "working"}
        self.reader.events = lambda: {"scheduler": {"schedule_id": self.run_id, "is_stacking": False,
                                                    "cur_scheduler_item": {"action": "observing"}}, "Stack": {}}
        stops = []
        self.controller._stop_run = lambda run: stops.append(run["id"])
        stamp = lambda value: datetime.fromtimestamp(value, timezone.utc).isoformat()
        self.run.update(endsAt=stamp(native_end), hardEndsAt=stamp(native_end + 45))
        self.journal.save_run(self.run)
        with patch("gateway.assert_observable"), patch("gateway.time.time", return_value=native_end + 14):
            self.controller.tick()
        self.assertEqual(stops, [])
        self.assertEqual(self.journal.run(self.run_id)["state"], "observing")
        with patch("gateway.assert_observable"), patch("gateway.time.time", return_value=native_end + 15):
            self.controller.tick()
        self.assertEqual(stops, [self.run_id])
        stops.clear(); self.run["hardEndsAt"] = stamp(native_end + 7); self.journal.save_run(self.run)
        with patch("gateway.assert_observable"), patch("gateway.time.time", return_value=native_end + 7):
            self.controller.tick()
        self.assertEqual(stops, [self.run_id])
        stops.clear(); self.controller.safety = SimpleNamespace(status=lambda: {"state": "closed"})
        with patch("gateway.assert_observable"), patch("gateway.time.time", return_value=native_end - 1):
            self.controller.tick()
        self.assertEqual(stops, [self.run_id])


if __name__ == "__main__":
    unittest.main()
