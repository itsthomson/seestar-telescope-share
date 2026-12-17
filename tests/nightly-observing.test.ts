import test, {type TestContext} from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { SqliteDatabase } from "../db/sqlite.ts";
import { authenticateSession, ensurePortalCredentials, login } from "../lib/auth/core.ts";
import { decryptPortalCredentials } from "../lib/auth/credentials.ts";
import { act, getState } from "../lib/observatory/service.ts";
import { parseAction } from "../lib/observatory/domain.ts";
import { acquireControl, enqueueObserver, reserveRun } from "../lib/observatory/store.ts";
import { ensureNightlyState, NIGHTLY_IDLE_MS, noteHumanActivity, setNightlyEnabled } from "../lib/observatory/nightly.ts";
import { nightlyRequest } from "../lib/observatory/nightly-api.ts";
import { autoplanRequest } from "../lib/observatory/autoplan-api.ts";
import { parseSeestarPlan } from "../lib/observatory/autoplan.ts";
import type { AutoPlan } from "../lib/observatory/autoplan-schedule.ts";
import { NightlyObserver, nightlyConfig, chooseNightlyCapture, observingNight } from "../scripts/nightly-observing.mjs";

type Context=NonNullable<Parameters<typeof act>[1]>;
type HttpRequest={path:string;headers:Record<string,string>;body?:Record<string,unknown>};
const ACTIVE="11111111-1111-4111-8111-111111111111";
const reply=(value:unknown,status=200,headers:Record<string,string[]>={})=>({status,headers,bytes:Buffer.from(JSON.stringify(value))});

async function fixture(t:TestContext) {
  const db=new SqliteDatabase(":memory:"); t.after(()=>db.close());
  let now=Date.parse("2026-11-29T03:00:00.000Z");
  const auth={encryptionKey:randomBytes(32).toString("hex"),legacyOwner:null};
  const portal=await ensurePortalCredentials(db,auth,now), passwords=decryptPortalCredentials(auth,portal);
  const owner=await login(db,auth,passwords.ownerPassword,{kind:"owner",now});
  db.raw.prepare("INSERT INTO observatory(id,owner_id,owner_email,generation,roof_status,roof_updated_at) VALUES('primary',?,'owner@example.test',0,'open',?) ON CONFLICT(id) DO UPDATE SET roof_status='open',roof_updated_at=excluded.roof_updated_at").run(owner.user.userId,now);
  const person=await login(db,auth,passwords.sharedPassword,{name:"Alice",now});
  const options={staleRoof:false,noTargets:false,timeout:"",unknown:false,failState:false,postCommandFailure:false};
  const calls:HttpRequest[]=[];
  const config={activationId:ACTIVE,port:3000,origin:"https://observatory.test",filename:"/data/test.sqlite",mode:"simulator",credentials:auth};
  const context=(user:NonNullable<Awaited<ReturnType<typeof authenticateSession>>>)=>({db,now,config:{OBSERVATORY_MODE:"simulator"},mode:"simulator",user:{id:user.userId,email:user.email,name:user.fullName||"Observer",role:user.isOwner?"owner":"operator"},row:db.raw.prepare("SELECT * FROM observatory WHERE id='primary'").get() as Context["row"]} as Context);
  const http=async (request:HttpRequest)=>{
    calls.push(request);
    const token=request.headers.cookie?.split("=")[1];
    if(request.path==="/api/auth/login") {
      assert.equal(request.body?.password,passwords.sharedPassword);
      const signed=await login(db,auth,passwords.sharedPassword,{name:request.body?.name,existingToken:token,now});
      return reply({ok:true},200,{"set-cookie":[`__Host-seestar_session=${signed.token}; Secure; HttpOnly`]});
    }
    const user=await authenticateSession(db,auth,token,now);
    if(!user)return reply({error:"Sign in"},401);
    if(request.path==="/api/observatory" || request.path.startsWith("/api/observatory?")) {
      if(options.failState)throw Error("network unavailable");
      const state=await getState(context(user),new URL(request.path,"https://observatory.test").searchParams.get("targetId") || undefined);
      if(options.staleRoof)state.roof.updatedAt=new Date(now-61_000).toISOString();
      if(options.noTargets)state.targets=[];
      return reply(state);
    }
    assert.equal(request.path,"/api/observatory/action");
    assert.equal(request.headers.origin,config.origin);
    const payload=parseAction(request.body);
    assert.notEqual(payload.action,"takeover");assert.notEqual(payload.action,"reconnect");assert.notEqual(payload.action,"roof");
    try {
      const state=await act(payload,context(user));
      if(options.unknown)db.raw.prepare("UPDATE commands SET status='unknown' WHERE id=?").run(payload.idempotencyKey);
      if(options.timeout===payload.action)throw Error("timeout");
      return reply({state},options.postCommandFailure?503:200);
    }catch(error) {
      if(options.timeout===payload.action)throw error;
      return reply({error:"Rejected"},409);
    }
  };
  const worker=new NightlyObserver({db,config,http,now:()=>now,output:()=>{}});
  await worker.initialize();
  const advance=(ms:number)=>{now+=ms;};
  const actions=()=>calls.filter(call=>call.path==="/api/observatory/action");
  const row=()=>db.raw.prepare("SELECT * FROM _seestar_nightly WHERE id='primary'").get() as Record<string,unknown>;
  const record=()=>JSON.parse(String(row().record));
  const start=async()=>{assert.equal(await worker.tick(),"idle_grace");advance(NIGHTLY_IDLE_MS+1);assert.equal(await worker.tick(),"done");assert.equal(await worker.tick(),"done");};
  return {db,auth,passwords,owner,person,worker,config,http,options,calls,advance,actions,row,record,start,now:()=>now};
}

test("nightly observing is disabled by default and requires explicit production activation",()=>{
  assert.equal(nightlyConfig({}),null);
  for(const environment of [{},{NODE_ENV:"test"},{NODE_ENV:"production",OBSERVATORY_MODE:"live",LIVE_CONTROL_ENABLED:"false"}])assert.throws(()=>nightlyConfig({...environment,NIGHTLY_OBSERVING_ENABLED:"true"}));
});

test("planning excludes planets, low targets, future windows and incomplete capture windows",()=>{
  const now=Date.now(), target={id:"m45",type:"Star cluster",minimumMinutes:10,altitudeDegrees:60,observingWindows:[{startsAt:new Date(now).toISOString(),endsAt:new Date(now+3600_000).toISOString()}]};
  for(const change of [{type:"Planet"},{captureSupported:false},{altitudeDegrees:34},{observingWindows:[]},{observingWindows:[{startsAt:new Date(now+1).toISOString(),endsAt:new Date(now+3600_000).toISOString()}]},{observingWindows:[{startsAt:new Date(now).toISOString(),endsAt:new Date(now+16*60_000).toISOString()}]}])assert.equal(chooseNightlyCapture([{...target,...change}],now),null);
  assert.equal(chooseNightlyCapture([target,{...target,id:"m31",altitudeDegrees:50}],now,{m45:1})?.target.id,"m31");
  assert.equal(observingNight(Date.parse("2026-11-29T03:00:00Z")),observingNight(Date.parse("2026-11-29T11:00:00Z")));
});

test("automatic captures use the longest safe slice for the next target in the rotation",()=>{
  const now = Date.now();
  const target = (id:string, windowMs:number, minimumMinutes=10) => ({
    id, minimumMinutes, altitudeDegrees:60, type:"Star cluster",
    observingWindows:[{startsAt:new Date(now).toISOString(), endsAt:new Date(now+windowMs).toISOString()}],
  });
  const wide = target("m45", 27*60_000);
  const narrow = target("m31", 27*60_000-1);
  assert.deepEqual(chooseNightlyCapture([wide],now),{target:wide,durationMinutes:25});
  assert.deepEqual(chooseNightlyCapture([wide,narrow],now,{m45:1}),{target:narrow,durationMinutes:15});
  assert.equal(chooseNightlyCapture([target("m31",17*60_000)],now)?.durationMinutes,15);
  assert.equal(chooseNightlyCapture([target("m31",17*60_000-1)],now),null);
  assert.equal(chooseNightlyCapture([target("m31",20*60_000,20)],now),null);
});

test("normal simulator API performs one finite capture and guarded handback",async t=>{
  const f=await fixture(t);await f.start();
  const start=f.actions().find(call=>call.body?.action==="start")!;
  assert.equal(start.body?.durationMinutes,25);
  assert.equal(await f.worker.tick(),"observing");
  f.advance(26*60_000);
  assert.equal(await f.worker.tick(),"done");
  assert.deepEqual(f.actions().map(call=>call.body?.action),["acquire","start","release"]);
  const release=f.actions().at(-1)!.body!;
  assert.equal(typeof release.expectedRunId,"string");
  assert.equal(f.db.raw.prepare("SELECT holder_id FROM observatory").get()?.holder_id,null);
});

test("automatic starts recheck the actual remaining lease and leave time for handback",async t=>{
  for(const [remainingMinutes,duration] of [[26,25],[25,15],[16,15],[15,null]] as const) {
    await t.test(`${remainingMinutes} minutes remaining`,async t=>{
      const f=await fixture(t);
      await f.worker.tick(); f.advance(NIGHTLY_IDLE_MS+1);
      assert.equal(await f.worker.tick(),"done");
      f.advance((30-remainingMinutes)*60_000);
      assert.equal(await f.worker.tick(),"done");
      const command=f.actions().at(-1)?.body;
      if(duration) {
        assert.equal(command?.action,"start");
        assert.equal(command?.durationMinutes,duration);
      } else {
        assert.equal(command?.action,"release");
        assert.equal(f.actions().some(call=>call.body?.action==="start"),false);
      }
    });
  }
});

test("a human lease, a waiting observer, daytime and stale roofs prevent autonomous acquisition",async t=>{
  for(const reason of ["lease","queue","no_target","roof"])await t.test(reason,async t=>{
    const f=await fixture(t);await f.worker.tick();f.advance(NIGHTLY_IDLE_MS+1);
    if(reason==="lease")assert.equal(await acquireControl(f.db,{userId:f.person.user.userId,email:f.person.user.email,name:"Alice",now:f.now(),expiresAt:f.now()+1800_000,generation:0,takeover:false,simulator:true}),true);
    if(reason==="queue")await enqueueObserver(f.db,{userId:f.person.user.userId,email:f.person.user.email,name:"Alice",now:f.now()});
    if(reason==="no_target")f.options.noTargets=true;
    if(reason==="roof")f.options.staleRoof=true;
    await f.worker.tick();assert.equal(f.actions().length,0);
  });
});

test("a human queue request stops the owned capture and releases without takeover",async t=>{
  const f=await fixture(t);await f.start();
  await enqueueObserver(f.db,{userId:f.person.user.userId,email:f.person.user.email,name:"Alice",now:f.now()});
  assert.equal(await f.worker.tick(),"done");
  assert.equal(f.actions().at(-1)?.body?.action,"release");
  assert.equal(f.db.raw.prepare("SELECT user_id FROM queue").get()?.user_id,f.person.user.userId);
  assert.equal(await f.worker.tick(),"human_priority");
});

test("atomic start admission rejects a queued person or owner pause committed after planning",async t=>{
  for(const reason of ["queue","pause","human_activity"])await t.test(reason,async t=>{
    const f=await fixture(t);await f.worker.tick();f.advance(NIGHTLY_IDLE_MS+1);await f.worker.tick();
    const bot=f.record().userId, control=f.db.raw.prepare("SELECT generation FROM observatory").get()!;
    if(reason==="queue")await enqueueObserver(f.db,{userId:f.person.user.userId,email:f.person.user.email,name:"Alice",now:f.now()});
    if(reason==="pause")f.db.raw.prepare("UPDATE _seestar_nightly SET enabled=0").run();
    if(reason==="human_activity")await noteHumanActivity(f.db,f.person.user.userId,f.now());
    assert.equal(await reserveRun(f.db,{id:randomUUID(),targetId:"m45",userId:bot,email:`${bot}@portal.invalid`,name:"Nightly autopilot",now:f.now(),end:f.now()+900_000,durationMinutes:15,generation:Number(control.generation),mode:"simulator"}),false);
  });
});

test("two worker processes cannot dispatch in the same claimed interval",async t=>{
  const f=await fixture(t);await f.worker.tick();f.advance(NIGHTLY_IDLE_MS+1);
  f.db.raw.prepare("UPDATE _seestar_nightly SET lock_owner='other',lock_until=?").run(f.now()+300_000);
  assert.equal(await f.worker.tick(),"another_worker");assert.equal(f.actions().length,0);
});

test("a submitted start is never replayed after timeout or process restart",async t=>{
  const f=await fixture(t);await f.worker.tick();f.advance(NIGHTLY_IDLE_MS+1);await f.worker.tick();
  f.options.timeout="start";f.options.unknown=true;
  assert.equal(await f.worker.tick(),"command_outcome_unknown");
  const replacement=new NightlyObserver({db:f.db,config:f.config,http:f.http,now:f.now,output:()=>{}});await replacement.initialize();
  for(let i=0;i<3;i++)assert.equal(await replacement.tick(),"command_outcome_unknown");
  assert.equal(f.actions().filter(call=>call.body?.action==="start").length,1);
  f.options.timeout="";f.options.unknown=false;f.advance(26*60_000);
  assert.equal(await replacement.tick(),"done");
  assert.equal(f.actions().filter(call=>call.body?.action==="start").length,1);
  assert.equal(f.actions().at(-1)?.body?.action,"release");
});

test("restart preserves an owner's pause, and blocked unknown commands cannot be erased by reactivation",async t=>{
  const f=await fixture(t);f.db.raw.prepare("UPDATE _seestar_nightly SET enabled=0").run();
  await f.worker.initialize();assert.equal(f.row().enabled,0);
  assert.equal(await f.worker.tick(),"paused");assert.equal(f.actions().length,0);
});

test("an unknown guarded release blocks later actions and never releases a newer generation",async t=>{
  const f=await fixture(t);await f.start();
  await enqueueObserver(f.db,{userId:f.person.user.userId,email:f.person.user.email,name:"Alice",now:f.now()});
  f.options.timeout="release";f.options.unknown=true;
  assert.equal(await f.worker.tick(),"command_outcome_unknown");
  const count=f.actions().length;
  f.db.raw.prepare("UPDATE observatory SET holder_id=?,holder_name='Alice',generation=generation+1,lease_expires=?").run(f.person.user.userId,f.now()+1800_000);
  await f.worker.tick();assert.equal(f.actions().length,count);
  assert.equal(f.db.raw.prepare("SELECT holder_id FROM observatory").get()?.holder_id,f.person.user.userId);
});

test("owner settings reject anonymous, shared, foreign-origin and malformed writes",async t=>{
  const f=await fixture(t);
  const request=(token:string,body:unknown,origin="https://nightly.test")=>new Request("https://nightly.test/api/observatory/nightly",{method:"POST",headers:{cookie:`seestar_session=${token}`,origin,"content-type":"application/json"},body:JSON.stringify(body)});
  for(const [token,body,origin,expected] of [["",{enabled:false},"https://nightly.test",401],[f.person.token,{enabled:false},"https://nightly.test",403],[f.owner.token,{enabled:false},"https://foreign.test",403],[f.owner.token,{enabled:false,userId:"owner"},"https://nightly.test",400]] as const)assert.equal((await nightlyRequest(request(token,body,origin),f.db,f.auth,true,f.now())).status,expected);
  assert.equal((await nightlyRequest(request(f.owner.token,{enabled:false}),f.db,f.auth,true,f.now())).status,200);
  assert.equal(f.row().enabled,0);
  assert.equal((await nightlyRequest(request(f.owner.token,{enabled:true}),f.db,f.auth,false,f.now())).status,409);
});

test("owner authorization is rechecked in the settings transaction",async t=>{
  const f=await fixture(t);await ensureNightlyState(f.db);
  assert.equal(await setNightlyEnabled(f.db,false,f.person.user.userId,"Alice",f.now(),randomUUID(),{sql:"1",values:[]}),false);
  assert.equal(f.row().enabled,1);
});

test("owner pause stops a known owned capture and survives a worker restart",async t=>{
  const f=await fixture(t);await f.start();
  f.db.raw.prepare("UPDATE _seestar_nightly SET enabled=0").run();
  assert.equal(await f.worker.tick(),"done");
  assert.equal(f.actions().at(-1)?.body?.action,"release");
  await f.worker.initialize();
  assert.equal(await f.worker.tick(),"paused");
  assert.equal(f.row().enabled,0);
});

test("credential renewal retains the dedicated principal and never acquires as the owner",async t=>{
  const f=await fixture(t);await f.worker.tick();const id=f.record().userId;
  f.advance(4*3600_000+1);f.options.noTargets=true;
  await f.worker.tick();assert.equal(f.record().userId,id);
  assert.notEqual(id,f.owner.user.userId);assert.equal(f.actions().length,0);
});

test("an outstanding start intent survives a fresh activation without dispatching again",async t=>{
  const f=await fixture(t);await f.worker.tick();
  const record=f.record();record.pending={payload:{action:"start",generation:1,idempotencyKey:randomUUID()},at:f.now()};
  f.db.raw.prepare("UPDATE _seestar_nightly SET record=?").run(JSON.stringify(record));
  const next=new NightlyObserver({db:f.db,config:{...f.config,activationId:randomUUID()},http:f.http,now:f.now,output:()=>{}});
  await next.initialize();assert.equal(await next.tick(),"command_outcome_unknown");
  assert.equal(f.actions().length,0);
});

test("a logout committed before the owner settings transaction cannot change activation",async t=>{
  const f=await fixture(t);const batch=f.db.batch.bind(f.db);
  t.mock.method(f.db,"batch",async (statements:Parameters<typeof f.db.batch>[0])=>{
    if(statements.some(statement=>(statement as {sql?:string}).sql?.includes(" AS allowed")))f.db.raw.prepare("DELETE FROM auth_sessions WHERE user_id=?").run(f.owner.user.userId);
    return batch(statements);
  });
  const response=await nightlyRequest(new Request("https://nightly.test/api/observatory/nightly",{method:"POST",headers:{origin:"https://nightly.test","content-type":"application/json",cookie:`seestar_session=${f.owner.token}`},body:JSON.stringify({enabled:false})}),f.db,f.auth,true,f.now());
  assert.equal(response.status,401);assert.equal(f.row().enabled,1);
});

test("idle grace begins after a human controller leaves, including an expired lease",async t=>{
  const f=await fixture(t);await f.worker.tick();f.advance(NIGHTLY_IDLE_MS+1);
  await acquireControl(f.db,{userId:f.person.user.userId,email:f.person.user.email,name:"Alice",now:f.now(),expiresAt:f.now()+1800_000,generation:0,takeover:false,simulator:true});
  assert.equal(await f.worker.tick(),"human_priority");
  f.db.raw.prepare("UPDATE observatory SET holder_id=NULL,holder_name=NULL,lease_expires=NULL,generation=generation+1").run();
  assert.equal(await f.worker.tick(),"idle_grace");assert.equal(f.actions().length,0);
  f.advance(NIGHTLY_IDLE_MS+1);assert.equal(await f.worker.tick(),"done");
  assert.equal(f.actions().at(-1)?.body?.action,"acquire");
});

test("a failed status response after durable command completion cannot become a rejected start",async t=>{
  const f=await fixture(t);f.options.postCommandFailure=true;
  await f.start();assert.equal(await f.worker.tick(),"observing");
  assert.deepEqual(f.actions().map(call=>call.body?.action),["acquire","start"]);
});

test("the nightly attempt budget prevents an unbounded series of captures",async t=>{
  const f=await fixture(t);await f.worker.tick();f.advance(NIGHTLY_IDLE_MS+1);
  const record=f.record();record.started=32;
  f.db.raw.prepare("UPDATE _seestar_nightly SET record=?").run(JSON.stringify(record));
  assert.equal(await f.worker.tick(),"night_complete");assert.equal(f.actions().length,0);
});

test("reconciliation cannot adopt a completed receipt for a different saved payload",async t=>{
  const f=await fixture(t);await f.worker.tick();f.advance(NIGHTLY_IDLE_MS+1);await f.worker.tick();
  f.options.timeout="start";
  assert.equal(await f.worker.tick(),"command_outcome_unknown");
  const record=f.record();record.pending.payload.targetId=record.pending.payload.targetId==="m31"?"m45":"m31";
  f.db.raw.prepare("UPDATE _seestar_nightly SET record=?").run(JSON.stringify(record));
  assert.equal(await f.worker.tick(),"command_outcome_unknown");
  assert.equal(f.actions().filter(call=>call.body?.action==="start").length,1);
});

const sharedPlan=(target="NGC 884",start=1260,duration=60)=>({code:200,data:{payload:JSON.stringify({name:"Test AutoPlan",payload:JSON.stringify([{target_name:target,alias_name:"",target_ra_dec:null,start_min:start,duration_min:duration,camera_mode:"tele",mosaic:null}])})}});
type PlanSettings={revision:number;active:AutoPlan|null;draft:AutoPlan};
const planRequest=(token:string,body?:unknown,origin="https://nightly.test")=>new Request("https://nightly.test/api/observatory/autoplan",{method:body===undefined?"GET":"POST",headers:{cookie:`seestar_session=${token}`,origin,"content-type":"application/json"},...(body===undefined?{}:{body:JSON.stringify(body)})});

test("AutoPlan import is an owner-only preview; activation is explicit and never enables a paused worker",async t=>{
  const f=await fixture(t),fetcher:typeof fetch=async()=>Response.json(sharedPlan());
  for(const [token,body,origin,status] of [["",{action:"import",link:"sh0xivw4"},"https://nightly.test",401],[f.person.token,{action:"import",link:"sh0xivw4"},"https://nightly.test",403],[f.owner.token,{action:"import",link:"sh0xivw4"},"https://foreign.test",403],[f.owner.token,{action:"import",link:"sh0xivw4",targets:[]},"https://nightly.test",400]] as const)assert.equal((await autoplanRequest(planRequest(token,body,origin),f.db,f.auth,f.now(),fetcher)).status,status);
  f.db.raw.prepare("UPDATE _seestar_nightly SET enabled=0").run();
  let response=await autoplanRequest(planRequest(f.owner.token,{action:"import",link:"sh0xivw4"}),f.db,f.auth,f.now(),fetcher);
  assert.equal(response.status,200);const preview=await response.json() as PlanSettings;assert.equal(preview.active,null);assert.equal(preview.draft.items[0].targetId,"ngc884");assert.equal(f.actions().length,0);
  response=await autoplanRequest(planRequest(f.owner.token,{action:"activate",draftId:preview.draft.id,revision:preview.revision,repeat:true}),f.db,f.auth,f.now());
  assert.equal(response.status,200);const active=await response.json() as PlanSettings;assert.ok(active.active);assert.equal(active.active.repeat,true);assert.equal(active.revision,1);assert.equal(f.row().enabled,0);assert.equal(f.actions().length,0);
  assert.equal((await autoplanRequest(planRequest(f.owner.token,{action:"automatic",revision:0}),f.db,f.auth,f.now())).status,409);
  assert.equal((await autoplanRequest(planRequest(f.owner.token,{action:"automatic",revision:1}),f.db,f.auth,f.now())).status,200);
  assert.equal(f.db.raw.prepare("SELECT active FROM _seestar_autoplan").get()?.active,null);
});

test("a new import cannot activate an old preview and vendor failure preserves the active plan",async t=>{
  const f=await fixture(t),request=()=>autoplanRequest(planRequest(f.owner.token,{action:"import",link:"sh0xivw4"}),f.db,f.auth,f.now(),async()=>Response.json(sharedPlan()));
  const old=await (await request()).json() as PlanSettings;await request();
  assert.equal((await autoplanRequest(planRequest(f.owner.token,{action:"activate",draftId:old.draft.id,revision:0,repeat:true}),f.db,f.auth,f.now())).status,409);
  const before=f.db.raw.prepare("SELECT * FROM _seestar_autoplan").get();
  assert.equal((await autoplanRequest(planRequest(f.owner.token,{action:"import",link:"sh0xivw4"}),f.db,f.auth,f.now(),async()=>new Response(null,{status:503}))).status,502);
  assert.deepEqual(f.db.raw.prepare("SELECT * FROM _seestar_autoplan").get(),before);
});

test("owner logout during the share download or before the activation transaction fences both mutations",async t=>{
  for(const action of ["import","activate"])await t.test(action,async t=>{
    const f=await fixture(t);
    const initial=await (await autoplanRequest(planRequest(f.owner.token,{action:"import",link:"sh0xivw4"}),f.db,f.auth,f.now(),async()=>Response.json(sharedPlan()))).json() as PlanSettings;
    const before=f.db.raw.prepare("SELECT * FROM _seestar_autoplan").get();
    const batch=f.db.batch.bind(f.db);
    f.db.batch=async statements=>{
      if(statements.some(statement=>(statement as {sql?:string}).sql?.includes(" AS allowed")))f.db.raw.prepare("DELETE FROM auth_sessions WHERE user_id=?").run(f.owner.user.userId);
      return batch(statements);
    };
    const body=action==="import"?{action,link:"sh0xivw4"}:{action,draftId:initial.draft.id,revision:0,repeat:true};
    assert.equal((await autoplanRequest(planRequest(f.owner.token,body),f.db,f.auth,f.now(),async()=>Response.json(sharedPlan()))).status,401);
    assert.deepEqual(f.db.raw.prepare("SELECT * FROM _seestar_autoplan").get(),before);
  });
});

test("imported schedules fetch non-featured canonical targets and execute ordinary finite captures",async t=>{
  const f=await fixture(t),plan=parseSeestarPlan(sharedPlan(),"sh0xivw4",f.now());plan.repeat=true;
  f.db.raw.prepare("UPDATE _seestar_autoplan SET active=?,revision=1").run(JSON.stringify(plan));
  await f.start();
  const start=f.actions().find(call=>call.body?.action==="start")!;
  assert.equal(start.body?.targetId,"ngc884");assert.equal(start.body?.durationMinutes,15);
  assert.equal(f.record().planRevision,1);assert.equal(f.record().planSelection.targetId,"ngc884");
  assert.ok(f.calls.some(call=>call.path==="/api/observatory?targetId=ngc884"));
  await enqueueObserver(f.db,{userId:f.person.user.userId,email:f.person.user.email,name:"Alice",now:f.now()});
  assert.equal(await f.worker.tick(),"done");assert.equal(f.actions().at(-1)?.body?.action,"release");
});

test("future, elapsed and unsafe imported slots wait without falling back to automatic targets",async t=>{
  for(const condition of ["future","elapsed","unsafe","short"])await t.test(condition,async t=>{
    const f=await fixture(t),plan=parseSeestarPlan(sharedPlan(condition==="unsafe"?"M81":"NGC 884",condition==="future"?1380:1260,condition==="elapsed"||condition==="short"?7:60),"sh0xivw4",f.now());
    f.db.raw.prepare("UPDATE _seestar_autoplan SET active=?,revision=1").run(JSON.stringify(plan));
    if(condition==="short")f.options.noTargets=true;
    await f.worker.tick();f.advance(NIGHTLY_IDLE_MS+1);
    assert.equal(await f.worker.tick(),"no_safe_target");assert.equal(f.actions().length,0);
  });
});

test("changing the active schedule during a capture triggers guarded handback, while preview imports leave it running",async t=>{
  const f=await fixture(t);await f.start();
  f.db.raw.prepare("UPDATE _seestar_autoplan SET draft='{}'").run();
  assert.equal(await f.worker.tick(),"observing");
  f.db.raw.prepare("UPDATE _seestar_autoplan SET revision=revision+1").run();
  assert.equal(await f.worker.tick(),"done");assert.equal(f.actions().at(-1)?.body?.action,"release");assert.equal(f.actions().filter(call=>call.body?.action==="start").length,1);
});

test("atomic admission fences a replaced schedule, wrong imported target, expired slot and missing private selection",async t=>{
  for(const condition of ["revision","target","deadline","missing"])await t.test(condition,async t=>{
    const f=await fixture(t),plan=parseSeestarPlan(sharedPlan("M45"),"sh0xivw4",f.now());
    f.db.raw.prepare("UPDATE _seestar_autoplan SET active=?,revision=1").run(JSON.stringify(plan));
    await f.worker.tick();f.advance(NIGHTLY_IDLE_MS+1);assert.equal(await f.worker.tick(),"done");
    const record=f.record(),bot=record.userId,control=f.db.raw.prepare("SELECT generation FROM observatory").get()!;
    record.planSelection={targetId:"m45",startsAt:f.now()-1,endsAt:f.now()+1800_000};
    if(condition==="revision")f.db.raw.prepare("UPDATE _seestar_autoplan SET revision=2").run();
    if(condition==="target")record.planSelection.targetId="m42";
    if(condition==="deadline")record.planSelection.endsAt=f.now()+899_000;
    if(condition==="missing")record.planSelection=null;
    f.db.raw.prepare("UPDATE _seestar_nightly SET record=?").run(JSON.stringify(record));
    assert.equal(await reserveRun(f.db,{id:randomUUID(),targetId:"m45",userId:bot,email:`${bot}@portal.invalid`,name:"Nightly autopilot",now:f.now(),end:f.now()+900_000,durationMinutes:15,generation:Number(control.generation),mode:"simulator"}),false);
  });
});

test("automatic voting prefers eligible targets only and respects scheduled plans and roof safety",async t=>{
  const f=await fixture(t),now=f.now(),night=observingNight(now);
  const vote=f.db.raw.prepare("INSERT INTO sky_votes VALUES('simulator',?,?,?,?)");
  vote.run("a",night,"m31",now);
  vote.run("b",night,"m31",now);
  vote.run("c",night,"m45",now);
  const target={type:"Galaxy",minimumMinutes:15,observingWindows:[{startsAt:new Date(now).toISOString(),endsAt:new Date(now+3600000).toISOString()}]};
  const state={roof:{updatedAt:new Date(now).toISOString(),status:"open"},targets:[
    {...target,id:"m31",altitudeDegrees:25},{...target,id:"m45",altitudeDegrees:42},{...target,id:"m33",altitudeDegrees:80}
  ]};
  const record={userId:"worker",counts:{}};
  assert.equal((await f.worker.selection(record,state))?.target.id,"m45");
  state.targets[0].altitudeDegrees=39;
  assert.equal((await f.worker.selection(record,state))?.target.id,"m31");
  state.roof.status="unknown";
  assert.equal(await f.worker.selection(record,state),null);
  state.roof.status="open";
  f.db.raw.prepare("UPDATE _seestar_autoplan SET active=?").run(JSON.stringify({night,repeat:false,items:[]}));
  assert.equal(await f.worker.selection(record,state),null);
  assert.equal(f.actions().length,0);
});
