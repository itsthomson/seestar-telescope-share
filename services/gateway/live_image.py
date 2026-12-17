"""Bounded, one-shot stack images on the private Seestar image socket.

This client accepts JPEG only and never starts streaming or changes telescope
settings. The caller must confirm JPEG mode and ownership of the active stack.
"""
from __future__ import annotations

from io import BytesIO
import json
import socket
import struct
import threading
import time
import zipfile
import zlib

MAX_RAW_BYTES = 64 * 1024 * 1024
MAX_JPEG_BYTES = 16 * 1024 * 1024
MAX_JPEG_PIXELS = 16_777_216
REQUEST_ID = 23
IMAGE_READ_TIMEOUT = 30
DIAGNOSTIC_BYTE_LIMIT = MAX_JPEG_BYTES + 32 * (80 + 4096)
DIAGNOSTIC_ERRORS = frozenset({
    "image_cancelled", "image_busy", "image_timeout", "image_connection_unavailable", "image_truncated",
    "invalid_image_header", "image_size_exceeded", "invalid_image_text", "invalid_image_geometry",
    "jpeg_preview_required", "unmatched_image_reply", "image_unavailable", "invalid_image_jpeg", "image_reply_limit",
})


class LiveImageError(Exception):
    """Fixed diagnostic only. Never include native text or image bytes."""


def inflate_raw(payload, expected):
    # Bound the central-directory entry count before ZipFile allocates objects.
    end = payload.rfind(b"PK\x05\x06", max(0, len(payload) - 65557))
    if end < 0 or end + 22 > len(payload):
        raise LiveImageError("invalid_image_archive")
    disk, directory_disk, disk_count, total, size, offset, comment = struct.unpack_from("<HHHHIIH", payload, end + 4)
    if (disk or directory_disk or disk_count != total or not 1 <= total <= 16
            or size > 131072 or offset + size > end or end + 22 + comment != len(payload)):
        raise LiveImageError("invalid_image_archive")
    try:
        with zipfile.ZipFile(BytesIO(payload)) as archive:
            entries = [info for info in archive.infolist() if info.filename == "raw_data"]
            if len(entries) != 1:
                raise LiveImageError("invalid_image_archive")
            info = entries[0]
            if (info.file_size != expected or info.flag_bits & 1
                    or info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
                raise LiveImageError("invalid_image_archive")
            with archive.open(info) as source:
                return source.read(expected + 1)
    except (ValueError, KeyError, OSError, RuntimeError, zipfile.BadZipFile, zlib.error, NotImplementedError):
        raise LiveImageError("invalid_image_archive") from None


def _unpack_header(header):
    if len(header) != 80 or struct.unpack_from(">HHH", header) != (0x03C3, 2, 80):
        raise LiveImageError("invalid_image_header")
    size = struct.unpack_from(">I", header, 6)[0]
    image_type, data_type, request_id = header[13:16]
    width, height = struct.unpack_from(">HH", header, 16)
    return size, image_type, data_type, request_id, width, height


def parse_header(header):
    size, image_type, data_type, request_id, width, height = _unpack_header(header)
    if size == 0 or size > MAX_RAW_BYTES:
        raise LiveImageError("image_size_exceeded")
    if data_type in (0, 1):
        if size > 4096:
            raise LiveImageError("invalid_image_text")
    elif data_type not in (2, 3):
        raise LiveImageError("invalid_image_geometry")
    elif (image_type, data_type) != (4, 2) and not (1 <= width <= 8192 and 1 <= height <= 8192):
        raise LiveImageError("invalid_image_geometry")
    return size, image_type, data_type, request_id, width, height


def jpeg_dimensions(payload):
    """Read bounded encoded geometry; JPEG transport headers may report 0x0.

    Firmware 8.46+ uses self-describing JPEG bytes. This validates marker and
    frame bounds before the browser decodes pixels; it is not a pixel decoder.
    """
    if (not 4 <= len(payload) <= MAX_JPEG_BYTES or not payload.startswith(b"\xff\xd8")
            or not payload.endswith(b"\xff\xd9")):
        raise LiveImageError("invalid_image_jpeg")
    position, dimensions = 2, None
    sof_markers = {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}
    for _ in range(256):
        if position >= len(payload) or payload[position] != 0xFF:
            raise LiveImageError("invalid_image_jpeg")
        while position < len(payload) and payload[position] == 0xFF:
            position += 1
        if position >= len(payload):
            raise LiveImageError("invalid_image_jpeg")
        marker = payload[position]
        position += 1
        if marker in {0x00, 0xD8, 0xD9} or 0xD0 <= marker <= 0xD7:
            raise LiveImageError("invalid_image_jpeg")
        if marker == 0x01:
            continue
        if position + 2 > len(payload):
            raise LiveImageError("invalid_image_jpeg")
        length = struct.unpack_from(">H", payload, position)[0]
        if length < 2 or position + length > len(payload):
            raise LiveImageError("invalid_image_jpeg")
        if marker in sof_markers:
            if dimensions is not None or length < 8:
                raise LiveImageError("invalid_image_jpeg")
            precision = payload[position + 2]
            height, width = struct.unpack_from(">HH", payload, position + 3)
            components = payload[position + 7]
            if precision != 8 or not 1 <= components <= 4 or length != 8 + 3 * components:
                raise LiveImageError("invalid_image_jpeg")
            if not (1 <= width <= 8192 and 1 <= height <= 8192) or width * height > MAX_JPEG_PIXELS:
                raise LiveImageError("invalid_image_geometry")
            dimensions = (width, height)
        if marker == 0xDA:
            if dimensions is None or length < 6:
                raise LiveImageError("invalid_image_jpeg")
            scan_components = payload[position + 2]
            if (not 1 <= scan_components <= components or length != 6 + 2 * scan_components
                    or position + length >= len(payload) - 2):
                raise LiveImageError("invalid_image_jpeg")
            return dimensions
        position += length
    raise LiveImageError("invalid_image_jpeg")


def decode_image(header, payload):
    size, image_type, data_type, request_id, width, height = parse_header(header)
    if len(payload) != size or request_id != REQUEST_ID or data_type not in (2, 3):
        raise LiveImageError("image_unavailable")
    if image_type == 4 and data_type == 2:
        if len(payload) > MAX_JPEG_BYTES or not payload.startswith(b"\xff\xd8\xff") or not payload.endswith(b"\xff\xd9"):
            raise LiveImageError("invalid_image_jpeg")
        jpeg_dimensions(payload)
        return payload
    # The pinned adapter documents little-endian 16-bit GRBG Bayer and RGB48.
    bytes_per_pixel = {1: 2, 5: 6}.get(image_type)
    expected = width * height * (bytes_per_pixel or 0)
    if not bytes_per_pixel or expected > MAX_RAW_BYTES:
        raise LiveImageError("unsupported_image_format")
    raw = payload
    if data_type == 3:
        raw = inflate_raw(payload, expected)
    if len(raw) != expected:
        raise LiveImageError("invalid_image_pixels")
    try:
        import cv2
        import numpy as np
    except ImportError:
        raise LiveImageError("image_conversion_unavailable") from None
    try:
        pixels = np.frombuffer(raw, dtype="<u2")
        if image_type == 1:
            image = cv2.cvtColor(pixels.reshape(height, width), cv2.COLOR_BAYER_GRBG2BGR)
        else:
            image = cv2.cvtColor(pixels.reshape(height, width, 3), cv2.COLOR_RGB2BGR)
        sample = image.reshape(-1)[::max(1, image.size // 65536)]
        low, high = np.percentile(sample, [0.5, 99.5])
        if high <= low:
            low, high = 0, 65535
        image = cv2.subtract(image, (float(low), float(low), float(low), 0))
        image = cv2.convertScaleAbs(image, alpha=255 / (high - low))
        scale = min(1, 1600 / max(width, height))
        if scale < 1:
            image = cv2.resize(image, (max(1, round(width * scale)), max(1, round(height * scale))), interpolation=cv2.INTER_AREA)
        ok, encoded = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 85])
        if not ok or encoded.nbytes > MAX_JPEG_BYTES:
            raise LiveImageError("image_conversion_failed")
        return encoded.tobytes()
    except (cv2.error, ValueError, MemoryError):
        raise LiveImageError("image_conversion_failed") from None


class StackImageClient:
    def __init__(self, timeout=IMAGE_READ_TIMEOUT, connect=socket.create_connection):
        self.timeout, self.connect = timeout, connect
        self._lock = threading.Lock()
        self._read_token = None
        self._active_socket = None
        self._cancel_generation = 0
        self._diagnostic = self._new_diagnostic("idle")
        self._diagnostic_started_at = None

    @staticmethod
    def _new_diagnostic(outcome):
        return {"phase": "idle", "outcome": outcome, "errorCategory": None, "elapsedMs": 0,
                "querySent": False, "receivedBytes": 0, "payloadBytes": 0, "headerBytes": 0,
                "headerCount": 0, "readTimeouts": 0, "imageHeartbeats": 0, "lastHeader": None}

    def diagnostic(self):
        """Detached fixed-schema metadata; never socket data or native text."""
        with self._lock:
            value = dict(self._diagnostic)
            if value["outcome"] == "pending":
                value["elapsedMs"] = min(60000, max(0, round((time.monotonic() - self._diagnostic_started_at) * 1000)))
            if value["lastHeader"] is not None:
                value["lastHeader"] = dict(value["lastHeader"])
            return value

    def _diagnose(self, token, *, received=0, payload=0, timeout=0, heartbeat=0, header=0, **fields):
        with self._lock:
            if self._read_token is not token:
                return
            value = self._diagnostic
            for key, increment, limit in (("receivedBytes", received, DIAGNOSTIC_BYTE_LIMIT),
                                          ("payloadBytes", payload, DIAGNOSTIC_BYTE_LIMIT),
                                          ("readTimeouts", timeout, 128), ("imageHeartbeats", heartbeat, 32),
                                          ("headerCount", header, 32)):
                value[key] = min(limit, value[key] + increment)
            value.update(fields)

    def _finish_diagnostic(self, token, error=None):
        with self._lock:
            if self._read_token is not token:
                return
            value = self._diagnostic
            category = error if error in DIAGNOSTIC_ERRORS else "image_unconfirmed" if error is not None else None
            framing = value["lastHeader"]
            if (category == "image_unavailable" and framing is not None
                    and framing["replyClass"] == "image" and framing["dataType"] in (0, 1)):
                category = "native_text_error" if framing["dataType"] == 1 else "framed_text_reply"
            value.update(outcome="jpeg_received" if error is None else "cancelled" if category == "image_cancelled" else "failed",
                         errorCategory=category,
                         elapsedMs=min(60000, max(0, round((time.monotonic() - self._diagnostic_started_at) * 1000))))
            if error is None:
                value["phase"] = "finished"

    def cancel(self):
        """Interrupt this client's current read, including an in-flight connect.

        Closing a local image socket issues no native control operation. The
        generation also fences a connect that has not returned a socket yet.
        Future separately admitted reads remain possible after cleanup.
        """
        with self._lock:
            self._cancel_generation += 1
            stream = self._active_socket
        if stream is not None:
            try:
                stream.shutdown(socket.SHUT_RDWR)
            except (AttributeError, OSError):
                pass
            try:
                stream.close()
            except (AttributeError, OSError):
                pass

    def _is_cancelled(self, cancelled, generation):
        with self._lock:
            return cancelled.is_set() or generation != self._cancel_generation

    def read(self, cancelled: threading.Event):
        token = object()
        with self._lock:
            if self._read_token is not None:
                raise LiveImageError("image_cancelled" if cancelled.is_set() else "image_busy")
            self._read_token = token
            generation = self._cancel_generation
            self._diagnostic_started_at = time.monotonic()
            self._diagnostic = self._new_diagnostic("pending")
            deadline = self._diagnostic_started_at + self.timeout
            heartbeat_at = self._diagnostic_started_at + 3
        try:
            if self._is_cancelled(cancelled, generation):
                raise LiveImageError("image_cancelled")
            self._diagnose(token, phase="connect")
            with self.connect(("127.0.0.1", 4800), timeout=3) as stream:
                with self._lock:
                    if cancelled.is_set() or generation != self._cancel_generation:
                        raise LiveImageError("image_cancelled")
                    self._active_socket = stream
                    self._diagnostic["phase"] = "query"
                stream.settimeout(0.5)
                # The tiny initial query is bounded by the socket timeout;
                # cancellation cannot pass this check and then race a new send.
                with self._lock:
                    if cancelled.is_set() or generation != self._cancel_generation:
                        raise LiveImageError("image_cancelled")
                    if time.monotonic() >= deadline:
                        raise LiveImageError("image_timeout")
                    stream.sendall(json.dumps({"id": REQUEST_ID, "method": "get_stacked_img"}).encode() + b"\r\n")
                    self._diagnostic.update(querySent=True, phase="header")

                def receive(length, body=False):
                    nonlocal heartbeat_at
                    parts = bytearray()
                    while len(parts) < length:
                        if self._is_cancelled(cancelled, generation):
                            raise LiveImageError("image_cancelled")
                        if time.monotonic() >= deadline:
                            raise LiveImageError("image_timeout")
                        if time.monotonic() >= heartbeat_at:
                            stream.sendall(b'{"id":1,"method":"test_connection"}\r\n')
                            self._diagnose(token, heartbeat=1)
                            heartbeat_at = time.monotonic() + 3
                        try:
                            part = stream.recv(min(65536, length - len(parts)))
                        except socket.timeout:
                            self._diagnose(token, timeout=1)
                            continue
                        if not part:
                            if self._is_cancelled(cancelled, generation):
                                raise LiveImageError("image_cancelled")
                            raise LiveImageError("image_truncated")
                        parts.extend(part)
                        self._diagnose(token, received=len(part), payload=len(part) if body else 0,
                                       **({} if body else {"headerBytes": min(80, len(parts))}))
                    return bytes(parts)

                for _ in range(32):
                    self._diagnose(token, phase="header", headerBytes=0)
                    header = receive(80)
                    size, image_type, data_type, request_id, width, height = _unpack_header(header)
                    self._diagnose(token, header=1, lastHeader={"payloadLength": size, "imageType": image_type,
                        "dataType": data_type, "width": width, "height": height,
                        "replyClass": "image" if request_id == REQUEST_ID else "heartbeat" if request_id == 1 else "other"})
                    parse_header(header)
                    if request_id == REQUEST_ID and data_type in (2, 3):
                        if image_type != 4 or data_type != 2 or size > MAX_JPEG_BYTES:
                            raise LiveImageError("jpeg_preview_required")
                    elif request_id != REQUEST_ID and (request_id != 1 or data_type not in (0, 1)):
                        raise LiveImageError("unmatched_image_reply")
                    self._diagnose(token, phase="body")
                    payload = receive(size, body=True)
                    if request_id == REQUEST_ID:
                        self._diagnose(token, phase="decode")
                        image = decode_image(header, payload)
                        if self._is_cancelled(cancelled, generation):
                            raise LiveImageError("image_cancelled")
                        self._finish_diagnostic(token)
                        return image
                    if request_id != 1 or data_type not in (0, 1):
                        raise LiveImageError("unmatched_image_reply")
                raise LiveImageError("image_reply_limit")
        except LiveImageError as error:
            self._finish_diagnostic(token, str(error))
            raise
        except OSError:
            if self._is_cancelled(cancelled, generation):
                self._finish_diagnostic(token, "image_cancelled")
                raise LiveImageError("image_cancelled") from None
            self._finish_diagnostic(token, "image_connection_unavailable")
            raise LiveImageError("image_connection_unavailable") from None
        except BaseException:
            self._finish_diagnostic(token, "image_unconfirmed")
            raise
        finally:
            with self._lock:
                if self._read_token is token:
                    self._active_socket = None
                    self._read_token = None
