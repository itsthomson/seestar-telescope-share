#!/usr/bin/env python3
"""Derive the configured telescope's identity hash from account catalog only.

No device session is allocated and no telescope RPC is issued. The callable
returns the digest in memory; the CLI writes it to a private file, never stdout.
URLs, headers and login shape match scripts/check-seestar.mjs.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import sys
import tempfile
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

LOGIN_URL = "https://api.seestar.com/v1/user/login"
CATALOG_URL = "https://api-ithings.zwoastro.com/v1/my-device"
MODEL = "Seestar S30 Pro"
MAX_RESPONSE_BYTES = 1024 * 1024
PAGE_SIZE = 100
MAX_DEVICES = 10000
ERROR_CODES = frozenset({
    "invalid_email", "invalid_password_length", "invalid_serial_selector", "missing_or_invalid_token",
    "malformed_response", "malformed_catalog", "incomplete_catalog", "identity_selection_required",
    "authentication_rejected", "catalog_rejected", "login_network_error", "catalog_network_error",
    "response_too_large", "invalid_digest", "identity_file_unavailable", "output_path_required",
})
HEADERS = {
    "content-type": "application/json; charset=UTF-8",
    "x-service-platform": "seestar",
    "X-Lang": "en",
    "country_code": "US",
    "x-params": json.dumps({"channel": "google", "platform": "android", "model": "Seestar Share diagnostic",
                            "country_code": "US", "os_version": "34", "app_version": "3.3.2"}, separators=(",", ":")),
}


class DerivationError(Exception):
    """Fixed diagnostic only; never include upstream messages or identifiers."""


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def _serial(value):
    return (isinstance(value, str) and 1 <= len(value) <= 64
            and all(33 <= ord(character) <= 126 for character in value))


def _object(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise DerivationError("malformed_response")
        value[key] = item
    return value


def _request(opener, stage, url, *, body=None, token=None):
    headers = dict(HEADERS)
    if token is not None:
        headers["Authorization"] = token
    request = Request(url, None if body is None else json.dumps(body, separators=(",", ":")).encode(),
                      headers, method="GET" if body is None else "POST")
    try:
        with opener.open(request, timeout=15) as response:
            if not 200 <= response.status < 300:
                raise DerivationError("authentication_rejected" if stage == "login" else "catalog_rejected")
            length = response.headers.get("content-length")
            if length is not None and (not length.isdigit() or int(length) > MAX_RESPONSE_BYTES):
                raise DerivationError("response_too_large")
            raw = response.read(MAX_RESPONSE_BYTES + 1)
            if len(raw) > MAX_RESPONSE_BYTES:
                raise DerivationError("response_too_large")
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=_object,
                           parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
        if not isinstance(value, dict):
            raise ValueError()
        return value
    except DerivationError:
        raise
    except HTTPError:
        raise DerivationError("authentication_rejected" if stage == "login" else "catalog_rejected") from None
    except (OSError, URLError, TimeoutError):
        raise DerivationError(stage + "_network_error") from None
    except (ValueError, TypeError, UnicodeError, RecursionError):
        raise DerivationError("malformed_response") from None


def derive_identity(email, password, *, serial=None, opener=None):
    """Return (SHA256(exact cloud deviceSn), matching distinct device count).

The native counterpart is get_device_state.result.device.sn. IOTC deviceUid
and cpuId are different identifiers and are deliberately not substituted.
"""
    if not isinstance(email, str) or len(email) > 4096 or not re.fullmatch(r"\w+([-+.]\w+)*@\w+([-.]\w+)*\.\w+([-.]\w+)*", email, re.ASCII):
        raise DerivationError("invalid_email")
    try:
        if not isinstance(password, str) or not 8 <= len(password.encode("utf-16-le")) // 2 <= 32:
            raise ValueError()
    except (ValueError, UnicodeError):
        raise DerivationError("invalid_password_length") from None
    if serial is not None and not _serial(serial):
        raise DerivationError("invalid_serial_selector")
    opener = opener if opener is not None else build_opener(ProxyHandler({}), NoRedirect())
    login = _request(opener, "login", LOGIN_URL,
                     body={"authKey": email, "authType": "email", "password": password, "category": 1, "language": 0})
    data = login.get("data")
    token = data.get("accessToken") if isinstance(data, dict) else None
    if not isinstance(token, str) or not 1 <= len(token) <= 16384 or any(ord(character) < 32 for character in token):
        raise DerivationError("missing_or_invalid_token")
    total, received, candidates = None, 0, set()
    for current in range(1, MAX_DEVICES // PAGE_SIZE + 1):
        query = urlencode({"current": current, "pageSize": PAGE_SIZE, "isContainShared": 3})
        page = _request(opener, "catalog", CATALOG_URL + "?" + query, token=token)
        data = page.get("data")
        if (not isinstance(data, dict) or not isinstance(data.get("items"), list) or len(data["items"]) > PAGE_SIZE
                or type(data.get("total")) is not int or not 0 <= data["total"] <= MAX_DEVICES
                or total is not None and total != data["total"]):
            raise DerivationError("malformed_catalog")
        total = data["total"]
        for item in data["items"]:
            if not isinstance(item, dict):
                raise DerivationError("malformed_catalog")
            if item.get("deviceModel") == MODEL:
                candidate = item.get("deviceSn")
                if not _serial(candidate):
                    raise DerivationError("malformed_catalog")
                if serial is None or candidate == serial:
                    candidates.add((candidate, MODEL))
        received += len(data["items"])
        if received > total:
            raise DerivationError("malformed_catalog")
        if received == total:
            if len(candidates) != 1:
                raise DerivationError("identity_selection_required")
            selected, _ = next(iter(candidates))
            return hashlib.sha256(selected.encode("ascii")).hexdigest(), len(candidates)
        if not data["items"]:
            raise DerivationError("incomplete_catalog")
    raise DerivationError("incomplete_catalog")


def write_private_hash(output, digest):
    if not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest):
        raise DerivationError("invalid_digest")
    path = Path(output)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="ascii", dir=path.parent,
                                         prefix=".seestar-identity-", delete=False) as stream:
            temporary = Path(stream.name)
            os.fchmod(stream.fileno(), 0o600)
            stream.write(digest + "\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        temporary = None
    except (OSError, ValueError, TypeError):
        raise DerivationError("identity_file_unavailable") from None
    finally:
        if temporary is not None:
            try: temporary.unlink()
            except OSError: pass


def main(argv=None, environ=None):
    args, env = list(sys.argv[1:] if argv is None else argv), os.environ if environ is None else environ
    try:
        if len(args) != 2 or args[0] != "--output" or not args[1]:
            raise DerivationError("output_path_required")
        digest, count = derive_identity(env.get("SEESTAR_EMAIL"), env.get("SEESTAR_PASSWORD"),
                                        serial=env.get("SEESTAR_SERIAL") or None)
        write_private_hash(args[1], digest)
        print(json.dumps({"derivationOk": True, "count": count}, separators=(",", ":")))
        return 0
    except Exception as error:
        code = str(error) if isinstance(error, DerivationError) and str(error) in ERROR_CODES else "internal_error"
        print(json.dumps({"derivationOk": False, "error": code}, separators=(",", ":")))
        return 1


if __name__ == "__main__":
    sys.exit(main())
