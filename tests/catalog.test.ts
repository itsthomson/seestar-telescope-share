import test from "node:test";
import assert from "node:assert/strict";
import { assertTargetVisible, CATALOG, parseAction, targetFor } from "../lib/observatory/domain.ts";
import { catalogVisibility, observingNight, parseCatalogQuery, queryCatalog, stateCatalogTargets } from "../lib/observatory/catalog.ts";
const now=Date.parse("2026-11-28T08:00:00Z");
const query=(value:string)=>queryCatalog(parseCatalogQuery(new URLSearchParams(value)),now);

test("full site catalog retains faint targets, source aliases and the six qualified coordinates",()=>{
  assert.ok(CATALOG.length>9000);
  assert.ok(CATALOG.some(target=>(target.magnitude??0)>16),"no arbitrary brightness cutoff");
  assert.equal(new Set(CATALOG.map(target=>target.id)).size,CATALOG.length);
  assert.ok(CATALOG.every(target=>90-Math.abs(31.5475-target.decDegrees)>=30));
  assert.deepEqual([targetFor("m31")?.raHours,targetFor("m31")?.decDegrees],[.712,41.269]);
  assert.deepEqual([targetFor("ngc7000")?.raHours,targetFor("ngc7000")?.decDegrees],[20.988,44.33]);
  for(const [search,id] of [["Horsehead","b33"],["NGC 6888","ngc6888"],["Rosette","ngc2237"]])assert.ok(query("q="+encodeURIComponent(search)).targets.some(target=>target.id===id));
});
test("catalog pages are bounded, disjoint and clamp changed result counts",()=>{
  const first=query("pageSize=24"),second=query("page=2&pageSize=24");
  assert.equal(first.targets.length,24);assert.equal(first.total,CATALOG.length+7);
  assert.ok(!second.targets.some(target=>first.targets.some(other=>other.id===target.id)));
  assert.ok(Buffer.byteLength(JSON.stringify(first))<65536);
  const noMatch=query("q=not-a-real-sky-object&page=9999");assert.equal(noMatch.page,1);assert.equal(noMatch.total,0);
  assert.equal(query("q=Jupiter&page=9999").page,1);
  assert.equal(query("q=NGC%201").targets[0].id,"ngc1");
  assert.equal(query("q=IC%2010").targets[0].id,"ic10");
});
test("invalid or unbounded catalog queries cannot request an unlimited response",()=>{
  for(const params of ["pageSize=100000","page=0","q="+"x".repeat(121),"type=script","visibility=anything","page=1&page=2","url=https://example.test"]){assert.throws(()=>parseCatalogQuery(new URLSearchParams(params)),/valid catalog/);}
});
test("planets have fresh positions and remain browseable without enabling capture",()=>{
  const planets=query("type=planet");assert.equal(planets.total,7);
  for(const planet of planets.targets){assert.equal(planet.captureSupported,false);assert.ok(Number.isFinite(planet.raHours));assert.ok(Number.isFinite(planet.altitudeDegrees));assert.throws(()=>parseAction({action:"start",targetId:planet.id,durationMinutes:5,generation:1,idempotencyKey:"11111111-1111-4111-8111-111111111111"}),/Planetary capture/);}
  assert.ok(query("type=galaxy").targets.every(target=>target.type==="Galaxy"));
  assert.ok(query("type=nebula").targets.every(target=>target.type==="Nebula"));
});
test("above-horizon filtering does not confuse daylight geometry with readiness",()=>{
  const current=query("visibility=now");assert.ok(current.total>0);assert.ok(current.targets.every(target=>target.visible===true));
  const base=targetFor("m45")!;const day=Date.parse("2026-11-28T18:00:00Z");
  const target={...base,raHours:((280.46061837+360.98564736629*(day/86400000+2440587.5-2451545)-99.3817)%360+360)%360/15,decDegrees:31.5475};
  const computed=catalogVisibility(target,day);assert.equal(computed.visible,true);assert.match(computed.visibilityReason!,/night/);
});
test("tonight is a bounded current-or-upcoming nautical night with planned targets",()=>{
  const night=observingNight(now);assert.ok(night.start>=now);assert.ok(night.end>night.start);assert.ok(night.end-now<24*60*60_000);
  const tonight=query("visibility=tonight");assert.ok(tonight.total>0);assert.ok(tonight.targets.every(target=>target.observableTonight===true));
});
test("telemetry keeps only featured, active and selected context instead of the full catalog",()=>{
  const targets=stateCatalogTargets(["b33","b33","jupiter"],now);assert.equal(targets.length,8);assert.ok(targets.some(target=>target.id==="jupiter"&&target.captureSupported===false));
  assert.ok(targets.some(target=>target.id==="b33"));
});
test("full catalog and tonight results agree on planning windows for later and unavailable targets",()=>{
  const full=query("pageSize=48");
  const later=full.targets.find(target=>target.observableTonight&&!target.visible)!;
  const unavailable=full.targets.find(target=>!target.observableTonight)!;
  assert.ok(later,"later-rising targets are retained");assert.ok(unavailable,"full catalog retains targets unavailable tonight");
  assert.ok(later.observingWindows!.length>0);assert.deepEqual(unavailable.observingWindows,[]);
  assert.deepEqual(query(`q=${later.id}&visibility=tonight`).targets.find(target=>target.id===later.id)?.observingWindows,later.observingWindows);
  assert.equal(query(`q=${unavailable.id}&visibility=tonight`).targets.some(target=>target.id===unavailable.id),false);
});
test("reported deep-sky windows pass the authoritative sky guard and stay inside the current night",()=>{
  const night=observingNight(now),targets=query("visibility=tonight&pageSize=48").targets;
  for(const target of targets){
    assert.equal(target.observableTonight,true);
    for(const window of target.observingWindows!){
      const start=Date.parse(window.startsAt),end=Date.parse(window.endsAt);
      assert.ok(start>=night.start&&end<=night.end);assert.ok(end-start>=300_000);
      if(target.type!=="Planet")assert.doesNotThrow(()=>assertTargetVisible(target,start,end),target.catalog);
    }
  }
});
test("planning cache cannot retain a target after its final five-minute window has passed",()=>{
  const target=query("visibility=tonight&pageSize=48").targets.find(target=>target.observingWindows?.length===1)!;
  const end=Date.parse(target.observingWindows![0].endsAt),before=end-300_000,after=before+1;
  const fullAt=(at:number)=>queryCatalog(parseCatalogQuery(new URLSearchParams(`q=${target.id}`)),at).targets.find(entry=>entry.id===target.id)!;
  assert.equal(fullAt(before).observableTonight,true);
  assert.equal(fullAt(after).observableTonight,false);
  assert.deepEqual(fullAt(after).observingWindows,[]);
});
test("night planning rolls forward at dawn even inside the same cache bucket",()=>{
  const dawn=observingNight(now).end;
  const at=(instant:number)=>queryCatalog(parseCatalogQuery(new URLSearchParams("visibility=tonight&q=m45")),instant);
  assert.equal(at(dawn-1).total,0,"the ending night has less than five minutes left");
  const upcoming=at(dawn+1);
  assert.equal(upcoming.total,1);
  assert.ok(Date.parse(upcoming.targets[0].observingWindows![0].startsAt)>dawn);
  assert.equal(at(dawn-1).total,0,"cache results also remain correct for earlier request timestamps");
});
