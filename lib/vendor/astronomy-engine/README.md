# Pinned Astronomy Engine

Astronomy Engine 2.1.19 by Don Cross, MIT licensed. The three upstream files are
retained byte-for-byte from commit
`61dc07020aaa6885d2c7f688a4d82beaf6edb9ef` (release `v2.1.19`). The JavaScript
extension is changed to `.cjs` for this ESM application; the matching declaration
extension is `.d.cts`. No algorithm or dependency has been changed. The code is
bundled locally; catalog requests make no remote ephemeris call.

| Local file | Upstream path | SHA-256 |
| --- | --- | --- |
| `astronomy.min.cjs` | `source/js/astronomy.min.js` | `6268029496ec7072e91a6ee3588dc645144dccc91ddbaa03b7f646fa0959da59` |
| `astronomy.min.d.cts` | `source/js/astronomy.d.ts` | `fc5f1ede68dbebc32ce2f3f878cb3b261dc1bf8c16422451f0c4092c41fc871e` |
| `LICENSE` | `LICENSE` | `690dd98cb13ba4db77c6327deea852a816892bb9debbad5943405c66972f8023` |

Sources:

- [Release](https://github.com/cosinekitty/astronomy/releases/tag/v2.1.19)
- [Pinned source](https://github.com/cosinekitty/astronomy/tree/61dc07020aaa6885d2c7f688a4d82beaf6edb9ef/source/js)
- [API reference](https://github.com/cosinekitty/astronomy/blob/61dc07020aaa6885d2c7f688a4d82beaf6edb9ef/source/js/README.md)
- [JPL reference fixture used in the wrapper regression](https://github.com/cosinekitty/astronomy/blob/61dc07020aaa6885d2c7f688a4d82beaf6edb9ef/generate/equatorial/Mars_j2000_ofdate_aberration.txt)
- [JPL fixture query parameters and coordinate conventions](https://github.com/cosinekitty/astronomy/blob/61dc07020aaa6885d2c7f688a4d82beaf6edb9ef/generate/equatorial/README.md)

To reproduce this copy, fetch each upstream path from the immutable commit's
`raw.githubusercontent.com/cosinekitty/astronomy/61dc07020aaa6885d2c7f688a4d82beaf6edb9ef/`
prefix, save under the mapped local filename, and verify each SHA-256 above.
Retain the MIT notice. Node 24's native type stripping and the production build
consume the same CommonJS module and TypeScript declarations.

`lib/observatory/solar-system.ts` calculates Mercury, Venus, Mars, Jupiter,
Saturn, Uranus and Neptune at the trusted server time for Starfront's configured
latitude 31.5475 N and longitude 99.3817 W. Observer height is a zero-elevation model
assumption rather than a claimed device measurement. Catalog RA/Dec are
topocentric apparent J2000 coordinates; geometric altitude is calculated with
true-equator-of-date coordinates and no atmospheric refraction. Magnitudes are
computed visual estimates. These are ephemerides, never telescope telemetry.

## Planet capture boundary

These planets are catalog entries with `captureSupported: false`. The currently
qualified finite deep-sky ViewPlan is not a qualified finite planetary capture
workflow. The native source documents separate `planet` and `solar_sys` view
modes in `iscope_start_view`, while the ViewPlan target schema has tele/wide/dual
camera modes and no per-target planetary capture mode. The optional `star_type`
integer has no established enumeration and is not evidence for such a mode.
Do not route a planet through a fixed deep-sky stack or weaken the night, Sun,
roof, lease or finite-deadline controls to make a catalog row selectable.

Primary protocol references, pinned to
`7cc38cdb96c89a2cec39d5a521cbe6f2e409cb98`:

- [ViewPlan target parsing and lifecycle](https://github.com/zmerlynn/seestar-spec/blob/7cc38cdb96c89a2cec39d5a521cbe6f2e409cb98/spec/control/plan-scheduling.md)
- [Separate planetary view modes](https://github.com/zmerlynn/seestar-spec/blob/7cc38cdb96c89a2cec39d5a521cbe6f2e409cb98/catalog/control/methods/iscope_start_view.yaml)
- [get_planet_position returns only Sun/Moon and runs a synchronous script](https://github.com/zmerlynn/seestar-spec/blob/7cc38cdb96c89a2cec39d5a521cbe6f2e409cb98/catalog/control/methods/get_planet_position.yaml)

Those protocol claims are reverse-engineered firmware evidence with their own
documented scope, not an actual S30 Pro planetary hardware acceptance.
