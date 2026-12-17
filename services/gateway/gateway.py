"""Authenticated, durable Seestar gateway with explicit live-operation adapters.

Only the bounded catalog observing workflow is exposed. Public callers cannot
send arbitrary telescope RPCs, URLs, filesystem names or roof commands.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import math
import os
import re
import signal
import socket
import struct
from pathlib import Path
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from email.utils import format_datetime, parsedate_to_datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, quote, unquote, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import UUID
from zoneinfo import ZoneInfo
from live_image import LiveImageError, MAX_JPEG_BYTES, StackImageClient

VERSION = "0.2.0"
MAX_BODY = 16_384
MAX_UPSTREAM_BODY = 262_144
MAX_IMAGE_BODY = 32 * 1024 * 1024
MAX_ARCHIVE_BODY = 20 * 1024 * 1024
STARFRONT_MONITOR_IDS = (*range(1, 11), *range(15, 21))
SYNC_TIMEOUT = "Error: Exceeded allotted wait time for result"
ADAPTER_HEALTH_PATH = Path("/tmp/seestar-bridge/adapter-health.json")
READONLY_DIAGNOSTIC_TIMEOUT = 15
CONNECTION_WARMUP_SECONDS = 60
PREVIEW_INTERVAL_SECONDS = 15
PREVIEW_FRESH_SECONDS = 90
PREVIEW_EVENT_TIMEOUT = 1
MEDIA_PROOF_MAX_AGE = 5
MEDIA_MAX_SECONDS = 30
ISOLATED_MEDIA_MAX_SECONDS = 60
MAX_KERNEL_SNMP_BYTES = 64 * 1024
MAX_KERNEL_COUNTER = (1 << 64) - 1
MAX_KERNEL_DELTA = 1_000_000_000_000
KERNEL_INGRESS_FIELDS = (
    ("Udp", "InDatagrams", "udpInDatagrams"), ("Udp", "InErrors", "udpInErrors"),
    ("Udp", "RcvbufErrors", "udpRcvbufErrors"), ("Udp", "InCsumErrors", "udpInCsumErrors"),
    ("Ip", "InDiscards", "ipv4InDiscards"), ("Ip", "InHdrErrors", "ipv4InHdrErrors"),
    ("Ip", "ReasmReqds", "ipv4ReasmReqds"), ("Ip", "ReasmOKs", "ipv4ReasmOKs"),
    ("Ip", "ReasmFails", "ipv4ReasmFails"),
)

LEGACY_CATALOG = {
    "m31": (0.712, 41.269), "m42": (5.588, -5.391),
    "m45": (3.79, 24.117), "m33": (1.564, 30.66),
    "ngc7000": (20.988, 44.33), "m81": (9.926, 69.065),
}
MOVING_BODY_IDS = frozenset({"mercury", "venus", "earth", "mars", "jupiter", "saturn", "uranus", "neptune", "pluto", "sun", "moon"})
_installed_catalog = Path(__file__).resolve().parent / "data" / "openngc-index.json"
CATALOG_PATH = (_installed_catalog if _installed_catalog.is_file() or len(Path(__file__).resolve().parents) < 3
                else Path(__file__).resolve().parents[2] / "data" / "openngc-index.json")


def load_catalog(path):
    """Load the same installed, fixed-coordinate allowlist used by the web app.

    Catalog absence/corruption fails startup closed. A web request never supplies
    an external catalog URL or changes this table, and the native finite-plan
    mode still cannot admit a moving Solar System target.
    """
    try:
        path = Path(path).resolve()
        with path.open("rb") as source:
            raw = source.read(16 * 1024 * 1024 + 1)
        if len(raw) > 16 * 1024 * 1024:
            raise ValueError()
        rows = json.loads(raw, parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
        if isinstance(rows, dict):
            manifest = rows
            if (set(manifest) != {"format", "parts", "count", "uncompressedSha256"}
                    or manifest["format"] != "openngc-shards-v1"
                    or type(manifest["count"]) is not int or not 1 <= manifest["count"] <= 30_000
                    or not isinstance(manifest["uncompressedSha256"], str)
                    or re.fullmatch(r"[0-9a-f]{64}", manifest["uncompressedSha256"]) is None
                    or not isinstance(manifest["parts"], list) or not 1 <= len(manifest["parts"]) <= 150):
                raise ValueError()
            rows, seen, total_bytes = [], set(), 0
            complete = hashlib.sha256(b"[\n")
            for part in manifest["parts"]:
                if (not isinstance(part, dict) or set(part) != {"file", "sha256", "bytes", "count"}
                        or not isinstance(part["file"], str)
                        or re.fullmatch(r"catalog/targets-[0-9]{3}\.json", part["file"]) is None
                        or part["file"] in seen
                        or not isinstance(part["sha256"], str) or re.fullmatch(r"[0-9a-f]{64}", part["sha256"]) is None
                        or type(part["bytes"]) is not int or not 1 <= part["bytes"] <= 65_536
                        or type(part["count"]) is not int or not 1 <= part["count"] <= 30_000):
                    raise ValueError()
                seen.add(part["file"])
                total_bytes += part["bytes"]
                if total_bytes > 16 * 1024 * 1024 or len(rows) + part["count"] > manifest["count"]:
                    raise ValueError()
                part_path = (path.parent / part["file"]).resolve()
                # The pinned manifest cannot redirect reads outside its data
                # directory, including through a symlink in a local checkout.
                part_path.relative_to(path.parent)
                with part_path.open("rb") as source:
                    part_raw = source.read(part["bytes"] + 1)
                if (len(part_raw) != part["bytes"] or hashlib.sha256(part_raw).hexdigest() != part["sha256"]
                        or not part_raw.startswith(b"[\n") or not part_raw.endswith(b"\n]\n")):
                    raise ValueError()
                part_rows = json.loads(part_raw, parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
                if not isinstance(part_rows, list) or len(part_rows) != part["count"]:
                    raise ValueError()
                if rows:
                    complete.update(b",\n")
                complete.update(part_raw[2:-3])
                rows.extend(part_rows)
            if len(rows) != manifest["count"]:
                raise ValueError()
            # Preserve original UTF-8 and numeric lexemes while checking the
            # complete ordered catalog, not a language-specific reserialization.
            complete.update(b"\n]\n")
            if complete.hexdigest() != manifest["uncompressedSha256"]:
                raise ValueError()
        if not isinstance(rows, list) or not 1 <= len(rows) <= 30_000:
            raise ValueError()
        catalog = {}
        for row in rows:
            if not isinstance(row, dict) or not {"id", "type", "raHours", "decDegrees"}.issubset(row):
                raise ValueError()
            key, ra, dec = row["id"], row["raHours"], row["decDegrees"]
            if (not isinstance(key, str) or re.fullmatch(r"[a-z][a-z0-9]{0,39}", key) is None
                    or key in catalog or key in MOVING_BODY_IDS
                    or row["type"] not in {"Galaxy", "Nebula", "Star cluster"}
                    or type(ra) not in (int, float) or type(dec) not in (int, float)
                    or not math.isfinite(ra) or not math.isfinite(dec)
                    or not 0 <= ra < 24 or not -28.4525 <= dec <= 90):
                raise ValueError()
            catalog[key] = (ra, dec)
        # Existing run histories and command fingerprints retain the exact
        # original six coordinates despite more precise upstream positions.
        catalog.update(LEGACY_CATALOG)
        return catalog
    except (OSError, TypeError, ValueError, OverflowError):
        raise ValueError("The installed deep-sky catalog is unavailable or invalid.") from None


CATALOG = load_catalog(CATALOG_PATH)


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class GatewayError(Exception):
    def __init__(self, code: str, message: str, status: int = 400):
        super().__init__(message)
        self.code, self.message, self.status = code, message, status


def parse_readonly_diagnostic_id(value):
    """Only an explicit, canonical operator-issued UUID enables this probe."""
    if value is None or value == "":
        return None
    try:
        if not isinstance(value, str) or str(UUID(value)) != value:
            raise ValueError()
    except (ValueError, TypeError, AttributeError):
        raise ValueError("TELESCOPE_READONLY_DIAGNOSTIC_ID must be a canonical UUID") from None
    return value


def parse_kernel_ingress_counters(raw):
    """Select fixed network-namespace counters; never retain proc text."""
    if not isinstance(raw, bytes) or not 0 < len(raw) <= MAX_KERNEL_SNMP_BYTES:
        return None
    try:
        rows = {"Ip:": [], "Udp:": []}
        for line in raw.decode("ascii").splitlines():
            fields = line.split()
            if fields and fields[0] in rows:
                rows[fields[0]].append(fields[1:])
        selected = {}
        for protocol in ("Ip", "Udp"):
            pair = rows[protocol + ":"]
            if len(pair) != 2:
                return None
            header, values = pair
            if (not header or len(header) != len(values) or len(set(header)) != len(header)
                    or any(re.fullmatch(r"[A-Za-z][A-Za-z0-9]*", name) is None for name in header)
                    or any(re.fullmatch(r"[0-9]{1,20}", value) is None for value in values)):
                return None
            counts = [int(value) for value in values]
            if any(value > MAX_KERNEL_COUNTER for value in counts):
                return None
            mapped = dict(zip(header, counts))
            for section, name, output in KERNEL_INGRESS_FIELDS:
                if section == protocol:
                    if name not in mapped:
                        return None
                    selected[output] = mapped[name]
        return selected
    except (UnicodeError, ValueError):
        return None


def read_kernel_ingress_counters():
    try:
        with open("/proc/net/snmp", "rb") as source:
            return parse_kernel_ingress_counters(source.read(MAX_KERNEL_SNMP_BYTES + 1))
    except Exception:
        # Optional diagnostics cannot affect the claimed getter or heartbeat.
        return None


def kernel_ingress_delta(before, after):
    summary = {"scope": "network_namespace_aggregate_unattributed", "status": "unavailable"}
    names = {field[2] for field in KERNEL_INGRESS_FIELDS}
    if any(not isinstance(snapshot, dict) or set(snapshot) != names
           or any(type(value) is not int or not 0 <= value <= MAX_KERNEL_COUNTER for value in snapshot.values())
           for snapshot in (before, after)):
        return summary
    if any(after[name] < before[name] for name in names):
        return {**summary, "status": "reset"}
    return {**summary, "status": "available",
            "deltas": {name: min(MAX_KERNEL_DELTA, after[name] - before[name]) for _, _, name in KERNEL_INGRESS_FIELDS}}


def owned_archive_path(run_id, value, directory=False):
    """Canonical device-root path beneath exactly one run's private target."""
    try:
        if str(UUID(run_id)) != run_id or not isinstance(value, str) or not 1 <= len(value) <= 4096:
            return None
        if any(not character.isprintable() for character in value) or any(character in value for character in "\\%?#"):
            return None
        # Native output_file paths are relative to the image root, not URLs or
        # arbitrary absolute storage paths. Do not reinterpret encoded paths.
        parts = value.split("/")
        if (not 2 <= len(parts) <= 8 or any(not part or part in {".", ".."} or len(part) > 255 for part in parts)
                or parts[:2] != ["MyWorks", "SS-" + run_id]):
            return None
        if not directory and (len(parts) < 3 or not value.lower().endswith((".fit", ".fits", ".fts", ".jpg", ".jpeg"))):
            return None
        return value
    except (ValueError, TypeError, AttributeError):
        return None


def native_archive_output(run_id, output):
    """Select the documented single output entry, excluding directories/subs."""
    if not isinstance(output, dict) or not isinstance(output.get("files"), list) or len(output["files"]) != 1:
        return None
    directory = owned_archive_path(run_id, output.get("path"), directory=True)
    item = output["files"][0]
    if not directory or not isinstance(item, dict) or type(item.get("type")) is not int or item["type"] not in {2, 3, 4, 10}:
        return None
    name = item.get("name")
    # The native contract names a root-relative file. A basename from a
    # compatible adapter is safe only under the independently owned directory.
    if isinstance(name, str) and "/" not in name:
        name = directory + "/" + name
    path = owned_archive_path(run_id, name)
    if not path or path.rsplit("/", 1)[0] != directory:
        return None
    return {"file": path, "type": item["type"]}


def native_archive_image(run):
    """Revalidate persisted, terminal native provenance before any file I/O."""
    source = run.get("nativeArchive")
    if (run.get("state") not in {"completed", "stopped"} or not isinstance(source, dict)
            or source.get("runId") != run.get("id") or source.get("terminalState") not in {"complete", "cancel", "fail"}
            or not isinstance(source.get("connectionId"), str)):
        return None
    try:
        if str(UUID(source["connectionId"])) != source["connectionId"]:
            return None
    except (ValueError, TypeError, AttributeError):
        return None
    path = owned_archive_path(run["id"], source.get("file"))
    if not path or type(source.get("type")) is not int or source["type"] not in {2, 3, 4, 10}:
        return None
    fits = path.lower().endswith((".fit", ".fits", ".fts"))
    jpeg = path.rsplit(".", 1)[0] + ".jpg" if fits else path
    result = {"url": "http://127.0.0.1/" + jpeg, "name": "SS-" + run["id"]}
    if fits:
        result["nativeFitsPath"] = path
    return result


def json_value_type(value):
    if value is None:
        return "null"
    return {dict: "object", list: "array", str: "string", int: "integer",
            float: "number", bool: "boolean"}.get(type(value), "other")


def identity_reply_shape(raw):
    envelope = raw if isinstance(raw, dict) else {}
    result = envelope.get("result")
    device = result.get("device") if isinstance(result, dict) else None
    firmware = device.get("firmware_ver_int") if isinstance(device, dict) else None
    return {
        "envelopeType": json_value_type(raw), "codePresent": "code" in envelope,
        "codeType": json_value_type(envelope.get("code")),
        "resultType": json_value_type(result), "deviceType": json_value_type(device),
        "firmwareType": json_value_type(firmware),
        "firmwarePositiveInteger": type(firmware) is int and firmware > 0,
        "syncTimedOut": "code" not in envelope and result == SYNC_TIMEOUT,
    }


def adapter_health_snapshot(path=ADAPTER_HEALTH_PATH):
    """Read only the fixed private health schema. Never log arbitrary JSON fields."""
    try:
        with path.open("rb") as source:
            encoded = source.read(8193)
        if len(encoded) > 8192:
            return {"available": False}
        raw = json.loads(encoded)
        if not isinstance(raw, dict):
            return {"available": False}
        result = {"available": True}
        for name in ("is_connected", "get_msg_thread_alive", "heartbeat_msg_thread_alive",
                     "interopConfigured", "verifyInjection"):
            if type(raw.get(name)) is bool:
                result[name] = raw[name]
        count = raw.get("_consecutive_sync_timeouts")
        if type(count) is int and 0 <= count <= 1_000_000:
            result["_consecutive_sync_timeouts"] = count
        if raw.get("lastSyncMethod") in {
            "test_connection", "get_device_state", "pi_get_time", "get_setting",
            "get_view_state", "iscope_get_app_state", "scope_get_equ_coord",
            "set_setting", "set_view_plan", "stop_func", "iscope_stop_view", "other",
        }:
            result["lastSyncMethod"] = raw["lastSyncMethod"]
        if raw.get("resultKind") in {"timeout", "native"}:
            result["resultKind"] = raw["resultKind"]
        failure = raw.get("exception")
        if isinstance(failure, dict):
            safe = {}
            if failure.get("class") in {
                "KeyError", "TypeError", "ValueError", "RuntimeError", "AttributeError",
                "IndexError", "OSError", "TimeoutError", "ConnectionError", "BrokenPipeError",
                "ConnectionResetError", "UnicodeDecodeError", "JSONDecodeError",
                "AssertionError", "Exception",
            }:
                safe["class"] = failure["class"]
            if failure.get("file") in {
                "seestar_device.py", "run_adapter.py", "threading.py", "socket.py",
                "decoder.py", "__init__.py", "unknown",
            }:
                safe["file"] = failure["file"]
            line = failure.get("line")
            if type(line) is int and 0 <= line <= 1_000_000:
                safe["line"] = line
            result["exception"] = safe
        return result
    except (ValueError, OSError, TypeError):
        return {"available": False}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class AlpacaReader:
    """Only this explicit read method is exposed, never arbitrary Alpaca/RPC."""

    def __init__(self, base_url: str, device_number: int = 1, timeout: float = 5):
        parsed = urlsplit(base_url)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise ValueError("ALPACA_BASE_URL must be an HTTP(S) origin")
        if parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ValueError("ALPACA_BASE_URL cannot contain credentials, query or fragment")
        if parsed.path not in ("", "/"):
            raise ValueError("ALPACA_BASE_URL must be an origin without a path")
        if not 0 <= device_number <= 999:
            raise ValueError("ALPACA_DEVICE_NUMBER must be 0..999")
        self.url = f"{base_url.rstrip('/')}/api/v1/telescope/{device_number}/action"
        self.timeout = timeout
        self._transaction = 0
        self.device_reply_shape = None
        self._lock = threading.Lock()
        # Ignore HTTP(S)_PROXY: this private local adapter must not leak data to
        # an ambient proxy. Redirects are also refused rather than followed.
        from urllib.request import ProxyHandler
        self._opener = build_opener(ProxyHandler({}), NoRedirect())

    def action(self, action: str, parameters: dict[str, Any] | None = None, *, timeout=None) -> Any:
        with self._lock:
            self._transaction += 1
            transaction = self._transaction
        body = urlencode({
            "Action": action,
            "Parameters": json.dumps(parameters or {}),
            "ClientID": "31001",
            "ClientTransactionID": str(transaction),
        }).encode()
        req = Request(self.url, body, {"Content-Type": "application/x-www-form-urlencoded"}, method="PUT")
        try:
            with self._opener.open(req, timeout=self.timeout if timeout is None else timeout) as response:
                raw = response.read(MAX_UPSTREAM_BODY + 1)
            if len(raw) > MAX_UPSTREAM_BODY:
                raise GatewayError("upstream_response_too_large", "The device response was too large.", 502)
            envelope = json.loads(raw, parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
        except GatewayError:
            raise
        except (HTTPError, URLError, TimeoutError, OSError):
            raise GatewayError("upstream_unavailable", "The telescope adapter did not answer in time.", 503) from None
        except (ValueError, TypeError):
            raise GatewayError("upstream_invalid_response", "The telescope adapter returned invalid JSON.", 502) from None
        if not isinstance(envelope, dict) or type(envelope.get("ErrorNumber")) is not int:
            raise GatewayError("upstream_invalid_response", "The telescope adapter returned an invalid Alpaca envelope.", 502)
        if envelope["ErrorNumber"] != 0:
            # Never echo arbitrary upstream messages (which may contain paths,
            # identifiers or credentials) into API responses or logs.
            raise GatewayError("upstream_device_error", "The telescope adapter reported a device error.", 502)
        if "Value" not in envelope:
            raise GatewayError("upstream_invalid_response", "The telescope adapter returned an invalid Alpaca envelope.", 502)
        value = envelope["Value"]
        if isinstance(value, str):
            try:
                value = json.loads(value)
            except ValueError:
                raise GatewayError("upstream_invalid_response", "The telescope adapter returned an invalid device state.", 502) from None
        if not isinstance(value, (dict, list, bool, int, float)) or (isinstance(value, dict) and (value.get("error") or value.get("code", 0) != 0)):
            raise GatewayError("upstream_device_error", "The telescope adapter did not return a usable device state.", 502)
        return value

    def method(self, method: str, params: Any = None, *, timeout=None) -> Any:
        value = {"method": method}
        if params is not None:
            value["params"] = params
        if method == "get_device_state":
            self.device_reply_shape = None
        result = self.action("method_sync", value) if timeout is None else self.action("method_sync", value, timeout=timeout)
        if method == "get_device_state":
            self.device_reply_shape = identity_reply_shape(result)
        # The pinned adapter echoes a request with a fixed result string when
        # native RPC times out. It is not a successful device response.
        if isinstance(result, dict) and "code" not in result and result.get("result") == SYNC_TIMEOUT:
            raise GatewayError("telescope_timeout", "The telescope did not answer its control request in time.", 503)
        return result

    def device_state(self) -> Any:
        return self.method("get_device_state", {"keys": ["device", "location_lon_lat"]})

    def events(self) -> dict[str, Any]:
        value = self.action("get_event_state", {})
        result = value.get("result") if isinstance(value, dict) else None
        if not isinstance(result, dict):
            raise GatewayError("upstream_invalid_response", "Telescope events are unavailable.", 502)
        return result

    def schedule(self, run=None) -> dict[str, Any]:
        value = self.action("get_schedule", {})
        if not isinstance(value, dict) or not isinstance(value.get("state"), str):
            raise GatewayError("upstream_invalid_response", "Telescope schedule is unavailable.", 502)
        return value

    def start(self, run: dict[str, Any]):
        # The cloud tunnel is an internal device connection. It can execute
        # observing methods directly; firmware refuses master_cli claims here.
        value = self.action("start_mosaic", {
            "schedule_id": run["id"], "target_name": "SS-" + run["id"],
            "ra": run["target"]["raHours"], "dec": run["target"]["decDegrees"],
            "is_j2000": True, "is_use_lp_filter": False,
            "is_use_autofocus": False, "panel_time_sec": run["durationSeconds"],
            "ra_num": 1, "dec_num": 1, "panel_overlap_percent": 20,
            "gain": 80, "num_tries": 1, "retry_wait_s": 0,
        })
        if not isinstance(value, dict) or value.get("schedule_id") != run["id"] or value.get("state") not in {"working", "stopped"}:
            raise GatewayError("upstream_command_unconfirmed", "The telescope has not confirmed this observing request.", 503)
        return value

    def stop(self, run_id: str):
        self.action("stop_scheduler", {"schedule_id": run_id})
        return self.method("iscope_stop_view")

    def stopped(self):
        value = self.method("get_view_state")
        result = value.get("result") if isinstance(value, dict) else None
        view = result.get("View") if isinstance(result, dict) else None
        if not isinstance(view, dict) or str(view.get("state", "")).lower() not in {"idle", "cancel", "complete", "fail"}:
            return False
        for name in ("AutoGoto", "AutoFocus", "Stack", "Exposure"):
            child = view.get(name)
            if isinstance(child, dict) and child.get("state") == "working":
                return False
        return True

    def last_image(self):
        # The pinned driver's convenience helper indexes list[0] without
        # checking whether this telescope has ever saved an image. Read the
        # actual catalog first so a genuinely empty device archive is a normal
        # empty state, not an adapter exception or a fabricated preview.
        catalog_reply = self.method("get_albums")
        catalog = catalog_reply.get("result") if isinstance(catalog_reply, dict) else None
        if not isinstance(catalog, dict) or not isinstance(catalog.get("path"), str) or not isinstance(catalog.get("list"), list):
            raise GatewayError("upstream_invalid_response", "The telescope returned an unrecognized image archive.", 502)
        albums = catalog["list"]
        if not albums or all(isinstance(group, dict) and isinstance(group.get("files"), list) and not group["files"] for group in albums):
            raise GatewayError("archive_empty", "This telescope has no saved images yet.", 404)
        value = self.action("get_last_image", {"is_subframe": False, "is_thumb": False})
        if not isinstance(value, dict) or not isinstance(value.get("url"), str):
            raise GatewayError("image_unavailable", "A saved telescope image is not available yet.", 404)
        return value

    def run_image(self, run):
        """Prefer the terminal plan's exact output over album enumeration."""
        return native_archive_image(run) or self.album_run_image(run)

    def album_run_image(self, run):
        """Find a saved JPEG with this exact owned target, never the latest photo."""
        owned_name = "SS-" + run["id"]
        reply = self.method("get_albums", {"name": owned_name})
        catalog = reply.get("result") if isinstance(reply, dict) else None
        if not isinstance(catalog, dict) or not isinstance(catalog.get("path"), str) or not isinstance(catalog.get("list"), list):
            raise GatewayError("upstream_invalid_response", "The telescope image archive is unavailable.", 502)
        # Unknown names select the default works folder on this firmware.
        # That fallback is not evidence of an owned album, even when it lists
        # similarly named directories or another user's most recent image.
        if owned_name not in unquote(catalog["path"]).split("/"):
            raise GatewayError("image_unavailable", "This observing run has no saved album yet.", 404)
        for group in catalog["list"]:
            if not isinstance(group, dict) or not isinstance(group.get("files"), list):
                continue
            for item in group["files"]:
                if not isinstance(item, dict) or not isinstance(item.get("name"), str) or type(item.get("type")) is not int or item["type"] in {0, 1}:
                    continue
                filename = item["name"]
                # The documented named-album listing returns actual files.
                # HTTP serves each file under path/name; a FITS file's JPEG
                # companion replaces .fit with .jpg. No conversion is invoked.
                if filename.lower().endswith(".fit"):
                    filename = filename[:-4] + ".jpg"
                elif not filename.lower().endswith((".jpg", ".jpeg")):
                    continue
                path = catalog["path"].strip("/") + "/" + filename.lstrip("/")
                return {"url": "http://127.0.0.1/" + path, "name": owned_name}
        raise GatewayError("image_unavailable", "This observing run has not saved its image yet.", 404)

    def connected(self):
        try:
            with self._opener.open(Request(self.url.rsplit("/", 1)[0] + "/connected?ClientID=31001&ClientTransactionID=1"), timeout=self.timeout) as response:
                raw = response.read(MAX_UPSTREAM_BODY + 1)
            value = json.loads(raw)
            return len(raw) <= MAX_UPSTREAM_BODY and value.get("ErrorNumber") == 0 and value.get("Value") is True
        except (ValueError, OSError, URLError, AttributeError):
            return False

    def check_clock(self):
        before = time.time()
        value = self.method("pi_get_time")
        clock = value.get("result") if isinstance(value, dict) else None
        if not isinstance(clock, dict) or not isinstance(clock.get("time_zone"), str) or clock["time_zone"].strip() != "America/Chicago":
            raise GatewayError("device_clock_unconfirmed", "The telescope must report its Starfront time zone.", 503)
        keys = ("year", "mon", "day", "hour", "min", "sec")
        if any(type(clock.get(key)) is not int for key in keys):
            raise GatewayError("device_clock_unconfirmed", "The telescope clock is unavailable.", 503)
        try:
            local = datetime(*(clock[key] for key in keys), tzinfo=ZoneInfo("America/Chicago"))
        except (ValueError, TypeError):
            raise GatewayError("device_clock_unconfirmed", "The telescope clock is invalid.", 503) from None
        after = time.time()
        candidates = [local.replace(fold=fold) for fold in (0, 1) if before - 5 <= local.replace(fold=fold).timestamp() <= after + 5]
        if not candidates:
            raise GatewayError("device_clock_mismatch", "The telescope clock differs from the current observatory time.", 503)
        return min(candidates, key=lambda candidate: abs(candidate.timestamp() - (before + after) / 2))


def precess_j2000(ra_hours, dec_degrees, now):
    centuries = (now / 86400 + 2440587.5 - 2451545.0) / 36525
    zeta = math.radians((2306.2181 * centuries + .30188 * centuries**2 + .017998 * centuries**3) / 3600)
    z = math.radians((2306.2181 * centuries + 1.09468 * centuries**2 + .018203 * centuries**3) / 3600)
    theta = math.radians((2004.3109 * centuries - .42665 * centuries**2 - .041833 * centuries**3) / 3600)
    ra, dec = math.radians(ra_hours * 15), math.radians(dec_degrees)
    a = math.cos(dec) * math.sin(ra + zeta)
    b = math.cos(theta) * math.cos(dec) * math.cos(ra + zeta) - math.sin(theta) * math.sin(dec)
    c = math.sin(theta) * math.cos(dec) * math.cos(ra + zeta) + math.cos(theta) * math.sin(dec)
    return ((math.degrees(math.atan2(a, b) + z) % 360) / 15, math.degrees(math.asin(max(-1, min(1, c)))))


class DevicePlanReader(AlpacaReader):
    """Native ViewPlan: the telescope itself owns the finite capture deadline.

    Unlike seestar_alp's scheduler this timer survives loss of the hosted app,
    gateway and adapter. It uses a single tele target with a unique plan ID.
    """
    control_mode = "device-plan"

    def __init__(self, *args, **kwargs):
        self.media_isolated = kwargs.pop("media_isolated", False) is True
        super().__init__(*args, **kwargs)
        self._view = None
        self._plan = None
        self._target = None
        self._stack = None
        self._owned_run = None
        self._event_request_sequence = 0
        self._event_observation_sequence = 0
        self._event_connection_id = None
        self._event_interval_context = None
        self._probe_mutex = threading.Lock()
        self._media_lock = threading.Lock()
        self._media_token = None
        self._media_generation = 0
        self._actual_native_proof = None
        self._media_proof_reusable = False
        self.last_actual_native_check_at = None

    def _event(self, name, *, timeout=None):
        with self._lock:
            self._event_request_sequence += 1
            sequence = self._event_request_sequence
        value = (self.action("get_event_state", {"event_name": name}) if timeout is None
                 else self.action("get_event_state", {"event_name": name}, timeout=timeout))
        result = value.get("result") if isinstance(value, dict) else None
        if not isinstance(result, dict):
            raise GatewayError("upstream_invalid_response", "Native plan events are unavailable.", 502)
        with self._lock:
            # An older concurrent HTTP response cannot restore an epoch that a
            # later event-cache request has already superseded.
            if sequence >= self._event_observation_sequence:
                self._event_observation_sequence = sequence
                self._event_connection_id = result.get("_gatewayConnectionId")
                names = ("_gatewayPlanIntervalSequence", "_gatewayTargetIntervalSequence", "_gatewayViewIntervalSequence")
                context = tuple(result.get(name) for name in names)
                self._event_interval_context = context if all(type(item) is int and item > 0 for item in context) else None
        return result

    def cached_connection_id(self):
        """Latest observed adapter epoch; never performs device or HTTP I/O."""
        with self._lock:
            return self._event_connection_id

    def cached_event_context(self):
        with self._lock:
            return self._event_connection_id, self._event_interval_context

    def _plan_event(self):
        return self._event("ViewPlan")

    def connection_id(self):
        connection = self._plan_event().get("_gatewayConnectionId")
        try:
            if not isinstance(connection, str) or str(UUID(connection)) != connection:
                raise ValueError()
        except ValueError:
            raise GatewayError("event_connection_unconfirmed", "The telescope event connection is not confirmed.", 503) from None
        return connection

    @staticmethod
    def _media_health():
        try:
            with ADAPTER_HEALTH_PATH.open("rb") as source:
                raw = source.read(8193)
            revision = hashlib.sha256(raw).digest()
            if len(raw) > 8192:
                return revision, True
            health = json.loads(raw)
            if not isinstance(health, dict):
                return revision, True
        except OSError:
            return None, False
        except (ValueError, TypeError):
            return revision, True
        negative = (any(health.get(key) is False for key in
            ("is_connected", "get_msg_thread_alive", "heartbeat_msg_thread_alive"))
            or type(health.get("_consecutive_sync_timeouts")) is int and health["_consecutive_sync_timeouts"] > 0
            or health.get("resultKind") == "timeout" or bool(health.get("exception")))
        return revision, negative

    def _retire_media(self, reason, expected=None, cancelled=True):
        with self._media_lock:
            token = self._media_token
            if expected is not None and token is not expected:
                return
            self._media_generation += 1
            self._media_proof_reusable = False
            if token is None or token["closing"]:
                return
            token["closing"] = True
            token["reason"] = reason
            if cancelled:
                token["cancelled"].set()
            timer = token.get("timer")
        if timer is not None:
            timer.cancel()
        try:
            token["close"]()
        finally:
            with self._media_lock:
                if self._media_token is token:
                    self._media_token = None
                token["closed"].set()

    def cancel_media(self, reason="cancelled"):
        # Never wait for an in-flight native probe to cancel a local socket.
        self._retire_media(reason)

    def finish_media(self, token):
        with self._media_lock:
            if self._media_token is token and "completedWithinWindow" not in token:
                token["completedWithinWindow"] = (not token["closing"] and not token["cancelled"].is_set()
                    and time.monotonic() < token["expires"] and time.time() < token["deadline"])
        self._retire_media("finished", token, cancelled=False)

    def media_valid(self, token):
        with self._media_lock:
            return (self._media_token is token and not token["closing"] and not token["cancelled"].is_set()
                    and time.monotonic() < token["expires"] and time.time() < token["deadline"])

    def media_result_valid(self, token):
        # The socket may already have closed normally. Recheck passive failure
        # evidence before publishing its bytes, without a new native request.
        revision, negative = self._media_health()
        within_window = token.get("completedWithinWindow", time.monotonic() < token["expires"])
        if self.media_isolated:
            with self._media_lock:
                proof = self._actual_native_proof
                if (proof is None or proof["connection"] != token["connection"]
                        or not 0 <= time.monotonic() - proof["monotonic"] <= MEDIA_PROOF_MAX_AGE):
                    return False
        return (within_window and not token["cancelled"].is_set()
                and time.time() < token["deadline"] and self.cached_connection_id() == token["connection"]
                and not (negative and revision != token["healthRevision"]))

    def _borrow_media_proof(self, run):
        with self._media_lock:
            token = self._media_token
        if token is None:
            return False
        if token["closing"]:
            if not token["closed"].wait(1):
                raise GatewayError("upstream_unavailable", "The image socket is still closing.", 503)
            return False
        if not self.media_valid(token):
            self._retire_media("expired", token)
            if not token["closed"].wait(1):
                raise GatewayError("upstream_unavailable", "The image socket is still closing.", 503)
            return False
        try:
            if token["connection"] != run.get("planConnectionId") or self.connection_id() != token["connection"]:
                raise GatewayError("plan_event_unconfirmed", "The telescope reconnected during this observing run.", 503)
            if not self.connected():
                raise GatewayError("telescope_disconnected", "The native control socket is disconnected.", 503)
            revision, negative = self._media_health()
            if negative and revision != token["healthRevision"]:
                raise GatewayError("upstream_unavailable", "The adapter reported a native control failure.", 503)
        except GatewayError:
            self._retire_media("connection_unconfirmed", token)
            raise
        if self.media_valid(token):
            return True
        self._retire_media("expired", token)
        if not token["closed"].wait(1):
            raise GatewayError("upstream_unavailable", "The image socket is still closing.", 503)
        return False

    def begin_media(self, run, cancelled, close):
        with self._media_lock:
            generation = self._media_generation
        if cancelled.is_set() or self.connection_id() != run.get("planConnectionId") or not self.connected():
            raise GatewayError("media_admission_unconfirmed", "A current native success must precede the image read.", 503)
        # The worker never holds the controller lock here, and never issues
        # a native RPC. Only an existing actual success admits an image read.
        with self._probe_mutex:
            revision, negative = self._media_health()
            now, wall = time.monotonic(), time.time()
            with self._media_lock:
                proof = self._actual_native_proof
                if (generation != self._media_generation or cancelled.is_set() or self._media_token is not None
                        or not self._media_proof_reusable or proof is None
                        or self.cached_connection_id() != run.get("planConnectionId")
                        or proof["connection"] != run.get("planConnectionId")
                        or not 0 <= now - proof["monotonic"] <= MEDIA_PROOF_MAX_AGE
                        or negative and revision != proof["healthRevision"]):
                    raise GatewayError("media_admission_unconfirmed", "A fresh actual native success must precede the image read.", 503)
                deadline = parse_deadline(run["endsAt"])
                duration = min(ISOLATED_MEDIA_MAX_SECONDS if self.media_isolated else MEDIA_MAX_SECONDS, deadline - wall)
                if duration <= 0:
                    raise GatewayError("media_admission_unconfirmed", "The observing deadline has passed.", 503)
                token = {"connection": proof["connection"], "cancelled": cancelled, "close": close,
                         "expires": now + duration, "deadline": deadline, "closing": False,
                         "closed": threading.Event(), "healthRevision": revision, "reason": None}
                self._media_token = token
                timer = threading.Timer(duration, lambda: self._retire_media("expired", token))
                timer.daemon = True
                token["timer"] = timer
                timer.start()
                return token

    def probe_active_connection(self, run):
        # Pure heartbeat only. Function-tree printers and identity refreshes
        # can block the actual S30 Pro while its Stack worker is running.
        if not self.media_isolated and self._borrow_media_proof(run):
            return
        with self._probe_mutex:
            if not self.media_isolated and self._borrow_media_proof(run):
                return
            try:
                if self.connection_id() != run.get("planConnectionId"):
                    raise GatewayError("plan_event_unconfirmed", "The telescope reconnected during this observing run.", 503)
                before_health, _ = self._media_health()
                value = self.method("test_connection")
                checked, checked_wall = time.monotonic(), time.time()
                if (not isinstance(value, dict) or type(value.get("code")) is not int or value["code"] != 0
                        or value.get("result") != "server connected!" or self.connection_id() != run.get("planConnectionId")):
                    raise GatewayError("upstream_unavailable", "The telescope control heartbeat is not confirmed.", 503)
                revision, negative = self._media_health()
                if negative and revision != before_health:
                    raise GatewayError("upstream_unavailable", "A new adapter failure superseded the native check.", 503)
                with self._media_lock:
                    self._actual_native_proof = {"connection": run["planConnectionId"], "monotonic": checked,
                                                "healthRevision": revision}
                    self._media_proof_reusable = True
                    self.last_actual_native_check_at = datetime.fromtimestamp(checked_wall, timezone.utc).isoformat()
            except GatewayError:
                with self._media_lock:
                    self._actual_native_proof = None
                    self._media_proof_reusable = False
                if self.media_isolated:
                    self._retire_media("connection_unconfirmed")
                raise

    @staticmethod
    def _current_event(event, name, connection):
        sequence = event.get("_gatewayEventSequence") if isinstance(event, dict) else None
        return (isinstance(event, dict) and event.get("Event") == name
                and event.get("_gatewayConnectionId") == connection
                and event.get("_gatewayEventConnectionId") == connection
                and type(sequence) is int and sequence > 0)

    def prepare(self, run):
        local = self.check_clock()
        first = self._plan_event()
        connection = first.get("_gatewayConnectionId")
        try:
            if not isinstance(connection, str) or str(UUID(connection)) != connection:
                raise ValueError()
        except ValueError:
            raise GatewayError("event_connection_unconfirmed", "The telescope event connection is not confirmed.", 503) from None
        run["planConnectionId"] = connection
        # These fixed selectors read the adapter's receipt cache, not native
        # getters. Capture an observed pre-submission baseline and recheck its
        # epoch; later progress updates are not ownership-start timestamps.
        cached = [first, *(self._event(name) for name in ("Target", "View", "Stack")), self._plan_event()]
        if any(event.get("_gatewayConnectionId") != connection for event in cached):
            raise GatewayError("event_connection_unconfirmed", "The telescope reconnected before plan submission.", 503)
        for name, event in zip(("ViewPlan", "Target", "View", "Stack", "ViewPlan"), cached):
            if event.get("_gatewayEventConnectionId") == connection and not self._current_event(event, name, connection):
                raise GatewayError("plan_event_unconfirmed", "The pre-submission event receipt is invalid.", 503)
        run["eventBaselineSequence"] = max((event["_gatewayEventSequence"] for event in cached
            if event.get("_gatewayEventConnectionId") == connection
            and type(event.get("_gatewayEventSequence")) is int and event["_gatewayEventSequence"] > 0), default=0)
        minute_start = local.replace(second=0, microsecond=0)
        # Device timers are minute-granular. End early rather than rounding
        # past a lease, and leave margin for clock/RPC scheduling uncertainty.
        run["hardEndsAt"] = run["endsAt"]
        hard_end = parse_deadline(run["hardEndsAt"]) - 30
        duration_minutes = math.floor((hard_end - minute_start.timestamp()) / 60)
        if duration_minutes < 2 or duration_minutes > 61:
            raise GatewayError("device_plan_window_too_short", "At least two minutes must remain to start a finite telescope plan.", 409)
        end = minute_start.timestamp() + duration_minutes * 60
        if end - time.time() < 65:
            raise GatewayError("device_plan_window_too_short", "The telescope plan deadline is too close.", 409)
        # The S30 Pro's broad settings getter stalls its control connection.
        # Exposure metadata stays unknown until actual capture telemetry exists.
        run["exposureSeconds"] = 0
        ra, dec = precess_j2000(run["target"]["raHours"], run["target"]["decDegrees"], time.time())
        run["endsAt"] = datetime.fromtimestamp(end, timezone.utc).isoformat()
        run["durationSeconds"] = max(0, math.floor(end - time.time()))
        run["devicePlan"] = {
            "plan_name": "SS-" + run["id"], "plan_target_af": False,
            "viewplan_gohome": False,
            "list": [{"target_id": UUID(run["id"]).int % (2**31 - 1),
                      "target_name": "SS-" + run["id"], "alias_name": "SS-" + run["id"],
                      "target_ra_dec": [ra, dec], "start_min": local.hour * 60 + local.minute,
                      "duration_min": duration_minutes, "camera_mode": "tele",
                      "lp_filter": False, "skip": False}],
        }
        return run

    def start(self, run):
        self.method("set_setting", {"viewplan_gohome": False})
        value = self.method("set_view_plan", run["devicePlan"])
        if not isinstance(value, dict) or type(value.get("code")) is not int or value["code"] != 0 or type(value.get("result")) is not int or value["result"] != 0:
            raise GatewayError("upstream_command_unconfirmed", "The device has not acknowledged the finite observing plan.", 503)
        self._plan = None
        self._owned_run = run
        return {"schedule_id": run["id"], "state": "working"}

    def configure_jpeg_preview(self):
        # The wire enum is the nested string "Jpg" (internal mode 0).
        # An unconfirmed setting never authorizes a potentially large raw read.
        try:
            value = self.method("set_setting", {"preview": {"image_transfer_mode": "Jpg"}})
        except GatewayError:
            return False
        return (isinstance(value, dict) and type(value.get("code")) is int and value["code"] == 0
                and type(value.get("result")) is int and value["result"] == 0)

    def convert_run_image(self, run):
        source = native_archive_image(run)
        if not source or "nativeFitsPath" not in source:
            raise GatewayError("image_unavailable", "This run has no verified native FITS output.", 404)
        # The controller durably claims this one optional disk conversion before
        # dispatch. It never changes capture, camera, mount or exposure state.
        value = self.method("fits_to_jpg", {"name": source["nativeFitsPath"]})
        result = value.get("result") if isinstance(value, dict) else None
        path = owned_archive_path(run["id"], result.get("jpg_name")) if isinstance(result, dict) else None
        if (not isinstance(value, dict) or type(value.get("code")) is not int or value["code"] != 0
                or path is None or "http://127.0.0.1/" + path != source["url"]):
            raise GatewayError("image_unavailable", "The telescope has not confirmed the owned JPEG conversion.", 404)
        return {"url": source["url"], "name": source["name"]}

    def schedule(self, run=None):
        if run is None:
            working, view = self._physical_state()
            self._view = view
            return {"schedule_id": "", "state": "working" if working or not self._view_stopped(view) else "stopped"}
        self._owned_run = run
        plan = self._plan_event()
        connection, event_connection = plan.get("_gatewayConnectionId"), plan.get("_gatewayEventConnectionId")
        if not isinstance(connection, str) or connection != event_connection or plan.get("Event") != "ViewPlan":
            raise GatewayError("plan_event_unconfirmed", "A current telescope event must confirm this observing plan.", 503)
        native_state = plan.get("state")
        if not isinstance(native_state, str) or native_state not in {"idle", "working", "complete", "cancel", "fail"}:
            raise GatewayError("upstream_invalid_response", "The telescope returned an unknown plan state.", 502)
        if native_state == "idle":
            raise GatewayError("plan_event_unconfirmed", "An idle plan event does not confirm that this run finished.", 503)
        data = plan.get("plan", {})
        if not isinstance(data, dict) or data.get("plan_name") != "SS-" + run["id"]:
            raise GatewayError("run_identity_unconfirmed", "The telescope plan event belongs to another run.", 503)
        if connection != run.get("planConnectionId") and native_state not in {"complete", "cancel", "fail"}:
            raise GatewayError("plan_event_unconfirmed", "The telescope reconnected before this plan was confirmed.", 503)
        state = {"working": "working", "idle": "stopped", "complete": "complete", "cancel": "stopped", "fail": "stopped"}[native_state]
        items = data.get("list", []) if isinstance(data, dict) else []
        if not isinstance(items, list):
            raise GatewayError("upstream_invalid_response", "The telescope returned an invalid plan target list.", 502)
        if state == "complete" and (type(plan.get("code", 0)) is not int or plan.get("code", 0) != 0 or len(items) != 1 or not isinstance(items[0], dict) or items[0].get("state") != "complete" or type(items[0].get("code", 0)) is not int or items[0].get("code", 0) != 0):
            state = "stopped"
        if state == "working":
            self.probe_active_connection(run)
            self._active_events(run, plan, connection)
        else:
            # Only a current owned terminal event authorizes function-tree
            # reads for physical stop confirmation. Idle preflight remains
            # independent; no timer or cached child count implies completion.
            working, view = self._physical_state()
            if working or not self._view_stopped(view) or self.connection_id() != connection:
                raise GatewayError("plan_event_unconfirmed", "The telescope has not confirmed physical plan completion.", 503)
            self._view, self._target, self._stack = view, None, None
        self._plan = plan
        target = items[0] if len(items) == 1 and isinstance(items[0], dict) else {}
        schedule = {"schedule_id": run["id"], "state": state, "nativeState": native_state,
                    "targetState": target.get("state"), "targetCode": target.get("code"),
                    "planCode": plan.get("code")}
        if state in {"complete", "stopped"}:
            output = native_archive_output(run["id"], target.get("output_file"))
            if output:
                schedule["nativeArchive"] = {**output, "runId": run["id"], "terminalState": native_state,
                                             "connectionId": connection}
        return schedule

    def _physical_state(self):
        with self._media_lock:
            media = self._media_token
        self.cancel_media("physical_state")
        if media is not None and not media["closed"].wait(1):
            raise GatewayError("upstream_unavailable", "The image socket is still closing.", 503)
        work_reply = self.method("is_func_work", {"keys": ["ViewPlan"]})
        working = work_reply.get("result") if isinstance(work_reply, dict) else None
        value = self.method("get_view_state")
        result = value.get("result") if isinstance(value, dict) else None
        view = result.get("View") if isinstance(result, dict) else None
        if (not isinstance(work_reply, dict) or type(work_reply.get("code")) is not int or work_reply["code"] != 0
                or not isinstance(value, dict) or type(value.get("code")) is not int or value["code"] != 0
                or type(working) is not bool or not isinstance(view, dict) or not isinstance(view.get("state"), str)
                or view["state"] not in {"idle", "working", "complete", "cancel", "fail"}):
            raise GatewayError("upstream_invalid_response", "The telescope's native view state is unavailable.", 502)
        return working, view

    def _active_events(self, run, plan, connection):
        self._target, self._view, self._stack = self._active_snapshot(run, plan, connection, establish_anchors=True)

    @staticmethod
    def _event_intervals(event):
        names = ("_gatewayPlanIntervalSequence", "_gatewayTargetIntervalSequence", "_gatewayViewIntervalSequence")
        values = tuple(event.get(name) for name in names)
        if any(type(value) is not int or value <= 0 for value in values):
            raise GatewayError("plan_event_unconfirmed", "Current event identity intervals are unavailable.", 503)
        return values

    def _active_snapshot(self, run, plan, connection, event_reader=None, establish_anchors=False):
        # Also used by the independent image worker. Never mutate shared
        # reader state or _owned_run from a preview ownership check.
        own_target, own_stack, own_view = None, None, {}
        if not self._current_event(plan, "ViewPlan", connection):
            raise GatewayError("plan_event_unconfirmed", "The current owned plan event has no receipt proof.", 503)
        intervals = self._event_intervals(plan)
        if intervals[0] > plan["_gatewayEventSequence"]:
            raise GatewayError("plan_event_unconfirmed", "The current plan receipt is outside its identity interval.", 503)
        plan_sequence = run.get("ownedPlanSequence")
        target_sequence = run.get("ownedTargetSequence")
        baseline = run.get("eventBaselineSequence")
        if baseline is not None and (type(baseline) is not int or baseline < 0):
            raise GatewayError("plan_event_unconfirmed", "This run has no valid event baseline.", 503)
        if plan_sequence is None and establish_anchors:
            plan_sequence = plan["_gatewayEventSequence"]
        if (type(plan_sequence) is not int or not 0 < plan_sequence <= plan["_gatewayEventSequence"]
                or baseline is not None and plan_sequence <= baseline
                or baseline is not None and intervals[0] <= baseline
                or target_sequence is not None and (type(target_sequence) is not int
                    or target_sequence <= (baseline if baseline is not None else plan_sequence))):
            raise GatewayError("plan_event_unconfirmed", "This run has no established owned event anchor.", 503)
        cached_reader = event_reader
        event_reader = event_reader or self._event
        target, view, stack = (event_reader(name) for name in ("Target", "View", "Stack"))
        if any(self._event_intervals(event) != intervals for event in (target, view, stack)):
            raise GatewayError("plan_event_unconfirmed", "Event ownership changed during its cache read.", 503)
        device_plan = run.get("devicePlan")
        intended = device_plan.get("list", []) if isinstance(device_plan, dict) else []
        target_id = intended[0].get("target_id") if isinstance(intended, list) and len(intended) == 1 and isinstance(intended[0], dict) else None
        target_matches = (self._current_event(target, "Target", connection) and type(target_id) is int
                and type(target.get("target_id")) is int and target["target_id"] == target_id
                and target.get("camera_mode") == "tele" and isinstance(target.get("state"), str)
                and target["state"] in {"working", "complete", "cancel", "fail"}
                and intervals[1] <= target["_gatewayEventSequence"])
        if (target_sequence is None and establish_anchors and target_matches and target["state"] == "working"
                and target["_gatewayEventSequence"] > (baseline if baseline is not None else plan_sequence)):
            target_sequence = target["_gatewayEventSequence"]
        if target_matches and target_sequence is not None and target_sequence < intervals[1]:
            if not establish_anchors or target["state"] != "working":
                raise GatewayError("plan_event_unconfirmed", "The owned target identity interval changed.", 503)
            target_sequence = max(intervals[1], baseline + 1 if baseline is not None else plan_sequence + 1)
        if target_matches and target_sequence is not None and target["_gatewayEventSequence"] >= target_sequence:
            own_target = target
            view_baseline = baseline if baseline is not None else target_sequence
            current_view = self._current_event(view, "View", connection) and view["_gatewayEventSequence"] > view_baseline
            if (current_view and isinstance(view.get("target_name"), str) and view["target_name"]
                    and view["target_name"] != "SS-" + run["id"]):
                raise GatewayError("run_identity_unconfirmed", "The current telescope view belongs to another target.", 503)
            if (self._current_event(view, "View", connection) and view.get("target_name") == "SS-" + run["id"]
                    and view.get("state") == "working" and view["_gatewayEventSequence"] > view_baseline
                    and intervals[2] <= view["_gatewayEventSequence"]
                    and (baseline is None or intervals[2] > baseline)):
                own_view = view
            if (own_view and target.get("state") == "working" and self._current_event(stack, "Stack", connection)
                    and stack["_gatewayEventSequence"] > max(target_sequence, *intervals) and isinstance(stack.get("state"), str)
                    and stack["state"] in {"working", "frame_complete"}
                    and type(stack.get("stacked_frame")) is int and 0 <= stack["stacked_frame"] < 1_000_000
                    and not (current_view and view.get("state") != "working"
                             and view["_gatewayEventSequence"] > stack["_gatewayEventSequence"])):
                own_stack = stack
        # No coherent event read may cross a reconnect or ownership transition.
        after = cached_reader("ViewPlan") if cached_reader is not None else self._plan_event()
        after_plan = after.get("plan") if isinstance(after, dict) else None
        if (not self._current_event(after, "ViewPlan", connection) or after.get("state") != "working"
                or not isinstance(after_plan, dict) or after_plan.get("plan_name") != "SS-" + run["id"]
                or after.get("_gatewayEventSequence") < plan["_gatewayEventSequence"]
                or self._event_intervals(after) != intervals):
            raise GatewayError("plan_event_unconfirmed", "The owned plan changed during its event read.", 503)
        if establish_anchors:
            # Receipt numbers identify updates, not the start of ownership.
            # Persist the first verified anchors; a later same-plan/Target
            # refresh cannot make genuine earlier stack receipts foreign.
            run["ownedPlanSequence"] = plan_sequence
            if target_sequence is not None:
                run["ownedTargetSequence"] = target_sequence
        return own_target, own_view, own_stack

    @staticmethod
    def _view_stopped(view):
        terminal = {"idle", "cancel", "complete", "fail"}
        return (isinstance(view.get("state"), str) and view["state"] in terminal and all(
            name not in view or isinstance(view[name], dict) and isinstance(view[name].get("state"), str)
            and view[name]["state"] in terminal for name in ("AutoGoto", "AutoFocus", "Stack", "Exposure")))

    def stopped(self):
        working, view = self._physical_state()
        return not working and self._view_stopped(view)

    def events(self):
        if self._plan is None or self._view is None:
            raise GatewayError("plan_event_unconfirmed", "This plan has no confirmed telescope event.", 503)
        plan = self._plan
        plan_data = plan.get("plan", {}) if isinstance(plan, dict) else {}
        name = plan_data.get("plan_name", "") if isinstance(plan_data, dict) else ""
        view = self._view
        if plan.get("state") == "working":
            # Target is independently identified and ordered after this exact
            # plan's receipt. A previous stack cache never supplies progress.
            own_target = isinstance(self._target, dict) and view.get("target_name") in (None, "", name)
            stack = self._stack if own_target and isinstance(self._stack, dict) else {}
            stage = str(view.get("stage", "")) if own_target and isinstance(view, dict) else ""
            return {"scheduler": {"schedule_id": name[3:] if own_target else "",
                                  "is_stacking": bool(stack),
                                  "cur_scheduler_item": {"action": "Stack" if stack else stage or "observing"}},
                    "Stack": stack}
        # The View subtree is not plan identity. Attribute progress only while
        # its independently reported target matches this plan's exact UUID.
        own_view = view.get("target_name") == name
        stack = view.get("Stack", {}) if own_view else {}
        stage = view.get("stage", "") if isinstance(view, dict) else ""
        return {"scheduler": {"schedule_id": name[3:] if isinstance(name, str) and name.startswith("SS-") else "",
                              "is_stacking": own_view and view.get("state") == "working" and stage == "Stack" and stack.get("state") == "working",
                              "cur_scheduler_item": {"action": str(stage) if own_view else ""}}, "Stack": stack}

    def preview_identity(self, run):
        """Bounded local event-cache proof, without a native control request."""
        event_reader = lambda name: self._event(name, timeout=PREVIEW_EVENT_TIMEOUT)
        plan = event_reader("ViewPlan")
        data = plan.get("plan")
        connection = run.get("planConnectionId")
        if (plan.get("state") != "working" or not isinstance(data, dict)
                or data.get("plan_name") != "SS-" + run["id"]):
            raise GatewayError("preview_identity_unconfirmed", "A current owned stack must confirm this preview.", 503)
        _, _, stack = self._active_snapshot(run, plan, connection, event_reader)
        frames = stack.get("stacked_frame") if isinstance(stack, dict) else None
        if type(frames) is not int or not 0 < frames < 1_000_000:
            raise GatewayError("preview_identity_unconfirmed", "A current owned stack must confirm this preview.", 503)
        return run["planConnectionId"], frames, self._event_intervals(plan)

    def stop(self, run_id):
        if not self._owned_run or self._owned_run["id"] != run_id:
            raise GatewayError("run_identity_unconfirmed", "This native plan has no owned observing record.", 409)
        current = self.schedule(self._owned_run)
        if current["schedule_id"] != run_id:
            raise GatewayError("run_identity_unconfirmed", "This native plan no longer belongs to the requested observing run.", 409)
        # clear_view_plan deletes saved plans on recent firmware; stop_func
        # performs the running-plan stop without that unrelated data deletion.
        self.method("stop_func", {"name": "ViewPlan"})
        return self.method("iscope_stop_view")

    def abort_expired(self, run, expected_connection_id=None):
        """Explicit abort after a missed event; a clock or idle view alone is insufficient."""
        if not isinstance(run.get("endsAt"), str) or parse_deadline(run["endsAt"]) > time.time():
            raise GatewayError("stop_unconfirmed", "The expired observing run has not been confirmed stopped.", 503)
        before = self._plan_event()
        connection = before.get("_gatewayConnectionId")
        try:
            if not isinstance(connection, str) or str(UUID(connection)) != connection:
                raise ValueError()
        except ValueError:
            raise GatewayError("stop_unconfirmed", "The telescope connection is not confirmed.", 503) from None
        if expected_connection_id is not None and connection != expected_connection_id:
            raise GatewayError("stop_unconfirmed", "The telescope reconnected after hardware verification.", 503)
        event_plan = before.get("plan")
        if (before.get("Event") == "ViewPlan" and before.get("_gatewayEventConnectionId") == connection
                and isinstance(event_plan, dict) and isinstance(event_plan.get("plan_name"), str)
                and event_plan["plan_name"] != "SS-" + run["id"]):
            raise GatewayError("stop_unconfirmed", "The current plan belongs to another observing run.", 503)

        def assert_owned_idle(allow_cleared_target=False):
            working = self.method("is_func_work", {"keys": ["ViewPlan"]})
            value = self.method("get_view_state")
            result = value.get("result") if isinstance(value, dict) else None
            view = result.get("View") if isinstance(result, dict) else None
            target = view.get("target_name") if isinstance(view, dict) else None
            target_matches = target == "SS-" + run["id"] or allow_cleared_target and target in (None, "")
            if (not isinstance(working, dict) or type(working.get("code")) is not int or working["code"] != 0
                    or working.get("result") is not False or not isinstance(value, dict)
                    or type(value.get("code")) is not int or value["code"] != 0
                    or not isinstance(view, dict) or not target_matches or not isinstance(view.get("state"), str)
                    or not self._view_stopped(view)):
                raise GatewayError("stop_unconfirmed", "The owned telescope view has not been confirmed stopped.", 503)
            for name in ("AutoGoto", "AutoFocus", "Stack", "Exposure"):
                worker = view.get(name)
                if worker is not None and (not isinstance(worker, dict) or not isinstance(worker.get("state"), str)
                                           or worker["state"] not in {"idle", "cancel", "complete", "fail"}):
                    raise GatewayError("stop_unconfirmed", "The telescope view worker has not been confirmed stopped.", 503)

        assert_owned_idle()
        if self._plan_event().get("_gatewayConnectionId") != connection:
            raise GatewayError("stop_unconfirmed", "The telescope reconnected during stop verification.", 503)
        for method, params in (("stop_func", {"name": "ViewPlan"}), ("iscope_stop_view", None)):
            value = self.method(method, params)
            if (not isinstance(value, dict) or type(value.get("code")) is not int or value["code"] != 0
                    or type(value.get("result")) is not int or value["result"] != 0):
                raise GatewayError("stop_unconfirmed", "The telescope has not acknowledged the stop.", 503)
        assert_owned_idle(allow_cleared_target=True)
        if self._plan_event().get("_gatewayConnectionId") != connection:
            raise GatewayError("stop_unconfirmed", "The telescope reconnected during stop verification.", 503)
        return "explicit_verified_abort"


class Journal:
    """Durable request de-duplication and generation fencing across restarts."""

    def __init__(self, filename: str):
        Path(filename).parent.mkdir(parents=True, exist_ok=True)
        self.filename = filename
        with self.connect() as db:
            db.execute("CREATE TABLE IF NOT EXISTS commands (request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, http_status INTEGER NOT NULL, response TEXT NOT NULL, created_at REAL NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS fence (id INTEGER PRIMARY KEY CHECK (id=1), generation INTEGER NOT NULL)")
            db.execute("INSERT OR IGNORE INTO fence(id,generation) VALUES(1,0)")
            db.execute("CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, state TEXT NOT NULL, record TEXT NOT NULL, created_at REAL NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS readonly_diagnostics (id TEXT PRIMARY KEY, state TEXT NOT NULL, summary TEXT NOT NULL, created_at REAL NOT NULL)")

    def connect(self):
        db = sqlite3.connect(self.filename, timeout=5)
        db.execute("PRAGMA busy_timeout=5000")
        return db

    def reject_command(self, payload: dict[str, Any], now: float | None = None):
        return self.execute_command(payload, None, now)

    def execute_command(self, payload: dict[str, Any], execute, now: float | None = None):
        now = time.time() if now is None else now
        request_id = payload["requestId"]
        fingerprint = hashlib.sha256(json.dumps(payload, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute("SELECT fingerprint,http_status,response FROM commands WHERE request_id=?", (request_id,)).fetchone()
            if existing:
                if existing[0] != fingerprint:
                    raise GatewayError("idempotency_conflict", "This request ID was already used for a different command.", 409)
                return existing[1], json.loads(existing[2])
            generation = db.execute("SELECT generation FROM fence WHERE id=1").fetchone()[0]
            expires = parse_deadline(payload["expiresAt"])
            if expires <= now or expires > now + 3600:
                status, code, message = 409, "expired_command", "Command deadline must be in the next hour."
            elif payload["leaseGeneration"] < generation:
                status, code, message = 409, "stale_lease", "The control lease has been superseded."
            else:
                db.execute("UPDATE fence SET generation=? WHERE id=1", (payload["leaseGeneration"],))
                if execute is not None:
                    # Claim and commit BEFORE a side effect. A crash or duplicate
                    # thereafter can only return unknown, never replay motion.
                    response = {"requestId": request_id, "status": "unknown", "accepted": False, "execution": "submission_unconfirmed", "error": {"code": "command_unconfirmed", "message": "The device outcome must be reconciled before another command."}}
                    db.execute("INSERT INTO commands VALUES(?,?,?,?,?)", (request_id, fingerprint, 503, json.dumps(response), now))
                    db.commit()
                    try:
                        status, response = execute()
                    except GatewayError as exc:
                        status, response = exc.status, {"requestId": request_id, "status": "rejected", "accepted": False, "execution": "not_sent", "error": {"code": exc.code, "message": exc.message}}
                    with self.connect() as result_db:
                        result_db.execute("UPDATE commands SET http_status=?,response=? WHERE request_id=?", (status, json.dumps(response, allow_nan=False), request_id))
                    return status, response
                status, code, message = 503, "live_adapter_unconfigured", "The live telescope adapter is not configured."
            response = {
                "requestId": request_id, "status": "rejected", "accepted": False,
                "execution": "not_sent", "error": {"code": code, "message": message},
            }
            db.execute("INSERT INTO commands VALUES(?,?,?,?,?)", (request_id, fingerprint, status, json.dumps(response), now))
            return status, response

    def save_run(self, run):
        with self.connect() as db:
            db.execute("INSERT INTO runs(id,state,record,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,record=excluded.record", (run["id"], run["state"], json.dumps(run, allow_nan=False), parse_deadline(run["startedAt"])))

    def runs(self, limit=60):
        with self.connect() as db:
            return [json.loads(row[0]) for row in db.execute("SELECT record FROM runs ORDER BY created_at DESC LIMIT ?", (limit,))]

    def run(self, run_id):
        with self.connect() as db:
            row = db.execute("SELECT record FROM runs WHERE id=?", (run_id,)).fetchone()
            return json.loads(row[0]) if row else None

    def setting(self, name):
        with self.connect() as db:
            row = db.execute("SELECT value FROM settings WHERE name=?", (name,)).fetchone()
            return json.loads(row[0]) if row else None

    def save_setting(self, name, value):
        with self.connect() as db:
            db.execute("INSERT INTO settings(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value", (name, json.dumps(value)))

    def claim_readonly_diagnostic(self, diagnostic_id):
        if parse_readonly_diagnostic_id(diagnostic_id) is None:
            raise ValueError("An explicit diagnostic UUID is required")
        with self.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            if db.execute("SELECT 1 FROM readonly_diagnostics WHERE id=?", (diagnostic_id,)).fetchone():
                return "existing"
            # Examine the full durable table, not the recent-runs display limit.
            if db.execute("SELECT 1 FROM runs WHERE state NOT IN ('completed','stopped') LIMIT 1").fetchone():
                return "run_unresolved"
            # Commit before any native getter. A crash leaves a consumed claim;
            # neither restart nor timeout can turn it into a second submission.
            db.execute("INSERT INTO readonly_diagnostics VALUES(?,?,?,?)",
                       (diagnostic_id, "claimed", '{"outcome":"unknown"}', time.time()))
        return "claimed"

    def finish_readonly_diagnostic(self, diagnostic_id, summary):
        with self.connect() as db:
            db.execute("UPDATE readonly_diagnostics SET state='finished',summary=? WHERE id=? AND state='claimed'",
                       (json.dumps(summary, separators=(",", ":"), allow_nan=False), diagnostic_id))

    def readonly_diagnostic(self, diagnostic_id):
        with self.connect() as db:
            row = db.execute("SELECT state,summary FROM readonly_diagnostics WHERE id=?", (diagnostic_id,)).fetchone()
        return {"state": row[0], "summary": json.loads(row[1])} if row else None


def parse_deadline(value: Any) -> float:
    if not isinstance(value, str):
        raise GatewayError("invalid_command", "expiresAt must be an ISO timestamp with a timezone.")
    try:
        deadline = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if deadline.tzinfo is None:
            raise ValueError()
        result = deadline.timestamp()
        if not math.isfinite(result):
            raise ValueError()
        return result
    except (ValueError, OverflowError):
        raise GatewayError("invalid_command", "expiresAt must be an ISO timestamp with a timezone.") from None


def validate_command(payload: Any) -> dict[str, Any]:
    if not isinstance(payload, dict):
        raise GatewayError("invalid_command", "Command body must be an object.")
    if set(payload) - {"requestId", "runId", "leaseGeneration", "type", "expiresAt", "target", "durationSeconds"}:
        raise GatewayError("invalid_command", "Unknown command fields are not allowed.")
    try:
        if str(UUID(payload.get("requestId", ""))) != payload.get("requestId"):
            raise ValueError()
    except (ValueError, TypeError, AttributeError):
        raise GatewayError("invalid_command", "requestId must be a canonical UUID.") from None
    if "runId" in payload:
        try:
            if str(UUID(payload["runId"])) != payload["runId"]:
                raise ValueError()
        except (ValueError, TypeError, AttributeError):
            raise GatewayError("invalid_command", "runId must be a canonical UUID.") from None
    generation = payload.get("leaseGeneration")
    if type(generation) is not int or generation < 1 or generation > 2**53 - 1:
        raise GatewayError("invalid_command", "leaseGeneration must be a positive integer.")
    if not isinstance(payload.get("type"), str) or payload["type"] not in {"start", "stop", "release"}:
        raise GatewayError("invalid_command", "Only start, stop and release command types are recognized.")
    parse_deadline(payload.get("expiresAt"))
    if payload["type"] == "start":
        target = payload.get("target")
        if not isinstance(target, dict) or set(target) != {"id", "name", "raHours", "decDegrees"}:
            raise GatewayError("invalid_command", "A catalog target with coordinates is required.")
        if not all(isinstance(target.get(k), str) and 0 < len(target[k]) <= 100 for k in ("id", "name")):
            raise GatewayError("invalid_command", "Target ID and name must be nonempty strings under 101 characters.")
        ra, dec = target.get("raHours"), target.get("decDegrees")
        if type(ra) not in (int, float) or type(dec) not in (int, float) or not 0 <= ra < 24 or not -90 <= dec <= 90 or not math.isfinite(ra) or not math.isfinite(dec):
            raise GatewayError("invalid_command", "Target coordinates are out of range.")
        assert_catalog_target(target)
        duration = payload.get("durationSeconds")
        if type(duration) is not int or not 60 <= duration <= 3600:
            raise GatewayError("invalid_command", "Capture duration must be between 60 and 3600 seconds.")
    elif "target" in payload or "durationSeconds" in payload:
        raise GatewayError("invalid_command", "Stop and release do not accept target or duration fields.")
    return payload


def private_origin(value: str, label: str):
    parsed = urlsplit(value)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password or parsed.path not in {"", "/"} or parsed.query or parsed.fragment:
        raise ValueError(label + " must be an HTTP(S) origin without credentials or a path")
    return value.rstrip("/")


def no_proxy_opener():
    from urllib.request import ProxyHandler
    return build_opener(ProxyHandler({}), NoRedirect())


class SafetyMonitor:
    """Observatory-wide consensus from every supported Starfront safety feed."""
    def __init__(self, roof_id: int | None = None, origin="https://alpaca-api.tx.starfront.space", timeout=4):
        # Legacy callers may still supply a building; it no longer selects or
        # narrows coverage. Every instance checks the same whole observatory.
        self.roof_id = None
        self.origin, self.timeout = private_origin(origin, "Safety origin"), timeout
        self._opener = no_proxy_opener()
        self._poll_lock = threading.Lock()
        self._cached = None
        self._cached_at = 0.0

    def _read_monitor(self, monitor_id):
        try:
            # IsSafe is ASCOM's current authoritative boolean. This real driver
            # does not guarantee DeviceState contains a sensor TimeStamp.
            path = f"/api/v1/safetymonitor/{monitor_id}/issafe?ClientID=31001&ClientTransactionID=1&_={time.time_ns()}"
            request = Request(self.origin + path, headers={"Cache-Control": "no-cache, no-store", "Pragma": "no-cache"})
            with self._opener.open(request, timeout=self.timeout) as response:
                body = response.read(MAX_UPSTREAM_BODY + 1)
                headers = getattr(response, "headers", {})
                date, age = headers.get("Date"), headers.get("Age")
            now = time.time()
            checked_at = datetime.fromtimestamp(now, timezone.utc).isoformat().replace("+00:00", "Z")
            if len(body) > MAX_UPSTREAM_BODY:
                raise ValueError()
            reply = json.loads(body)
            if not isinstance(reply, dict) or type(reply.get("ErrorNumber", 0)) is not int or reply.get("ErrorNumber", 0) != 0 or type(reply.get("Value")) is not bool:
                raise ValueError()
            stale = False
            if date is not None:
                stamp = parsedate_to_datetime(date)
                if stamp.tzinfo is None:
                    raise ValueError()
                stale = stamp.timestamp() > now + 5 or now - stamp.timestamp() > 60
            if age is not None:
                if not isinstance(age, str) or not age.isdigit():
                    raise ValueError()
                stale = stale or int(age) > 60
            if stale:
                return {"state": "unknown", "observedAt": None, "checkedAt": checked_at, "monitorId": monitor_id, "reason": "roof_feed_stale"}
            return {"state": "open" if reply["Value"] else "closed", "observedAt": checked_at, "checkedAt": checked_at,
                    "reason": "safe" if reply["Value"] else "roof_unsafe", "monitorId": monitor_id}
        except (GatewayError, ValueError, TypeError, OverflowError, OSError, URLError):
            return {"state": "unknown", "observedAt": None, "checkedAt": utc_now(), "monitorId": monitor_id, "reason": "roof_feed_unavailable"}

    def status(self):
        # Coalesce concurrent page/command/worker polls. Three seconds is a
        # bounded current-read cache, not an assumed sensor update interval.
        with self._poll_lock:
            if self._cached is not None and time.monotonic() - self._cached_at < 3:
                return dict(self._cached)
            with ThreadPoolExecutor(max_workers=len(STARFRONT_MONITOR_IDS)) as pool:
                monitors = list(pool.map(self._read_monitor, STARFRONT_MONITOR_IDS))
            states = {monitor["state"] for monitor in monitors}
            if "closed" in states:
                state, reason = "closed", "roof_unsafe"
            elif states == {"open"}:
                state, reason = "open", "safe"
            else:
                state = "unknown"
                reason = "roof_feed_stale" if any(m["reason"] == "roof_feed_stale" for m in monitors) else "roof_feed_unavailable"
            checked_at = min((monitor["checkedAt"] for monitor in monitors), key=parse_deadline)
            result = {"scope": "observatory", "state": state, "reason": reason,
                      "monitorId": None, "monitorIds": list(STARFRONT_MONITOR_IDS), "monitors": monitors,
                      "checkedAt": checked_at, "observedAt": checked_at if state in {"open", "closed"} else None}
            self._cached, self._cached_at = result, time.monotonic()
            return dict(result)


def sun_coordinates(now):
    """Low-precision solar position, sufficient for conservative night gates."""
    days = now / 86400 + 2440587.5 - 2451545.0
    mean_longitude = math.radians((280.460 + 0.9856474 * days) % 360)
    anomaly = math.radians((357.528 + 0.9856003 * days) % 360)
    ecliptic = mean_longitude + math.radians(1.915) * math.sin(anomaly) + math.radians(.020) * math.sin(2 * anomaly)
    obliquity = math.radians(23.439 - .0000004 * days)
    return ((math.degrees(math.atan2(math.cos(obliquity) * math.sin(ecliptic), math.cos(ecliptic))) % 360) / 15,
            math.degrees(math.asin(math.sin(obliquity) * math.sin(ecliptic))))


def altitude(ra_hours, dec_degrees, now, latitude=31.5475, longitude=-99.3817):
    """Geometric altitude for equatorial coordinates in the current date frame."""
    jd = now / 86400 + 2440587.5
    hour_angle = math.radians((280.46061837 + 360.98564736629 * (jd - 2451545) + longitude) % 360 - ra_hours * 15)
    lat, dec = math.radians(latitude), math.radians(dec_degrees)
    return math.degrees(math.asin(math.sin(lat) * math.sin(dec) + math.cos(lat) * math.cos(dec) * math.cos(hour_angle)))


def assert_catalog_target(target):
    key = target.get("id") if isinstance(target, dict) else None
    if isinstance(key, str) and key in MOVING_BODY_IDS:
        raise GatewayError("planet_capture_unsupported", "The shared finite observing mode does not support planetary capture.", 409)
    ra, dec = (target.get("raHours"), target.get("decDegrees")) if isinstance(target, dict) else (None, None)
    if (not isinstance(key, str) or key not in CATALOG or type(ra) not in (int, float) or type(dec) not in (int, float)
            or not 0 <= ra < 24 or not -90 <= dec <= 90
            or not math.isfinite(ra) or not math.isfinite(dec)
            or any(abs(a-b) > .000001 for a, b in zip((ra, dec), CATALOG[key]))):
        raise GatewayError("target_not_in_catalog", "Choose a supported catalog target.", 409)


def assert_observable(target, start, end, latitude=31.5475, longitude=-99.3817):
    assert_catalog_target(target)
    for at in [*range(int(start), int(end) + 1, 60), end]:
        # The allowlist stays J2000, while local sidereal time and the Sun are
        # of date. Match the same precession used by native ViewPlan pointing.
        target_ra, target_dec = precess_j2000(target["raHours"], target["decDegrees"], at)
        if altitude(target_ra, target_dec, at, latitude, longitude) < 30:
            raise GatewayError("target_below_horizon", "The target must stay above Starfront's 30 degree observing horizon.", 409)
        sun_ra, sun_dec = sun_coordinates(at)
        if altitude(sun_ra, sun_dec, at, latitude, longitude) > -12:
            raise GatewayError("outside_observing_night", "New observations require nautical twilight or darker conditions.", 409)
        distance = math.sin(math.radians(target_dec)) * math.sin(math.radians(sun_dec)) + math.cos(math.radians(target_dec)) * math.cos(math.radians(sun_dec)) * math.cos(math.radians((target_ra-sun_ra) * 15))
        if math.degrees(math.acos(max(-1, min(1, distance)))) < 45:
            raise GatewayError("target_near_sun", "This target is too close to the Sun.", 409)


class BridgeLifecycle:
    def __init__(self, origin):
        self.origin = private_origin(origin, "BRIDGE_CONTROL_ORIGIN")
        self._opener = no_proxy_opener()

    def request(self, action="status"):
        try:
            req = Request(self.origin + "/" + action, b"" if action != "status" else None, method="GET" if action == "status" else "POST")
            with self._opener.open(req, timeout=5) as response:
                raw = response.read(MAX_UPSTREAM_BODY + 1)
            if len(raw) > MAX_UPSTREAM_BODY:
                raise ValueError()
            result = json.loads(raw)
            if (not isinstance(result, dict) or not isinstance(result.get("state"), str)
                    or result["state"] not in {"starting", "running", "stopping", "stopped", "failed", "unconfigured"}):
                raise ValueError()
            projected = {"state": result["state"]}
            if isinstance(result.get("transport"), str) and result["transport"] in {"cloud", "starfront-wireguard"}:
                projected["transport"] = result["transport"]
            if result["state"] == "unconfigured" or result.get("reason") == "starfront_network_required":
                network_required = (projected.get("transport") != "cloud"
                                    and (projected.get("transport") == "starfront-wireguard"
                                         or result.get("reason") == "starfront_network_required"))
                projected.update(state="unconfigured", ready=False,
                                 reason="starfront_network_required" if network_required else "telescope_disconnected")
            return projected
        except HTTPError as error:
            # A fixed supervisor conflict confirms that no lifecycle operation
            # was queued. Preserve that known busy result across a status/start
            # race instead of misclassifying it as an unknown request outcome.
            try:
                raw = error.read(MAX_UPSTREAM_BODY + 1)
                result = json.loads(raw) if len(raw) <= MAX_UPSTREAM_BODY else None
                if (action in {"start", "reconnect"} and error.code == 409 and isinstance(result, dict)
                        and result.get("error") in {"bridge_stopping", "bridge_cleanup_pending", "bridge_not_running"}
                        and result.get("state") in {"starting", "running", "stopping", "stopped", "failed", "unconfigured"}):
                    return {"state": result["state"], "reason": "bridge_busy"}
            except (ValueError, TypeError, OSError):
                pass
            finally:
                error.close()
            return {"state": "unknown"}
        except (ValueError, TypeError, URLError, OSError):
            return {"state": "unknown"}


class TelescopeImages:
    def __init__(self, journal_path, imaging_origin="http://127.0.0.1:7556", telescope_origin="http://127.0.0.1:8081", device_number=1):
        self.directory = Path(journal_path).parent / "captures"
        self.directory.mkdir(parents=True, exist_ok=True)
        self.imaging_origin = private_origin(imaging_origin, "ALPACA_IMAGING_ORIGIN")
        self.telescope_origin = private_origin(telescope_origin, "TELESCOPE_HTTP_ORIGIN")
        if urlsplit(self.telescope_origin).hostname not in {"127.0.0.1", "localhost", "::1"}:
            raise ValueError("TELESCOPE_HTTP_ORIGIN must use the private loopback telescope listener")
        self.device_number, self._opener = device_number, no_proxy_opener()

    def latest_archive(self, metadata):
        """Fetch a validated existing JPEG; callers own any run association.

        seestar_alp constructs an HTTP URL from its configured control host,
        which has no knowledge of the wormhole's remapped HTTP port. Validate
        that URL's loopback origin, then carry only its canonical path to the
        configured private telescope HTTP origin. No supplied host is fetched.
        """
        try:
            source = metadata.get("url") if isinstance(metadata, dict) else None
            if not isinstance(source, str) or len(source) > 4096:
                raise ValueError()
            parsed = urlsplit(source)
            if parsed.scheme != "http" or parsed.hostname not in {"127.0.0.1", "localhost", "::1"} or parsed.port not in {None, 80} or parsed.username is not None or parsed.password is not None or parsed.query or parsed.fragment:
                raise ValueError()
            decoded = unquote(parsed.path, errors="strict")
            if not decoded.startswith("/") or any(not character.isprintable() for character in decoded) or "\\" in decoded or "%" in decoded:
                raise ValueError()
            pieces = [piece for piece in decoded.split("/") if piece]
            if not pieces or any(piece in {".", ".."} for piece in pieces) or not pieces[-1].lower().endswith((".jpg", ".jpeg")):
                raise ValueError()
            canonical_path = "/" + "/".join(pieces)
            name = re.sub(r"[^A-Za-z0-9._-]", "-", pieces[-1]).strip(".-") or "seestar-archive.jpg"
            if len(name) > 160:
                name = name[:156] + ".jpg"
            request = Request(self.telescope_origin + quote(canonical_path, safe="/-._~"))
            with self._opener.open(request, timeout=15) as response:
                length = response.headers.get("Content-Length")
                if length is not None and (not length.isdigit() or int(length) > MAX_ARCHIVE_BODY):
                    raise ValueError()
                raw = response.read(MAX_ARCHIVE_BODY + 1)
                modified = response.headers.get("Last-Modified")
            if len(raw) > MAX_ARCHIVE_BODY or not raw.startswith(b"\xff\xd8") or not raw.endswith(b"\xff\xd9"):
                raise ValueError()
            headers = {"X-Seestar-Image-Name": name, "X-Seestar-Image-Source": "telescope-archive"}
            if isinstance(modified, str) and len(modified) <= 128 and not any(ord(character) < 32 for character in modified):
                try:
                    stamp = parsedate_to_datetime(modified)
                    if stamp.tzinfo is not None:
                        headers["Last-Modified"] = format_datetime(stamp.astimezone(timezone.utc), usegmt=True)
                except (ValueError, TypeError, OverflowError):
                    pass
            return BinaryResponse(raw, "image/jpeg", name, headers)
        except HTTPError as error:
            if error.code == 404:
                raise GatewayError("archive_image_missing", "The telescope JPEG is not stored yet.", 404) from None
            raise GatewayError("archive_image_unavailable", "The telescope's existing archive image could not be retrieved.", 404) from None
        except (ValueError, TypeError, UnicodeError, OSError, URLError):
            raise GatewayError("archive_image_unavailable", "The telescope's existing archive image could not be retrieved.", 404) from None

    def save(self, run_id, data, extension="jpg"):
        if str(UUID(run_id)) != run_id or extension not in {"jpg", "fits"}:
            raise ValueError("Invalid capture identity")
        path = self.directory / (run_id + "." + extension)
        temporary = path.with_suffix(path.suffix + ".tmp")
        temporary.write_bytes(data)
        os.replace(temporary, path)

    def save_preview(self, run_id, data):
        if str(UUID(run_id)) != run_id:
            raise ValueError("Invalid preview identity")
        if len(data) > MAX_JPEG_BYTES or not data.startswith(b"\xff\xd8\xff") or not data.endswith(b"\xff\xd9"):
            raise GatewayError("image_unavailable", "The telescope preview is not a valid JPEG.", 404)
        path = self.directory / (run_id + ".preview.jpg")
        temporary = path.with_suffix(path.suffix + ".tmp")
        temporary.write_bytes(data)
        os.replace(temporary, path)

    def read_preview(self, run_id):
        if str(UUID(run_id)) != run_id:
            raise ValueError("Invalid preview identity")
        path = self.directory / (run_id + ".preview.jpg")
        if path.is_file():
            with path.open("rb") as source:
                data = source.read(MAX_JPEG_BYTES + 1)
            if len(data) <= MAX_JPEG_BYTES and data.startswith(b"\xff\xd8\xff") and data.endswith(b"\xff\xd9"):
                return data, "image/jpeg", "seestar-" + run_id + "-preview.jpg"
        raise GatewayError("image_unavailable", "This observing run has no verified preview.", 404)

    def read(self, run_id, capture=False):
        extensions = ("fits", "jpg") if capture else ("jpg",)
        for extension in extensions:
            path = self.directory / (run_id + "." + extension)
            if path.is_file():
                data = path.read_bytes()
                if len(data) > 128 * 1024 * 1024:
                    break
                return data, "application/fits" if extension == "fits" else "image/jpeg", "seestar-" + run_id + "." + extension
        raise GatewayError("image_unavailable", "An image from this observing run is not available.", 404)


class LiveController:
    """One durable observing run; monitoring survives the web application."""
    def __init__(self, reader, journal, safety, images, bridge=None, live_enabled=False, preview_reader=None,
                 transport_mode="cloud", expected_serial_sha256=None, readonly_diagnostic_id=None):
        self.reader, self.journal, self.safety, self.images, self.bridge = reader, journal, safety, images, bridge
        self.live_enabled = live_enabled
        self.preview_reader = preview_reader
        self.transport_mode = transport_mode
        self.expected_serial_sha256 = (expected_serial_sha256 if isinstance(expected_serial_sha256, str)
                                       and re.fullmatch(r"[0-9a-f]{64}", expected_serial_sha256) else None)
        self._preview_thread = None
        self._preview_next_at = 0.0
        self._preview_cancelled = threading.Event()
        self._preview_attempt = None
        self._preview_diagnostic = None
        self._preview_cancel_reason = None
        self.lock = threading.RLock()
        self._identity = None
        self._identity_epoch = None
        self._identity_serial_hash = None
        self._identity_at = 0.0
        self._last_error = "device_not_checked"
        self._stopping = threading.Event()
        self._thread = None
        self._status_cache = None
        self._status_at = 0.0
        self._status_generation = 0
        self._connection_lifecycle = None
        self._connection_warmup_at = None
        self._connection_verified = False
        self._allow_connection_warmup = True
        self._diagnostic_at = {}
        self._status_diagnostic_at = None
        self._device_reply_shape = None
        self._readonly_diagnostic_id = parse_readonly_diagnostic_id(readonly_diagnostic_id)
        self._readonly_diagnostic_finished = False
        self._readonly_diagnostic_pending_at = {}

    def _readonly_diagnostic_pending(self, reason):
        now = time.monotonic()
        previous = self._readonly_diagnostic_pending_at.get(reason)
        if previous is not None and now - previous < 60:
            return
        self._readonly_diagnostic_pending_at[reason] = now
        print(json.dumps({"event": "telescope_readonly_diagnostic_pending", "reason": reason},
                         separators=(",", ":")), flush=True)

    def _readonly_diagnostic_precondition(self):
        if self.transport_mode != "cloud":
            return "cloud_transport_required"
        if not isinstance(self.reader, DevicePlanReader):
            return "device_plan_required"
        if self.live_enabled:
            return "live_control_enabled"
        if self.preview_reader is not None:
            return "previews_enabled"
        if self._stopping.is_set():
            return "shutting_down"
        status = self._status_cache
        if (not isinstance(status, dict) or status.get("connected") is not True
                or not 0 <= time.time() - self._status_at <= 15):
            return "status_unconfirmed"
        if (self.bridge is None or not isinstance(status.get("bridge"), dict)
                or status["bridge"].get("state") != "running"
                or status["bridge"].get("transport") != "cloud"):
            return "bridge_not_running"
        if (not isinstance(self._identity, dict) or self._identity.get("controlMode") != "device-plan"
                or self._identity_epoch is None or not 0 <= time.time() - self._identity_at <= 60):
            return "identity_unconfirmed"
        return None

    @staticmethod
    def _readonly_probe_error(error):
        if isinstance(error, GatewayError):
            return {
                "telescope_timeout": "timeout", "upstream_unavailable": "unavailable",
                "upstream_response_too_large": "response_too_large",
                "upstream_invalid_response": "invalid_response", "upstream_device_error": "device_error",
            }.get(error.code, "error")
        return "timeout" if isinstance(error, TimeoutError) else "error"

    @staticmethod
    def _readonly_probe_elapsed(start):
        return min(3_600_000, max(0, int((time.monotonic() - start) * 1000)))

    @staticmethod
    def _readonly_probe_bytes(reply):
        # This is serialized parsed JSON size, not transport/wire byte count.
        return len(json.dumps(reply, separators=(",", ":"), allow_nan=False).encode())

    def _run_readonly_diagnostic(self):
        if self._readonly_diagnostic_id is None or self._readonly_diagnostic_finished:
            return
        with self.lock:
            pending = self._readonly_diagnostic_precondition()
            if pending is not None:
                self._readonly_diagnostic_pending(pending)
                return
            # connection_id reads only adapter-cached event metadata. The prior
            # completed status must already have verified native device identity.
            try:
                connection = self.reader.connection_id()
            except GatewayError:
                self._readonly_diagnostic_pending("identity_connection_unconfirmed")
                return
            if connection != self._identity_epoch:
                self._readonly_diagnostic_pending("identity_connection_changed")
                return
            claimed = self.journal.claim_readonly_diagnostic(self._readonly_diagnostic_id)
            if claimed == "run_unresolved":
                self._readonly_diagnostic_pending("run_unresolved")
                return
            self._readonly_diagnostic_finished = True
            if claimed != "claimed":
                return
            summary = {"getter": "get_albums", "outcome": "error", "elapsedMs": 0,
                       "responseJsonBytes": 0, "postProbe": "not_sent", "postElapsedMs": 0,
                       "postResponseJsonBytes": 0}
            ingress_before = read_kernel_ingress_counters()
            start = time.monotonic()
            try:
                try:
                    reply = self.reader.method("get_albums", timeout=READONLY_DIAGNOSTIC_TIMEOUT)
                finally:
                    ingress_after = read_kernel_ingress_counters()
                summary["responseJsonBytes"] = self._readonly_probe_bytes(reply)
                native = isinstance(reply, dict) and type(reply.get("code")) is int and reply["code"] == 0
                summary["outcome"] = "native_ok" if native else "invalid_response"
            except Exception as error:
                summary["outcome"] = self._readonly_probe_error(error)
                native = False
            summary["elapsedMs"] = self._readonly_probe_elapsed(start)
            summary["kernelIngress"] = kernel_ingress_delta(ingress_before, ingress_after)
            # A timeout can leave the adapter finishing the original getter.
            # Never add a second probe, reset or retry after an uncertain reply.
            if native and not self._stopping.is_set():
                post_start = time.monotonic()
                try:
                    if self.reader.connection_id() != connection:
                        summary["postProbe"] = "connection_changed"
                    else:
                        post = self.reader.method("test_connection", timeout=READONLY_DIAGNOSTIC_TIMEOUT)
                        summary["postResponseJsonBytes"] = self._readonly_probe_bytes(post)
                        confirmed = (isinstance(post, dict) and type(post.get("code")) is int
                                     and post["code"] == 0 and post.get("result") == "server connected!")
                        summary["postProbe"] = ("native_ok" if self.reader.connection_id() == connection
                                                else "connection_changed") if confirmed else "invalid_response"
                except Exception as error:
                    summary["postProbe"] = self._readonly_probe_error(error)
                summary["postElapsedMs"] = self._readonly_probe_elapsed(post_start)
            self.journal.finish_readonly_diagnostic(self._readonly_diagnostic_id, summary)
            print(json.dumps({"event": "telescope_readonly_diagnostic", **summary}, separators=(",", ":")), flush=True)

    def _network_required(self, bridge):
        return (isinstance(bridge, dict) and bridge.get("transport") != "cloud"
                and (bridge.get("reason") == "starfront_network_required"
                     or bridge.get("state") == "unconfigured"
                     and (self.transport_mode == "starfront-wireguard" or bridge.get("transport") == "starfront-wireguard"))
                or self.transport_mode == "starfront-wireguard" and self.bridge is None)

    def _require_transport(self, configuration_only=False):
        bridge = self.bridge.request() if self.bridge else None
        if self._network_required(bridge):
            raise GatewayError("starfront_network_required", "Starfront network configuration is required.", 503)
        if isinstance(bridge, dict) and bridge.get("state") == "unconfigured":
            raise GatewayError("telescope_disconnected", "The telescope connection is not configured.", 503)
        if self.transport_mode == "starfront-wireguard" and (not isinstance(bridge, dict)
                or bridge.get("state") not in ({"starting", "running", "stopping", "stopped", "failed"}
                                              if configuration_only else {"running"})
                or bridge.get("transport") != "starfront-wireguard"):
            raise GatewayError("telescope_disconnected", "Starfront's private telescope network is not connected.", 503)
        if (self.transport_mode == "cloud" and self.bridge and not configuration_only
                and (not isinstance(bridge, dict) or bridge.get("state") != "running")):
            raise GatewayError("telescope_disconnected", "The telescope connection is not running.", 503)
        return bridge

    def _require_expected_identity(self):
        if self.transport_mode == "starfront-wireguard" and self.expected_serial_sha256 is None:
            raise GatewayError("telescope_identity_unconfirmed", "The telescope's hardware identity has not been configured.", 503)

    def _device(self):
        self._require_transport()
        self._require_expected_identity()
        if not self.reader.connected():
            self._identity = None
            self._identity_epoch = None
            self._identity_serial_hash = None
            raise GatewayError("telescope_disconnected", "The telescope is not connected.", 503)
        connection = self.reader.connection_id() if isinstance(self.reader, DevicePlanReader) else None
        active = self._active() if isinstance(self.reader, DevicePlanReader) else None
        if active:
            identity = active.get("deviceIdentity")
            if (connection != active.get("planConnectionId") or connection != active.get("identityConnectionId")
                    or not isinstance(identity, dict) or set(identity) != {"model", "firmware", "controlMode", "clockTimeZone"}
                    or not isinstance(identity.get("model"), str) or not 1 <= len(identity["model"]) <= 60
                    or type(identity.get("firmware")) is not int or identity["firmware"] <= 0
                    or identity.get("controlMode") != "device-plan" or identity.get("clockTimeZone") != "America/Chicago"):
                self._identity = None
                self._identity_epoch = None
                raise GatewayError("device_authentication_unconfirmed", "This active connection has no verified device identity.", 503)
            if (self.transport_mode == "starfront-wireguard" and (not isinstance(active.get("identitySerialHash"), str)
                    or not re.fullmatch(r"[0-9a-f]{64}", active["identitySerialHash"])
                    or not hmac.compare_digest(active["identitySerialHash"], self.expected_serial_sha256))):
                raise GatewayError("telescope_identity_unconfirmed", "This observing run has no matching verified hardware identity.", 503)
            self.reader.probe_active_connection(active)
            self._identity, self._identity_epoch = dict(identity), connection
            self._identity_serial_hash = active.get("identitySerialHash")
            return self._identity
        if (self._identity is None or connection != self._identity_epoch or time.time() - self._identity_at > 60
                or self.transport_mode == "starfront-wireguard" and self._identity_serial_hash != self.expected_serial_sha256):
            self._device_reply_shape = None
            raw = self.reader.device_state()
            self._device_reply_shape = identity_reply_shape(raw)
            if (self.transport_mode == "starfront-wireguard" and (not isinstance(raw, dict)
                    or type(raw.get("code")) is not int or raw["code"] != 0)):
                raise GatewayError("telescope_identity_unconfirmed", "The telescope has not confirmed its hardware identity.", 503)
            result = raw.get("result") if isinstance(raw, dict) else None
            device = result.get("device") if isinstance(result, dict) else None
            if not isinstance(device, dict) or type(device.get("firmware_ver_int")) is not int or device["firmware_ver_int"] <= 0:
                raise GatewayError("device_authentication_unconfirmed", "The telescope has not returned authenticated device identity.", 503)
            serial_hash = None
            if self.transport_mode == "starfront-wireguard":
                serial = device.get("sn")
                if not isinstance(serial, str) or not 1 <= len(serial) <= 64 or any(not 33 <= ord(character) <= 126 for character in serial):
                    raise GatewayError("telescope_identity_unconfirmed", "The telescope has not returned a usable hardware identity.", 503)
                serial_hash = hashlib.sha256(serial.encode("ascii")).hexdigest()
                if not hmac.compare_digest(serial_hash, self.expected_serial_sha256):
                    self._identity = None
                    self._identity_serial_hash = None
                    raise GatewayError("telescope_identity_mismatch", "This address belongs to a different telescope.", 503)
            location = result.get("location_lon_lat")
            if not isinstance(location, list) or len(location) < 2 or any(type(x) not in (int, float) or not math.isfinite(x) for x in location[:2]):
                raise GatewayError("site_unconfirmed", "The telescope's observatory site has not been confirmed.", 503)
            if abs(location[0] + 99.3817) > .1 or abs(location[1] - 31.5475) > .1:
                raise GatewayError("site_mismatch", "The telescope site does not match Starfront Observatory.", 503)
            if hasattr(self.reader, "check_clock"):
                self.reader.check_clock()
            if isinstance(self.reader, DevicePlanReader) and self.reader.connection_id() != connection:
                self._identity = None
                self._identity_epoch = None
                raise GatewayError("device_authentication_unconfirmed", "The telescope reconnected during identity validation.", 503)
            self._identity = {"model": str(device.get("product_model", "Seestar"))[:60], "firmware": device["firmware_ver_int"],
                              "controlMode": getattr(self.reader, "control_mode", "rpc-mosaic"), "clockTimeZone": "America/Chicago"}
            self._identity_epoch = connection
            self._identity_serial_hash = serial_hash
            self._identity_at = time.time()
        if isinstance(self.reader, DevicePlanReader):
            self.reader.probe_active_connection({"planConnectionId": connection})
        return self._identity

    def _active(self):
        return next((run for run in self.journal.runs() if run["state"] not in {"completed", "stopped"}), None)

    @staticmethod
    def _preview_metadata(run):
        proof = run.get("previewProof")
        try:
            observed = parse_deadline(run.get("previewObservedAt"))
            before = proof.get("beforeFrames") if isinstance(proof, dict) else None
            after = proof.get("afterFrames") if isinstance(proof, dict) else None
            digest = run.get("previewSha256")
            connection = run.get("planConnectionId")
            if (run.get("previewEligible") is not True or not isinstance(proof, dict)
                    or proof.get("runId") != run["id"]
                    or not isinstance(connection, str) or str(UUID(connection)) != connection
                    or proof.get("connectionId") != connection
                    or run.get("previewConnectionId") != connection
                    or type(before) is not int or type(after) is not int
                    or not 0 < before <= after < 1_000_000
                    or type(run.get("previewFrames")) is not int or run["previewFrames"] != after
                    or type(run.get("frames")) is not int or run["frames"] < after
                    or not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest)
                    or not parse_deadline(run["startedAt"]) <= observed <= time.time()
                    or observed > parse_deadline(run.get("endsAt"))
                    or run["state"] in {"completed", "stopped"} and observed > parse_deadline(run.get("finishedAt"))):
                return None
            return {"previewObservedAt": run["previewObservedAt"], "previewFrames": after,
                    "previewFrameStart": before, "previewRevision": digest}
        except (GatewayError, KeyError, TypeError, ValueError):
            return None

    def public_run(self, run, connection_current=None):
        allowed = {"id", "requestId", "state", "startedAt", "finishedAt", "frames", "exposureSeconds", "previewAvailable", "captureAvailable", "imageObservedAt", "endsAt", "imageSource", "imageFrames"}
        public = {key: value for key, value in run.items() if key in allowed}
        public["previewEnabled"] = self.preview_reader is not None and run.get("previewEligible") is True
        metadata = self._preview_metadata(run)
        public["previewFresh"] = False
        if metadata:
            public.update(metadata)
            public["previewAvailable"] = True
            if connection_current is None:
                cached = self._status_cache
                connection_current = (isinstance(cached, dict) and cached.get("connected") is True
                                      and 0 <= time.time() - self._status_at <= 60)
            epoch = self.reader.cached_connection_id() if isinstance(self.reader, DevicePlanReader) else None
            public["previewFresh"] = bool(connection_current is True and run["state"] == "stacking"
                and epoch == run.get("planConnectionId") and not self._preview_cancelled.is_set()
                and 0 <= time.time() - parse_deadline(metadata["previewObservedAt"]) <= PREVIEW_FRESH_SECONDS)
            if isinstance(self.reader, DevicePlanReader):
                try:
                    actual_fresh = 0 <= time.time() - parse_deadline(self.reader.last_actual_native_check_at) <= 60
                except GatewayError:
                    actual_fresh = False
                context = run.get("previewProof", {}).get("intervals")
                public["previewFresh"] = bool(public["previewFresh"] and actual_fresh
                    and type(context) is list and len(context) == 3
                    and self.reader.cached_event_context() == (run.get("planConnectionId"), tuple(context)))
            if run.get("imageSource") != "native_archive":
                if metadata["previewFrameStart"] == metadata["previewFrames"]:
                    public["imageFrames"] = metadata["previewFrames"]
                else:
                    public.pop("imageFrames", None)
        elif not run.get("captureAvailable"):
            public["previewAvailable"] = False
        return public

    def _log_connection_failure(self, reason):
        # Diagnostics never alter device behavior. A repeated reason produces
        # at most one record per minute, without response text or identifiers.
        try:
            now = time.monotonic()
            previous = self._diagnostic_at.get(reason)
            if previous is not None and now - previous < 60:
                return
            self._diagnostic_at[reason] = now
            shape = getattr(self.reader, "device_reply_shape", None) or self._device_reply_shape
            payload = {"event": "telescope_connection_unconfirmed", "reason": reason,
                       "adapterHealth": adapter_health_snapshot()}
            if isinstance(shape, dict):
                payload["identityReply"] = shape
            print(json.dumps(payload, separators=(",", ":")), flush=True)
        except Exception:
            pass

    def _read_status(self):
        generation = self._status_generation
        bridge = self.bridge.request() if self.bridge else None
        lifecycle_running = self.bridge is None or isinstance(bridge, dict) and bridge.get("state") == "running"
        if self._network_required(bridge):
            runs = self.journal.runs()
            active = next((run for run in runs if run["state"] not in {"completed", "stopped"}), None)
            return {"connected": False, "observedAt": utc_now(), "state": None,
                    "roof": self.safety.status(),
                    "bridge": bridge or {"state": "unconfigured", "reason": "starfront_network_required", "ready": False},
                    "liveControlEnabled": False, "ready": False, "reason": "starfront_network_required",
                    "detail": "Starfront network configuration is required.",
                    **({"nativeCheckedAt": self.reader.last_actual_native_check_at} if isinstance(self.reader, DevicePlanReader) else {}),
                    "previewDiagnostic": self._preview_diagnostic,
                    "run": self.public_run(active, connection_current=False) if active else None,
                    "recentRuns": [self.public_run(run, connection_current=False) for run in runs], "version": VERSION}
        try:
            # Admission must not start a plan between the idle decision and
            # its identity/clock getter. Roof/lifecycle reads stay outside.
            with self.lock:
                # A lifecycle acknowledgement may supersede an in-flight old
                # supervisor snapshot. Do not overwrite its truthful phase.
                if generation != self._status_generation and self._status_cache is not None:
                    return dict(self._status_cache)
                self._observe_connection_lifecycle(bridge)
                if not lifecycle_running:
                    raise GatewayError("telescope_disconnected", "The telescope connection is not running.", 503)
                identity = self._device()
                self._connection_verified = True
            connected, reason = True, "ready"
        except GatewayError as exc:
            identity, connected, reason = None, False, exc.code
            self._cancel_preview("control_probe_failed")
            self._log_connection_failure(reason)
        roof = self.safety.status()
        bridge = bridge or {"state": "running" if connected else "unknown"}
        if connected and roof["state"] != "open":
            reason = roof.get("reason", "roof_unsafe")
        if connected and not self.live_enabled:
            reason = "live_control_disabled"
        runs = self.journal.runs()
        active = next((run for run in runs if run["state"] not in {"completed", "stopped"}), None)
        if not connected:
            reason = self._connection_progress_reason(bridge, reason)
        return {
            "connected": connected, "observedAt": utc_now(), "state": identity,
            **({"nativeCheckedAt": self.reader.last_actual_native_check_at} if isinstance(self.reader, DevicePlanReader) else {}),
            "previewDiagnostic": self._preview_diagnostic,
            "roof": roof, "bridge": bridge, "liveControlEnabled": self.live_enabled and connected,
            "ready": connected and self.live_enabled and roof["state"] == "open" and not (active and active["state"] == "unknown"),
            "reason": reason, "detail": "Live telescope telemetry and finite observing requests.",
            "run": self.public_run(active, connection_current=connected) if active else None,
            "recentRuns": [self.public_run(run, connection_current=connected) for run in runs], "version": VERSION,
        }

    def _has_unfinished_run(self):
        # Lifecycle recovery cannot overlook an older unknown run merely
        # because the public history contains only sixty recent entries.
        with self.journal.connect() as db:
            return db.execute("SELECT 1 FROM runs WHERE state NOT IN ('completed','stopped') LIMIT 1").fetchone() is not None

    def _observe_connection_lifecycle(self, bridge):
        state = bridge.get("state") if isinstance(bridge, dict) else None
        previous = self._connection_lifecycle
        if state in {"stopped", "stopping", "failed", "unconfigured"}:
            self._connection_warmup_at = None
            self._connection_verified = False
            self._allow_connection_warmup = True
        elif state in {"starting", "running"}:
            if self._allow_connection_warmup or state == "starting" and previous == "running":
                self._connection_warmup_at = time.monotonic()
                self._connection_verified = False
                self._allow_connection_warmup = False
        # Unknown lifecycle reads do not renew a deadline or turn a genuine
        # post-success connection loss into another startup grace period.
        self._connection_lifecycle = state

    def _connection_progress_reason(self, bridge, reason):
        if (not isinstance(bridge, dict) or bridge.get("state") not in {"starting", "running"}
                or reason not in {"telescope_disconnected", "upstream_unavailable"}
                or self._connection_warmup_at is None or self._connection_verified
                or not 0 <= time.monotonic() - self._connection_warmup_at < CONNECTION_WARMUP_SECONDS
                or self._has_unfinished_run()):
            return reason
        return "telescope_connecting"

    def _cache_lifecycle_acknowledgement(self, bridge):
        self._observe_connection_lifecycle(bridge)
        old = self._status_cache
        if isinstance(old, dict) and old.get("connected") is True and self._connection_verified and bridge.get("state") == "running":
            return
        runs = self.journal.runs()
        active = next((run for run in runs if run["state"] not in {"completed", "stopped"}), None)
        value = dict(old) if isinstance(old, dict) else {
            "roof": {"scope": "observatory", "state": "unknown", "observedAt": None, "checkedAt": None,
                     "monitorId": None, "monitorIds": list(STARFRONT_MONITOR_IDS), "reason": "roof_feed_unavailable"},
            "version": VERSION,
        }
        # The acknowledged supervisor phase is new evidence; native identity
        # and roof readings are not. Retain roof measurement times verbatim.
        value.update(bridge=dict(bridge), connected=False, ready=False, liveControlEnabled=False,
                     state=None, observedAt=utc_now(), reason=self._connection_progress_reason(bridge, "telescope_disconnected"),
                     detail="Waiting for native telescope connection verification.",
                     run=self.public_run(active, connection_current=False) if active else None,
                     recentRuns=[self.public_run(run, connection_current=False) for run in runs])
        self._status_cache = value
        if isinstance(self.reader, DevicePlanReader):
            value["nativeCheckedAt"] = self.reader.last_actual_native_check_at
        self._status_at = time.time()
        self._status_generation += 1

    def _cached_native_disconnected(self):
        cached = self._status_cache
        if not isinstance(cached, dict) or cached.get("connected") is not False:
            return False
        try:
            age = time.time() - parse_deadline(cached.get("observedAt"))
        except GatewayError:
            return False
        return 0 <= age <= 60 and 0 <= time.time() - self._status_at <= 60

    def _log_status_summary(self, status):
        # Reuse the monitor's completed reads. Never request device data for a
        # diagnostic, or log targets, run identifiers, native replies or secrets.
        try:
            now = time.monotonic()
            if self._status_diagnostic_at is not None and now - self._status_diagnostic_at < 60:
                return
            self._status_diagnostic_at = now
            bridge = status.get("bridge")
            bridge_state = bridge.get("state") if isinstance(bridge, dict) else None
            run = status.get("run")
            run_state = run.get("state") if isinstance(run, dict) else "none"
            roof = status.get("roof")
            roof_state = roof.get("state") if isinstance(roof, dict) else None
            frames = run.get("frames") if isinstance(run, dict) else 0
            payload = {
                "event": "gateway_status_summary",
                "connected": status.get("connected") is True,
                "ready": status.get("ready") is True,
                "liveControlEnabled": status.get("liveControlEnabled") is True,
                "bridgeState": bridge_state if isinstance(bridge_state, str) and bridge_state in
                    {"unconfigured", "stopped", "starting", "running", "stopping", "failed"} else "unknown",
                "runState": run_state if isinstance(run_state, str) and run_state in
                    {"none", "observing", "slewing", "focusing", "stacking", "completed", "stopped", "unknown"} else "unknown",
                "roofState": roof_state if isinstance(roof_state, str) and roof_state in
                    {"open", "closed", "unknown"} else "unknown",
                "frames": frames if type(frames) is int and 0 <= frames < 1_000_000 else 0,
            }
            print(json.dumps(payload, separators=(",", ":")), flush=True)
        except Exception:
            pass

    def status(self):
        # The monitoring worker owns network polling. Page requests never wait
        # through a cloud RPC, a roof feed and a tunnel lifecycle probe in turn.
        if self._thread is None:
            return self._read_status()
        cached = self._status_cache
        if cached is None:
            return {"connected": False, "observedAt": utc_now(), "state": None,
                    **({"nativeCheckedAt": self.reader.last_actual_native_check_at} if isinstance(self.reader, DevicePlanReader) else {}),
                    "previewDiagnostic": self._preview_diagnostic,
                    "roof": {"scope": "observatory", "state": "unknown", "observedAt": None, "checkedAt": None,
                             "monitorId": None, "monitorIds": list(STARFRONT_MONITOR_IDS), "reason": "roof_feed_unavailable"},
                    "bridge": {"state": "starting"}, "liveControlEnabled": self.live_enabled,
                    "ready": False, "reason": "device_not_checked", "run": None, "recentRuns": [], "version": VERSION}
        result = dict(cached)
        result["previewDiagnostic"] = self._preview_diagnostic
        if isinstance(self.reader, DevicePlanReader):
            result["nativeCheckedAt"] = self.reader.last_actual_native_check_at
            try:
                native_fresh = 0 <= time.time() - parse_deadline(result["nativeCheckedAt"]) <= 60
            except GatewayError:
                native_fresh = False
            if not native_fresh:
                if result.get("connected") is True:
                    result["reason"] = "telemetry_stale"
                result.update(connected=False, ready=False, liveControlEnabled=False)
        runs = self.journal.runs()
        active = next((run for run in runs if run["state"] not in {"completed", "stopped"}), None)
        result["run"] = self.public_run(active) if active else None
        result["recentRuns"] = [self.public_run(run) for run in runs]
        if active and active["state"] == "unknown":
            result["ready"] = False
        if time.time() - self._status_at > 60:
            result.update(connected=False, ready=False, reason="telemetry_stale")
        return result

    def roof_settings(self):
        return {"scope": "observatory", "monitorIds": list(STARFRONT_MONITOR_IDS), "roof": self.safety.status()}

    def configure_roof(self, payload):
        raise GatewayError("roof_assignment_obsolete", "Safety now covers the entire observatory; building assignment is no longer used.", 410)

    def _unknown(self, payload, code="device_outcome_unknown"):
        return 503, {"requestId": payload["requestId"], "status": "unknown", "accepted": False, "execution": "submission_unconfirmed", "error": {"code": code, "message": "The telescope outcome is unconfirmed. Its state must be reconciled before another command."}}

    def command(self, payload):
        with self.lock:
            return self.journal.execute_command(payload, lambda: self._execute(payload))

    def _execute(self, payload):
        kind, request_id = payload["type"], payload["requestId"]
        if kind in {"stop", "release"}:
            self._cancel_preview(kind)
        # Idle handback and cloud reconnect operate only on the supervisor.
        # Every native read/write below still requires its running state.
        bridge = self._require_transport(configuration_only=(kind == "release" and self._active() is None
                                        or kind == "start" and self.transport_mode == "cloud"))
        if kind == "start":
            if not self.live_enabled:
                raise GatewayError("live_control_disabled", "Live telescope control is disabled.", 503)
            if isinstance(bridge, dict) and bridge.get("state") in {"stopped", "failed"}:
                self.bridge.request("start")
                raise GatewayError("bridge_starting", "The telescope connection is starting. Wait for connected status.", 503)
            self._device()
            if self._active():
                raise GatewayError("observing_run_active", "Reconcile or stop the current telescope run first.", 409)
            roof = self.safety.status()
            if roof["state"] != "open":
                raise GatewayError(roof.get("reason", "roof_unsafe"), "Current observatory-wide safety must confirm Starfront is safe.", 409)
            now = time.time()
            deadline = min(now + payload["durationSeconds"], parse_deadline(payload["expiresAt"]))
            assert_observable(payload["target"], now, deadline)
            current = self.reader.schedule()
            if current.get("state") not in {"stopped", "complete"}:
                raise GatewayError("telescope_busy", "The telescope already has an active observing schedule.", 409)
            if self.journal.run(payload.get("runId", request_id)) is not None:
                raise GatewayError("run_id_reused", "Each observing run must have a new run identifier.", 409)
            remaining = math.floor(deadline - time.time())
            if remaining < 60:
                raise GatewayError("expired_command", "The control deadline is too close to begin another exposure.", 409)
            run = {"id": payload.get("runId", request_id), "requestId": request_id, "target": payload["target"], "durationSeconds": remaining,
                   "state": "unknown", "startedAt": utc_now(), "endsAt": datetime.fromtimestamp(deadline, timezone.utc).isoformat(),
                   "frames": 0, "exposureSeconds": 0, "previewAvailable": False, "captureAvailable": False}
            if hasattr(self.reader, "prepare"):
                run = self.reader.prepare(run)
            if isinstance(self.reader, DevicePlanReader):
                if self._identity is None or self._identity_epoch != run.get("planConnectionId"):
                    raise GatewayError("device_authentication_unconfirmed", "The observing connection has no verified identity.", 503)
                run["deviceIdentity"] = dict(self._identity)
                run["identityConnectionId"] = self._identity_epoch
                if self.transport_mode == "starfront-wireguard":
                    if self._identity_serial_hash != self.expected_serial_sha256:
                        raise GatewayError("telescope_identity_unconfirmed", "The observing connection has no matching hardware identity.", 503)
                    run["identitySerialHash"] = self._identity_serial_hash
            run["previewEligible"] = bool(self.preview_reader is not None and isinstance(self.reader, DevicePlanReader)
                                          and self.reader.configure_jpeg_preview())
            # Persist the intended owned schedule before transmitting it.
            self.journal.save_run(run)
            try:
                self.reader.start(run)
            except GatewayError as exc:
                if exc.code == "upstream_device_error":
                    run.update(state="stopped", finishedAt=utc_now())
                    self.journal.save_run(run)
                    return exc.status, {"requestId": request_id, "status": "rejected", "accepted": False, "execution": "rejected_by_device", "error": {"code": exc.code, "message": exc.message}}
                return self._unknown(payload)
            return 202, {"requestId": request_id, "runId": run["id"], "status": "accepted", "accepted": True, "execution": "acknowledged"}
        run = self._active()
        if run:
            try:
                if not self._stop_run(run, explicit=True):
                    return self._unknown(payload, "stop_unconfirmed")
            except GatewayError:
                return self._unknown(payload, "stop_unconfirmed")
        if kind == "release" and self.bridge:
            bridge = self.bridge.request("stop")
            if bridge["state"] == "stopped":
                return 200, {"requestId": request_id, "status": "completed", "accepted": True, "execution": "confirmed"}
            if bridge["state"] in {"stopping", "running"}:
                return 202, {"requestId": request_id, "status": "releasing", "accepted": True, "execution": "acknowledged"}
            return self._unknown(payload, "release_unconfirmed")
        return 200, {"requestId": request_id, "status": "completed", "accepted": True, "execution": "confirmed"}

    def _stop_run(self, run, explicit=False):
        self._cancel_preview("stop")
        self._require_transport()
        if self.transport_mode == "starfront-wireguard":
            try:
                self._device()  # Exact hardware binding before any native stop write.
            except GatewayError:
                if not explicit or not isinstance(self.reader, DevicePlanReader):
                    raise
                # A reconnect invalidates the active identity snapshot. An
                # explicit expired abort may independently verify this same
                # physical unit, without repairing its old run/event proof.
                connection = self._expired_hardware_identity(run)
                source = self.reader.abort_expired(run, expected_connection_id=connection)
                run.update(state="stopped", finishedAt=utc_now(), stopSource=source)
                self.journal.save_run(run)
                return True
        try:
            schedule = self.reader.schedule(run)
        except GatewayError as error:
            if (not explicit or not isinstance(self.reader, DevicePlanReader)
                    or error.code not in {"plan_event_unconfirmed", "run_identity_unconfirmed"}):
                raise
            if self.transport_mode == "starfront-wireguard":
                connection = self._expired_hardware_identity(run)
                source = self.reader.abort_expired(run, expected_connection_id=connection)
            else:
                source = self.reader.abort_expired(run)
            run.update(state="stopped", finishedAt=utc_now(), stopSource=source)
            self.journal.save_run(run)
            return True
        if schedule.get("schedule_id") != run["id"]:
            run["state"] = "unknown"
            self.journal.save_run(run)
            return False
        if schedule["state"] not in {"complete", "stopped"} or not self.reader.stopped():
            try:
                self.reader.stop(run["id"])
            except GatewayError:
                pass
            schedule = self.reader.schedule(run)
        if schedule.get("schedule_id") == run["id"] and schedule["state"] in {"stopped", "complete"} and self.reader.stopped():
            self._record_plan_state(run, schedule)
            run["state"] = "completed" if schedule["state"] == "complete" else "stopped"
            run["finishedAt"] = utc_now()
            self.journal.save_run(run)
            return True
        run["state"] = "unknown"
        self.journal.save_run(run)
        return False

    def _expired_hardware_identity(self, run):
        self._require_expected_identity()
        recorded = run.get("identitySerialHash")
        if (not isinstance(recorded, str) or not re.fullmatch(r"[0-9a-f]{64}", recorded)
                or not hmac.compare_digest(recorded, self.expected_serial_sha256)
                or not isinstance(run.get("endsAt"), str) or parse_deadline(run["endsAt"]) > time.time()):
            raise GatewayError("stop_unconfirmed", "This expired run has no matching verified hardware identity.", 503)
        if not self.reader.connected():
            raise GatewayError("telescope_disconnected", "The telescope is not connected.", 503)
        connection = self.reader.connection_id()
        raw = self.reader.method("get_device_state", {"keys": ["device"]})
        result = raw.get("result") if isinstance(raw, dict) else None
        device = result.get("device") if isinstance(result, dict) else None
        serial = device.get("sn") if isinstance(device, dict) else None
        if (not isinstance(raw, dict) or type(raw.get("code")) is not int or raw["code"] != 0
                or not isinstance(serial, str) or not 1 <= len(serial) <= 64
                or any(not 33 <= ord(character) <= 126 for character in serial)
                or not hmac.compare_digest(hashlib.sha256(serial.encode("ascii")).hexdigest(), self.expected_serial_sha256)
                or self.reader.connection_id() != connection):
            raise GatewayError("stop_unconfirmed", "The telescope's hardware identity has not been confirmed for this stop.", 503)
        return connection

    @staticmethod
    def _record_plan_state(run, schedule):
        for key in ("nativeState", "targetState", "targetCode", "planCode"):
            if key in schedule:
                run[key] = schedule[key]
        source = schedule.get("nativeArchive")
        if isinstance(source, dict):
            candidate = {**run, "state": "stopped", "nativeArchive": source}
            if native_archive_image(candidate):
                run["nativeArchive"] = dict(source)

    def _archive_image(self, run):
        metadata = self.reader.run_image(run)
        try:
            return self.images.latest_archive(metadata)
        except GatewayError as error:
            source = native_archive_image(run)
            if not source or not isinstance(self.reader, DevicePlanReader):
                raise
            # Only a real HTTP404 establishes a missing companion. A timeout,
            # offline tunnel or incomplete JPEG must not trigger device work.
            if error.code == "archive_image_missing" and source.get("nativeFitsPath") and not run.get("archiveConversionAttempted"):
                run["archiveConversionAttempted"] = True
                self.journal.save_run(run)  # Claim before dispatch; never replay on restart.
                try:
                    converted = self.reader.convert_run_image(run)
                    return self.images.latest_archive(converted)
                except GatewayError:
                    pass
            # Native output is primary. An existing owned album remains a
            # bounded fallback when its companion is not available yet.
            return self.images.latest_archive(self.reader.album_run_image(run))

    def _backfill_image(self):
        # A terminal run can gain its image from its exact native output or saved
        # SS-UUID catalog entry. Delayed device writes get bounded retries.
        # An acquired JPEG can be retained without the telescope, SD card or
        # tunnel. Its byte hash and exact acquisition proof must still match.
        for run in self.journal.runs():
            if run["state"] in {"completed", "stopped"} and not run.get("captureAvailable"):
                self._retain_preview(run)
        try:
            self._require_transport()
            if self.transport_mode == "starfront-wireguard":
                self._device()
        except GatewayError:
            return
        if self.bridge and self.bridge.request()["state"] != "running":
            return
        if not self.reader.connected():
            return
        now = time.time()
        for run in self.journal.runs():
            if run["state"] not in {"completed", "stopped"} or run.get("captureAvailable") and run.get("imageSource") != "verified_preview":
                continue
            finished = parse_deadline(run.get("finishedAt", run["startedAt"]))
            if now - finished > 600 or run.get("archiveAttempts", 0) >= 20 or now - run.get("archiveCheckedAt", 0) < 15:
                continue
            run["archiveAttempts"] = run.get("archiveAttempts", 0) + 1
            run["archiveCheckedAt"] = now
            self.journal.save_run(run)
            try:
                image = self._archive_image(run)
                self.images.save(run["id"], image.data)
                run.update(previewAvailable=True, captureAvailable=True, imageObservedAt=utc_now(), imageSource="native_archive")
                run.pop("imageFrames", None)
                self.journal.save_run(run)
            except GatewayError:
                pass
            return

    def _retain_preview(self, run):
        if run["state"] not in {"completed", "stopped"} or run.get("captureAvailable"):
            return False
        try:
            _, metadata = self._read_verified_preview(run)
            run.update(captureAvailable=True, previewAvailable=True, imageSource="verified_preview",
                       imageObservedAt=run["previewObservedAt"])
            if metadata["previewFrameStart"] == metadata["previewFrames"]:
                run["imageFrames"] = metadata["previewFrames"]
            else:
                run.pop("imageFrames", None)
            self.journal.save_run(run)
            return True
        except (GatewayError, ValueError, OSError):
            return False

    def _queue_preview(self, run):
        with self.lock:
            attempt = (run.get("id"), run.get("planConnectionId"), run.get("frames"))
            if (self.preview_reader is None or not isinstance(self.reader, DevicePlanReader)
                    or run.get("previewEligible") is not True or run["state"] != "stacking"
                    or run.get("frames", 0) <= run.get("previewFrames", 0)
                    or self._stopping.is_set() or time.monotonic() < self._preview_next_at
                    or attempt == self._preview_attempt
                    or self._preview_thread is not None and self._preview_thread.is_alive()):
                return
            # A failed frame is not polled repeatedly. The next owned frame
            # may make one new bounded attempt after the ordinary cooldown.
            self._preview_attempt = attempt
            self._preview_next_at = time.monotonic() + PREVIEW_INTERVAL_SECONDS
            self._preview_cancelled = threading.Event()
            self._preview_cancel_reason = None
            self._preview_thread = threading.Thread(target=self._read_preview,
                args=(dict(run), self._preview_cancelled, self._status_generation),
                name="owned-stack-preview", daemon=True)
            self._preview_thread.start()

    def _cancel_preview(self, reason="cancelled"):
        allowed = {"stop", "release", "shutdown", "unsafe", "deadline", "terminal", "transport_failed",
                   "control_probe_failed", "ownership_failed", "session_change", "not_stacking", "cancelled"}
        reason = reason if reason in allowed else "cancelled"
        if not self._preview_cancelled.is_set():
            self._preview_cancel_reason = reason
        self._preview_cancelled.set()
        if isinstance(self.reader, DevicePlanReader):
            self.reader.cancel_media(reason)
        cancel = getattr(self.preview_reader, "cancel", None)
        if callable(cancel):
            cancel()

    def _read_preview(self, run, cancelled=None, generation=None):
        # Never hold the command/stop lock while waiting for image bytes.
        cancelled = self._preview_cancelled if cancelled is None else cancelled
        generation = self._status_generation if generation is None else generation
        started, token, wire_started = time.monotonic(), None, False
        phase, outcome, error_category = "preflight", "discarded", "preflight_unconfirmed"
        try:
            with self.lock:
                current = self.journal.run(run["id"])
                if (cancelled is not self._preview_cancelled or cancelled.is_set() or self._stopping.is_set()
                        or generation != self._status_generation or not current
                        or current["state"] != "stacking" or current.get("previewEligible") is not True
                        or current.get("planConnectionId") != run.get("planConnectionId")
                        or time.time() >= parse_deadline(current["endsAt"])):
                    return
            self._require_transport()
            if self.transport_mode == "starfront-wireguard":
                self._require_expected_identity()
                if (not isinstance(run.get("identitySerialHash"), str)
                        or not re.fullmatch(r"[0-9a-f]{64}", run["identitySerialHash"])
                        or not hmac.compare_digest(run["identitySerialHash"], self.expected_serial_sha256)):
                    return
            if cancelled.is_set() or self._stopping.is_set() or run.get("previewEligible") is not True:
                return
            phase, error_category = "before_proof", "ownership_unconfirmed"
            before = self.reader.preview_identity(run)
            if cancelled.is_set() or self._stopping.is_set():
                return
            phase, error_category = "admission", "control_proof_unconfirmed"
            close = getattr(self.preview_reader, "cancel", lambda: None)
            token = self.reader.begin_media(run, cancelled, close)
            phase, error_category, wire_started = "media", "image_unconfirmed", True
            try:
                image = self.preview_reader.read(cancelled)
                valid_media = self.reader.media_valid(token)
                valid_health = self.reader.media_result_valid(token)
            finally:
                self.reader.finish_media(token)
            if cancelled.is_set() or self._stopping.is_set():
                return
            if not valid_media:
                error_category = "media_expired"
                return
            if not valid_health:
                error_category = "control_health_unconfirmed"
                return
            phase, error_category = "after_proof", "ownership_changed"
            after = self.reader.preview_identity(run)
            if before[0] != after[0] or after[1] < before[1] or before[2] != after[2]:
                return
            if not self.reader.media_result_valid(token):
                error_category = "control_health_unconfirmed"
                return
            phase, error_category = "publish", "publication_unconfirmed"
            with self.lock:
                current = self.journal.run(run["id"])
                if (cancelled is not self._preview_cancelled or cancelled.is_set() or self._stopping.is_set()
                        or generation != self._status_generation or not current or current.get("previewEligible") is not True
                        or current["state"] != "stacking"
                        or not self.reader.media_result_valid(token)
                        or current.get("planConnectionId") != after[0]
                        or self.reader.cached_event_context() != (after[0], after[2])
                        or time.time() >= parse_deadline(current["endsAt"])):
                    return
                self.images.save_preview(run["id"], image)
                observed_at = utc_now()
                current.update(previewAvailable=True, previewFrames=after[1],
                               previewConnectionId=before[0], imageObservedAt=observed_at,
                               previewObservedAt=observed_at, previewSha256=hashlib.sha256(image).hexdigest(),
                               previewProof={"runId": run["id"], "connectionId": before[0],
                                             "beforeFrames": before[1], "afterFrames": after[1], "intervals": list(before[2])})
                current["frames"] = max(current.get("frames", 0), after[1])
                self.journal.save_run(current)
                phase, outcome, error_category = "finished", "published", None
        except GatewayError as error:
            allowed = {"plan_event_unconfirmed", "run_identity_unconfirmed", "preview_identity_unconfirmed",
                       "media_admission_unconfirmed", "upstream_unavailable", "telescope_disconnected",
                       "starfront_network_required", "telescope_identity_unconfirmed"}
            outcome, error_category = "failed", error.code if error.code in allowed else "gateway_unconfirmed"
        except (LiveImageError, OSError, ValueError):
            # A failed preview never changes physical state or becomes a capture.
            outcome = "failed"
        finally:
            if token is not None:
                self.reader.finish_media(token)
            wire = self.preview_reader.diagnostic() if wire_started and callable(getattr(self.preview_reader, "diagnostic", None)) else None
            if outcome != "published" and (cancelled.is_set() or self._stopping.is_set()):
                outcome = "cancelled"
            cancel_reason = self._preview_cancel_reason or (token.get("reason") if token is not None else None)
            if wire and wire.get("errorCategory") and outcome != "published":
                error_category = wire["errorCategory"]
            diagnostic = {"phase": phase, "outcome": outcome, "errorCategory": error_category,
                          "cancelReason": cancel_reason if cancel_reason in {"stop", "release", "shutdown", "unsafe", "deadline", "terminal", "transport_failed", "control_probe_failed", "ownership_failed", "session_change", "not_stacking", "cancelled", "expired", "connection_unconfirmed", "physical_state"} else None,
                          "elapsedMs": max(0, min(120000, round((time.monotonic() - started) * 1000))), "wire": wire}
            self._preview_diagnostic = diagnostic
            print(json.dumps({"event": "telescope_preview_attempt", **diagnostic}, separators=(",", ":")), flush=True)

    def read_run_image(self, run, capture=False):
        if run.get("imageSource") == "verified_preview" or not run.get("captureAvailable"):
            return self._read_verified_preview(run)[0]
        return self.images.read(run["id"], capture)

    def _read_verified_preview(self, run):
        metadata = self._preview_metadata(run)
        if not metadata:
            raise GatewayError("image_unavailable", "This observing run has no verified preview.", 404)
        image = self.images.read_preview(run["id"])
        if not hmac.compare_digest(hashlib.sha256(image[0]).hexdigest(), metadata["previewRevision"]):
            raise GatewayError("image_unavailable", "This observing run has no verified preview.", 404)
        return image, metadata

    def read_preview_response(self, run_id, revision=None):
        # Proof, requested revision and file bytes form one snapshot. The image
        # worker publishes under this same lock; no network work occurs here.
        with self.lock:
            run = self.journal.run(run_id)
            if not run:
                raise GatewayError("image_unavailable", "This observing run has no verified preview.", 404)
            if revision is None and run.get("captureAvailable") and run.get("imageSource") == "native_archive":
                return BinaryResponse(*self.read_run_image(run))
            metadata = self._preview_metadata(run)
            if metadata:
                image, metadata = self._read_verified_preview(run)
                if revision is not None and not hmac.compare_digest(revision, metadata["previewRevision"]):
                    raise GatewayError("image_unavailable", "This preview revision is no longer available.", 404)
                public = self.public_run(run)
                headers = {"X-Seestar-Run-Id": run_id, "X-Seestar-Preview-Sha256": metadata["previewRevision"],
                           "X-Seestar-Preview-Observed-At": metadata["previewObservedAt"],
                           "X-Seestar-Preview-Frame-Start": str(metadata["previewFrameStart"]),
                           "X-Seestar-Preview-Frame-End": str(metadata["previewFrames"]),
                           "X-Seestar-Preview-Fresh": "true" if public["previewFresh"] else "false"}
                return BinaryResponse(*image, headers=headers)
            if revision is None and run.get("captureAvailable"):
                # Existing saved native archives retain their ordinary image
                # path. A preview revision never selects an archive instead.
                return BinaryResponse(*self.read_run_image(run))
            raise GatewayError("image_unavailable", "This observing run has no verified preview.", 404)

    def tick(self):
        with self.lock:
            run = self._active()
            if not run:
                self._cancel_preview("terminal")
                self._backfill_image()
                return
            try:
                self._require_transport()
                self._require_expected_identity()
            except GatewayError as error:
                self._cancel_preview("transport_failed")
                self._last_error = error.code
                return
            try:
                schedule = self.reader.schedule(run)
                if schedule.get("schedule_id") != run["id"]:
                    raise GatewayError("run_identity_unconfirmed", "The active telescope schedule does not match this run.", 503)
                events = self.reader.events()
                scheduler = events.get("scheduler", {})
                own_events = scheduler.get("schedule_id") == run["id"]
                stack = events.get("Stack", {})
                frames = stack.get("stacked_frame") if isinstance(stack, dict) else None
                if own_events and type(frames) is int and 0 <= frames < 1_000_000:
                    run["frames"] = max(run.get("frames", 0), frames)
                self._record_plan_state(run, schedule)
                state = schedule["state"]
                if state in {"complete", "stopped"}:
                    if not self.reader.stopped():
                        self._stop_run(run)
                        return
                    run["state"] = "completed" if state == "complete" else "stopped"
                    run["finishedAt"] = utc_now()
                elif own_events:
                    action = str(scheduler.get("cur_scheduler_item", {}).get("action", "")).lower()
                    if scheduler.get("is_stacking") is True:
                        run["state"] = "stacking"
                    elif "focus" in action:
                        run["state"] = "focusing"
                    elif "goto" in action or "slew" in action:
                        run["state"] = "slewing"
                    elif action == "observing":
                        run["state"] = "observing"
                    else:
                        run["state"] = "unknown"
                else:
                    # A missing or switched current Target cannot leave an
                    # earlier stacking phase advertised as fresh owned work.
                    run["state"] = "unknown"
                self.journal.save_run(run)
                if run["state"] != "stacking":
                    self._cancel_preview("terminal" if run["state"] in {"completed", "stopped"} else "not_stacking")
                if run["state"] not in {"completed", "stopped"}:
                    unsafe = self.safety.status()["state"] != "open"
                    stop_at = parse_deadline(run["endsAt"])
                    if isinstance(self.reader, DevicePlanReader) and isinstance(run.get("hardEndsAt"), str):
                        # Let the device timer finish saving within the original
                        # authorization. This grace never implies completion.
                        stop_at = min(stop_at + 15, parse_deadline(run["hardEndsAt"]))
                    expired = time.time() >= stop_at
                    try:
                        assert_observable(run["target"], time.time(), time.time())
                    except GatewayError:
                        unsafe = True
                    if unsafe or expired:
                        self._cancel_preview("unsafe" if unsafe else "deadline")
                        self._stop_run(run)
                    else:
                        self._queue_preview(run)
            except GatewayError as exc:
                self._cancel_preview("control_probe_failed" if exc.code == "upstream_unavailable" else "ownership_failed")
                self._last_error = exc.code
                run["state"] = "unknown"
                self.journal.save_run(run)

    def start_monitor(self):
        def monitor():
            while not self._stopping.is_set():
                try:
                    self.tick()
                    if time.time() - self._status_at >= 10:
                        generation = self._status_generation
                        status = self._read_status()
                        with self.lock:
                            if generation == self._status_generation:
                                self._status_cache = status
                                self._status_at = time.time()
                                self._log_status_summary(self._status_cache)
                    self._run_readonly_diagnostic()
                except Exception:
                    # Request/response text and user data are never logged.
                    self._last_error = "monitor_unavailable"
                    self._log_connection_failure("monitor_unavailable")
                self._stopping.wait(2)
        self._thread = threading.Thread(target=monitor, name="finite-observation-monitor", daemon=True)
        self._thread.start()

    def shutdown(self):
        self._stopping.set()
        self._cancel_preview("shutdown")
        with self.lock:
            run = self._active()
            if run:
                try:
                    self._stop_run(run)
                except GatewayError:
                    run["state"] = "unknown"
                    self.journal.save_run(run)


class BinaryResponse:
    def __init__(self, data, content_type, filename, headers=None):
        self.data, self.content_type, self.filename = data, content_type, filename
        self.headers = headers or {}


class Gateway:
    def __init__(self, token: str, reader: AlpacaReader, journal: Journal, live_requested: bool = False, controller: LiveController | None = None):
        if len(token) < 32 or "\n" in token or "\r" in token:
            raise ValueError("GATEWAY_TOKEN must have at least 32 characters and no line breaks")
        self.token, self.reader, self.journal = token, reader, journal
        self.live_requested = live_requested
        self.controller = controller

    def authorize(self, header: str | None):
        expected = f"Bearer {self.token}".encode()
        if not isinstance(header, str) or not hmac.compare_digest(header.encode(), expected):
            raise GatewayError("unauthorized", "Gateway authentication is required.", 401)

    def status(self):
        if self.controller:
            return self.controller.status()
        checked_at = utc_now()
        try:
            state = self.reader.device_state()
            # A successful read proves this HTTP path answers. Exact device
            # firmware semantics are not yet normalized by v0.1.
            connected, reason = True, "on_device_acceptance_required"
        except GatewayError as exc:
            state, connected, reason = None, False, exc.code
        return {
            "connected": connected, "observedAt": checked_at, "state": state,
            "roof": {"state": "unknown", "observedAt": None},
            "liveControlEnabled": False, "ready": False, "reason": reason,
            "detail": "Read-only adapter. Roof feed, device behavior and preview require on-device acceptance.",
            "liveControlRequested": self.live_requested, "version": VERSION,
        }

    def handle(self, method: str, path: str, authorization: str | None, body: bytes = b""):
        if method == "GET" and path == "/healthz":
            return 200, {"ok": True}
        self.authorize(authorization)
        if len(body) > MAX_BODY:
            raise GatewayError("body_too_large", "Request body is too large.", 413)
        if method == "GET" and path == "/health":
            enabled = bool(self.controller and self.controller.live_enabled)
            if self.controller:
                try:
                    self.controller._require_transport()
                    self.controller._require_expected_identity()
                except GatewayError:
                    enabled = False
            return 200, {"ok": True, "version": VERSION, "adapter": "seestar_alp", "liveControlEnabled": enabled, "ready": False}
        if method == "GET" and path == "/status":
            return 200, self.status()
        if method == "GET" and path == "/latest-image" and self.controller:
            # Page loads read only completed, verified portal assets. Native
            # album enumeration is reserved for an owned terminal run's worker.
            for run in self.journal.runs():
                if run["state"] not in {"completed", "stopped"} or not run.get("captureAvailable"):
                    continue
                try:
                    data, content_type, filename = self.controller.read_run_image(run)
                except GatewayError:
                    continue
                if content_type == "image/jpeg" and len(data) <= MAX_ARCHIVE_BODY and data.startswith(b"\xff\xd8") and data.endswith(b"\xff\xd9"):
                    return 200, BinaryResponse(data, content_type, filename, {"X-Seestar-Image-Name": filename, "X-Seestar-Image-Source": "shared-session"})
            raise GatewayError("image_unavailable", "No shared observing session has saved an image yet.", 404)
        if path == "/safety/roof" and self.controller:
            if method == "GET":
                return 200, self.controller.roof_settings()
            if method == "POST":
                try:
                    payload = json.loads(body)
                except (ValueError, UnicodeDecodeError):
                    raise GatewayError("invalid_json", "Roof body must be valid JSON.") from None
                return 200, self.controller.configure_roof(payload)
        if method == "POST" and path == "/commands":
            if len(body) > MAX_BODY:
                raise GatewayError("body_too_large", "Command body is too large.", 413)
            try:
                payload = json.loads(body, parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
            except (ValueError, UnicodeDecodeError):
                raise GatewayError("invalid_json", "Command body must be valid JSON.") from None
            command = validate_command(payload)
            return self.controller.command(command) if self.controller else self.journal.reject_command(command)
        if method == "POST" and path == "/session" and self.controller and self.controller.bridge:
            try:
                payload = json.loads(body)
            except (ValueError, UnicodeDecodeError):
                raise GatewayError("invalid_json", "Session body must be valid JSON.") from None
            if not isinstance(payload, dict) or set(payload) != {"type"} or payload["type"] not in {"connect", "disconnect"}:
                raise GatewayError("invalid_session", "Choose connect or disconnect.")
            with self.controller.lock:
                # Lifecycle operations must work after release or during its
                # asynchronous handback. Stopping a run still requires running.
                before = self.controller._require_transport(configuration_only=True)
                if payload["type"] == "connect":
                    if self.controller._has_unfinished_run():
                        raise GatewayError("observing_run_active", "Reconcile the current telescope run before reconnecting.", 409)
                    if isinstance(before, dict) and before.get("state") == "stopping":
                        raise GatewayError("bridge_busy", "The previous telescope connection is still releasing. Wait for release to finish.", 409)
                    self.controller._observe_connection_lifecycle(before)
                self.controller._cancel_preview("session_change")
                run = self.controller._active()
                if payload["type"] == "disconnect" and run and not self.controller._stop_run(run):
                    raise GatewayError("stop_unconfirmed", "Confirm the current capture stopped before releasing the connection.", 409)
                lifecycle_action = "start" if payload["type"] == "connect" else "stop"
                if (payload["type"] == "connect" and isinstance(before, dict) and before.get("state") == "running"
                        and self.controller._cached_native_disconnected()
                        and self.controller._connection_progress_reason(before, "telescope_disconnected") != "telescope_connecting"):
                    # This explicit, idle retry can replace an unhealthy running
                    # attempt. It is never inferred from a page poll, repeated
                    # automatically, or used while any run is unfinished.
                    lifecycle_action = "reconnect"
                bridge = self.controller.bridge.request(lifecycle_action)
                if payload["type"] == "connect":
                    if bridge.get("reason") == "bridge_busy":
                        raise GatewayError("bridge_busy", "The previous telescope connection is still releasing. Wait for release to finish.", 409)
                    if bridge.get("state") not in {"starting", "running"}:
                        raise GatewayError("bridge_unavailable", "The telescope did not confirm the connection request.", 503)
                    self.controller._cache_lifecycle_acknowledgement(bridge)
                return 202 if bridge["state"] in {"starting", "stopping"} else 200, {"ok": bridge["state"] != "unknown", "bridge": bridge}
        if method == "GET" and self.controller:
            parsed = urlsplit(path)
            if parsed.path in {"/preview", "/capture"}:
                query = parse_qs(parsed.query, keep_blank_values=True)
                allowed = {"runId", "revision"} if parsed.path == "/preview" else {"runId"}
                if ("runId" not in query or not set(query) <= allowed or len(query["runId"]) != 1
                        or "revision" in query and (len(query["revision"]) != 1
                            or not re.fullmatch(r"[0-9a-f]{64}", query["revision"][0]))):
                    raise GatewayError("invalid_image_request", "An observing run ID is required.")
                run_id = query["runId"][0]
                try:
                    if str(UUID(run_id)) != run_id:
                        raise ValueError()
                except ValueError:
                    raise GatewayError("invalid_image_request", "An observing run ID is required.") from None
                if parsed.path == "/preview":
                    return 200, self.controller.read_preview_response(run_id, query.get("revision", [None])[0])
                run = self.journal.run(run_id)
                available = run and run.get("captureAvailable")
                if not available:
                    raise GatewayError("image_unavailable", "This observing run has not produced an image yet.", 404)
                return 200, BinaryResponse(*self.controller.read_run_image(run, parsed.path == "/capture"))
        raise GatewayError("not_found", "Gateway endpoint not found.", 404)


def make_handler(gateway: Gateway):
    class Handler(BaseHTTPRequestHandler):
        server_version = "SeestarShareGateway"
        sys_version = ""

        def log_message(self, *_):
            # The standard logger includes raw request lines. Avoid logging
            # query strings, identities, tokens and device responses.
            return

        def do_GET(self):
            self.dispatch()

        def do_POST(self):
            self.dispatch()

        def dispatch(self):
            body = b""
            try:
                # Authorize before parsing lengths, paths or bodies.
                if not (self.command == "GET" and self.path == "/healthz"):
                    gateway.authorize(self.headers.get("Authorization"))
                if self.headers.get("Transfer-Encoding"):
                    raise GatewayError("invalid_request", "Transfer encoding is not supported.")
                if self.command == "POST":
                    if self.headers.get_content_type() != "application/json":
                        raise GatewayError("unsupported_media_type", "Use application/json.", 415)
                    try:
                        length = int(self.headers.get("Content-Length", "0"))
                    except ValueError:
                        raise GatewayError("invalid_request", "Invalid content length.") from None
                    if length < 0 or length > MAX_BODY:
                        raise GatewayError("body_too_large", "Command body is too large.", 413)
                    self.connection.settimeout(5)
                    body = self.rfile.read(length)
                    if len(body) != length:
                        raise GatewayError("invalid_request", "Incomplete command body.")
                status, response = gateway.handle(self.command, self.path, self.headers.get("Authorization"), body)
            except GatewayError as exc:
                status, response = exc.status, {"accepted": False, "status": "rejected", "error": {"code": exc.code, "message": exc.message}}
            except (TimeoutError, OSError, sqlite3.Error):
                status, response = 503, {"accepted": False, "status": "unknown", "execution": "submission_unconfirmed", "error": {"code": "gateway_unavailable", "message": "Gateway could not confirm the request outcome."}}
            binary = isinstance(response, BinaryResponse)
            raw = response.data if binary else json.dumps(response, allow_nan=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", response.content_type if binary else "application/json; charset=utf-8")
            if binary:
                self.send_header("Content-Disposition", 'attachment; filename="' + response.filename + '"')
                for name, value in response.headers.items():
                    self.send_header(name, value)
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(raw)
            self.close_connection = True
    return Handler


def main():
    token_file = os.environ.get("GATEWAY_TOKEN_FILE")
    token = Path(token_file).read_text().strip() if token_file else os.environ.get("GATEWAY_TOKEN", "")
    device_number = int(os.environ.get("ALPACA_DEVICE_NUMBER", "1"))
    control_mode = os.environ.get("TELESCOPE_CONTROL_MODE", "rpc-mosaic")
    if control_mode not in {"rpc-mosaic", "device-plan"}:
        raise ValueError("TELESCOPE_CONTROL_MODE must be rpc-mosaic or device-plan")
    reader_type = DevicePlanReader if control_mode == "device-plan" else AlpacaReader
    isolated_media = control_mode == "device-plan" and os.environ.get("NATIVE_MEDIA_ISOLATED", "false") == "true"
    reader = reader_type(os.environ.get("ALPACA_BASE_URL", "http://127.0.0.1:5555"), device_number, timeout=15,
                         **({"media_isolated": isolated_media} if control_mode == "device-plan" else {}))
    journal = Journal(os.environ.get("GATEWAY_JOURNAL", "state/gateway.sqlite"))
    images = TelescopeImages(journal.filename, os.environ.get("ALPACA_IMAGING_ORIGIN", "http://127.0.0.1:7556"), os.environ.get("TELESCOPE_HTTP_ORIGIN", "http://127.0.0.1:8081"), device_number)
    live = os.environ.get("LIVE_CONTROL_ENABLED", "false") == "true"
    bridge = BridgeLifecycle(os.environ["BRIDGE_CONTROL_ORIGIN"]) if os.environ.get("BRIDGE_CONTROL_ORIGIN") else None
    preview = StackImageClient(timeout=ISOLATED_MEDIA_MAX_SECONDS if isolated_media else MEDIA_MAX_SECONDS) if os.environ.get("LIVE_PREVIEW_ENABLED", "false") == "true" and control_mode == "device-plan" else None
    controller = LiveController(reader, journal, SafetyMonitor(), images, bridge, live, preview,
                                os.environ.get("TELESCOPE_TRANSPORT", "cloud"), os.environ.get("TELESCOPE_EXPECTED_SERIAL_SHA256"),
                                os.environ.get("TELESCOPE_READONLY_DIAGNOSTIC_ID"))
    gateway = Gateway(token, reader, journal, live_requested=live, controller=controller)
    bind = os.environ.get("GATEWAY_BIND", "127.0.0.1")
    class Server(ThreadingHTTPServer):
        address_family = socket.AF_INET6 if ":" in bind else socket.AF_INET
        daemon_threads = True
        def server_bind(self):
            if self.address_family == socket.AF_INET6:
                self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
            super().server_bind()
    server = Server((bind, int(os.environ.get("GATEWAY_PORT", os.environ.get("PORT", "8080")))), make_handler(gateway))
    controller.start_monitor()
    def stop(*_):
        def shutdown():
            controller.shutdown()
            server.shutdown()
        threading.Thread(target=shutdown, daemon=True).start()
    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    print("Seestar Share authenticated telescope gateway started.", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        controller.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
