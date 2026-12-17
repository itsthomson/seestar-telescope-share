from datetime import datetime, timedelta, timezone
import hashlib
import json
import math
from pathlib import Path
import tempfile
import unittest
from uuid import uuid4

from gateway import CATALOG, CATALOG_PATH, LEGACY_CATALOG, MOVING_BODY_IDS, Gateway, GatewayError, Journal, altitude, assert_catalog_target, assert_observable, load_catalog, precess_j2000, sun_coordinates, validate_command


class CatalogAllowlistTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.path = Path(self.tmp.name) / "catalog.json"

    def load(self, value):
        self.path.write_text(json.dumps(value), encoding="utf-8")
        return load_catalog(self.path)

    def target(self, key="m51"):
        ra, dec = CATALOG[key]
        return {"id": key, "name": "Catalog test", "raHours": ra, "decDegrees": dec}

    def command(self, target):
        return {"requestId": str(uuid4()), "leaseGeneration": 1, "type": "start",
                "expiresAt": (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat(),
                "target": target, "durationSeconds": 300}

    def shards(self, groups):
        def encoded(rows):
            return b"[\n" + b",\n".join(json.dumps(row, ensure_ascii=False, separators=(",", ":")).encode("utf-8") for row in rows) + b"\n]\n"
        parts = []
        directory = self.path.parent / "catalog"
        directory.mkdir(exist_ok=True)
        rows = []
        for index, group in enumerate(groups):
            raw = encoded(group)
            name = f"catalog/targets-{index:03d}.json"
            (self.path.parent / name).write_bytes(raw)
            parts.append({"file": name, "sha256": hashlib.sha256(raw).hexdigest(), "bytes": len(raw), "count": len(group)})
            rows.extend(group)
        manifest = {"format": "openngc-shards-v1", "parts": parts, "count": len(rows), "uncompressedSha256": hashlib.sha256(encoded(rows)).hexdigest()}
        self.path.write_text(json.dumps(manifest), encoding="utf-8")
        return manifest

    def test_installed_catalog_is_shared_and_extends_original_targets(self):
        self.assertTrue(CATALOG_PATH.is_file())
        self.assertGreater(len(CATALOG), 1000)
        manifest = json.loads(CATALOG_PATH.read_text(encoding="utf-8"))
        self.assertEqual(manifest["format"], "openngc-shards-v1")
        source = [row for part in manifest["parts"] for row in json.loads((CATALOG_PATH.parent / part["file"]).read_text(encoding="utf-8"))]
        self.assertEqual(len(source), manifest["count"])
        expected = {row["id"]: (row["raHours"], row["decDegrees"]) for row in source}
        expected.update(LEGACY_CATALOG)
        self.assertEqual(CATALOG, expected)
        for key, coordinates in LEGACY_CATALOG.items():
            self.assertEqual(CATALOG[key], coordinates)

    def test_new_catalog_target_passes_existing_night_and_horizon_checks(self):
        target = self.target()
        payload = self.command(target)
        self.assertIs(validate_command(payload), payload)
        # An offline geometry check, never an actual device operation.
        start = datetime(2026, 3, 1, 7, tzinfo=timezone.utc).timestamp()
        assert_observable(target, start, start + 300)

    def test_j2000_horizon_check_matches_native_pointing_and_later_rise(self):
        target = self.target("ngc3277")
        start = datetime(2026, 11, 28, 8, tzinfo=timezone.utc).timestamp()
        before = dict(target)
        # Raw J2000 coordinates incorrectly appeared above the 30-degree
        # horizon, while the actual of-date native pointing is still below it.
        self.assertGreater(altitude(target["raHours"], target["decDegrees"], start), 30)
        ra, dec = precess_j2000(target["raHours"], target["decDegrees"], start)
        self.assertAlmostEqual(altitude(ra, dec, start), 29.726345622564995, places=8)
        with self.assertRaises(GatewayError) as error:
            assert_observable(target, start, start + 300)
        self.assertEqual(error.exception.code, "target_below_horizon")
        # It rises safely two minutes later; canonical admitted coordinates
        # remain unchanged rather than being replaced with moving frame values.
        assert_observable(target, start + 120, start + 420)
        self.assertEqual(target, before)

    def test_j2000_sun_separation_uses_the_same_frame_without_precessing_the_sun(self):
        target = self.target("ngc6070")
        start = datetime(2026, 1, 1, 12, 35, tzinfo=timezone.utc).timestamp()
        sun_ra, sun_dec = sun_coordinates(start)
        ra, dec = precess_j2000(target["raHours"], target["decDegrees"], start)
        self.assertGreater(altitude(ra, dec, start), 30)
        self.assertLess(altitude(sun_ra, sun_dec, start), -12)
        self.assertLess(altitude(*sun_coordinates(start + 300), start + 300), -12)
        def separation(right_ascension, declination):
            rad = math.pi / 180
            distance = math.sin(declination * rad) * math.sin(sun_dec * rad) + math.cos(declination * rad) * math.cos(sun_dec * rad) * math.cos((right_ascension - sun_ra) * 15 * rad)
            return math.acos(max(-1, min(1, distance))) / rad
        self.assertGreater(separation(target["raHours"], target["decDegrees"]), 45)
        self.assertLess(separation(ra, dec), 45)
        with self.assertRaises(GatewayError) as error:
            assert_observable(target, start, start + 300)
        self.assertEqual(error.exception.code, "target_near_sun")

    def test_forged_coordinates_or_unknown_targets_cannot_enter_command_journal(self):
        journal = Journal(str(Path(self.tmp.name) / "gateway.sqlite"))
        gateway = Gateway("synthetic-test-token-" + "x" * 40, object(), journal)
        known = self.target()
        values = [{**known, "raHours": (known["raHours"] + 0.01) % 24},
                  {**known, "decDegrees": known["decDegrees"] + 0.01},
                  {**known, "id": "inventedgalaxy"},
                  {**known, "id": known["id"].upper()}]
        for target in values:
            with self.subTest(target=target), self.assertRaises(GatewayError) as error:
                gateway.handle("POST", "/commands", "Bearer " + gateway.token, json.dumps(self.command(target)).encode())
            self.assertEqual(error.exception.code, "target_not_in_catalog")
        with journal.connect() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM commands").fetchone()[0], 0)

    def test_moving_bodies_are_rejected_before_any_native_admission(self):
        for key in MOVING_BODY_IDS:
            target = {"id": key, "name": key.title(), "raHours": 1.0, "decDegrees": 20.0}
            with self.subTest(key=key), self.assertRaises(GatewayError) as error:
                validate_command(self.command(target))
            self.assertEqual(error.exception.code, "planet_capture_unsupported")
            self.assertNotIn(key, CATALOG)

    def test_missing_or_corrupt_catalog_fails_closed_without_legacy_only_fallback(self):
        for payload in (None, "not-json", [], {}, [{"id": "m51"}]):
            if payload is None:
                self.path.unlink(missing_ok=True)
            elif isinstance(payload, str):
                self.path.write_text(payload, encoding="utf-8")
            else:
                self.path.write_text(json.dumps(payload), encoding="utf-8")
            with self.subTest(payload=payload), self.assertRaisesRegex(ValueError, "unavailable or invalid"):
                load_catalog(self.path)

    def test_catalog_records_reject_duplicate_invalid_or_moving_coordinates(self):
        row = {"id": "ngc5194", "type": "Galaxy", "raHours": 13.5, "decDegrees": 47.2}
        bad = [[row, row], [{**row, "id": "https://example.invalid/target"}], [{**row, "id": "mars"}],
               [{**row, "type": "Planet"}], [{**row, "raHours": True}], [{**row, "raHours": 24}],
               [{**row, "raHours": float("nan")}], [{**row, "decDegrees": float("inf")}],
               [{**row, "decDegrees": -28.4526}]]
        for rows in bad:
            with self.subTest(rows=rows), self.assertRaisesRegex(ValueError, "unavailable or invalid"):
                self.load(rows)
        self.assertEqual(self.load([row])["ngc5194"], (13.5, 47.2))

    def test_sharded_catalog_preserves_the_same_coordinates_and_ordered_utf8_checksum(self):
        rows = [{"id": "ngc5194", "type": "Galaxy", "raHours": 13.5, "decDegrees": 47.2, "name": "Galaxie étudiée"},
                {"id": "b33", "type": "Nebula", "raHours": 5.67, "decDegrees": -2.46}]
        plain = self.load(rows)
        self.shards([[rows[0]], [rows[1]]])
        self.assertEqual(load_catalog(self.path), plain)

    def test_sharded_catalog_fails_closed_for_missing_corrupt_or_reordered_parts(self):
        groups = [[{"id": "ngc5194", "type": "Galaxy", "raHours": 13.5, "decDegrees": 47.2}],
                  [{"id": "b33", "type": "Nebula", "raHours": 5.67, "decDegrees": -2.46}]]
        for fault in ("missing", "truncated", "changed", "bytes", "part-count", "total-count", "global-sha", "reordered", "duplicate", "traversal", "absolute", "unbounded", "symlink"):
            manifest = self.shards(groups)
            first = self.path.parent / manifest["parts"][0]["file"]
            if fault == "missing": first.unlink()
            elif fault == "truncated": first.write_bytes(first.read_bytes()[:-1])
            elif fault == "changed": first.write_bytes(first.read_bytes().replace(b"47.2", b"47.3"))
            elif fault == "bytes": manifest["parts"][0]["bytes"] += 1
            elif fault == "part-count": manifest["parts"][0]["count"] += 1
            elif fault == "total-count": manifest["count"] += 1
            elif fault == "global-sha": manifest["uncompressedSha256"] = "0" * 64
            elif fault == "reordered": manifest["parts"].reverse()
            elif fault == "duplicate": manifest["parts"][1] = manifest["parts"][0]
            elif fault == "traversal": manifest["parts"][0]["file"] = "../catalog/targets-000.json"
            elif fault == "absolute": manifest["parts"][0]["file"] = str(first)
            elif fault == "unbounded": manifest["parts"][0]["bytes"] = 65_537
            elif fault == "symlink":
                outside = tempfile.TemporaryDirectory()
                self.addCleanup(outside.cleanup)
                target = Path(outside.name) / "part.json"
                target.write_bytes(first.read_bytes())
                first.unlink()
                first.symlink_to(target)
            self.path.write_text(json.dumps(manifest), encoding="utf-8")
            with self.subTest(fault=fault), self.assertRaisesRegex(ValueError, "unavailable or invalid"):
                load_catalog(self.path)
            # Avoid writing through a rejected symlink on a following fixture.
            if first.is_symlink(): first.unlink()

    def test_persisted_or_direct_target_checks_do_not_accept_nonfinite_coordinates(self):
        for target in (None, {"id": []}, {**self.target(), "raHours": float("nan")},
                       {**self.target(), "decDegrees": float("inf")},
                       {**self.target(), "raHours": 10**400}):
            with self.subTest(target=target), self.assertRaises(GatewayError):
                assert_catalog_target(target)


if __name__ == "__main__":
    unittest.main()
