# Deep-sky catalog sources

`data/catalog/targets-*.json`, indexed by `data/openngc-index.json`, are a
derived, locally bundled snapshot of
[OpenNGC](https://github.com/mattiaverga/OpenNGC), by **Mattia Verga and
contributors**, at revision
[`be3cd6c5498806a2fbb2f7e0452ef802dbb02be0`](https://github.com/mattiaverga/OpenNGC/tree/be3cd6c5498806a2fbb2f7e0452ef802dbb02be0).
The source data and this adapted data are licensed under
[Creative Commons Attribution–ShareAlike 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
An unmodified copy of the license is included in
[`data/OPENNGC-LICENSE.txt`](../data/OPENNGC-LICENSE.txt). This data license does
not change the license of unrelated application code or telescope photographs.

## Included data and exact scope

The snapshot combines OpenNGC's complete `database_files/NGC.csv` and
`database_files/addendum.csv`: **14,034 source records**. It includes every
galaxy, galaxy pair/triplet/group, nebula and star cluster with valid source
coordinates whose geometric culmination at the configured Starfront latitude
**31.5475° N** reaches the application's **30° altitude floor**. This is
equivalent to declination **−28.4525° or higher** at this site. The checked-in
selection contains **9,743 targets: 9,044 galaxies, 280 nebulae and 419 star
clusters**. There is no magnitude cutoff.

This is comprehensive for those defined OpenNGC classes and site bounds; it
does not claim to enumerate every astronomical object in every survey. An
object reaching 30° sometime during the year is not necessarily up now,
observable tonight, or detectable with the S30 Pro. Current night, altitude,
Sun separation, full observing window and roof safety must still pass the
application's ordinary checks. Apparent magnitude alone does not establish
surface brightness, field framing or useful image quality.

The bundled site selection uses the source's fixed J2000 declination bound.
Current visibility and capture guards precess those canonical coordinates to
the observing date before computing altitude and Sun separation, using the
same mean-precession model as the native gateway plan. The Sun is already in
the equator of date and is not rotated again. Entries near the static site
boundary can move below the current 30° culmination limit over the years;
the full catalog is a stable source selection, not a current visibility claim.
The selector offers “Visible tonight” (the default) and “Full catalog”. Night
planning uses date-corrected positions to find observing windows of at least
five minutes, after nautical twilight, above 30° altitude and at least 45° from
the Sun. Times appear in Starfront local time (America/Chicago). Targets rising
later tonight retain their observing times and show a relative minute countdown.
Targets unavailable now are greyed out and cannot be selected until their window
opens; full-catalog targets with no remaining window tonight stay disabled. The geometric above-horizon
API filter remains available for compatibility. Planet altitudes continue to
use Astronomy Engine independently. Planning samples are five minutes apart;
the full requested capture still passes the authoritative one-minute sky checks.

Retained OpenNGC classes are `G`, `GPair`, `GTrpl`, `GGroup`, `PN`, `HII`,
`DrkN`, `EmN`, `Neb`, `RfN`, `SNR`, `Cl+N`, `OCl`, `GCl` and `*Ass`.
`Cl+N` is presented as Nebula and retains its source subtype; other star
clusters/associations are presented as Star cluster. Planetary nebulae are
nebulae, not planets. Stars/double stars, nova stars, non-existent objects,
unknown/other classifications and explicit duplicate rows are not separate
targets. **566 explicit duplicate aliases** are attached to their selected
master targets, without merging real galaxy components or distinct nebular
regions by approximate position.

One otherwise relevant source record, **IC3322A**, has an invalid declination
component (`+07:12:60.0`) and is excluded rather than silently repairing its
coordinates. The manifest records it. Other exclusions are 2,415 targets
outside the site altitude bound and 1,875 rows in excluded classes, including
the duplicate rows. Messier 45/Pleiades and Barnard 33/Horsehead are supplied by
the upstream addendum. Messier 40 is a double star and is outside this selection;
the source does not assign the historically disputed M102 designation. The
catalog includes IC 434, NGC 2237/2238 (Rosette regions) and NGC 6888 (Crescent).

## Transformations

The importer converts J2000 sexagesimal RA/Dec to decimal hours/degrees without
inventing missing coordinates. Unambiguous Messier designations supply stable
`mN` IDs; other IDs come from normalized source names. Original designations,
common names, cross-identifications and explicit duplicate aliases remain
searchable. The application may preserve its six previously admitted IDs and
their historical coordinates separately for durable run compatibility.

Available apparent total **V** magnitude is preferred; **B** magnitude is used
only when V is absent and its band is retained. Missing magnitudes remain
missing. Central-star magnitudes are not substituted for the total magnitude
of a planetary nebula. Sizes are source major/minor axes in arcminutes and
can have different measurement origins; they do not promise that the object
fits a single S30 Pro field. No reference images, live telemetry, positions
of planets or hardware acceptance results are synthesized by this import.

## Reproduction and integrity

Run `python3 scripts/import-openngc.py` to download the two immutable source
files, verify their SHA-256 checksums and rebuild the bundled catalog shards,
index and source metadata. Each readable JSON-array shard contains complete
records and is bounded to **65,536 UTF-8 bytes**, including JSON punctuation.
The index uses format `openngc-shards-v1`; ordered `parts` entries contain a
relative file path, SHA-256, exact byte size and row count. Its top-level `count`
is 9,743 and `uncompressedSha256` identifies the unchanged canonical full array.
Concatenating records in index order preserves their original order and values;
sharding does not drop, approximate or recompute any target.

The optional `--full-json` flag additionally emits `data/openngc-targets.json`
as a local intermediate for inspection. That large intermediate is not required
or distributed in the application images. Use `--source-dir /path/to/csvs` for
an offline import from exactly those verified files; `--check` compares all
generated shards, index and metadata without writing. Add `--full-json` to
`--check` only when also verifying that optional local intermediate.
The offline importer regression suite is
`python3 -m unittest discover -s scripts -p 'test_import_openngc.py'`.

| Source file | Exact SHA-256 |
| --- | --- |
| `database_files/NGC.csv` | `54abea0b57b0a103831bfc7a8e3a99a23acfbf4bb581fcf3d8af539cbb826c84` |
| `database_files/addendum.csv` | `c93f983dda6780b76b7b2e9271a856a892627710148a982ee98101a54c642fdd` |

The canonical full target array's SHA-256 is
`20772767ff4589618c0682d38c32857977f39cef847fcfddc20eed1c5ee87237`.
`data/openngc-metadata.json` includes the source revision, license, changes,
site filter, counts, excluded invalid-coordinate record, distribution format
and canonical full-array checksum.
Raw source files need not be bundled or fetched during app requests, builds
or CI. The original source bytes used here were checked against the pinned
Git blob hashes as well as SHA-256.

## Upstream acknowledgments

OpenNGC combines data from the NASA/IPAC Extragalactic Database (NED),
HyperLEDA, SIMBAD, HEASARC and Harold Corwin's NGC/IC Positions and Notes.
Its [README](https://github.com/mattiaverga/OpenNGC/blob/be3cd6c5498806a2fbb2f7e0452ef802dbb02be0/README.md)
and [field guide](https://github.com/mattiaverga/OpenNGC/blob/be3cd6c5498806a2fbb2f7e0452ef802dbb02be0/NGC_guide.txt)
describe their fields and measurement sources.

This research has made use of the NASA/IPAC Extragalactic Database (NED),
which is operated by the Jet Propulsion Laboratory, California Institute of
Technology, under contract with the National Aeronautics and Space
Administration. We acknowledge the usage of the HyperLeda database. This
research has made use of the SIMBAD database, operated at CDS, Strasbourg,
France, and HEASARC tables identified in the OpenNGC source acknowledgments.
