import test from "node:test";
import assert from "node:assert/strict";
import { SqliteDatabase } from "../db/sqlite.ts";
import { assertLease, assertOwner, assertRoof, assertSameOrigin, assertTargetVisible, CATALOG, fingerprint, isAboveObservingHorizon, ObservatoryError, ownerStopRecovery, parseAction, simulatedProgress, sunPosition, targetAltitude } from "../lib/observatory/domain.ts";
import { acquireControl, changeMembership, enqueueObserver, pruneQueue, reconcileReleasedControl, recoverStoppedControl, reserveCommand, reserveRun, setSimulatorRoof, stopOrRelease } from "../lib/observatory/store.ts";
import type { ObservatoryUser } from "../lib/observatory/types.ts";

// Exercise the actual production adapter, migration runner, and SQL helpers.
function storage() {
  const db = new SqliteDatabase(":memory:");
  const raw = db.raw;
  raw.prepare("INSERT INTO observatory(id,owner_id,owner_email,generation,roof_status,roof_updated_at) VALUES ('primary','owner','owner@example.com',0,'open',0)").run();
  for (const name of ["alice","bob"]) raw.prepare("INSERT INTO members(email,user_id,name,role,invited_at) VALUES (?,?,?,'operator',0)").run(`${name}@example.com`,name,name);
  return { db,raw };
}
const owner: ObservatoryUser = {id:"owner",name:"Owner",email:"owner@example.com",role:"owner"};
const operator: ObservatoryUser = {...owner,id:"operator",role:"operator"};
const viewer: ObservatoryUser = {...owner,id:"viewer",role:"viewer"};
const now = 1_800_000_000_000;
const id = "7b956ea1-8f39-4f9a-8d31-2852ca47f41d";
const errorCode = (code: string) => (e: unknown) => e instanceof ObservatoryError && e.code === code;
const acquire = (userId: string,generation=0,takeover=false) => ({userId,email:`${userId}@example.com`,name:userId,now,expiresAt:now+1_800_000,generation,takeover,simulator:true});
const run = (userId="alice",generation=1,id="run-1") => ({id,targetId:"m31",userId,email:`${userId}@example.com`,name:userId,now:now+1000,end:now+301000,durationMinutes:5,generation,mode:"simulator" as const});

test("server permissions reject viewers, expired leases and old generations",()=>{
  const lease = {holderId:operator.id,holderName:"Operator",expiresAt:new Date(now+1000).toISOString(),generation:4};
  assert.throws(()=>assertLease(viewer,lease,4,now),errorCode("forbidden"));
  assert.throws(()=>assertOwner(operator),errorCode("forbidden"));
  assert.throws(()=>assertLease(operator,lease,3,now),errorCode("stale_lease"));
  assert.throws(()=>assertLease(operator,lease,4,now+1000),errorCode("lease_required"));
  assert.doesNotThrow(()=>assertLease(operator,lease,4,now));
});
test("closed, stale, missing and future roof telemetry fails closed",()=>{
  const roof = {status:"open" as const,updatedAt:new Date(now).toISOString(),source:"test",ageSeconds:0};
  assert.doesNotThrow(()=>assertRoof(roof,now));
  for (const r of [{...roof,status:"closed" as const},{...roof,updatedAt:new Date(now-60001).toISOString()},{...roof,updatedAt:"invalid"},{...roof,updatedAt:new Date(now+10000).toISOString()}]) assert.throws(()=>assertRoof(r,now),errorCode("roof_unsafe"));
});
test("obsolete building-assignment actions are not accepted by the web API",()=>{
  assert.throws(()=>parseAction({action:"set-roof",roofId:1,idempotencyKey:id}),errorCode("unknown_action"));
});
test("mutations require same-origin JSON and reject unsupported targets and actions",()=>{
  const request = (origin:string,type="application/json") => new Request("https://scope.example/api/observatory/action",{method:"POST",headers:{origin,"content-type":type}});
  assert.doesNotThrow(()=>assertSameOrigin(request("https://scope.example")));
  assert.throws(()=>assertSameOrigin(request("https://attacker.example")),errorCode("origin_rejected"));
  assert.throws(()=>assertSameOrigin(request("https://scope.example","text/plain")),errorCode("content_type"));
  assert.throws(()=>parseAction({action:"start",targetId:"sun",durationMinutes:5,generation:1,idempotencyKey:id}),errorCode("invalid_capture"));
  assert.throws(()=>parseAction({action:"firmware",idempotencyKey:id}),errorCode("unknown_action"));
  assert.throws(()=>parseAction({action:"start",targetId:"m31",durationMinutes:5,generation:0,idempotencyKey:id}),errorCode("invalid_generation"));
});
test("exactly one competing control acquisition wins",async()=>{
  const {db,raw}=storage();
  const result=await Promise.all([acquireControl(db,acquire("alice")),acquireControl(db,acquire("bob"))]);
  assert.equal(result.filter(Boolean).length,1);
  const state=raw.prepare("SELECT holder_id,generation FROM observatory").get()!;
  assert.equal(state.holder_id,"alice"); assert.equal(state.generation,1);
});
test("old browser cannot start, stop or release after owner takeover",async()=>{
  const {db,raw}=storage();
  assert.equal(await acquireControl(db,acquire("alice")),true);
  assert.equal(await reserveRun(db,run()),true);
  assert.equal(await acquireControl(db,acquire("owner",1,true)),true);
  assert.equal(raw.prepare("SELECT state FROM runs WHERE id='run-1'").get()!.state,"stopped");
  assert.equal(await reserveRun(db,run("owner",2,"new-run")),true);
  assert.equal(await reserveRun(db,run("alice",1,"old-browser-run")),false);
  assert.equal(await stopOrRelease(db,{userId:"alice",email:"alice@example.com",generation:1,now:now+2000,release:true}),false);
  assert.equal(raw.prepare("SELECT state FROM runs WHERE id='new-run'").get()!.state,"slewing");
  assert.equal(raw.prepare("SELECT holder_id FROM observatory").get()!.holder_id,"owner");
});
test("concurrent starts reserve only one run and an expired lease cannot start",async()=>{
  const {db,raw}=storage(); await acquireControl(db,acquire("alice"));
  const result=await Promise.all([reserveRun(db,run("alice",1,"first")),reserveRun(db,run("alice",1,"second"))]);
  assert.deepEqual(result,[true,false]);
  assert.equal(raw.prepare("SELECT count(*) AS n FROM runs").get()!.n,1);
  await stopOrRelease(db,{userId:"alice",email:"alice@example.com",generation:1,now:now+2000,release:false});
  assert.equal(await reserveRun(db,{...run(),end:now+1_800_001,id:"expired"}),false);
});
test("25-minute starts require the automatic worker, enough lease time and an empty queue",async t=>{
  const {db,raw}=storage();
  t.after(()=>db.close());
  assert.equal(await acquireControl(db,acquire("alice")),true);
  const start={...run(),name:"Nightly autopilot",durationMinutes:25,end:now+1000+25*60_000};
  assert.doesNotThrow(()=>parseAction({action:"start",idempotencyKey:id,targetId:start.targetId,generation:1,durationMinutes:25}));

  // A human with the worker's display name and a valid lease cannot use its duration.
  raw.prepare("UPDATE _seestar_nightly SET operator_id='bob',enabled=1").run();
  assert.equal(await reserveRun(db,start),false);

  // Even a matching private selection cannot opt an imported plan into longer runs.
  const record={planSelection:{targetId:start.targetId,startsAt:start.now,endsAt:start.end}};
  raw.prepare("UPDATE _seestar_nightly SET operator_id='alice',record=?").run(JSON.stringify(record));
  raw.prepare("UPDATE _seestar_autoplan SET active='{}'").run();
  assert.equal(await reserveRun(db,start),false);
  raw.prepare("UPDATE _seestar_autoplan SET active=NULL").run();

  await enqueueObserver(db,{userId:"bob",email:"bob@example.com",name:"Bob",now});
  assert.equal(await reserveRun(db,start),false);
  raw.prepare("DELETE FROM queue WHERE user_id='bob'").run();
  raw.prepare("UPDATE observatory SET lease_expires=?").run(start.end+60_000-1);
  assert.equal(await reserveRun(db,start),false);
  raw.prepare("UPDATE observatory SET lease_expires=?").run(start.end+60_000);
  assert.equal(await reserveRun(db,start),true);
  assert.equal(raw.prepare("SELECT duration_minutes FROM runs WHERE id=?").get(start.id)?.duration_minutes,25);
});
test("closing the simulated roof stops active work and rejects a racing start",async()=>{
  const {db,raw}=storage(); await acquireControl(db,acquire("alice")); await reserveRun(db,run());
  await setSimulatorRoof(db,"closed",now+2000);
  assert.equal(raw.prepare("SELECT state FROM runs").get()!.state,"stopped");
  assert.equal(raw.prepare("SELECT active_run_id FROM observatory").get()!.active_run_id,null);
  assert.equal(await reserveRun(db,run("alice",1,"after-close")),false);
});
test("role revocation fences a command even if the request had already checked permissions",async()=>{
  const {db,raw}=storage(); await acquireControl(db,acquire("alice"));
  raw.prepare("DELETE FROM members WHERE email='alice@example.com'").run();
  assert.equal(await reserveRun(db,run()),false);
  assert.equal(await acquireControl(db,acquire("alice",1,true)),false);
  assert.equal(raw.prepare("SELECT count(*) AS n FROM runs").get()!.n,0);
});
test("a revoked in-flight queue request cannot recreate a stale queue head",async()=>{
  const {db,raw}=storage();
  const alice={userId:"alice",email:"alice@example.com",name:"Alice",now};
  assert.equal(await enqueueObserver(db,alice),true);
  assert.equal(await changeMembership(db,{email:alice.email,role:null,now:now+1000}),true);
  assert.equal(await enqueueObserver(db,alice),false);
  raw.prepare("INSERT INTO queue(user_id,name,joined_at) VALUES ('orphan','Old visitor',0)").run();
  assert.equal(await enqueueObserver(db,{userId:"bob",email:"bob@example.com",name:"Bob",now:now+2000}),true);
  await pruneQueue(db);
  assert.equal(raw.prepare("SELECT count(*) AS n FROM queue").get()!.n,1);
  assert.equal(raw.prepare("SELECT user_id FROM queue").get()!.user_id,"bob");
  assert.equal(await acquireControl(db,acquire("owner")),false);
  assert.equal(await acquireControl(db,acquire("bob")),true);
});
test("demoting an operator stops only their simulated run and invalidates their lease and queue",async()=>{
  const {db,raw}=storage(); await acquireControl(db,acquire("alice")); await reserveRun(db,run());
  raw.prepare("INSERT INTO queue(user_id,name,joined_at) VALUES ('alice','Alice',1),('bob','Bob',2)").run();
  assert.equal(await changeMembership(db,{email:"bob@example.com",role:null,now:now+2000}),true);
  assert.equal(raw.prepare("SELECT state FROM runs").get()!.state,"slewing");
  assert.equal(await changeMembership(db,{email:"alice@example.com",role:"viewer",now:now+3000}),true);
  assert.equal(raw.prepare("SELECT state FROM runs").get()!.state,"stopped");
  const state=raw.prepare("SELECT holder_id,active_run_id,generation FROM observatory").get()!;
  assert.equal(state.holder_id,null); assert.equal(state.active_run_id,null); assert.equal(state.generation,2);
  assert.equal(raw.prepare("SELECT count(*) as n FROM queue").get()!.n,0);
  assert.equal(raw.prepare("SELECT role FROM members WHERE email='alice@example.com'").get()!.role,"viewer");
  assert.equal(await reserveRun(db,run("alice",1,"revoked")),false);
});
test("revocation cannot hand off an operator's unconfirmed live job",async()=>{
  const {db,raw}=storage(); await acquireControl(db,acquire("alice")); await reserveRun(db,{...run(),mode:"live"});
  assert.equal(await changeMembership(db,{email:"alice@example.com",role:null,now:now+2000}),false);
  assert.equal(raw.prepare("SELECT role FROM members WHERE email='alice@example.com'").get()!.role,"operator");
  assert.equal(raw.prepare("SELECT active_run_id FROM observatory").get()!.active_run_id,"run-1");
});
test("an unconfirmed real run survives owner takeover, simulated roof changes and local release helpers",async()=>{
  const {db,raw}=storage(); await acquireControl(db,acquire("alice")); await reserveRun(db,{...run(),mode:"live"});
  assert.equal(await acquireControl(db,{...acquire("owner",1,true),simulator:false}),false);
  assert.equal(await acquireControl(db,acquire("owner",1,true)),false);
  await setSimulatorRoof(db,"closed",now+2000);
  assert.equal(await stopOrRelease(db,{userId:"alice",email:"alice@example.com",generation:1,now:now+3000,release:true}),false);
  assert.equal(raw.prepare("SELECT state FROM runs").get()!.state,"unknown");
  assert.equal(raw.prepare("SELECT active_run_id FROM observatory").get()!.active_run_id,"run-1");
  assert.equal(raw.prepare("SELECT generation FROM observatory").get()!.generation,1);
});
test("owner stop recovery requires expiry, the current generation and confirmed physical completion",async()=>{
  const {db,raw}=storage(); await acquireControl(db,acquire("alice")); await reserveRun(db,{...run(),mode:"live"});
  const lease={holderId:"alice",holderName:"Alice",expiresAt:new Date(now+1800000).toISOString(),generation:1};
  assert.equal(ownerStopRecovery(owner,"live",null,1,1),true);
  assert.equal(ownerStopRecovery(owner,"live",lease,1,1),false);
  assert.equal(ownerStopRecovery(operator,"live",null,1,1),false);
  assert.equal(ownerStopRecovery(owner,"live",null,1,2),false);
  const recovery={ownerId:"owner",generation:1,now:now+1800001,release:true};
  assert.equal(await recoverStoppedControl(db,recovery),false);
  raw.prepare("UPDATE runs SET state='stopped',finished_at=? WHERE id='run-1'").run(now+1800000);
  assert.equal(await recoverStoppedControl(db,{...recovery,ownerId:"alice"}),false);
  assert.equal(await recoverStoppedControl(db,{...recovery,now:now+1000}),false);
  assert.equal(await recoverStoppedControl(db,{...recovery,generation:2}),false);
  assert.equal(await recoverStoppedControl(db,recovery),true);
  assert.equal(raw.prepare("SELECT holder_id FROM observatory").get()!.holder_id,null);
  assert.equal(raw.prepare("SELECT generation FROM observatory").get()!.generation,2);
});
test("accepted asynchronous release completes from a fresh stopped bridge without a second click",async()=>{
  const {db,raw}=storage(); await acquireControl(db,acquire("alice"));
  const created=now+1000;
  await reserveCommand(db,{id,userId:"alice",action:"release",fingerprint:fingerprint({action:"release",generation:1,idempotencyKey:id}),now:created});
  raw.prepare("UPDATE commands SET status='unknown',error_code='release_pending',error_message='waiting' WHERE id=?").run(id);
  assert.equal(await reconcileReleasedControl(db,{bridgeState:"stopping",observedAt:created+1000,now:created+1000}),false);
  assert.equal(await reconcileReleasedControl(db,{bridgeState:"stopped",observedAt:created-1,now:created+1000}),false);
  assert.equal(await reconcileReleasedControl(db,{bridgeState:"stopped",observedAt:created+6001,now:created+1000}),false);
  assert.equal(await reconcileReleasedControl(db,{bridgeState:"stopped",observedAt:created+1000,now:created+61001}),false);
  assert.equal(raw.prepare("SELECT holder_id FROM observatory").get()!.holder_id,"alice");
  const result=await Promise.all([reconcileReleasedControl(db,{bridgeState:"stopped",observedAt:created+1000,now:created+1001}),reconcileReleasedControl(db,{bridgeState:"stopped",observedAt:created+1000,now:created+1001})]);
  assert.equal(result.filter(Boolean).length,1);
  const control=raw.prepare("SELECT holder_id,lease_expires,generation FROM observatory").get()!;
  assert.equal(control.holder_id,null); assert.equal(control.lease_expires,null); assert.equal(control.generation,2);
  const command=raw.prepare("SELECT status,error_code,error_message FROM commands WHERE id=?").get(id)!;
  assert.equal(command.status,"done"); assert.equal(command.error_code,null); assert.equal(command.error_message,null);
  assert.equal(raw.prepare("SELECT count(*) AS n FROM audit WHERE action='release'").get()!.n,1);
  assert.equal(await reconcileReleasedControl(db,{bridgeState:"stopped",observedAt:created+2000,now:created+2000}),false);
});
test("pending release reconciliation preserves a different controller, a new generation and an unresolved real run",async()=>{
  for (const scenario of ["other-holder","new-generation","active-real","malformed-fingerprint","not-release"] as const) {
    const {db,raw}=storage(); await acquireControl(db,acquire("alice"));
    await reserveCommand(db,{id,userId:"alice",action:scenario === "not-release" ? "stop" : "release",fingerprint:scenario === "malformed-fingerprint" ? '[ ["action","release"], ["generation","1"] ]' : fingerprint({action:"release",generation:1,idempotencyKey:id}),now:now+1000});
    raw.prepare("UPDATE commands SET status='unknown',error_code='release_pending' WHERE id=?").run(id);
    if (scenario === "other-holder") raw.prepare("UPDATE observatory SET holder_id='bob',holder_name='Bob'").run();
    if (scenario === "new-generation") raw.prepare("UPDATE observatory SET generation=2").run();
    if (scenario === "active-real") assert.equal(await reserveRun(db,{...run(),mode:"live"}),true);
    const before=raw.prepare("SELECT holder_id,generation,active_run_id FROM observatory").get()!;
    assert.equal(await reconcileReleasedControl(db,{bridgeState:"stopped",observedAt:now+2000,now:now+2000}),false,scenario);
    assert.deepEqual(raw.prepare("SELECT holder_id,generation,active_run_id FROM observatory").get(),before,scenario);
    assert.equal(raw.prepare("SELECT status FROM commands WHERE id=?").get(id)!.status,"unknown",scenario);
    assert.equal(raw.prepare("SELECT count(*) AS n FROM audit").get()!.n,0,scenario);
    db.close();
  }
});
test("live sky guard checks Starfront night, Sun separation and target visibility throughout a capture",()=>{
  const j2000 = sunPosition(Date.parse("2000-01-01T12:00:00Z"));
  assert.ok(Math.abs(j2000.raHours-18.752)<.02); assert.ok(Math.abs(j2000.decDegrees+23.033)<.1);
  const day=Date.parse("2026-11-25T18:00:00Z"),night=Date.parse("2026-11-26T06:00:00Z");
  assert.throws(()=>assertTargetVisible(CATALOG[0],day,day+300000),errorCode("outside_observing_window"));
  const target=CATALOG.find(candidate=>targetAltitude(candidate,night)>30)!;
  assert.ok(target); assert.doesNotThrow(()=>assertTargetVisible(target,night,night+300000));
  assert.throws(()=>assertTargetVisible({...target,...sunPosition(night)},night,night+300000),errorCode("target_near_sun"));
});
test("catalog visibility and live preflight share the actual 30 degree Starfront horizon",()=>{
  const target=CATALOG.find(candidate=>candidate.id === "m45")!;
  let below=Date.parse("2026-11-26T01:00:00Z"),above=Date.parse("2026-11-26T02:00:00Z");
  while(above-below>1) {const at=Math.floor((below+above)/2);if(targetAltitude(target,at)<30)below=at;else above=at;}
  const before=above-60000,after=above+60000;
  assert.ok(targetAltitude(target,before)>29 && targetAltitude(target,before)<30);
  assert.ok(targetAltitude(target,after)>30 && targetAltitude(target,after)<31);
  assert.equal(isAboveObservingHorizon(target,before),false);
  assert.equal(isAboveObservingHorizon(target,after),true);
  assert.throws(()=>assertTargetVisible(target,before,before+300000),errorCode("target_below_horizon"));
  assert.doesNotThrow(()=>assertTargetVisible(target,after,after+300000));
});
test("a visible twilight target 44 degrees from the Sun is rejected while 46 degrees is allowed",()=>{
  const at=Date.parse("2026-11-26T00:35:00Z"),r=Math.PI/180,sun=sunPosition(at);
  const s=[Math.cos(sun.decDegrees*r)*Math.cos(sun.raHours*15*r),Math.cos(sun.decDegrees*r)*Math.sin(sun.raHours*15*r),Math.sin(sun.decDegrees*r)];
  const jd=at/86400000+2440587.5,lst=(280.46061837+360.98564736629*(jd-2451545)-99.3817)*r,lat=31.5475*r;
  const z=[Math.cos(lat)*Math.cos(lst),Math.cos(lat)*Math.sin(lst),Math.sin(lat)];
  const dot=s.reduce((sum,value,i)=>sum+value*z[i],0),tangent=z.map((value,i)=>value-dot*s[i]),length=Math.hypot(...tangent);
  const targetAt=(separation:number)=>{const vector=s.map((value,i)=>value*Math.cos(separation*r)+tangent[i]/length*Math.sin(separation*r));return {...CATALOG[0],raHours:((Math.atan2(vector[1],vector[0])/r+360)%360)/15,decDegrees:Math.asin(vector[2])/r};};
  const near=targetAt(44),safe=targetAt(46);
  assert.ok(targetAltitude(near,at)>30 && targetAltitude(safe,at)>30);
  assert.throws(()=>assertTargetVisible(near,at,at+300000),errorCode("target_near_sun"));
  assert.doesNotThrow(()=>assertTargetVisible(safe,at,at+300000));
});
test("idempotency stores a single command and refuses conflicting users or payloads",async()=>{
  const {db,raw}=storage(); const action=parseAction({action:"acquire",idempotencyKey:id});
  const request={id,userId:"alice",fingerprint:fingerprint(action),action:"acquire",now};
  assert.equal((await reserveCommand(db,request)).kind,"new");
  const duplicate=await reserveCommand(db,request); assert.equal(duplicate.kind,"existing");
  assert.equal((await reserveCommand(db,{...request,userId:"bob"})).kind,"conflict");
  assert.equal((await reserveCommand(db,{...request,fingerprint:"different"})).kind,"conflict");
  raw.prepare("UPDATE commands SET status='unknown',error_code='command_unknown' WHERE id=?").run(id);
  const ambiguous=await reserveCommand(db,request); assert.equal(ambiguous.kind,"existing"); if(ambiguous.kind==="existing") assert.equal(ambiguous.status,"unknown");
  assert.equal(raw.prepare("SELECT count(*) as n FROM commands").get()!.n,1);
});
test("simulated finite job reaches completion; stopped jobs do not resume",()=>{
  assert.equal(simulatedProgress(now,now+300000,now+1000,"slewing").state,"slewing");
  assert.equal(simulatedProgress(now,now+300000,now+10000,"slewing").state,"focusing");
  assert.equal(simulatedProgress(now,now+300000,now+60000,"slewing").state,"stacking");
  assert.equal(simulatedProgress(now,now+300000,now+400000,"slewing").state,"completed");
  assert.equal(simulatedProgress(now,now+300000,now+60000,"stopped").state,"stopped");
});
