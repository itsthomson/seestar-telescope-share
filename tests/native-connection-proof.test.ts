import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { SqliteDatabase } from "../db/sqlite.ts";
import { GatewayError, readGatewayStatus } from "../lib/observatory/gateway.ts";
import { getState } from "../lib/observatory/service.ts";

const config = { GATEWAY_URL:"http://bridge.railway.internal:8080", GATEWAY_TOKEN:"synthetic-native-proof-token-" + "x".repeat(32), LIVE_CONTROL_ENABLED:"true" };
const baseline = Date.parse("2026-11-29T04:00:00Z");
const runId = "c27bb12b-f0f5-4934-951c-8a3e51a5a942";
const iso = (value:number) => new Date(value).toISOString();
const payload = (now=baseline) => ({
  connected:true, observedAt:iso(now), nativeCheckedAt:iso(baseline), ready:true, liveControlEnabled:true, reason:"ready",
  bridge:{state:"running"}, roof:{state:"open",observedAt:iso(now)},
  run:{id:runId,state:"stacking",startedAt:iso(baseline-120_000),frames:7,exposureSeconds:10,previewAvailable:false,captureAvailable:false},
});
const read = (body:unknown) => readGatewayStatus(config,(async () => Response.json(body)) as typeof fetch);

test("native proof is strict normalized ISO and remains distinct from the current status sample",async t => {
  t.mock.method(Date,"now",() => baseline);
  const status = await read({...payload(),observedAt:"2026-11-28T22:00:00-06:00",nativeCheckedAt:"2026-11-29T03:59:58.123456+00:00"});
  assert.equal(status.observedAt,iso(baseline));
  assert.equal(status.nativeCheckedAt,"2026-11-29T03:59:58.123Z");
  assert.equal(status.connected,true); assert.equal(status.ready,true); assert.equal(status.liveControlEnabled,true);
  for (const offset of [-60_000,5_000]) {
    const boundary = await read({...payload(),nativeCheckedAt:iso(baseline+offset)});
    assert.equal(boundary.connected,true); assert.equal(boundary.ready,true); assert.equal(boundary.liveControlEnabled,true);
  }
});

test("stale, future, null and malformed native proof fail closed without losing status metadata",async t => {
  t.mock.method(Date,"now",() => baseline);
  const invalid = [null,"",1,true,{},"2026-11-29","1","2026-11-29 04:00:00Z","2026-02-29T04:00:00Z","2026-11-31T04:00:00Z","2026-11-29T24:00:00Z","2026-11-29T04:00:00+24:00"];
  for (const nativeCheckedAt of [...invalid,iso(baseline-60_001),iso(baseline+5_001)]) {
    const status = await read({...payload(),nativeCheckedAt});
    assert.equal(status.connected,false,String(nativeCheckedAt)); assert.equal(status.ready,false); assert.equal(status.liveControlEnabled,false);
    assert.equal(status.reason,"telemetry_stale");
    assert.equal(status.observedAt,iso(baseline)); assert.equal(status.run?.id,runId); assert.equal(status.run?.frames,7);
    assert.equal(status.recentRuns[0].id,runId); assert.equal(status.roof?.state,"open"); assert.equal(status.bridge?.state,"running");
    assert.equal(status.nativeCheckedAt,invalid.includes(nativeCheckedAt) ? null : nativeCheckedAt);
  }
});

test("legacy status may fall back only when the native-proof field is absent",async t => {
  t.mock.method(Date,"now",() => baseline);
  const {nativeCheckedAt:_,...legacy} = payload();
  const status = await read(legacy);
  assert.equal(Object.hasOwn(status,"nativeCheckedAt"),false); assert.equal(status.connected,true);
  const stale = await read({...legacy,observedAt:iso(baseline-60_001)});
  assert.equal(stale.connected,false); assert.equal(stale.ready,false); assert.equal(stale.liveControlEnabled,false);
  const nullProof = await read({...legacy,nativeCheckedAt:null});
  assert.equal(Object.hasOwn(nullProof,"nativeCheckedAt"),true); assert.equal(nullProof.nativeCheckedAt,null); assert.equal(nullProof.connected,false);
  const unconfigured = await read({...payload(),nativeCheckedAt:null,reason:"starfront_network_required",bridge:{state:"unconfigured"}});
  assert.equal(unconfigured.reason,"starfront_network_required"); assert.equal(unconfigured.connected,false); assert.equal(unconfigured.ready,false); assert.equal(unconfigured.liveControlEnabled,false);
  for (const observedAt of ["1","2026-11-29","2026-02-29T04:00:00Z"]) {
    await assert.rejects(read({...legacy,observedAt}),error => error instanceof GatewayError && error.kind === "protocol");
  }
});

function fixture(t:TestContext) {
  const db = new SqliteDatabase(":memory:"); t.after(() => db.close());
  const raw = db.raw;
  raw.prepare("INSERT INTO observatory(id,owner_id,owner_email,generation,roof_status,roof_updated_at,active_run_id) VALUES('primary','owner','owner@example.com',0,'open',?,?)").run(baseline,runId);
  raw.prepare("INSERT INTO runs(id,target_id,requested_by_id,requested_by,state,mode,started_at,ends_at,duration_minutes,generation) VALUES(?,'m45','owner','Owner','stacking','live',?,?,5,0)").run(runId,baseline-120_000,baseline+180_000);
  let now = baseline, body:Record<string,unknown> = payload();
  t.mock.method(Date,"now",() => now);
  t.mock.method(globalThis,"fetch",async (url:URL|string|Request,init?:RequestInit) => {
    assert.equal(String(url),"http://bridge.railway.internal:8080/status");
    assert.equal(init?.method,undefined,"proof checks must remain read-only");
    return Response.json(body);
  });
  return {
    set(at:number,overrides:Record<string,unknown>={}) { now=at; body={...payload(now),...overrides}; },
    legacy() { delete body.nativeCheckedAt; },
    state:() => getState({db,now,mode:"live",config,user:{id:"owner",name:"Owner",email:"owner@example.com",role:"owner"},row:raw.prepare("SELECT * FROM observatory WHERE id='primary'").get() as NonNullable<Parameters<typeof getState>[0]>["row"]}),
  };
}

test("fresh status samples cannot advance a frozen native check or extend connected readiness",async t => {
  const f = fixture(t);
  for (const elapsed of [0,59_000,60_001,90_000]) {
    f.set(baseline+elapsed);
    const state = await f.state();
    assert.equal(state.serverTime,iso(baseline+elapsed));
    assert.equal(state.connection.checkedAt,iso(baseline));
    assert.equal(state.connection.status,elapsed<=60_000 ? "connected" : "disconnected");
    assert.equal(state.liveControlEnabled,elapsed<=60_000);
    assert.equal(state.roof.status,"open"); assert.equal(state.run?.frames,7);
    if (elapsed>60_000) assert.match(state.connection.detail,/stale/);
  }
});

test("web connection preserves actual proof time, uses no-success sentinel, and retains legacy fallback",async t => {
  const f = fixture(t);
  for (const nativeCheckedAt of [iso(baseline-60_001),iso(baseline+5_001),null,"not-a-timestamp"]) {
    f.set(baseline,{nativeCheckedAt});
    const state = await f.state();
    assert.equal(state.connection.status,"disconnected"); assert.equal(state.liveControlEnabled,false);
    assert.equal(state.connection.checkedAt,typeof nativeCheckedAt === "string" && nativeCheckedAt !== "not-a-timestamp" ? nativeCheckedAt : iso(0));
    assert.equal(state.run?.frames,7);
  }
  f.set(baseline,{observedAt:"2026-11-28T22:00:00-06:00"}); f.legacy();
  const legacy = await f.state();
  assert.equal(legacy.connection.checkedAt,iso(baseline)); assert.equal(legacy.connection.status,"connected"); assert.equal(legacy.liveControlEnabled,true);
  f.set(baseline,{nativeCheckedAt:null,reason:"starfront_network_required",bridge:{state:"unconfigured"}});
  const unconfigured = await f.state();
  assert.equal(unconfigured.connection.checkedAt,iso(0)); assert.equal(unconfigured.connection.status,"unconfigured"); assert.equal(unconfigured.connection.reason,"starfront_network_required"); assert.equal(unconfigured.liveControlEnabled,false);
});

test("a current native proof cannot bypass the existing status-sample freshness guard",async t => {
  const f = fixture(t);
  for (const observedAt of [iso(baseline-60_001),iso(baseline+5_001)]) {
    f.set(baseline,{observedAt,nativeCheckedAt:iso(baseline)});
    const state = await f.state();
    assert.equal(state.connection.checkedAt,iso(baseline)); assert.equal(state.connection.status,"disconnected"); assert.equal(state.liveControlEnabled,false);
    assert.match(state.connection.detail,/stale/);
  }
});

test("missing native success preserves explicit warmup and genuine connection failure states",async t => {
  const f = fixture(t);
  for (const reason of ["telescope_connecting","telescope_disconnected","telescope_timeout","upstream_unavailable"]) {
    for (const nativeCheckedAt of [null,iso(baseline-60_001)]) {
      const body = {...payload(),connected:false,ready:false,nativeCheckedAt,reason,run:null};
      const status = await read(body);
      assert.equal(status.reason,reason); assert.equal(status.connected,false); assert.equal(status.ready,false); assert.equal(status.liveControlEnabled,false);
      f.set(baseline,body);
      const state = await f.state();
      assert.equal(state.liveControlEnabled,false);
      assert.equal(state.connection.status,"disconnected");
      assert.equal(state.connection.phase,reason === "telescope_connecting" ? "connecting" : undefined);
      assert.doesNotMatch(state.connection.detail,/stale/);
      if (reason === "telescope_connecting") assert.match(state.connection.detail,/Connecting/);
    }
  }
});
