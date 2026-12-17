import test from "node:test";
import assert from "node:assert/strict";
import * as Astronomy from "../lib/vendor/astronomy-engine/astronomy.min.cjs";
import { altitude, assertTargetVisible, precessJ2000, sunPosition, targetAltitude, targetFor, targetSunSeparation } from "../lib/observatory/domain.ts";
import { catalogVisibility, parseCatalogQuery, queryCatalog } from "../lib/observatory/catalog.ts";

test("catalog horizon filtering and capture admission precess J2000 before comparing with the current sky",()=>{
  const now=Date.parse("2026-11-28T08:00:00Z"),target=targetFor("ngc3277")!;
  // This real catalog entry was incorrectly admitted by the unrotated check.
  assert.ok(altitude(target,now)>30);
  assert.ok(Math.abs(targetAltitude(target,now)-29.72634562256503)<1e-8);
  const visibility=catalogVisibility(target,now);
  assert.equal(visibility.visible,false);
  assert.match(visibility.visibilityReason!,/Below/);
  assert.equal(queryCatalog(parseCatalogQuery(new URLSearchParams("q=NGC3277&visibility=now")),now).total,0);
  assert.throws(()=>assertTargetVisible(target,now,now+300000),{code:"target_below_horizon"});
});

test("Sun separation compares catalog and solar coordinates in the same equator of date",()=>{
  const now=Date.parse("2026-01-01T12:35:00Z"),target=targetFor("ngc6070")!;
  assert.ok(targetAltitude(target,now)>30);
  assert.ok(altitude(sunPosition(now),now)<-12);
  assert.ok(targetSunSeparation(target,now)>44.8&&targetSunSeparation(target,now)<44.9);
  assert.match(catalogVisibility(target,now).visibilityReason!,/Too close to the Sun/);
  assert.throws(()=>assertTargetVisible(target,now,now+300000),{code:"target_near_sun"});
});

test("catalog precession agrees with an independent celestial rotation without rotating the Sun twice",()=>{
  const now=Date.parse("2026-11-28T08:00:00Z"),date=new Date(now);
  for(const id of ["ngc3277","m31","m42","m81"]){
    const target=targetFor(id)!;
    const vector=Astronomy.VectorFromSphere(new Astronomy.Spherical(target.decDegrees,target.raHours*15,1),date);
    const ofDate=Astronomy.EquatorFromVector(Astronomy.RotateVector(Astronomy.Rotation_EQJ_EQD(date),vector));
    const independent=Astronomy.Horizon(date,new Astronomy.Observer(31.5475,-99.3817,0),ofDate.ra,ofDate.dec).altitude;
    // IAU 1976 mean precession matches the native gateway. Astronomy Engine
    // additionally includes nutation; this tolerance is below 0.01 degree.
    assert.ok(Math.abs(targetAltitude(target,now)-independent)<.01,id);
  }
  const j2000=Date.parse("2000-01-01T12:00:00Z"),coordinates={raHours:5,decDegrees:-10};
  const unchanged=precessJ2000(coordinates,j2000);
  assert.ok(Math.abs(unchanged.raHours-coordinates.raHours)<1e-12);
  assert.ok(Math.abs(unchanged.decDegrees-coordinates.decDegrees)<1e-12);
  const sunOfDate=Astronomy.Equator(Astronomy.Body.Sun,date,new Astronomy.Observer(31.5475,-99.3817,0),true,true);
  const independentSunAltitude=Astronomy.Horizon(date,new Astronomy.Observer(31.5475,-99.3817,0),sunOfDate.ra,sunOfDate.dec).altitude;
  assert.ok(Math.abs(altitude(sunPosition(now),now)-independentSunAltitude)<.05);
});
