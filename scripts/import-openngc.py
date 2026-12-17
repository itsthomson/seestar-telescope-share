#!/usr/bin/env python3
"""Build the bounded Starfront deep-sky catalog from a pinned OpenNGC release.

This is an offline/reproducible data import, never a telescope operation.
The derived catalog is CC BY-SA 4.0; see docs/CATALOG-SOURCES.md.
"""
import argparse
import collections
import csv
import hashlib
import io
import json
import math
from pathlib import Path
import re
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
REVISION = "be3cd6c5498806a2fbb2f7e0452ef802dbb02be0"
BASE = "https://raw.githubusercontent.com/mattiaverga/OpenNGC/" + REVISION + "/"
SOURCES = {
    "NGC.csv": ("database_files/NGC.csv", "54abea0b57b0a103831bfc7a8e3a99a23acfbf4bb581fcf3d8af539cbb826c84"),
    "addendum.csv": ("database_files/addendum.csv", "c93f983dda6780b76b7b2e9271a856a892627710148a982ee98101a54c642fdd"),
}
LATITUDE_DEGREES = 31.5475
MIN_ALTITUDE_DEGREES = 30.0
MIN_DECLINATION_DEGREES = LATITUDE_DEGREES - (90.0 - MIN_ALTITUDE_DEGREES)
MAX_SHARD_BYTES = 65_536
TYPES = {
    "G": "Galaxy", "GPair": "Galaxy", "GTrpl": "Galaxy", "GGroup": "Galaxy",
    "PN": "Nebula", "HII": "Nebula", "DrkN": "Nebula", "EmN": "Nebula",
    "Neb": "Nebula", "RfN": "Nebula", "SNR": "Nebula", "Cl+N": "Nebula",
    "OCl": "Star cluster", "GCl": "Star cluster", "*Ass": "Star cluster",
}


def numeric(value):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def coordinates(ra, dec):
    # Require the upstream sexagesimal grammar; never turn missing data into 0.
    ra_match = re.fullmatch(r"(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)", ra or "")
    dec_match = re.fullmatch(r"([+-])(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)", dec or "")
    if not ra_match or not dec_match:
        return None
    h, rm, rs = map(float, ra_match.groups())
    sign, d, dm, ds = dec_match.groups()
    d, dm, ds = map(float, (d, dm, ds))
    if h >= 24 or rm >= 60 or rs >= 60 or d > 90 or dm >= 60 or ds >= 60:
        return None
    if d == 90 and (dm or ds):
        return None
    return (h + rm / 60 + rs / 3600,
            (-1 if sign == "-" else 1) * (d + dm / 60 + ds / 3600))


def normalized_id(name):
    value = re.sub(r"[^a-z0-9]", "", name.lower())
    # OpenNGC zero-pads NGC, IC, Melotte and Barnard numbers.
    value = re.sub(r"^([a-z]+)0+(\d)", r"\1\2", value)
    if not re.fullmatch(r"[a-z][a-z0-9]{0,39}", value):
        raise ValueError("Invalid OpenNGC object identifier")
    return value


def catalog_label(name):
    match = re.fullmatch(r"(NGC|IC|Mel|B)(0*\d+)(.*)", name)
    if match:
        return "{} {}{}".format(match[1], int(match[2]), match[3])
    return name


def split_names(value):
    return [name.strip() for name in (value or "").split(",") if name.strip()]


def row_aliases(row):
    result = [row["Name"], catalog_label(row["Name"])]
    if row.get("M"):
        result.append("M" + str(int(row["M"])))
    for prefix in ("NGC", "IC"):
        for value in split_names(row.get(prefix)):
            result.append(catalog_label(prefix + value))
    result.extend(split_names(row.get("Common names")))
    result.extend(split_names(row.get("Identifiers")))
    return result


def convert_rows(rows):
    stats = collections.Counter()
    selected = []
    by_source = {}
    all_by_source = {normalized_id(row["Name"]): row for row in rows}
    messier_counts = collections.Counter(row["M"] for row in rows
                                         if row.get("M") and row.get("Type") != "Dup")
    for row in rows:
        stats["sourceRows"] += 1
        kind = TYPES.get(row.get("Type"))
        if not kind:
            stats["excludedType"] += 1
            continue
        position = coordinates(row.get("RA"), row.get("Dec"))
        if position is None:
            stats["excludedCoordinates"] += 1
            continue
        ra, dec = position
        # At transit, max altitude is 90 - abs(site latitude - declination).
        # This is year-round geometric reachability, not visibility right now.
        if 90 - abs(LATITUDE_DEGREES - dec) < MIN_ALTITUDE_DEGREES:
            stats["excludedHorizon"] += 1
            continue
        messier = row.get("M")
        source_id = normalized_id(row["Name"])
        identifier = "m" + str(int(messier)) if messier and messier_counts[messier] == 1 else source_id
        label = "M" + str(int(messier)) if identifier.startswith("m") and messier else catalog_label(row["Name"])
        common = split_names(row.get("Common names"))
        target = {"id": identifier, "catalog": label,
                  "name": common[0] if common else label,
                  "type": kind, "sourceType": row["Type"],
                  "raHours": round(ra, 9), "decDegrees": round(dec, 9),
                  "aliases": row_aliases(row)}
        if row.get("Const"):
            target["constellation"] = row["Const"]
        for source, field in (("MajAx", "majorAxisArcmin"), ("MinAx", "minorAxisArcmin")):
            value = numeric(row.get(source))
            if value is not None and value > 0:
                target[field] = value
        for field, band in (("V-Mag", "V"), ("B-Mag", "B")):
            value = numeric(row.get(field))
            if value is not None:
                target["magnitude"] = value
                target["magnitudeBand"] = band
                break
        selected.append(target)
        by_source[source_id] = target
        stats[kind] += 1

    def master_for(row, visited):
        key = normalized_id(row["Name"])
        if key in by_source:
            return by_source[key]
        if key in visited or row.get("Type") != "Dup":
            return None
        visited = visited | {key}
        for prefix in ("NGC", "IC"):
            for value in split_names(row.get(prefix)):
                candidate = all_by_source.get(normalized_id(prefix + value))
                if candidate:
                    master = master_for(candidate, visited)
                    if master is not None:
                        return master
        return None

    for row in rows:
        if row.get("Type") == "Dup":
            master = master_for(row, set())
            if master is not None:
                master["aliases"].extend(row_aliases(row))
                stats["duplicateAliasesMerged"] += 1
    seen_ids = set()
    for target in selected:
        if target["id"] in seen_ids:
            raise ValueError("Ambiguous canonical OpenNGC identifier")
        seen_ids.add(target["id"])
        target["aliases"] = sorted(set(target["aliases"]), key=lambda value: (value.casefold(), value))
    selected.sort(key=lambda target: target["id"])
    stats["selectedRows"] = len(selected)
    return selected, dict(sorted(stats.items()))


def source_bytes(name, source_directory):
    path, digest = SOURCES[name]
    if source_directory:
        content = (source_directory / name).read_bytes()
    else:
        request = urllib.request.Request(BASE + path, headers={"User-Agent": "Seestar-Share-catalog-import/1"})
        with urllib.request.urlopen(request, timeout=30) as response:
            content = response.read(8 * 1024 * 1024 + 1)
        if len(content) > 8 * 1024 * 1024:
            raise ValueError("Pinned catalog source exceeds size limit")
    if hashlib.sha256(content).hexdigest() != digest:
        raise ValueError("Pinned OpenNGC source checksum mismatch: " + name)
    return content


def output_bytes(targets):
    # One compact record per line keeps reviews useful without a giant response.
    return ("[\n" + ",\n".join(json.dumps(target, ensure_ascii=False, separators=(",", ":"))
                              for target in targets) + "\n]\n").encode("utf-8")


def sharded_outputs(targets, maximum_bytes=MAX_SHARD_BYTES):
    """Split complete JSON records without changing canonical order or bytes.

    All byte counts include UTF-8 encoding, array brackets and line separators.
    A record larger than the bound fails rather than silently exceeding it.
    """
    files = {}
    parts = []
    current = []
    current_size = 5  # b'[\n' and b'\n]\n'

    def finish():
        encoded = b"[\n" + b",\n".join(current) + b"\n]\n"
        path = "catalog/targets-{:03d}.json".format(len(parts))
        files[path] = encoded
        parts.append({"file": path, "sha256": hashlib.sha256(encoded).hexdigest(),
                      "bytes": len(encoded), "count": len(current)})

    for target in targets:
        encoded = json.dumps(target, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if len(encoded) + 5 > maximum_bytes:
            raise ValueError("One catalog record exceeds the shard byte limit")
        added_size = len(encoded) + (2 if current else 0)
        if current and current_size + added_size > maximum_bytes:
            finish()
            current = []
            current_size = 5
            added_size = len(encoded)
        current.append(encoded)
        current_size += added_size
    if current:
        finish()
    index = {"format": "openngc-shards-v1", "parts": parts, "count": len(targets),
             "uncompressedSha256": hashlib.sha256(output_bytes(targets)).hexdigest()}
    return files, index


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-dir", type=Path, help="Use already downloaded, checksum-verified source CSVs")
    parser.add_argument("--check", action="store_true", help="Compare derived bytes without changing files")
    parser.add_argument("--full-json", action="store_true", help="Also emit/check the optional full-array local intermediate")
    args = parser.parse_args()
    rows = []
    for name in SOURCES:
        content = source_bytes(name, args.source_dir)
        rows.extend(csv.DictReader(io.StringIO(content.decode("utf-8")), delimiter=";"))
    targets, stats = convert_rows(rows)
    data = output_bytes(targets)
    shard_files, index = sharded_outputs(targets)
    metadata = {"schemaVersion": 1, "source": "OpenNGC", "author": "Mattia Verga and contributors",
                "sourceUrl": "https://github.com/mattiaverga/OpenNGC/tree/" + REVISION,
                "license": "CC-BY-SA-4.0", "licenseUrl": "https://creativecommons.org/licenses/by-sa/4.0/",
                "revision": REVISION, "positionEpoch": "J2000",
                "changes": "Selected object classes and reachable declinations; converted sexagesimal coordinates to decimal units; selected unambiguous Messier IDs; merged explicit duplicate aliases; retained available magnitudes and sizes.",
                "sourceFiles": [{"path": path, "sha256": digest} for path, digest in SOURCES.values()],
                "siteLatitudeDegrees": LATITUDE_DEGREES, "minimumAltitudeDegrees": MIN_ALTITUDE_DEGREES,
                "minimumDeclinationDegrees": MIN_DECLINATION_DEGREES,
                "coverage": "NGC/IC plus OpenNGC addendum; galaxies, nebulae and star clusters with valid J2000 coordinates and geometric transit altitude at least 30 degrees. No magnitude cutoff.",
                "excludedCoordinateObjects": [row["Name"] for row in rows
                                               if row.get("Type") in TYPES and coordinates(row.get("RA"), row.get("Dec")) is None],
                "counts": stats, "derivedSha256": hashlib.sha256(data).hexdigest(),
                "distribution": {"format": index["format"], "index": "openngc-index.json",
                                 "parts": len(index["parts"]), "maximumShardBytes": MAX_SHARD_BYTES}}
    outputs = {ROOT / "data" / path: content for path, content in shard_files.items()}
    outputs[ROOT / "data/openngc-index.json"] = (json.dumps(index, indent=2) + "\n").encode()
    outputs[ROOT / "data/openngc-metadata.json"] = (json.dumps(metadata, indent=2) + "\n").encode()
    if args.full_json:
        outputs[ROOT / "data/openngc-targets.json"] = data
    for path, content in outputs.items():
        if args.check:
            if path.read_bytes() != content:
                raise ValueError("Derived catalog is not reproducible: " + str(path))
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(content)
    print(json.dumps({"revision": REVISION, "counts": stats, "sha256": metadata["derivedSha256"],
                      "parts": len(index["parts"]), "maximumPartBytes": max(part["bytes"] for part in index["parts"])}))


if __name__ == "__main__":
    main()
