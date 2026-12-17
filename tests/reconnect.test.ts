import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { SqliteDatabase } from "../db/sqlite.ts";
import { assertSameOrigin, fingerprint, ObservatoryError, parseAction } from "../lib/observatory/domain.ts";
import { act, getState } from "../lib/observatory/service.ts";
import { acquireControl, reconcileReleasedControl, recoverGuardedCommandsOnStartup, reserveCommand, reserveGuardedCommand, reserveReconnectCommand, reserveRun } from "../lib/observatory/store.ts";
import type { Mode, ObservatoryUser } from "../lib/observatory/types.ts";

type Context = NonNullable<Parameters<typeof act>[1]>;
const operator: ObservatoryUser = { id:"alice", email:"alice@example.com", name:"Alice", role:"operator" };
const owner: ObservatoryUser = { id:"owner", email:"owner@example.com", name:"Owner", role:"owner" };
const viewer: ObservatoryUser = { id:"viewer", email:"viewer@example.com", name:"Viewer", role:"viewer" };
const errorCode = (code:string) => (error:unknown) => error instanceof ObservatoryError && error.code === code;
const request = (generation=1, id=crypto.randomUUID()) => parseAction({action:"reconnect",generation,idempotencyKey:id});

async function fixture(t:TestContext) {
  const db = new SqliteDatabase(":memory:");
  t.after(()=>db.close());
  const raw=db.raw, now=Date.now();
  raw.prepare("INSERT INTO observatory(id,owner_id,owner_email,generation,roof_status,roof_updated_at) VALUES('primary','owner','owner@example.com',0,'open',?)").run(now);
  for(const user of [operator,viewer]) raw.prepare("INSERT INTO members(email,user_id,name,role,invited_at) VALUES(?,?,?,?,?)").run(user.email,user.id,user.name,user.role,now);
  assert.equal(await acquireControl(db,{userId:operator.id,email:operator.email,name:operator.name,now,expiresAt:now+1_800_000,generation:0,takeover:false,simulator:false}),true);
  const calls:{path:string;method:string;body:unknown}[]=[];
  const options={sessionStatus:202,sessionThrows:false,bridge:"starting",reason:"telescope_connecting",connected:false,stale:false};
  t.mock.method(globalThis,"fetch",async (url:URL|string|Request,init?:RequestInit)=>{
    const path=new URL(String(url)).pathname;
    calls.push({path,method:init?.method || "GET",body:init?.body ? JSON.parse(String(init.body)) : undefined});
    assert.equal(new URL(String(url)).origin,"http://bridge.railway.internal:8080");
    assert.equal((init?.headers as Record<string,string>).authorization,"Bearer private-test-gateway-token-at-least-thirty-two-characters");
    if(path==="/session") {
      assert.equal(init?.method,"POST"); assert.deepEqual(JSON.parse(String(init?.body)),{type:"connect"});
      if(options.sessionThrows) throw new Error("private native address credential response");
      return Response.json({ok:options.sessionStatus<300,bridge:{state:options.sessionStatus<300?"starting":"stopping"}},{status:options.sessionStatus});
    }
    assert.equal(path,"/status","reconnect must never send a native/start/stop command");
    const stamp=new Date(Date.now()-(options.stale?120_000:0)).toISOString();
    return Response.json({connected:options.connected,observedAt:stamp,ready:options.connected,liveControlEnabled:true,reason:options.reason,
      bridge:{state:options.bridge},roof:{state:"open",observedAt:stamp},run:null,recentRuns:[]});
  });
  const contextFor=(user=operator,mode:Mode="live"):Context=>({db,now:Date.now(),mode,user,config:{OBSERVATORY_MODE:mode,LIVE_CONTROL_ENABLED:"true",GATEWAY_URL:"http://bridge.railway.internal:8080",GATEWAY_TOKEN:"private-test-gateway-token-at-least-thirty-two-characters"},
    row:raw.prepare("SELECT * FROM observatory WHERE id='primary'").get() as Context["row"]});
  const claim=(id=crypto.randomUUID(),generation=1)=>({id,userId:operator.id,email:operator.email,generation,now:Date.now(),fingerprint:fingerprint(request(generation,id))});
  const run=(id=crypto.randomUUID())=>({id,targetId:"m45",userId:operator.id,email:operator.email,name:operator.name,generation:1,now:Date.now(),end:now+300_000,durationMinutes:5,mode:"live" as const});
  return {db,raw,now,calls,options,contextFor,claim,run};
}

test("reconnect input is exact, generation-bound JSON and uses the existing same-origin mutation guard",()=>{
  assert.equal(request().action,"reconnect");
  for(const generation of [undefined,0,-1,1.5,"1",Number.NaN,Number.MAX_SAFE_INTEGER+1]) assert.throws(()=>parseAction({action:"reconnect",generation,idempotencyKey:crypto.randomUUID()}),errorCode("invalid_generation"));
  for(const extra of [{expectedRunId:null},{targetId:"m45"},{durationMinutes:5},{type:"disconnect"},{method:"iscope_goto"},{takeover:true}]) assert.throws(()=>parseAction({...request(),...extra}),errorCode("invalid_request"));
  const saved=process.env.APP_ORIGIN; process.env.APP_ORIGIN="https://scope.example";
  try {
    const req=(origin:string)=>new Request("https://scope.example/api/observatory/action",{method:"POST",headers:{origin,"content-type":"application/json"}});
    assert.doesNotThrow(()=>assertSameOrigin(req("https://scope.example")));
    assert.throws(()=>assertSameOrigin(req("https://evil.example")),errorCode("origin_rejected"));
  } finally {
    if(saved===undefined)delete process.env.APP_ORIGIN;else process.env.APP_ORIGIN=saved;
  }
});

test("reconnect dispatches only fixed lifecycle connect, preserves control and durably deduplicates",async t=>{
  const f=await fixture(t), action=request();
  const before={...f.raw.prepare("SELECT holder_id,generation,lease_expires,active_run_id FROM observatory").get()!};
  const state=await act(action,f.contextFor());
  assert.equal(state.connection.phase,"connecting"); assert.equal(state.liveControlEnabled,false);
  assert.equal(f.raw.prepare("SELECT status FROM commands WHERE id=?").get(action.idempotencyKey)!.status,"done");
  await act(action,f.contextFor());
  assert.equal(f.calls.filter(c=>c.path==="/session").length,1);
  assert.deepEqual({...f.raw.prepare("SELECT holder_id,generation,lease_expires,active_run_id FROM observatory").get()!},before);
  assert.equal(f.raw.prepare("SELECT count(*) AS n FROM runs").get()!.n,0);
  assert.equal(f.raw.prepare("SELECT count(*) AS n FROM audit WHERE action='reconnect'").get()!.n,1);
});

test("viewers, other holders, expired leases, stale generations and simulator requests never connect",async t=>{
  const f=await fixture(t);
  await assert.rejects(act(request(),f.contextFor(viewer)),errorCode("forbidden"));
  await assert.rejects(act(request(),f.contextFor(owner)),errorCode("lease_required"));
  await assert.rejects(act(request(2),f.contextFor()),errorCode("stale_lease"));
  await assert.rejects(act(request(),f.contextFor(operator,"simulator")),errorCode("reconnect_unavailable"));
  f.raw.prepare("UPDATE observatory SET lease_expires=?").run(Date.now()-1);
  await assert.rejects(act(request(),f.contextFor()),errorCode("lease_required"));
  assert.equal(f.calls.length,0);
});

test("SQLite authorization rejects revoked membership even when an earlier request held an operator snapshot",async t=>{
  const f=await fixture(t), c=f.contextFor();
  f.raw.prepare("UPDATE members SET role='viewer' WHERE user_id='alice'").run();
  await assert.rejects(act(request(),c),errorCode("stale_lease"));
  assert.equal(f.calls.length,0);
});

test("any unfinished live record blocks reconnect even outside the latest sixty and without an active pointer",async t=>{
  const f=await fixture(t);
  for(let i=0;i<70;i++) f.raw.prepare("INSERT INTO runs(id,target_id,requested_by_id,requested_by,state,mode,started_at,ends_at,finished_at,duration_minutes,generation) VALUES(?,'m45','alice','Alice','completed','live',?,?,?,5,1)").run(crypto.randomUUID(),f.now-i,f.now,f.now);
  const old=crypto.randomUUID();
  f.raw.prepare("INSERT INTO runs(id,target_id,requested_by_id,requested_by,state,mode,started_at,ends_at,duration_minutes,generation) VALUES(?,'m45','alice','Alice','unknown','live',?,?,5,1)").run(old,f.now-100_000,f.now-90_000);
  await assert.rejects(act(request(),f.contextFor()),errorCode("reconnect_blocked"));
  assert.equal(f.calls.length,0);
  assert.equal(f.raw.prepare("SELECT state FROM runs WHERE id=?").get(old)!.state,"unknown");
});

test("pending and unknown guarded cleanup block reconnect while old unguarded unknown outcomes remain intact",async t=>{
  const f=await fixture(t);
  for(const status of ["pending","unknown"]) {
    const id=crypto.randomUUID(), payload={action:"release" as const,expectedRunId:null,generation:1,idempotencyKey:id};
    f.raw.prepare("INSERT INTO commands(id,user_id,fingerprint,action,status,created_at) VALUES(?,?,?,'release',?,?)").run(id,"alice",fingerprint(payload),status,f.now);
    await assert.rejects(act(request(),f.contextFor()),errorCode("reconnect_blocked"));
    f.raw.prepare("UPDATE commands SET status='done' WHERE id=?").run(id);
  }
  const old=crypto.randomUUID();
  f.raw.prepare("INSERT INTO commands(id,user_id,fingerprint,action,status,created_at) VALUES(?,'alice',?,'stop','unknown',?)").run(old,fingerprint({action:"stop",generation:1,idempotencyKey:old}),f.now-1000);
  await act(request(),f.contextFor());
  assert.equal(f.raw.prepare("SELECT status FROM commands WHERE id=?").get(old)!.status,"unknown");
  assert.equal(f.calls.filter(c=>c.path==="/session").length,1);
});

test("reconnect and a racing start have one admission winner in both orders",async t=>{
  for(const reconnectFirst of [true,false]) {
    const f=await fixture(t), claim=f.claim();
    const [first,second]=reconnectFirst
      ? await Promise.all([reserveReconnectCommand(f.db,claim),reserveRun(f.db,f.run())])
      : await Promise.all([reserveRun(f.db,f.run()),reserveReconnectCommand(f.db,claim)]);
    if(reconnectFirst) { assert.deepEqual(first,{kind:"new"}); assert.equal(second,false); }
    else { assert.equal(first,true); assert.deepEqual(second,{kind:"reconnect_rejected",authorized:true}); }
    assert.equal(f.calls.length,0);
  }
});

test("pending reconnect fences guarded and ordinary handback; prior cleanup fences reconnect",async t=>{
  for(const reconnectFirst of [true,false]) {
    const f=await fixture(t), claim=f.claim(), id=crypto.randomUUID();
    const cleanup={id,userId:"alice",email:operator.email,action:"release" as const,now:f.now,generation:1,recovery:false,expectedRunId:null,fingerprint:fingerprint({action:"release",generation:1,expectedRunId:null,idempotencyKey:id})};
    if(reconnectFirst) {
      assert.deepEqual(await reserveReconnectCommand(f.db,claim),{kind:"new"});
      assert.deepEqual(await reserveGuardedCommand(f.db,cleanup),{kind:"guard_rejected",authorized:true});
      assert.deepEqual(await reserveCommand(f.db,{...cleanup,id:crypto.randomUUID()}),{kind:"lifecycle_busy"});
      assert.equal(await acquireControl(f.db,{userId:"owner",email:owner.email,name:owner.name,now:f.now,expiresAt:f.now+1_800_000,generation:1,takeover:true,simulator:false}),false);
    } else {
      assert.deepEqual(await reserveGuardedCommand(f.db,cleanup),{kind:"new"});
      assert.deepEqual(await reserveReconnectCommand(f.db,claim),{kind:"reconnect_rejected",authorized:true});
    }
  }
});

test("concurrent reconnect claims admit one lifecycle effect and bind the idempotency payload",async t=>{
  const f=await fixture(t), a=f.claim(), b=f.claim();
  const result=await Promise.all([reserveReconnectCommand(f.db,a),reserveReconnectCommand(f.db,b)]);
  assert.equal(result.filter(r=>r.kind==="new").length,1);
  assert.deepEqual(await reserveReconnectCommand(f.db,a),{kind:"existing",status:"pending",code:null,message:null});
  assert.deepEqual(await reserveReconnectCommand(f.db,{...a,generation:2,fingerprint:fingerprint(request(2,a.id))}),{kind:"conflict"});
  assert.deepEqual(await reserveReconnectCommand(f.db,{...a,userId:"viewer"}),{kind:"conflict"});
});

test("a cached stopped proof cannot reconcile an old release while reconnect owns lifecycle admission",async t=>{
  const f=await fixture(t), claim=f.claim(), releaseId=crypto.randomUUID();
  f.raw.prepare("INSERT INTO commands(id,user_id,fingerprint,action,status,created_at) VALUES(?,'alice',?,'release','unknown',?)").run(releaseId,fingerprint({action:"release",generation:1,idempotencyKey:releaseId}),f.now-1000);
  assert.deepEqual(await reserveReconnectCommand(f.db,claim),{kind:"new"});
  const proof={bridgeState:"stopped",observedAt:Date.now(),now:Date.now()};
  assert.equal(await reconcileReleasedControl(f.db,proof),false);
  assert.equal(f.raw.prepare("SELECT holder_id FROM observatory").get()!.holder_id,"alice");
  assert.equal(f.raw.prepare("SELECT status FROM commands WHERE id=?").get(releaseId)!.status,"unknown");
  f.raw.prepare("UPDATE commands SET status='done' WHERE id=?").run(claim.id);
  assert.equal(await reconcileReleasedControl(f.db,proof),true);
  assert.equal(f.raw.prepare("SELECT holder_id FROM observatory").get()!.holder_id,null);
});

test("timeout is durable unknown, never repeats the same request, and exposes no upstream content",async t=>{
  const f=await fixture(t), action=request(); f.options.sessionThrows=true;
  await assert.rejects(act(action,f.contextFor()),error=>errorCode("reconnect_unknown")(error) && !String(error).includes("credential"));
  assert.equal(f.raw.prepare("SELECT status FROM commands WHERE id=?").get(action.idempotencyKey)!.status,"unknown");
  f.options.sessionThrows=false;
  await assert.rejects(act(action,f.contextFor()),errorCode("reconnect_unknown"));
  assert.equal(f.calls.filter(c=>c.path==="/session").length,1);
  await act(request(),f.contextFor());
  assert.equal(f.calls.filter(c=>c.path==="/session").length,2,"only a new explicit request may retry lifecycle recovery");
});

test("busy handback is a durable rejected reconnect and cannot be replayed",async t=>{
  const f=await fixture(t), action=request(); f.options.sessionStatus=409;
  await assert.rejects(act(action,f.contextFor()),errorCode("reconnect_busy"));
  assert.equal(f.raw.prepare("SELECT status FROM commands WHERE id=?").get(action.idempotencyKey)!.status,"failed");
  f.options.sessionStatus=202;
  await assert.rejects(act(action,f.contextFor()),errorCode("reconnect_busy"));
  assert.equal(f.calls.filter(c=>c.path==="/session").length,1);
});

test("restart marks orphaned reconnect unknown without replay or a permanent pending fence",async t=>{
  const f=await fixture(t), claim=f.claim();
  assert.deepEqual(await reserveReconnectCommand(f.db,claim),{kind:"new"});
  await recoverGuardedCommandsOnStartup(f.db);
  assert.equal(f.raw.prepare("SELECT status FROM commands WHERE id=?").get(claim.id)!.status,"unknown");
  await assert.rejects(act(request(1,claim.id),f.contextFor()),errorCode("reconnect_unknown"));
  assert.equal(f.calls.length,0);
  assert.deepEqual(await reserveReconnectCommand(f.db,f.claim()),{kind:"new"});
});

test("fresh lifecycle phases explain warmup and handback without enabling observing or masking later drops",async t=>{
  const f=await fixture(t);
  for(const [bridge,phase] of [["starting","connecting"],["stopping","releasing"],["stopped","released"],["failed","failed"],["running","connecting"]]) {
    f.options.bridge=bridge; f.options.reason="telescope_connecting";
    const state=await getState(f.contextFor());
    assert.equal(state.connection.phase,phase); assert.equal(state.connection.status,"disconnected"); assert.equal(state.liveControlEnabled,false);
  }
  f.options.bridge="running"; f.options.reason="telescope_disconnected";
  assert.equal((await getState(f.contextFor())).connection.phase,undefined,"a genuine disconnected running attempt is not presented as warmup");
  f.options.reason="telescope_connecting"; f.options.stale=true;
  assert.equal((await getState(f.contextFor())).connection.phase,undefined,"stale telemetry cannot assert a lifecycle phase");
  f.options.stale=false; f.options.reason="ready"; f.options.connected=true;
  const connected=await getState(f.contextFor());
  assert.equal(connected.connection.status,"connected"); assert.equal(connected.liveControlEnabled,true); assert.equal(connected.connection.phase,undefined);
});
