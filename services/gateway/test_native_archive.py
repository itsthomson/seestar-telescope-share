from copy import deepcopy
import tempfile
import unittest
from urllib.error import HTTPError, URLError
from uuid import uuid4

from gateway import (BinaryResponse, DevicePlanReader, GatewayError, Journal, LiveController,
                     TelescopeImages, native_archive_image, native_archive_output,
                     owned_archive_path, utc_now)


JPEG = b"\xff\xd8\xff\xe0native-archive-fixture\xff\xd9"


class NativeArchiveTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.run_id, self.epoch = str(uuid4()), str(uuid4())
        self.directory = "MyWorks/SS-" + self.run_id
        self.file = self.directory + "/Stacked_12.fit"
        self.output = {"path": self.directory, "files": [{"name": self.file, "type": 3}]}
        self.source = {"runId": self.run_id, "file": self.file, "type": 3,
                       "terminalState": "complete", "connectionId": self.epoch}
        self.run = {"id": self.run_id, "state": "completed", "nativeArchive": self.source,
                    "planConnectionId": self.epoch, "startedAt": utc_now(), "finishedAt": utc_now(),
                    "frames": 12, "captureAvailable": False, "previewAvailable": False}
        self.reader = DevicePlanReader("http://127.0.0.1:5555")
        self.journal = Journal(self.temp.name + "/gateway.sqlite")
        self.journal.save_run(self.run)
        self.images = TelescopeImages(self.journal.filename)
        self.controller = LiveController(self.reader, self.journal, None, self.images)

    def test_documented_terminal_output_file_is_primary_and_private(self):
        # seestar-spec/v1/docs/control/events/ViewPlan.md: output_file is
        # {path, files:[{name,date,thn,type}]} with root-relative file names.
        event = {"Event": "ViewPlan", "state": "complete", "_gatewayConnectionId": self.epoch,
                 "_gatewayEventConnectionId": self.epoch,
                 "plan": {"plan_name": "SS-" + self.run_id,
                          "list": [{"state": "complete", "code": 0, "output_file": self.output}]}}
        view = {"state": "cancel", "target_name": "SS-" + self.run_id,
                "Stack": {"state": "cancel", "stacked_frame": 12}}
        self.reader._plan_event = lambda: event
        self.reader.method = lambda method, *_: {"code": 0, "result": False} if method == "is_func_work" else {"code": 0, "result": {"View": view}}
        schedule = self.reader.schedule(self.run)
        self.assertEqual(schedule["nativeArchive"], self.source)
        stored = {key: value for key, value in self.run.items() if key != "nativeArchive"}
        self.controller._record_plan_state(stored, schedule)
        self.assertEqual(stored["nativeArchive"], self.source)
        self.reader.method = lambda *_: self.fail("A terminal native path must not enumerate albums")
        self.assertEqual(self.reader.run_image(stored)["url"], "http://127.0.0.1/" + self.file[:-4] + ".jpg")
        self.assertNotIn("nativeArchive", self.controller.public_run(stored))
        event["state"] = "working"; view.update(state="working", Stack={"state": "working"})
        event["_gatewayEventSequence"] = 1
        self.reader.method = lambda *_: {"code": 0, "result": "server connected!"}
        intervals = {"_gatewayPlanIntervalSequence": 1, "_gatewayTargetIntervalSequence": 2, "_gatewayViewIntervalSequence": 3}
        event.update(intervals)
        self.reader._event = lambda name: event if name == "ViewPlan" else dict(intervals)
        self.assertNotIn("nativeArchive", self.reader.schedule(self.run))

    def test_paths_types_and_persisted_proof_reject_cross_run_and_traversal(self):
        self.assertEqual(native_archive_output(self.run_id, self.output), {"file": self.file, "type": 3})
        self.assertEqual(native_archive_output(self.run_id, {"path": self.directory, "files": [{"name": "Stacked.fit", "type": 2}]}),
                         {"file": self.directory + "/Stacked.fit", "type": 2})
        for path in (self.file.replace(self.run_id, str(uuid4())), self.directory + "/../foreign.fit",
                     self.directory + "/%2e%2e/foreign.fit", self.directory + "/%252e.fit",
                     "/" + self.file, self.directory + "//frame.fit", self.file + "?x=1",
                     self.directory + "/frame\\name.fit", self.directory + "/" + "a" * 256 + ".fit",
                     self.directory + "/image.mp4"):
            with self.subTest(path=path):
                self.assertIsNone(owned_archive_path(self.run_id, path))
        for item_type in (0, 1, 5, 9, 11, True, "3"):
            damaged = deepcopy(self.output); damaged["files"][0]["type"] = item_type
            self.assertIsNone(native_archive_output(self.run_id, damaged))
        damaged = deepcopy(self.output); damaged["files"].append(damaged["files"][0])
        self.assertIsNone(native_archive_output(self.run_id, damaged))
        for change in ({"runId": str(uuid4())}, {"file": "MyWorks/foreign/frame.fit"},
                       {"terminalState": "working"}, {"connectionId": "not-an-epoch"}):
            self.assertIsNone(native_archive_image({**self.run, "nativeArchive": {**self.source, **change}}))
        for state in ("unknown", "stacking", "focusing"):
            self.assertIsNone(native_archive_image({**self.run, "state": state}))

    def test_missing_jpeg_converts_exact_owned_fits_once_with_durable_claim(self):
        requests = []
        self.reader.connected = lambda: True
        self.reader.album_run_image = lambda *_: (_ for _ in ()).throw(GatewayError("image_unavailable", "Empty", 404))
        def method(name, params=None):
            requests.append((name, params))
            self.assertTrue(self.journal.run(self.run_id)["archiveConversionAttempted"])
            return {"code": 0, "result": {"jpg_name": self.file[:-4] + ".jpg"}}
        self.reader.method = method
        count = 0
        def archive(metadata):
            nonlocal count
            count += 1
            if count == 1: raise GatewayError("archive_image_missing", "Not stored", 404)
            return BinaryResponse(JPEG, "image/jpeg", "actual.jpg")
        self.images.latest_archive = archive
        self.controller._backfill_image()
        saved = self.journal.run(self.run_id)
        self.assertEqual(requests, [("fits_to_jpg", {"name": self.file})])
        self.assertEqual(saved["imageSource"], "native_archive")
        self.assertEqual(self.images.read(self.run_id)[0], JPEG)
        self.controller._backfill_image()
        self.assertEqual(len(requests), 1)

    def test_failed_conversion_is_not_replayed_after_restart_and_album_remains_fallback(self):
        self.reader.connected = lambda: True
        requests = []
        self.reader.method = lambda *args: requests.append(args) or {"code": 0, "result": {"jpg_name": "MyWorks/foreign.jpg"}}
        self.reader.album_run_image = lambda run: {"url": "http://127.0.0.1/" + self.directory + "/another.jpg"}
        def archive(metadata):
            if metadata["url"].endswith("another.jpg"):
                return BinaryResponse(JPEG, "image/jpeg", "actual.jpg")
            raise GatewayError("archive_image_missing", "Not stored", 404)
        self.images.latest_archive = archive
        self.controller._backfill_image()
        self.assertEqual(len(requests), 1)
        saved = self.journal.run(self.run_id)
        self.assertTrue(saved["archiveConversionAttempted"])
        self.assertTrue(saved["captureAvailable"])
        # Recreate an unavailable result to exercise the durable claim on a
        # new process rather than merely its in-memory conversion state.
        saved.update(captureAvailable=False, archiveCheckedAt=0)
        self.journal.save_run(saved)
        restarted = LiveController(self.reader, self.journal, None, self.images)
        restarted._backfill_image()
        self.assertEqual(len(requests), 1)

    def test_offline_or_invalid_bytes_do_not_trigger_conversion(self):
        self.reader.method = lambda *_: self.fail("An unavailable file server must not trigger conversion")
        self.reader.connected = lambda: False
        self.images.latest_archive = lambda *_: self.fail("Offline backfill must not fetch images")
        self.controller._backfill_image()
        self.reader.connected = lambda: True
        self.images.latest_archive = lambda *_: (_ for _ in ()).throw(GatewayError("archive_image_unavailable", "Offline", 404))
        self.reader.album_run_image = lambda *_: (_ for _ in ()).throw(GatewayError("image_unavailable", "Empty", 404))
        self.controller._backfill_image()
        self.assertNotIn("archiveConversionAttempted", self.journal.run(self.run_id))

    def test_only_real_http404_is_a_conversion_trigger(self):
        class Opener:
            def __init__(self, error): self.error = error
            def open(self, *_args, **_kwargs): raise self.error
        metadata = native_archive_image(self.run)
        for error, code in ((HTTPError(metadata["url"], 404, "Missing", {}, None), "archive_image_missing"),
                            (HTTPError(metadata["url"], 503, "Unavailable", {}, None), "archive_image_unavailable"),
                            (URLError("offline"), "archive_image_unavailable")):
            self.images._opener = Opener(error)
            with self.assertRaises(GatewayError) as raised:
                self.images.latest_archive(metadata)
            self.assertEqual(raised.exception.code, code)


if __name__ == "__main__":
    unittest.main()
