import contextlib
import hashlib
import importlib.util
from io import BytesIO, StringIO
import json
from pathlib import Path
import stat
import tempfile
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlsplit


spec = importlib.util.spec_from_file_location("derive_seestar_identity", Path(__file__).resolve().parents[2] / "scripts" / "derive-seestar-identity.py")
identity = importlib.util.module_from_spec(spec)
spec.loader.exec_module(identity)
EMAIL, PASSWORD, TOKEN = "account@example.test", "password-sentinel", "private-token-sentinel"
SERIAL = "Synthetic-S30-Pro-1234"


class Response(BytesIO):
    def __init__(self, value, length=None):
        raw = value if isinstance(value, bytes) else json.dumps(value).encode()
        super().__init__(raw)
        self.headers = {} if length is None else {"content-length": str(length)}
        self.status = 200


class Opener:
    def __init__(self, pages, login=None):
        self.pages = pages
        self.login = {"data": {"accessToken": TOKEN}} if login is None else login
        self.requests = []

    def open(self, request, timeout):
        self.requests.append(request)
        if timeout != 15: raise AssertionError("Every cloud request must have a finite timeout")
        if request.full_url == identity.LOGIN_URL: return Response(self.login)
        parsed = urlsplit(request.full_url)
        if parsed.scheme != "https" or parsed.netloc != "api-ithings.zwoastro.com" or parsed.path != "/v1/my-device":
            raise AssertionError("Only account login and catalog reads are authorized")
        query = parse_qs(parsed.query)
        if query.get("isContainShared") != ["3"] or query.get("pageSize") != ["100"]:
            raise AssertionError("All catalog pages must use the existing selector")
        return Response(self.pages[int(query["current"][0]) - 1])


def item(serial=SERIAL, model="Seestar S30 Pro"):
    return {"deviceSn": serial, "deviceModel": model, "deviceStatus": 1}


class IdentityDerivationTests(unittest.TestCase):
    def test_exact_headers_login_shape_and_serial_hash_without_allocation(self):
        opener = Opener([{"data": {"items": [item()], "total": 1}}])
        digest, count = identity.derive_identity(EMAIL, PASSWORD, opener=opener)
        self.assertEqual((digest, count), (hashlib.sha256(SERIAL.encode()).hexdigest(), 1))
        self.assertEqual(len(opener.requests), 2)
        login, catalog = opener.requests
        self.assertEqual(login.get_method(), "POST")
        self.assertEqual(json.loads(login.data), {"authKey": EMAIL, "authType": "email", "password": PASSWORD, "category": 1, "language": 0})
        self.assertEqual(login.get_header("X-service-platform"), "seestar")
        self.assertEqual(json.loads(login.get_header("X-params"))["app_version"], "3.3.2")
        self.assertEqual(catalog.get_header("Authorization"), TOKEN)
        self.assertEqual(catalog.get_method(), "GET")
        self.assertIsNone(catalog.data)

    def test_complete_pagination_is_required_before_unique_pair_selection(self):
        first = [item()] * 100
        opener = Opener([{"data": {"items": first, "total": 101}}, {"data": {"items": [item("Other-Scope")], "total": 101}}])
        with self.assertRaisesRegex(identity.DerivationError, "identity_selection_required"):
            identity.derive_identity(EMAIL, PASSWORD, opener=opener)
        self.assertEqual(len(opener.requests), 3)
        opener = Opener([{"data": {"items": first, "total": 101}}, {"data": {"items": [item()], "total": 101}}])
        self.assertEqual(identity.derive_identity(EMAIL, PASSWORD, opener=opener)[1], 1)

    def test_exact_optional_serial_selector_and_model_do_not_guess(self):
        pages = [{"data": {"items": [item(), item("Other-Scope"), item("Other-Model", "Seestar S50")], "total": 3}}]
        digest, count = identity.derive_identity(EMAIL, PASSWORD, serial=SERIAL, opener=Opener(pages))
        self.assertEqual(digest, hashlib.sha256(SERIAL.encode()).hexdigest())
        self.assertEqual(count, 1)
        for selected in (SERIAL.lower(), "Not-in-account"):
            with self.assertRaisesRegex(identity.DerivationError, "identity_selection_required"):
                identity.derive_identity(EMAIL, PASSWORD, serial=selected, opener=Opener(pages))
        with self.assertRaises(identity.DerivationError):
            identity.derive_identity(EMAIL, PASSWORD, opener=Opener([{"data": {"items": [item(model="seestar s30 pro")], "total": 1}}]))

    def test_malformed_and_incomplete_catalogs_never_produce_an_identity(self):
        for data in ({"items": [item()], "total": True}, {"items": [item()], "total": 0},
                     {"items": [item()], "total": 10001}, {"items": [item(None)], "total": 1},
                     {"items": [item("name\nprivate")], "total": 1}, {"items": [], "total": 1}):
            with self.subTest(data=data), self.assertRaises(identity.DerivationError):
                identity.derive_identity(EMAIL, PASSWORD, opener=Opener([{"data": data}]))
        pages = [{"data": {"items": [item()] * 100, "total": 101}}, {"data": {"items": [item()], "total": 102}}]
        with self.assertRaisesRegex(identity.DerivationError, "malformed_catalog"):
            identity.derive_identity(EMAIL, PASSWORD, opener=Opener(pages))

    def test_network_http_and_response_failures_emit_only_fixed_errors(self):
        class Failing:
            def __init__(self, error): self.error = error
            def open(self, *_args, **_kwargs): raise self.error
        for failure in (URLError(TOKEN), HTTPError(identity.LOGIN_URL, 403, PASSWORD, {}, None)):
            with self.assertRaises(identity.DerivationError) as error:
                identity.derive_identity(EMAIL, PASSWORD, opener=Failing(failure))
            self.assertNotIn(TOKEN, str(error.exception)); self.assertNotIn(PASSWORD, str(error.exception))
        class Malformed:
            def __init__(self, value, length=None): self.value, self.length = value, length
            def open(self, *_args, **_kwargs): return Response(self.value, self.length)
        for value, length in ((b'{"data":{},"data":{}}', None), (b'NaN', None), (b'{}', identity.MAX_RESPONSE_BYTES + 1),
                              (b'x' * (identity.MAX_RESPONSE_BYTES + 1), None)):
            with self.assertRaises(identity.DerivationError):
                identity.derive_identity(EMAIL, PASSWORD, opener=Malformed(value, length))
        self.assertIsNone(identity.NoRedirect().redirect_request(None, None, None, None, None, None))

    def test_private_atomic_file_and_cli_never_print_digest_or_identifiers(self):
        digest = hashlib.sha256(SERIAL.encode()).hexdigest()
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory) / "expected.sha256"
            output.write_text("old"); output.chmod(0o644)
            captured = StringIO()
            with patch.object(identity, "derive_identity", return_value=(digest, 1)), contextlib.redirect_stdout(captured):
                code = identity.main(["--output", str(output)], {"SEESTAR_EMAIL": EMAIL, "SEESTAR_PASSWORD": PASSWORD})
            self.assertEqual(code, 0)
            self.assertEqual(json.loads(captured.getvalue()), {"derivationOk": True, "count": 1})
            self.assertEqual(output.read_text(), digest + "\n")
            self.assertEqual(stat.S_IMODE(output.stat().st_mode), 0o600)
            self.assertEqual(list(Path(directory).iterdir()), [output])
            for secret in (digest, SERIAL, EMAIL, PASSWORD, TOKEN): self.assertNotIn(secret, captured.getvalue())
        captured = StringIO()
        with patch.object(identity, "derive_identity", side_effect=identity.DerivationError(PASSWORD)), contextlib.redirect_stdout(captured):
            code = identity.main(["--output", "unused"], {})
        self.assertEqual(code, 1)
        self.assertEqual(json.loads(captured.getvalue()), {"derivationOk": False, "error": "internal_error"})


if __name__ == "__main__":
    unittest.main()
