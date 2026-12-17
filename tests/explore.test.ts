import test from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {SqliteDatabase} from "../db/sqlite.ts";
import {ensurePortalCredentials,login,logout} from "../lib/auth/core.ts";
import {decryptPortalCredentials} from "../lib/auth/credentials.ts";
import {cookieName} from "../lib/auth/http.ts";
import {exploreRequest} from "../lib/observatory/explore.ts";
import {CATALOG,targetAltitude} from "../lib/observatory/domain.ts";
import {defaults,horizon,fieldOffset,type SkyObject,type Notebook} from "../lib/observatory/sky.ts";
import {adjust,combine,histogram,register,transform} from "../lib/observatory/darkroom.ts";

const now=Date.parse("2026-12-17T17:59:00Z");
const config={encryptionKey:"simulator-explore-test-secret-64-characters-long-no-production-use",legacyOwner:null};
async function setup(){
  const db=new SqliteDatabase(":memory:");
  const pw=decryptPortalCredentials(config,await ensurePortalCredentials(db,config,now));
  const alice=await login(db,config,pw.sharedPassword,{name:"Alice",now});
  const bob=await login(db,config,pw.sharedPassword,{name:"Bob",now});
  const send=(token:string,body?:unknown,q="",origin="https://example.org",at=now)=>exploreRequest(
    new Request("https://example.org/api/observatory/explore"+q,{method:body?"POST":"GET",
      headers:{cookie:cookieName()+"="+token,origin,"content-type":"application/json"},
      body:body?JSON.stringify(body):undefined}),db,config,at);
  const run=(target:string,mode="simulator",state="completed")=>{
    const id=randomUUID();
    db.raw.prepare("INSERT INTO runs(id,target_id,requested_by_id,requested_by,state,mode,started_at,ends_at,finished_at,duration_minutes,generation) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(id,target,alice.user.userId,"Alice",state,mode,now,now+60000,now+60000,1,1);
    return id;
  };
  return {db,a:alice.token,b:bob.token,send,run};
}
test("sky data is authenticated and the map agrees with the server at Starfront",async t=>{
  const {db,a,send}=await setup();t.after(()=>db.close());
  assert.equal((await send("",undefined,"?sky=1")).status,401);
  const sky=await (await send(a,undefined,"?sky=1")).json() as SkyObject[];
  assert.ok(sky.some(t=>t.name==="Sirius"&&t.type==="Star"));
  for(const target of CATALOG.slice(0,10)){
    const p=sky.find(t=>t.id===target.id)!;
    assert.ok(Math.abs(horizon(p,now).altitude-targetAltitude(target,now))<1e-5);
    assert.equal(Math.abs(fieldOffset(p,p)!.x),0);
  }
  const targets=await (await send(a,undefined,"?targets=m31,m42")).json() as SkyObject[];
  assert.deepEqual(targets.map(t=>t.id),["m31","m42"]);
});
test("private lists, concurrent ballots, site noon, cross-origin and session checks",async t=>{
  const {db,a,b,send,run}=await setup();t.after(()=>db.close());
  const vote={kind:"vote",target:"m31",on:true};
  assert.equal((await send(a,vote,"","https://wrong.example")).status,403);
  for(const body of [{...vote,user_id:"forged"},{...vote,target:"hip32349"},{...vote,on:1},{...vote,target:"invalid"}])
    assert.equal((await send(a,body)).status,400);
  assert.equal((await send(a,{...vote,kind:"save"})).status,200);
  await Promise.all([send(a,vote),send(a,vote),send(b,vote)]);
  const data=await (await send(b)).json() as Notebook;
  assert.deepEqual(data.saved,[]);
  assert.deepEqual(data.votes,[{id:"m31",votes:2,mine:1}]);
  assert.deepEqual((await (await send(a)).json() as Notebook).saved,["m31"]);
  assert.equal((await (await send(a,undefined,"","https://example.org",now+120000)).json() as Notebook).votes.length,0);
  assert.equal(db.raw.prepare("SELECT count(*) n FROM commands").get()!.n,0);
  run("m31");
  assert.deepEqual((await (await send(b)).json() as Notebook).votes,[]);
  await logout(db,a);
  assert.equal((await send(a,vote)).status,401);
});
test("recipes require bounded adjustments and distinct terminal runs of one target and mode",async t=>{
  const {db,a,b,send,run}=await setup();t.after(()=>db.close());
  const base=run("m31"),second=run("m31");
  const share={kind:"publish",sources:[base,second],target:"m31",settings:defaults};
  for(const other of [base,run("m42"),run("m31","live"),run("m31","simulator","stacking"),randomUUID()])
    assert.equal((await send(a,{...share,sources:[base,other]})).status,400);
  assert.equal((await send(a,{...share,settings:{...defaults,white:5,black:6}})).status,400);
  const page=await (await send(a,share)).json() as Notebook;
  assert.equal(page.history.find(v=>v.id==="m31")?.personal,2);
  assert.equal(page.recipes[0].author,"Alice");
  const id=page.recipes[0].id;
  assert.equal((await send(b,{kind:"remove",id})).status,400);
  const like={kind:"like",id,on:true};
  await Promise.all([send(b,like),send(b,like)]);
  const view=await (await send(b)).json() as Notebook;
  assert.equal(view.history[0].personal,0);
  assert.equal(view.recipes[0].likes,1);
  assert.equal(view.recipes[0].mine,0);
  assert.equal((await send(a,{kind:"remove",id})).status,200);
  assert.equal(db.raw.prepare("SELECT count(*) n FROM sky_likes").get()!.n,0);
});
test("registration recovers rotation and translation, rejects ambiguous fields, and combines only aligned pixels",()=>{
  const points=[[45,44],[90,100],[160,60],[135,135],[65,160],[200,145],[120,192],[196,190],[26,120],[88,36]].map(([x,y])=>({x,y}));
  const rotated=points.map(({x,y})=>({x:235-y,y:x+4}));
  const fit=register(points,rotated)!;
  assert.equal(fit.matches,points.length);
  assert.deepEqual(transform(fit,points[3]),rotated[3]);
  assert.equal(register(points,rotated.slice(0,5)),null);
  const grid=Array.from({length:16},(_,i)=>({x:50*(i%4),y:50*Math.floor(i/4)}));
  assert.equal(register(grid,grid),null);
  const frame=(stars:typeof points,light:number)=>{
    const data=new Uint8ClampedArray(240*240*4);
    for(const p of stars)data.fill(light,(p.y*240+p.x)*4,(p.y*240+p.x)*4+3);
    for(let i=3;i<data.length;i+=4)data[i]=255;
    return {data,width:240,height:240};
  };
  const original=frame(points,180),other=frame(rotated,220);
  const {image}=combine([original,other]);
  assert.equal(image.data[4*(44*240+45)],200);
  assert.equal(original.data[4*(44*240+45)],180);
  assert.throws(()=>combine([original,frame([],0)]),/alignment/);
  assert.deepEqual(adjust(original,defaults),original);
  assert.equal(adjust(original,{...defaults,crop:25}).width,180);
  assert.equal(histogram(original).reduce((a,b)=>a+b),240**2);
});
