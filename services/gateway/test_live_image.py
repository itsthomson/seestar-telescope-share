from io import BytesIO
from base64 import b64decode
from datetime import datetime, timedelta, timezone
import json
import socket
import struct
import tempfile
import threading
import unittest
from unittest.mock import patch
from types import SimpleNamespace
from uuid import uuid4
import zipfile

from gateway import BinaryResponse, DevicePlanReader, Gateway, GatewayError, Journal, LiveController, TelescopeImages, utc_now
from live_image import LiveImageError, MAX_RAW_BYTES, MAX_JPEG_PIXELS, StackImageClient, decode_image, jpeg_dimensions, parse_header


# Valid 2x3 baseline/progressive JPEGs encoded from a solid synthetic RGB image.
# These are software protocol fixtures, not telescope photographs. No image
# library is required to load them in the test runtime.
JPEG = b64decode("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAADAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCDgKAL/9k=")
PROGRESSIVE_JPEG = b64decode("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wgARCAADAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAVAQEBAAAAAAAAAAAAAAAAAAADBP/aAAwDAQACEAMQAAABgxQH/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABAD/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPxB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPxB//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB//9k=")


def header(size, image_type=4, data_type=2, request_id=23, width=2, height=2):
    value = bytearray(80)
    struct.pack_into(">HHHI", value, 0, 0x03C3, 2, 80, size)
    value[13:16] = bytes([image_type, data_type, request_id])
    struct.pack_into(">HH", value, 16, width, height)
    return bytes(value)


class FakeSocket:
    def __init__(self, data):
        self.data = BytesIO(data)
        self.sent = []
        self.closed = False

    def __enter__(self): return self
    def __exit__(self, *_): self.closed = True
    def settimeout(self, value): self.timeout = value
    def sendall(self, value): self.sent.append(value)
    def recv(self, size): return self.data.read(min(size, 7))


class ImageSocketTests(unittest.TestCase):
    def test_documented_header_layout_fixture(self):
        # seestar-spec/v1/spec/media/image-sockets.md, Reply framing.
        # This protocol-layout fixture is synthetic, not a captured telescope frame.
        framing = bytes.fromhex("03 c3 00 02 00 50 00 00 00 08 ff d9 00 04 02 17 08 70 0f 00") + bytes(60)
        self.assertEqual(parse_header(framing), (8, 4, 2, 23, 2160, 3840))

    def test_valid_encoded_jpegs_use_payload_geometry_with_zero_transport_dimensions(self):
        # Firmware 8.46+ 0x0 JPEG headers: astronomyk/seestarpy at
        # 315c4bb9f6b728de0e1187012b59c30f56f00b93, stream.py:113-119.
        for payload in (JPEG, PROGRESSIVE_JPEG):
            with self.subTest(progressive=payload is PROGRESSIVE_JPEG):
                framing = header(len(payload), width=0, height=0)
                self.assertEqual(jpeg_dimensions(payload), (2, 3))
                self.assertEqual(decode_image(framing, payload), payload)
                client = StackImageClient(connect=lambda *_a, **_k: FakeSocket(framing + payload))
                self.assertEqual(client.read(threading.Event()), payload)
                self.assertEqual(client.diagnostic()["lastHeader"]["width"], 0)
                self.assertEqual(client.diagnostic()["lastHeader"]["height"], 0)

    def test_jpeg_sof_geometry_is_bounded_independently_of_transport_header(self):
        position = JPEG.index(b"\xff\xc0")
        for width, height in ((0, 3), (2, 0), (8193, 3), (2, 8193), (5000, 4000)):
            payload = bytearray(JPEG)
            struct.pack_into(">HH", payload, position + 5, height, width)
            with self.subTest(width=width, height=height), self.assertRaisesRegex(LiveImageError, "^invalid_image_geometry$"):
                decode_image(header(len(payload), width=0, height=0), bytes(payload))
        at_limit = bytearray(JPEG)
        struct.pack_into(">HH", at_limit, position + 5, 4096, 4096)
        self.assertEqual(4096 * 4096, MAX_JPEG_PIXELS)
        self.assertEqual(jpeg_dimensions(bytes(at_limit)), (4096, 4096))

    def test_missing_malformed_or_truncated_jpeg_segments_fail_before_pixel_decode(self):
        position = JPEG.index(b"\xff\xc0")
        length = struct.unpack_from(">H", JPEG, position + 2)[0]
        without_sof = JPEG[:position] + JPEG[position + 2 + length:]
        bad_length = bytearray(JPEG); struct.pack_into(">H", bad_length, position + 2, 8)
        bad_components = bytearray(JPEG); bad_components[position + 9] = 4
        bad_precision = bytearray(JPEG); bad_precision[position + 4] = 12
        bad_scan = bytearray(JPEG); struct.pack_into(">H", bad_scan, JPEG.index(b"\xff\xda") + 2, 2)
        duplicate = JPEG[:position] + JPEG[position:position + 2 + length] + JPEG[position:]
        for payload in (b"\xff\xd8\xff\xd9", without_sof, bytes(bad_length), bytes(bad_components), bytes(bad_precision), bytes(bad_scan), duplicate,
                        bytes.fromhex("ffd8ffc0000b080001000101011100ffda000801010000ffd9"),
                        b"\xff\xd8\xff\xe0\x00\x01\xff\xd9", b"\xff\xd8\xff\xe0\xff\xffshort\xff\xd9"):
            with self.subTest(length=len(payload)), self.assertRaisesRegex(LiveImageError, "^invalid_image_jpeg$"):
                decode_image(header(len(payload), width=0, height=0), payload)

    def test_valid_header_metadata_survives_semantic_rejection_without_payload_bytes(self):
        for framing, category in ((header(10, image_type=1, width=0), "invalid_image_geometry"),
                                  (header(10, data_type=9, width=0, height=0), "invalid_image_geometry"),
                                  (header(len(JPEG), request_id=22, width=0, height=0), "unmatched_image_reply"),
                                  (header(MAX_RAW_BYTES + 1), "image_size_exceeded")):
            stream = FakeSocket(framing + b"private unread pixels")
            client = StackImageClient(connect=lambda *_a, **_k: stream)
            with self.subTest(category=category), self.assertRaisesRegex(LiveImageError, "^" + category + "$"):
                client.read(threading.Event())
            value = client.diagnostic()
            self.assertEqual((value["headerCount"], value["receivedBytes"], value["payloadBytes"]), (1, 80, 0))
            self.assertIsNotNone(value["lastHeader"])
            self.assertNotIn("private", json.dumps(value))
            self.assertEqual(stream.data.tell(), 80)
            self.assertTrue(stream.closed)

    def test_isolated_client_reads_fragmented_header_payload_and_ignores_heartbeat(self):
        heartbeat = b"server connected!"
        stream = FakeSocket(header(len(heartbeat), 0, 0, 1) + heartbeat + header(len(JPEG)) + JPEG)
        def connect(address, timeout):
            self.assertEqual(address, ("127.0.0.1", 4800))
            self.assertEqual(timeout, 3)
            return stream
        self.assertEqual(StackImageClient(connect=connect).read(threading.Event()), JPEG)
        self.assertTrue(stream.closed)
        self.assertEqual(stream.sent, [b'{"id": 23, "method": "get_stacked_img"}\r\n'])

    def test_diagnostic_is_detached_bounded_metadata_for_a_valid_jpeg(self):
        heartbeat = b"server connected!"
        stream = FakeSocket(header(len(heartbeat), 0, 0, 1) + heartbeat + header(len(JPEG)) + JPEG)
        client = StackImageClient(connect=lambda *_args, **_kwargs: stream)
        self.assertEqual(client.diagnostic()["outcome"], "idle")
        self.assertEqual(client.read(threading.Event()), JPEG)
        value = client.diagnostic()
        self.assertEqual((value["phase"], value["outcome"], value["errorCategory"]), ("finished", "jpeg_received", None))
        self.assertTrue(value["querySent"])
        self.assertEqual((value["receivedBytes"], value["payloadBytes"], value["headerBytes"], value["headerCount"]),
                         (160 + len(heartbeat) + len(JPEG), len(heartbeat) + len(JPEG), 80, 2))
        self.assertEqual(value["lastHeader"], {"payloadLength": len(JPEG), "imageType": 4, "dataType": 2,
                                              "width": 2, "height": 2, "replyClass": "image"})
        self.assertEqual(set(value), {"phase", "outcome", "errorCategory", "elapsedMs", "querySent", "receivedBytes",
                                     "payloadBytes", "headerBytes", "headerCount", "readTimeouts", "imageHeartbeats", "lastHeader"})
        value["lastHeader"]["width"] = 999
        value["receivedBytes"] = 999
        self.assertEqual(client.diagnostic()["lastHeader"]["width"], 2)
        self.assertNotEqual(client.diagnostic()["receivedBytes"], 999)
        self.assertNotIn(heartbeat.decode(), json.dumps(client.diagnostic()))
        self.assertNotIn("127.0.0.1", json.dumps(client.diagnostic()))
        self.assertNotIn("requestId", client.diagnostic()["lastHeader"])

    def test_native_text_reply_has_a_fixed_diagnostic_without_native_text(self):
        secret = b"SS-private-run credential-private-native-error"
        client = StackImageClient(connect=lambda *_args, **_kwargs: FakeSocket(header(len(secret), data_type=1) + secret))
        with self.assertRaisesRegex(LiveImageError, "^image_unavailable$"):
            client.read(threading.Event())
        value = client.diagnostic()
        self.assertEqual((value["outcome"], value["errorCategory"]), ("failed", "native_text_error"))
        self.assertEqual(value["payloadBytes"], len(secret))
        self.assertEqual(value["lastHeader"]["replyClass"], "image")
        self.assertNotIn(secret.decode(), json.dumps(value))
        text_ok = StackImageClient(connect=lambda *_args, **_kwargs: FakeSocket(header(len(secret), data_type=0) + secret))
        with self.assertRaises(LiveImageError): text_ok.read(threading.Event())
        self.assertEqual(text_ok.diagnostic()["errorCategory"], "framed_text_reply")
        def unavailable(*_, **__): raise OSError(secret.decode())
        client = StackImageClient(connect=unavailable)
        with self.assertRaisesRegex(LiveImageError, "^image_connection_unavailable$"):
            client.read(threading.Event())
        self.assertEqual(client.diagnostic()["errorCategory"], "image_connection_unavailable")
        self.assertNotIn(secret.decode(), json.dumps(client.diagnostic()))

    def test_partial_header_body_and_malformed_header_have_distinct_private_diagnostics(self):
        for data, phase, received, payload, header_bytes, count, category in (
                (b"private", "header", 7, 0, 7, 0, "image_truncated"),
                (header(len(JPEG)) + JPEG[:3], "body", 83, 3, 80, 1, "image_truncated"),
                (b"private malformed header".ljust(80, b"x"), "header", 80, 0, 80, 0, "invalid_image_header"),
                (header(10, image_type=1, width=0), "header", 80, 0, 80, 1, "invalid_image_geometry")):
            with self.subTest(phase=phase, category=category, received=received):
                client = StackImageClient(connect=lambda *_args, **_kwargs: FakeSocket(data))
                with self.assertRaisesRegex(LiveImageError, "^" + category + "$"):
                    client.read(threading.Event())
                value = client.diagnostic()
                self.assertEqual((value["phase"], value["receivedBytes"], value["payloadBytes"], value["headerBytes"], value["headerCount"]),
                                 (phase, received, payload, header_bytes, count))
                self.assertEqual((value["outcome"], value["errorCategory"]), ("failed", category))
                self.assertTrue(value["querySent"])
                if count == 0: self.assertIsNone(value["lastHeader"])
                self.assertNotIn("private", json.dumps(value))

    def test_diagnostic_counts_socket_timeouts_and_existing_image_heartbeats(self):
        clock = [0.0]
        class PausedSocket(FakeSocket):
            first = True
            def recv(self, length):
                if self.first:
                    self.first = False; clock[0] = 3.1
                    raise socket.timeout()
                return super().recv(length)
        stream = PausedSocket(header(len(JPEG)) + JPEG)
        client = StackImageClient(connect=lambda *_args, **_kwargs: stream)
        with patch("live_image.time.monotonic", side_effect=lambda: clock[0]):
            self.assertEqual(client.read(threading.Event()), JPEG)
            value = client.diagnostic()
            self.assertEqual((value["readTimeouts"], value["imageHeartbeats"], value["elapsedMs"]), (1, 1, 3100))
            clock[0] = 100
            self.assertEqual(client.diagnostic()["elapsedMs"], 3100)
        self.assertEqual(stream.sent[1], b'{"id":1,"method":"test_connection"}\r\n')
        class TimeoutSocket(FakeSocket):
            def recv(self, _):
                clock[0] = 30
                raise socket.timeout()
        clock[0] = 0
        client = StackImageClient(connect=lambda *_args, **_kwargs: TimeoutSocket(b""))
        with patch("live_image.time.monotonic", side_effect=lambda: clock[0]):
            with self.assertRaisesRegex(LiveImageError, "^image_timeout$"):
                client.read(threading.Event())
        self.assertEqual((client.diagnostic()["phase"], client.diagnostic()["readTimeouts"], client.diagnostic()["errorCategory"]),
                         ("header", 1, "image_timeout"))

    def test_new_reserved_read_resets_diagnostics_and_pre_cancelled_read_does_not_connect(self):
        streams = [FakeSocket(b"short"), FakeSocket(header(len(JPEG)) + JPEG)]
        client = StackImageClient(connect=lambda *_args, **_kwargs: streams.pop(0))
        with self.assertRaisesRegex(LiveImageError, "^image_truncated$"):
            client.read(threading.Event())
        self.assertEqual(client.diagnostic()["receivedBytes"], 5)
        self.assertEqual(client.read(threading.Event()), JPEG)
        self.assertEqual(client.diagnostic()["receivedBytes"], 80 + len(JPEG))
        cancelled = threading.Event(); cancelled.set()
        with self.assertRaisesRegex(LiveImageError, "^image_cancelled$"):
            client.read(cancelled)
        value = client.diagnostic()
        self.assertEqual((value["outcome"], value["errorCategory"], value["receivedBytes"], value["querySent"]),
                         ("cancelled", "image_cancelled", 0, False))

    def test_reply_limit_and_unexpected_errors_leave_only_fixed_diagnostics(self):
        heartbeat = b"server connected!"
        stream = FakeSocket((header(len(heartbeat), 0, 0, 1) + heartbeat) * 33)
        client = StackImageClient(connect=lambda *_args, **_kwargs: stream)
        with self.assertRaisesRegex(LiveImageError, "^image_reply_limit$"):
            client.read(threading.Event())
        value = client.diagnostic()
        self.assertEqual((value["headerCount"], value["receivedBytes"], value["errorCategory"]),
                         (32, 32 * (80 + len(heartbeat)), "image_reply_limit"))
        self.assertEqual(value["lastHeader"]["replyClass"], "heartbeat")
        secret = "private-run-and-credential-error"
        def unexpected(*_, **__): raise RuntimeError(secret)
        client = StackImageClient(connect=unexpected)
        with self.assertRaises(RuntimeError): client.read(threading.Event())
        value = client.diagnostic()
        self.assertEqual((value["phase"], value["outcome"], value["errorCategory"]), ("connect", "failed", "image_unconfirmed"))
        self.assertNotIn(secret, json.dumps(value))

    def test_invalid_sizes_geometry_wrong_ids_and_text_fail_closed(self):
        for value in (b"x" * 80, header(MAX_RAW_BYTES + 1), header(10, image_type=1, width=0), header(10, data_type=9)):
            with self.assertRaises(LiveImageError): parse_header(value)
        for framing, payload in ((header(len(JPEG), request_id=22), JPEG), (header(4, data_type=1), b"fail"), (header(8), b"not jpeg")):
            with self.assertRaises(LiveImageError): decode_image(framing, payload)
        with self.assertRaises(LiveImageError):
            StackImageClient(connect=lambda *_args, **_kwargs: FakeSocket(header(10) + b"short")).read(threading.Event())

    def test_network_client_closes_before_reading_raw_or_oversized_jpeg_payload(self):
        for framing in (header(8, image_type=1), header(8, image_type=5, data_type=3), header(17 * 1024 * 1024)):
            stream = FakeSocket(framing + b"unread raw bytes")
            with self.assertRaisesRegex(LiveImageError, "jpeg_preview_required"):
                StackImageClient(connect=lambda *_args, **_kwargs: stream).read(threading.Event())
            self.assertEqual(stream.data.tell(), 80)
            self.assertTrue(stream.closed)

    def test_cancelled_client_and_timeout_release_the_socket(self):
        cancelled = threading.Event(); cancelled.set()
        stream = FakeSocket(b"")
        with patch("live_image.socket.create_connection") as connect:
            with self.assertRaises(LiveImageError):
                StackImageClient(connect=connect).read(cancelled)
            connect.assert_not_called()
        class CancellingSocket(FakeSocket):
            def settimeout(self, _): cancelled.set()
        cancelled.clear()
        stream = CancellingSocket(b"")
        with self.assertRaises(LiveImageError):
            StackImageClient(connect=lambda *_args, **_kwargs: stream).read(cancelled)
        self.assertTrue(stream.closed)
        self.assertEqual(stream.sent, [])
        class WaitingSocket(FakeSocket):
            def recv(self, _): raise socket.timeout()
        with self.assertRaises(LiveImageError):
            StackImageClient(timeout=0, connect=lambda *_args, **_kwargs: WaitingSocket(b"")).read(threading.Event())

    def test_cancel_interrupts_an_active_receive_without_waiting_for_its_timeout(self):
        entered, released = threading.Event(), threading.Event()

        class BlockingSocket(FakeSocket):
            def recv(self, _):
                entered.set()
                if not released.wait(2):
                    raise AssertionError("cancel did not interrupt the image receive")
                raise OSError("synthetic local socket shutdown")

            def shutdown(self, how):
                self.shutdown_mode = how
                released.set()

            def close(self):
                self.closed = True

        stream = BlockingSocket(b"")
        client = StackImageClient(connect=lambda *_args, **_kwargs: stream)
        results = []

        def read():
            try:
                client.read(threading.Event())
            except Exception as error:
                results.append(error)

        worker = threading.Thread(target=read, daemon=True)
        worker.start()
        try:
            self.assertTrue(entered.wait(1))
            client.cancel()
            worker.join(0.5)
            self.assertFalse(worker.is_alive())
            self.assertEqual(len(results), 1)
            self.assertIsInstance(results[0], LiveImageError)
            self.assertEqual(str(results[0]), "image_cancelled")
            diagnostic = client.diagnostic()
            self.assertEqual((diagnostic["outcome"], diagnostic["errorCategory"], diagnostic["phase"]),
                             ("cancelled", "image_cancelled", "header"))
            self.assertNotIn("synthetic local socket shutdown", json.dumps(diagnostic))
            self.assertEqual(stream.shutdown_mode, socket.SHUT_RDWR)
            self.assertTrue(stream.closed)
            self.assertIsNone(client._active_socket)
            self.assertIsNone(client._read_token)
        finally:
            released.set()
            worker.join(1)

    def test_cancel_during_connect_closes_returned_socket_without_an_image_query(self):
        entered, return_socket = threading.Event(), threading.Event()
        stream = FakeSocket(b"")

        def connect(*_, **__):
            entered.set()
            if not return_socket.wait(2):
                raise AssertionError("test did not finish the pending connect")
            return stream

        client = StackImageClient(connect=connect)
        results = []

        def read():
            try:
                client.read(threading.Event())
            except Exception as error:
                results.append(error)

        worker = threading.Thread(target=read, daemon=True)
        worker.start()
        try:
            self.assertTrue(entered.wait(1))
            client.cancel()
            return_socket.set()
            worker.join(0.5)
            self.assertFalse(worker.is_alive())
            self.assertEqual(len(results), 1)
            self.assertIsInstance(results[0], LiveImageError)
            self.assertEqual(str(results[0]), "image_cancelled")
            self.assertEqual(stream.sent, [])
            self.assertTrue(stream.closed)
            self.assertIsNone(client._active_socket)
            self.assertIsNone(client._read_token)
        finally:
            return_socket.set()
            worker.join(1)

    def test_cancel_between_socket_registration_and_query_never_sends_the_query(self):
        client = None

        class CancellingSocket(FakeSocket):
            def settimeout(self, value):
                self.timeout = value
                client.cancel()

            def shutdown(self, _):
                pass

            def close(self):
                self.closed = True

        stream = CancellingSocket(b"")
        client = StackImageClient(connect=lambda *_args, **_kwargs: stream)
        with self.assertRaisesRegex(LiveImageError, "^image_cancelled$"):
            client.read(threading.Event())
        self.assertEqual(stream.sent, [])
        self.assertTrue(stream.closed)
        self.assertIsNone(client._active_socket)
        self.assertIsNone(client._read_token)

    def test_only_one_reader_owns_the_socket_and_a_later_read_can_succeed(self):
        entered, released = threading.Event(), threading.Event()

        class BlockingSocket(FakeSocket):
            def recv(self, _):
                entered.set()
                if not released.wait(2):
                    raise AssertionError("test did not cancel its pending receive")
                return b""

            def shutdown(self, _):
                released.set()

            def close(self):
                self.closed = True

        blocked = BlockingSocket(b"")
        next_stream = FakeSocket(header(len(JPEG)) + JPEG)
        connects = []

        def connect(*_, **__):
            connects.append(True)
            return blocked if len(connects) == 1 else next_stream

        client = StackImageClient(connect=connect)
        results = []

        def read():
            try:
                client.read(threading.Event())
            except Exception as error:
                results.append(error)

        worker = threading.Thread(target=read, daemon=True)
        worker.start()
        try:
            self.assertTrue(entered.wait(1))
            active_diagnostic = client.diagnostic()
            with self.assertRaisesRegex(LiveImageError, "^image_busy$"):
                client.read(threading.Event())
            cancelled = threading.Event(); cancelled.set()
            with self.assertRaisesRegex(LiveImageError, "^image_cancelled$"):
                client.read(cancelled)
            self.assertEqual(client.diagnostic()["outcome"], active_diagnostic["outcome"])
            self.assertEqual(client.diagnostic()["phase"], active_diagnostic["phase"])
            self.assertEqual(len(connects), 1)
            client.cancel()
            worker.join(0.5)
            self.assertFalse(worker.is_alive())
            self.assertEqual(str(results[0]), "image_cancelled")
            client.cancel()  # Idle cancellation does not disable a later run.
            self.assertEqual(client.read(threading.Event()), JPEG)
            self.assertEqual(len(connects), 2)
            self.assertTrue(next_stream.closed)
            self.assertIsNone(client._active_socket)
            self.assertIsNone(client._read_token)
        finally:
            released.set()
            worker.join(1)

    def test_failed_connect_releases_the_client_reservation(self):
        def connect(*_, **__):
            raise OSError("synthetic local connection failure")

        client = StackImageClient(connect=connect)
        with self.assertRaisesRegex(LiveImageError, "^image_connection_unavailable$"):
            client.read(threading.Event())
        self.assertIsNone(client._active_socket)
        self.assertIsNone(client._read_token)

    def test_zip_inflation_and_raw_geometry_are_bounded_before_conversion(self):
        archive = BytesIO()
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as output:
            output.writestr("raw_data", b"x" * 10000)
        payload = archive.getvalue()
        with self.assertRaisesRegex(LiveImageError, "invalid_image_archive"):
            decode_image(header(len(payload), image_type=1, data_type=3), payload)
        with self.assertRaisesRegex(LiveImageError, "unsupported_image_format"):
            decode_image(header(8, image_type=5, width=8192, height=8192), b"x" * 8)
        for compression in (zipfile.ZIP_DEFLATED, zipfile.ZIP_BZIP2):
            archive = BytesIO()
            with zipfile.ZipFile(archive, "w", compression) as output:
                output.writestr("raw_data", b"x" * 8)
            payload = bytearray(archive.getvalue())
            if compression == zipfile.ZIP_DEFLATED:
                end = payload.rfind(b"PK\x05\x06")
                struct.pack_into("<HH", payload, end + 8, 65535, 65535)
            with self.assertRaises(LiveImageError):
                decode_image(header(len(payload), image_type=1, data_type=3), bytes(payload))

    def test_raw_bayer_and_rgb48_convert_actual_pixels_when_runtime_is_installed(self):
        try:
            import cv2
            import numpy as np
        except ImportError:
            self.skipTest("Raw conversion is exercised in the bridge runtime with its existing OpenCV dependencies")
        for image_type, channels in ((1, 1), (5, 3)):
            raw = np.arange(8 * 8 * channels, dtype="<u2").tobytes()
            archive = BytesIO()
            with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as output:
                output.writestr("raw_data", raw)
            for data_type, payload in ((2, raw), (3, archive.getvalue())):
                encoded = decode_image(header(len(payload), image_type, data_type, width=8, height=8), payload)
                actual = cv2.imdecode(np.frombuffer(encoded, dtype=np.uint8), cv2.IMREAD_COLOR)
                self.assertEqual(actual.shape, (8, 8, 3))
                self.assertGreater(int(actual.max()), int(actual.min()))
        with patch.object(cv2, "cvtColor", side_effect=cv2.error("synthetic decoder failure")):
            with self.assertRaisesRegex(LiveImageError, "image_conversion_failed"):
                decode_image(header(128, image_type=1, width=8, height=8), bytes(128))


class PreviewOwnershipTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.journal = Journal(self.temp.name + "/gateway.sqlite")
        self.images = TelescopeImages(self.journal.filename)
        self.run = {"id": str(uuid4()), "state": "stacking", "startedAt": utc_now(),
                    "endsAt": "2099-01-01T00:00:00Z", "planConnectionId": str(uuid4()),
                    "frames": 3, "previewAvailable": False, "captureAvailable": False, "previewEligible": True}
        self.journal.save_run(self.run)
        self.reader = DevicePlanReader("http://127.0.0.1:5555", 1)
        self.reader.preview_identity = lambda run: (run["planConnectionId"], 3, (1, 2, 3))
        self.reader.cached_connection_id = lambda: self.run["planConnectionId"]
        self.reader.cached_event_context = lambda: (self.reader.cached_connection_id(), (1, 2, 3))
        self.reader.last_actual_native_check_at = utc_now()
        # These tests isolate image ownership. The native heartbeat/token
        # coordinator has independent concurrency regressions.
        self.reader.begin_media = lambda run, cancelled, close: {"reason": None, "cancelled": cancelled}
        self.reader.media_valid = lambda token: not token["cancelled"].is_set()
        self.reader.media_result_valid = lambda token: not token["cancelled"].is_set()
        self.reader.finish_media = lambda token: None
        self.reader.cancel_media = lambda *_: None
        class Preview:
            calls = 0
            def read(preview, cancelled):
                preview.calls += 1
                return JPEG
        self.preview = Preview()
        self.controller = LiveController(self.reader, self.journal, None, self.images, preview_reader=self.preview)

    def test_preview_is_not_a_capture_and_uncertainty_retains_only_last_verified_image(self):
        self.controller._read_preview(self.run)
        saved = self.journal.run(self.run["id"])
        self.assertTrue(self.controller.public_run(saved)["previewAvailable"])
        self.assertFalse(saved["captureAvailable"])
        app = Gateway("test-only-token-" + "x" * 40, self.reader, self.journal, controller=self.controller)
        code, response = app.handle("GET", "/preview?runId=" + self.run["id"], "Bearer " + app.token)
        self.assertEqual((code, response.data), (200, JPEG))
        with self.assertRaises(GatewayError):
            app.handle("GET", "/capture?runId=" + self.run["id"], "Bearer " + app.token)
        saved["state"] = "unknown"; self.journal.save_run(saved)
        public = self.controller.public_run(saved)
        self.assertTrue(public["previewAvailable"])
        self.assertFalse(public["previewFresh"])
        self.assertFalse(public["captureAvailable"])
        self.assertEqual(app.handle("GET", "/preview?runId=" + self.run["id"], "Bearer " + app.token)[1].data, JPEG)

    def test_reconnect_stop_and_frame_rollback_discard_bytes(self):
        for transition in ("epoch", "stop", "frames"):
            self.journal.save_run(dict(self.run))
            count = 0
            def identity(run):
                nonlocal count
                count += 1
                if count == 2:
                    if transition == "epoch": return str(uuid4()), 3, (1, 2, 3)
                    if transition == "frames": return run["planConnectionId"], 2, (1, 2, 3)
                    changed = dict(run, state="stopped"); self.journal.save_run(changed)
                return run["planConnectionId"], 3, (1, 2, 3)
            self.reader.preview_identity = identity
            self.controller._read_preview(self.run)
            self.assertFalse(self.journal.run(self.run["id"])["previewAvailable"])

    def test_epoch_change_after_final_proof_and_lifecycle_change_discard_bytes(self):
        for transition in ("epoch", "lifecycle"):
            self.journal.save_run(dict(self.run))
            epoch = self.run["planConnectionId"]
            self.reader.cached_connection_id = lambda: epoch
            count = 0
            def identity(run):
                nonlocal count, epoch
                count += 1
                result = (run["planConnectionId"], 3, (1, 2, 3))
                if count == 2:
                    if transition == "epoch": epoch = str(uuid4())
                    else: self.controller._status_generation += 1
                return result
            self.reader.preview_identity = identity
            self.controller._read_preview(self.run)
            self.assertFalse(self.journal.run(self.run["id"])["previewAvailable"])

    def test_same_epoch_foreign_roundtrip_during_image_rejects_changed_interval_vector(self):
        for changed in ((9, 2, 3), (1, 9, 3), (1, 2, 9)):
            self.journal.save_run(dict(self.run))
            calls = 0
            def identity(run):
                nonlocal calls
                calls += 1
                return run["planConnectionId"], (3 if calls == 1 else 4), ((1, 2, 3) if calls == 1 else changed)
            self.reader.preview_identity = identity
            self.controller._read_preview(self.run)
            self.assertFalse(self.journal.run(self.run["id"])["previewAvailable"])
            self.assertEqual(self.controller._preview_diagnostic["errorCategory"], "ownership_changed")

    def test_new_negative_health_after_read_without_monitor_cannot_publish(self):
        self.reader.media_result_valid = lambda token: False
        self.controller._read_preview(self.run)
        self.assertFalse(self.journal.run(self.run["id"])["previewAvailable"])
        self.assertEqual(self.controller._preview_diagnostic["errorCategory"], "control_health_unconfirmed")

    def test_a_queued_worker_for_a_stopped_run_never_requests_image_or_proof(self):
        self.journal.save_run(dict(self.run, state="stopped", finishedAt=utc_now()))
        with patch.object(self.reader, "preview_identity") as proof:
            self.controller._read_preview(self.run)
        proof.assert_not_called()
        self.assertEqual(self.preview.calls, 0)

    def test_failed_frame_is_attempted_once_and_next_frame_keeps_cooldown(self):
        class Worker:
            def __init__(self, *_, **__): pass
            def start(self): pass
            def is_alive(self): return False
        with patch("gateway.threading.Thread", Worker), patch("gateway.time.monotonic", return_value=100):
            self.controller._queue_preview(self.run)
            first = self.controller._preview_thread
        with patch("gateway.threading.Thread", Worker), patch("gateway.time.monotonic", return_value=116):
            self.controller._queue_preview(self.run)
            self.assertIs(self.controller._preview_thread, first)
            self.controller._queue_preview(dict(self.run, frames=4))
            self.assertIsNot(self.controller._preview_thread, first)
            second = self.controller._preview_thread
        with patch("gateway.threading.Thread", Worker), patch("gateway.time.monotonic", return_value=120):
            self.controller._queue_preview(dict(self.run, frames=5))
            self.assertIs(self.controller._preview_thread, second)

    def test_stop_and_release_cancel_transfer_before_native_stop_without_waiting_for_bytes(self):
        for kind in ("stop", "release"):
            self.journal.save_run(dict(self.run))
            self.controller._preview_cancelled = threading.Event()
            entered, exited = threading.Event(), threading.Event()
            class BlockingPreview:
                def read(_, cancelled):
                    entered.set()
                    if not cancelled.wait(2): raise AssertionError("Stop did not cancel image read")
                    exited.set()
                    raise LiveImageError("image_cancelled")
                def cancel(_): pass
            self.controller.preview_reader = BlockingPreview()
            worker = threading.Thread(target=self.controller._read_preview, args=(self.run,))
            worker.start(); self.assertTrue(entered.wait(1))
            self.reader.schedule = lambda run: {"schedule_id": run["id"], "state": "stopped"}
            def stopped():
                self.assertTrue(self.controller._preview_cancelled.is_set())
                return True
            self.reader.stopped = stopped
            payload = {"type": kind, "requestId": str(uuid4())}
            status, _ = self.controller._execute(payload)
            self.assertEqual(status, 200)
            self.assertTrue(exited.wait(1))
            worker.join(1); self.assertFalse(worker.is_alive())
            self.assertFalse(self.journal.run(self.run["id"])["previewAvailable"])

    def test_verified_preview_revision_headers_and_hash_are_bound_to_bytes(self):
        import hashlib
        self.controller._read_preview(self.run)
        saved = self.journal.run(self.run["id"])
        revision = hashlib.sha256(JPEG).hexdigest()
        self.controller._status_cache = {"connected": True}
        self.controller._status_at = datetime.now(timezone.utc).timestamp()
        public = self.controller.public_run(saved)
        self.assertTrue(public["previewFresh"])
        self.assertEqual((public["previewFrames"], public["previewFrameStart"], public["imageFrames"]), (3, 3, 3))
        self.assertEqual(public["previewRevision"], revision)
        app = Gateway("test-only-token-" + "x" * 40, self.reader, self.journal, controller=self.controller)
        url = "/preview?runId=" + self.run["id"]
        status, response = app.handle("GET", url + "&revision=" + revision, "Bearer " + app.token)
        self.assertEqual((status, response.data), (200, JPEG))
        self.assertEqual(response.headers, {"X-Seestar-Run-Id": self.run["id"], "X-Seestar-Preview-Sha256": revision,
            "X-Seestar-Preview-Observed-At": saved["previewObservedAt"], "X-Seestar-Preview-Frame-Start": "3",
            "X-Seestar-Preview-Frame-End": "3", "X-Seestar-Preview-Fresh": "true"})
        for query, expected in (("&revision=" + "0" * 64, 404), ("&revision=bad", 400),
                                ("&revision=", 400), ("&revision=" + revision + "&revision=" + revision, 400)):
            with self.subTest(query=query), self.assertRaises(GatewayError) as raised:
                app.handle("GET", url + query, "Bearer " + app.token)
            self.assertEqual(raised.exception.status, expected)
        self.images.save_preview(saved["id"], b"\xff\xd8\xffchanged\xff\xd9")
        with self.assertRaises(GatewayError) as raised:
            app.handle("GET", url, "Bearer " + app.token)
        self.assertEqual(raised.exception.status, 404)

    def test_disconnected_stale_or_unknown_preview_is_retained_without_becoming_live(self):
        self.controller._read_preview(self.run)
        saved = self.journal.run(self.run["id"])
        now = datetime.now(timezone.utc).timestamp()
        for change in ("disconnect", "stale_status", "epoch", "unknown", "terminal", "stale_image"):
            current = dict(saved)
            self.controller._status_cache = {"connected": change != "disconnect"}
            self.controller._status_at = now - (61 if change == "stale_status" else 0)
            self.reader.cached_connection_id = lambda: str(uuid4()) if change == "epoch" else self.run["planConnectionId"]
            if change == "unknown": current["state"] = "unknown"
            if change == "terminal": current.update(state="stopped", finishedAt=utc_now())
            with patch("gateway.time.time", return_value=now + (91 if change == "stale_image" else 0)):
                public = self.controller.public_run(current)
            self.assertTrue(public["previewAvailable"], change)
            self.assertFalse(public["previewFresh"], change)
            self.assertFalse(public["captureAvailable"], change)

    def test_preview_spanning_frames_exposes_bounds_without_claiming_exact_pixel_count(self):
        calls = 0
        def identity(run):
            nonlocal calls
            calls += 1
            return run["planConnectionId"], (3 if calls == 1 else 4), (1, 2, 3)
        self.reader.preview_identity = identity
        self.controller._read_preview(self.run)
        public = self.controller.public_run(self.journal.run(self.run["id"]))
        self.assertEqual((public["previewFrameStart"], public["previewFrames"], public["frames"]), (3, 4, 4))
        self.assertNotIn("imageFrames", public)

    def test_default_capability_and_no_new_frame_never_start_worker(self):
        disabled = LiveController(self.reader, self.journal, None, self.images)
        self.assertFalse(disabled.public_run(self.run)["previewEnabled"])
        self.assertTrue(self.controller.public_run(self.run)["previewEnabled"])
        self.assertFalse(self.controller.public_run(dict(self.run, previewEligible=False))["previewEnabled"])
        self.assertFalse(self.controller.public_run({key: value for key, value in self.run.items() if key != "previewEligible"})["previewEnabled"])
        with patch("gateway.threading.Thread") as worker:
            disabled._queue_preview(self.run)
            self.controller._queue_preview(dict(self.run, previewFrames=3))
            self.controller._queue_preview(dict(self.run, state="unknown"))
            self.controller._queue_preview(dict(self.run, previewEligible=False))
            self.controller._queue_preview({key: value for key, value in self.run.items() if key != "previewEligible"})
            worker.assert_not_called()
        self.controller._stopping.set()
        with patch.object(self.reader, "preview_identity") as identity:
            self.controller._read_preview(self.run)
            identity.assert_not_called()

    def test_fresh_identity_requires_exact_plan_view_epoch_and_positive_frames(self):
        self.run.update(ownedPlanSequence=1, ownedTargetSequence=2)
        plan = {"Event": "ViewPlan", "state": "working", "plan": {"plan_name": "SS-" + self.run["id"]},
                "_gatewayConnectionId": self.run["planConnectionId"], "_gatewayEventConnectionId": self.run["planConnectionId"], "_gatewayEventSequence": 1}
        markers = {"_gatewayConnectionId": self.run["planConnectionId"], "_gatewayEventConnectionId": self.run["planConnectionId"],
                   "_gatewayPlanIntervalSequence": 1, "_gatewayTargetIntervalSequence": 2, "_gatewayViewIntervalSequence": 3}
        plan.update({key: value for key, value in markers.items() if "IntervalSequence" in key})
        self.run["devicePlan"] = {"list": [{"target_id": 10}]}
        view = {**markers, "Event": "View", "_gatewayEventSequence": 3, "target_name": "SS-" + self.run["id"], "state": "working", "stage": "Stack"}
        stack = {**markers, "Event": "Stack", "_gatewayEventSequence": 4, "state": "working", "stacked_frame": 3}
        cache = {"ViewPlan": plan, "View": view, "Target": {**markers, "Event": "Target", "_gatewayEventSequence": 2, "target_id": 10, "camera_mode": "tele", "state": "working"}, "Stack": stack}
        self.reader._plan_event = lambda: plan
        self.reader._event = lambda name, **_: cache[name]
        self.reader.method = lambda *_: self.fail("Preview proof must not issue native control requests")
        # Use the real method rather than the fixture's image-publication stub.
        check = DevicePlanReader.preview_identity
        self.assertEqual(check(self.reader, self.run), (self.run["planConnectionId"], 3, (1, 2, 3)))
        for key, value in (("_gatewayEventConnectionId", str(uuid4())), ("state", "complete")):
            previous = plan[key]; plan[key] = value
            with self.assertRaises(GatewayError): check(self.reader, self.run)
            plan[key] = previous
        stack["stacked_frame"] = 0
        with self.assertRaises(GatewayError): check(self.reader, self.run)

    def test_per_run_jpeg_ack_controls_preview_eligibility_without_rejecting_capture(self):
        self.controller.live_enabled = True
        self.controller._device = lambda: {}
        self.controller._identity = {"model": "Seestar", "firmware": 2975, "controlMode": "device-plan", "clockTimeZone": "America/Chicago"}
        self.controller._identity_epoch = self.run["planConnectionId"]
        self.controller.safety = SimpleNamespace(status=lambda: {"state": "open"})
        self.reader.schedule = lambda run=None: {"state": "stopped"}
        self.reader.prepare = lambda run: {**run, "planConnectionId": self.controller._identity_epoch}
        starts = []
        self.reader.start = lambda run: starts.append(run["id"])
        # Remove the already active fixture run before testing a new capture.
        previous = dict(self.run, state="stopped"); self.journal.save_run(previous)
        for reply, eligible in (({"code": 0, "result": 0}, True), ({"result": 0}, False),
                                ({"code": 0, "result": False}, False), ({"code": 0, "result": {}}, False),
                                ({"code": 105, "result": 0}, False)):
            calls = []
            def method(name, params):
                calls.append((name, params)); return reply
            self.reader.method = method
            payload = {"type": "start", "requestId": str(uuid4()), "runId": str(uuid4()), "leaseGeneration": 1,
                       "expiresAt": (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat(),
                       "durationSeconds": 240, "target": {"id": "m45", "raHours": 3.79, "decDegrees": 24.117}}
            with patch("gateway.assert_observable"):
                status, result = self.controller.command(payload)
            self.assertEqual(status, 202)
            self.assertTrue(result["accepted"])
            current = self.journal.run(payload["runId"])
            self.assertEqual(current["previewEligible"], eligible)
            self.assertEqual(self.controller.public_run(current)["previewEnabled"], eligible)
            self.assertEqual(calls, [("set_setting", {"preview": {"image_transfer_mode": "Jpg"}})])
            current["state"] = "stopped"; self.journal.save_run(current)
        self.assertEqual(len(starts), 5)
        self.reader.method = lambda *_: (_ for _ in ()).throw(GatewayError("telescope_timeout", "Fixed timeout", 503))
        self.assertFalse(self.reader.configure_jpeg_preview())

    def finish_preview(self, state="stopped", frames=30):
        self.controller._read_preview(self.run)
        current = self.journal.run(self.run["id"])
        current.update(state=state, frames=frames, finishedAt=utc_now())
        self.journal.save_run(current)
        return current

    def test_terminal_preview_is_retained_without_telescope_or_sd_and_survives_restart(self):
        current = self.finish_preview()
        self.controller.bridge = SimpleNamespace(request=lambda: {"state": "stopped"})
        self.reader.connected = lambda: self.fail("Local preview retention must not read the telescope")
        self.controller._backfill_image()
        retained = self.journal.run(current["id"])
        self.assertEqual(retained["imageSource"], "verified_preview")
        self.assertEqual(retained["imageFrames"], 3)
        self.assertEqual(retained["frames"], 30)
        self.assertTrue(retained["captureAvailable"])
        self.assertEqual(retained["imageObservedAt"], retained["previewObservedAt"])
        self.controller._backfill_image()
        self.assertEqual(self.journal.run(current["id"]), retained)
        restarted = LiveController(self.reader, self.journal, None, self.images, bridge=self.controller.bridge)
        app = Gateway("test-only-token-" + "x" * 40, self.reader, self.journal, controller=restarted)
        for path in ("/latest-image", "/capture?runId=" + current["id"]):
            status, response = app.handle("GET", path, "Bearer " + app.token)
            self.assertEqual((status, response.data), (200, JPEG))

    def test_unknown_run_or_tampered_file_cannot_be_promoted(self):
        current = self.finish_preview(state="unknown")
        self.assertFalse(self.controller._retain_preview(current))
        current["state"] = "stopped"; self.journal.save_run(current)
        self.images.save_preview(current["id"], b"\xff\xd8\xffchanged\xff\xd9")
        self.assertFalse(self.controller._retain_preview(current))
        self.assertFalse(self.journal.run(current["id"])["captureAvailable"])

    def test_unconfigured_private_network_preserves_offline_terminal_preview_retention(self):
        current = self.finish_preview()
        actions = []
        def bridge(action="status"):
            actions.append(action)
            return {"state": "unconfigured", "transport": "starfront-wireguard", "reason": "starfront_network_required"}
        self.controller.bridge = SimpleNamespace(request=bridge)
        self.controller.transport_mode = "starfront-wireguard"
        self.reader.connected = lambda: self.fail("Offline retention must not contact the telescope")
        self.controller.tick()
        retained = self.journal.run(current["id"])
        self.assertTrue(retained["captureAvailable"])
        self.assertEqual(retained["imageSource"], "verified_preview")
        self.assertEqual(self.controller.read_run_image(retained)[0], JPEG)
        self.assertEqual(actions, ["status"])

    def test_retention_requires_exact_acquisition_proof_and_timestamp(self):
        current = self.finish_preview()
        for change in ({"connectionId": str(uuid4())}, {"runId": str(uuid4())}, {"beforeFrames": 0}, {"afterFrames": 2}):
            damaged = dict(current, previewProof={**current["previewProof"], **change})
            self.assertFalse(self.controller._retain_preview(damaged))
        self.assertFalse(self.controller._retain_preview(dict(current, previewObservedAt="2099-01-01T00:00:00Z")))
        self.assertFalse(self.controller._retain_preview(dict(current, previewSha256="not a hash")))

    def test_preview_spanning_new_frames_retains_image_with_unknown_pixel_frame_count(self):
        count = 0
        def identity(run):
            nonlocal count
            count += 1
            return run["planConnectionId"], (3 if count == 1 else 4), (1, 2, 3)
        self.reader.preview_identity = identity
        current = self.finish_preview()
        self.assertEqual(current["previewFrames"], 4)
        self.assertTrue(self.controller._retain_preview(current))
        self.assertNotIn("imageFrames", self.journal.run(current["id"]))

    def test_native_archive_can_replace_preview_without_overwriting_its_asset(self):
        current = self.finish_preview()
        self.assertTrue(self.controller._retain_preview(current))
        self.reader.connected = lambda: True
        self.reader.run_image = lambda run: {"url": "http://127.0.0.1/MyWorks/SS-" + run["id"] + "/Stacked.jpg"}
        native_jpeg = b"\xff\xd8\xffnative-archive\xff\xd9"
        self.images.latest_archive = lambda metadata: BinaryResponse(native_jpeg, "image/jpeg", "Stacked.jpg")
        self.controller._backfill_image()
        saved = self.journal.run(current["id"])
        self.assertEqual(saved["imageSource"], "native_archive")
        self.assertNotIn("imageFrames", saved)
        self.assertEqual(self.controller.read_run_image(saved)[0], native_jpeg)
        self.assertEqual(self.images.read_preview(current["id"])[0], JPEG)
        # The gallery's legacy URL follows the final native archive. An exact
        # older revision can still select its own verified stack bytes.
        response = self.controller.read_preview_response(current["id"])
        self.assertEqual(response.data, native_jpeg)
        self.assertNotIn("X-Seestar-Preview-Sha256", response.headers)
        response = self.controller.read_preview_response(current["id"], saved["previewSha256"])
        self.assertEqual(response.data, JPEG)
        self.assertEqual(response.headers["X-Seestar-Preview-Fresh"], "false")
