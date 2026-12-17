import test from "node:test";
import assert from "node:assert/strict";
import { planetCatalog, planetPosition, PLANET_CAPTURE_REASON, PLANET_IDS } from "../lib/observatory/solar-system.ts";

const at = Date.parse("2026-11-28T08:00:00Z");
const separation = (a: {raHours:number;decDegrees:number}, b: {raHours:number;decDegrees:number}) => {
  const r = Math.PI / 180;
  const cosine = Math.sin(a.decDegrees*r)*Math.sin(b.decDegrees*r) +
    Math.cos(a.decDegrees*r)*Math.cos(b.decDegrees*r)*Math.cos((a.raHours-b.raHours)*15*r);
  return Math.acos(Math.max(-1,Math.min(1,cosine))) / r;
};

test("planet catalog includes the seven non-Earth planets without enabling unsupported capture", () => {
  const catalog = planetCatalog(at);
  assert.deepEqual(catalog.map(target => target.id), ["mercury","venus","mars","jupiter","saturn","uranus","neptune"]);
  assert.equal(new Set(PLANET_IDS).size, 7);
  for (const planet of catalog) {
    assert.equal(planet.type,"Planet");
    assert.equal(planet.captureSupported,false);
    assert.equal(planet.captureReason,PLANET_CAPTURE_REASON);
    assert.equal(planet.imageUrl,"");
    assert.equal(planet.minimumMinutes,0);
    assert.ok(planet.raHours>=0 && planet.raHours<24);
    assert.ok(planet.decDegrees>=-90 && planet.decDegrees<=90);
    assert.ok(Number.isFinite(planet.altitudeDegrees) && Math.abs(planet.altitudeDegrees!)<=90);
    assert.ok(Number.isFinite(planet.magnitude));
  }
});

test("planet coordinates are date-dependent rather than frozen catalog coordinates", () => {
  for (const id of PLANET_IDS) {
    const winter=planetPosition(id,Date.parse("2026-01-01T00:00:00Z"))!;
    const summer=planetPosition(id,Date.parse("2026-07-01T00:00:00Z"))!;
    assert.ok(separation(winter,summer)>0.1,`${id} must move between observing dates`);
    assert.equal(winter.calculatedAt,"2026-01-01T00:00:00.000Z");
    assert.equal(summer.calculatedAt,"2026-07-01T00:00:00.000Z");
  }
});

test("Mars J2000 position and geometric altitude agree with the independent JPL reference", () => {
  // JPL Horizons row JD2459371.5 (2021-06-06), retained by Astronomy Engine:
  // generate/equatorial/Mars_j2000_ofdate_aberration.txt at61dc07020aaa6885d2c7f688a4d82beaf6edb9ef.
  // ICRF RA118.566080210deg / Dec22.210647456deg; apparent-of-date
  // RA118.874086738deg / Dec22.155784122deg. Its reference observer is
  //38.92056N,-77.06580E; the tolerance includes small site parallax, aberration
  // and the library's documented arcminute bound. Incorrect hours/degrees or
  // substituting apparent-of-date coordinates for J2000 exceeds this bound.
  const mars=planetPosition("mars",Date.parse("2021-06-06T00:00:00Z"))!;
  assert.ok(separation(mars,{raHours:118.566080210/15,decDegrees:22.210647456})<0.02);
  // Applying the JPL apparent coordinates to the Starfront site and GMST gives
  //56.3890deg. Keep refraction disabled, and do not feed J2000 RA to Horizon.
  assert.ok(Math.abs(mars.altitudeDegrees-56.3890)<0.02);
});

test("planet metadata never broadens the supported body set or accepts invalid calculation times", () => {
  for (const id of ["earth","sun","moon","pluto","__proto__","constructor","Jupiter",""]) assert.equal(planetPosition(id,at),null);
  for (const date of [NaN,Infinity,-Infinity,Number.MAX_VALUE]) assert.throws(()=>planetPosition("jupiter",date),RangeError);
});
