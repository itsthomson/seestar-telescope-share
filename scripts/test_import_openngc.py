"""Offline tests for catalog selection and identity, with no network or telescope."""
import importlib.util
import hashlib
import json
from pathlib import Path
import unittest

SPEC = importlib.util.spec_from_file_location("openngc_import", Path(__file__).with_name("import-openngc.py"))
IMPORTER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(IMPORTER)


def row(name, **values):
    return {"Name": name, "Type": "G", "RA": "05:30:00.0", "Dec": "+10:00:00.0",
            "M": "", "NGC": "", "IC": "", "Common names": "", "Identifiers": "",
            **values}


class CatalogImportTests(unittest.TestCase):
    def test_transit_altitude_uses_actual_site_and_excludes_unreachable_objects(self):
        selected, counts = IMPORTER.convert_rows([
            row("NGC0001", Dec="-28:27:09.0"),  # Exactly -28.4525 degrees: 30 degree transit.
            row("NGC0002", Dec="-28:27:09.1"),
            row("NGC0003", Dec="+89:59:59.0"),
        ])
        self.assertEqual([target["id"] for target in selected], ["ngc1", "ngc3"])
        self.assertEqual(counts["excludedHorizon"], 1)

    def test_duplicate_chain_preserves_searchable_aliases_without_duplicate_targets(self):
        selected, counts = IMPORTER.convert_rows([
            row("NGC0224", M="031", **{"Common names": "Andromeda Galaxy"}),
            row("IC0001", Type="Dup", NGC="0224"),
            row("IC0002", Type="Dup", IC="0001"),
            row("IC0003", Type="Dup", IC="0004"),
            row("IC0004", Type="Dup", IC="0003"),
        ])
        self.assertEqual(len(selected), 1)
        self.assertEqual(selected[0]["id"], "m31")
        self.assertIn("IC0002", selected[0]["aliases"])
        self.assertIn("NGC 224", selected[0]["aliases"])
        self.assertEqual(counts["duplicateAliasesMerged"], 2)

    def test_no_brightness_cutoff_or_invented_magnitude(self):
        selected, _ = IMPORTER.convert_rows([
            row("NGC0001", **{"V-Mag": "19.95", "B-Mag": "20.5"}),
            row("NGC0002", **{"V-Mag": "", "B-Mag": "17.5"}),
            row("NGC0003", **{"V-Mag": "nan", "B-Mag": ""}),
        ])
        self.assertEqual(len(selected), 3)
        self.assertEqual((selected[0]["magnitude"], selected[0]["magnitudeBand"]), (19.95, "V"))
        self.assertEqual((selected[1]["magnitude"], selected[1]["magnitudeBand"]), (17.5, "B"))
        self.assertNotIn("magnitude", selected[2])

    def test_star_nonobjects_and_unknown_coordinates_are_excluded(self):
        selected, counts = IMPORTER.convert_rows([
            row("NGC0001", Type="*"), row("NGC0002", Type="NonEx"),
            row("NGC0003", Type="Other"), row("NGC0004", RA=""),
            row("NGC0005", RA="24:00:00.0"), row("NGC0006", Dec="+90:00:00.1"),
            row("NGC0007", RA="05:61:00.0"), row("NGC0008", Dec="-00:30:00.0"),
        ])
        self.assertEqual([target["id"] for target in selected], ["ngc8"])
        self.assertEqual(selected[0]["decDegrees"], -0.5)
        self.assertEqual(counts["excludedType"], 3)
        self.assertEqual(counts["excludedCoordinates"], 4)

    def test_nebula_cluster_composites_keep_their_source_classification(self):
        selected, _ = IMPORTER.convert_rows([
            row("NGC1976", Type="Cl+N", M="042"),
            row("B033", Type="DrkN", **{"Common names": "Horsehead Nebula"}),
            row("Mel022", Type="OCl", M="045"),
        ])
        self.assertEqual([(t["id"], t["type"], t["sourceType"]) for t in selected],
                         [("b33", "Nebula", "DrkN"), ("m42", "Nebula", "Cl+N"), ("m45", "Star cluster", "OCl")])

    def test_ambiguous_messier_number_does_not_merge_distinct_sources(self):
        selected, _ = IMPORTER.convert_rows([row("NGC0001", M="001"), row("NGC0002", M="001")])
        self.assertEqual([target["id"] for target in selected], ["ngc1", "ngc2"])

    def test_utf8_byte_bounded_shards_reassemble_exact_canonical_catalog(self):
        targets = [{"id": "target{}".format(n), "name": "Étoile 星 " * 3} for n in range(8)]
        files, index = IMPORTER.sharded_outputs(targets, maximum_bytes=200)
        self.assertGreater(len(files), 1)
        self.assertEqual(index["format"], "openngc-shards-v1")
        combined = []
        for number, part in enumerate(index["parts"]):
            self.assertEqual(part["file"], "catalog/targets-{:03d}.json".format(number))
            encoded = files[part["file"]]
            self.assertLessEqual(len(encoded), 200)
            self.assertEqual(part["bytes"], len(encoded))
            self.assertEqual(part["sha256"], hashlib.sha256(encoded).hexdigest())
            rows = json.loads(encoded)
            self.assertEqual(part["count"], len(rows))
            combined.extend(rows)
        self.assertEqual(combined, targets)
        self.assertEqual(index["count"], len(targets))
        self.assertEqual(index["uncompressedSha256"], hashlib.sha256(IMPORTER.output_bytes(combined)).hexdigest())
        self.assertEqual(IMPORTER.sharded_outputs(targets, maximum_bytes=200), (files, index))

    def test_single_record_larger_than_distribution_bound_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "exceeds the shard byte limit"):
            IMPORTER.sharded_outputs([{"id": "one", "name": "星" * 100}], maximum_bytes=200)


if __name__ == "__main__":
    unittest.main()
