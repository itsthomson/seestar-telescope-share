import test from "node:test";
import assert from "node:assert/strict";
import { normalizeRoof, normalizeRoofReason, roofDiagnostic, STARFRONT_ROOF_ANNOUNCEMENTS } from "../lib/observatory/roof.ts";

const now=Date.parse("2026-11-26T06:00:00Z"),checkedAt=new Date(now).toISOString();

test("legacy missing-assignment status becomes neutral unavailable without any building prompt",()=>{
  const legacy=normalizeRoof({state:"unknown",observedAt:null,checkedAt:null,reason:"missing_roof_assignment"},now);
  assert.equal(legacy.status,"unknown"); assert.equal(legacy.checkedAt,null); assert.equal(legacy.reason,"roof_feed_unavailable");
  assert.equal("monitorId" in legacy,false); assert.equal(legacy.source,"Starfront roofs");
  const diagnostic=roofDiagnostic(legacy,now);
  assert.equal(diagnostic.safe,false); assert.equal(diagnostic.title,"Roof status unavailable");
  assert.doesNotMatch(JSON.stringify(diagnostic),/building|assignment|ticket|pier/i);
  assert.equal(normalizeRoofReason("missing_roof_assignment"),"roof_feed_unavailable");
});

test("global closed/unsafe and open states use one simple observatory-wide status with actual check time",()=>{
  const closed=normalizeRoof({state:"closed",observedAt:checkedAt,checkedAt,reason:"roof_unsafe"},now);
  assert.equal(closed.status,"closed"); assert.equal(closed.checkedAt,checkedAt); assert.equal("sensorUpdatedAt" in closed,false);
  const closedDiagnostic=roofDiagnostic(closed,now);
  assert.equal(closedDiagnostic.safe,false); assert.equal(closedDiagnostic.title,"Roofs closed / unsafe");
  assert.doesNotMatch(closedDiagnostic.message,/all roofs closed/i);
  const open=normalizeRoof({state:"open",observedAt:checkedAt,checkedAt,reason:"safe"},now);
  assert.equal(roofDiagnostic(open,now).safe,true); assert.equal(roofDiagnostic(open,now).title,"Roofs open");
});

test("an open roof ages out on the browser clock even when the server age snapshot stays zero",()=>{
  const roof=normalizeRoof({state:"open",observedAt:checkedAt,checkedAt,reason:"safe"},now);
  assert.equal(roof.ageSeconds,0); assert.equal(roofDiagnostic(roof,now).safe,true);
  const stale=roofDiagnostic(roof,now+60001);
  assert.equal(roof.ageSeconds,0); assert.equal(stale.safe,false); assert.equal(stale.reason,"roof_feed_stale"); assert.equal(stale.title,"Roof status unavailable");
  const future=normalizeRoof({state:"open",observedAt:new Date(now+5001).toISOString(),checkedAt,reason:"safe"},now);
  assert.equal(future.status,"unknown"); assert.equal(future.reason,"roof_feed_stale"); assert.equal(roofDiagnostic(future,now).safe,false);
});

test("failed or stale reads cannot reuse an open observation and real sensor timestamps stay distinct",()=>{
  for (const reason of ["roof_feed_unavailable","roof_feed_stale"] as const) {
    const roof=normalizeRoof({state:"open",observedAt:checkedAt,checkedAt,reason},now);
    assert.equal(roof.status,"unknown"); assert.equal(roof.reason,reason); assert.equal(roofDiagnostic(roof,now).safe,false);
  }
  const sensorUpdatedAt=new Date(now-900000).toISOString();
  const roof=normalizeRoof({state:"open",observedAt:checkedAt,checkedAt,reason:"safe",sensorUpdatedAt},now);
  assert.equal(roof.checkedAt,checkedAt); assert.equal(roof.sensorUpdatedAt,sensorUpdatedAt); assert.notEqual(roof.sensorUpdatedAt,roof.updatedAt);
  assert.equal(STARFRONT_ROOF_ANNOUNCEMENTS,"https://discord.com/channels/1249909998952382515/1258622700214030410");
});
