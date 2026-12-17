import test from "node:test";
import assert from "node:assert/strict";
import { downloadSeestarPlan, parseSeestarPlan, seestarShareId } from "../lib/observatory/autoplan.ts";
import { currentPlanSlot, planCaptureMinutes, planInstant, planNight, planSlots } from "../lib/observatory/autoplan-schedule.ts";

const now=Date.parse("2026-11-29T04:00:00Z");
const target={target_id:123456789,target_name:"M 42",alias_name:"Orion Nebula",target_ra_dec:[5.588,-5.391],start_min:1320,duration_min:60,camera_mode:"tele",camera:null,mosaic:null,lp_filter:true,skip:false};
const shared=(list:unknown[]= [target])=>({code:200,data:{payload:JSON.stringify({name:"Evening Session",payload:JSON.stringify(list),operation:"update",createTime:now}),metadata:{planName:"Evening Session",targetCount:list.length}}});

test("Seestar shares use a fixed vendor endpoint; arbitrary URLs and ambiguous query strings are rejected",()=>{
  for(const value of ["sh0xivw4","https://app.zwoastro.com/Seestar/plan?id=sh0xivw4","seestar://zwo.biz/Seestar/plan?id=sh0xivw4"])assert.equal(seestarShareId(value),"sh0xivw4");
  for(const value of ["https://127.0.0.1/Seestar/plan?id=sh0xivw4","https://app.zwoastro.com.evil.test/Seestar/plan?id=sh0xivw4","http://app.zwoastro.com/Seestar/plan?id=sh0xivw4","https://user:pass@app.zwoastro.com/Seestar/plan?id=sh0xivw4","https://app.zwoastro.com/Seestar/plan?id=sh0xivw4&id=secondid","https://app.zwoastro.com/Seestar/plan?id=sh0xivw4&url=http://localhost","https://app.zwoastro.com/Seestar/plan?id=sh0xivw4#fragment","../secret",null])assert.throws(()=>seestarShareId(value));
});

test("actual nested share records resolve canonical catalog objects and discard raw device settings",()=>{
  const plan=parseSeestarPlan(shared(),"sh0xivw4",now);
  assert.equal(plan.name,"Evening Session");assert.equal(plan.items[0].targetId,"m42");assert.equal(plan.items[0].startMinute,1320);
  assert.equal(plan.items[0].durationMinutes,60);assert.equal(plan.repeat,false);assert.equal(plan.night,"2026-11-28");
  assert.equal("camera" in plan.items[0],false);assert.equal("target_ra_dec" in plan.items[0],false);assert.equal("lp_filter" in plan.items[0],false);
  assert.equal(parseSeestarPlan(shared([{...target,target_name:"NGC 884",alias_name:"",target_ra_dec:null}]),"sh0xivw4",now).items[0].targetId,"ngc884");
});

test("unknown objects, mismatched coordinates, unsupported cameras, mosaic pointings and overlapping slots cannot activate",()=>{
  for(const change of [{target_name:"Sun",alias_name:""},{target_name:"Mars",alias_name:""},{target_name:"Unknown",alias_name:""},{target_ra_dec:[12,40]},{target_ra_dec:[24,0]},{camera_mode:"dual"},{mosaic:{width:2}},{duration_min:6},{duration_min:721},{start_min:-1},{start_min:2159},{skip:"false"}])assert.throws(()=>parseSeestarPlan(shared([{...target,...change}]),"sh0xivw4",now));
  assert.throws(()=>parseSeestarPlan(shared([target,{...target,start_min:1330}]),"sh0xivw4",now));
  assert.throws(()=>parseSeestarPlan(shared([{...target,skip:true}]),"sh0xivw4",now));
  assert.throws(()=>parseSeestarPlan(shared(Array(51).fill(target)),"sh0xivw4",now));
  assert.throws(()=>parseSeestarPlan({code:404,data:null},"sh0xivw4",now));
});

test("download is read only, bounded, does not follow redirects, and reports vendor failure",async()=>{
  const fetcher:typeof fetch=async(url,options)=>{
    assert.equal(url,"https://api.seestar.com/v1/share/plan/sh0xivw4");assert.equal(options?.method,"GET");assert.equal(options?.redirect,"error");assert.equal(options?.cache,"no-store");assert.ok(options?.signal);
    return Response.json(shared());
  };
  assert.equal((await downloadSeestarPlan("sh0xivw4",now,fetcher)).items[0].targetId,"m42");
  for(const response of [new Response("x",{status:302,headers:{location:"http://localhost"}}),Response.json({code:404}),new Response("x",{headers:{"content-length":"131073"}}),new Response("x".repeat(131073)),new Response("not json")])await assert.rejects(downloadSeestarPlan("sh0xivw4",now,async()=>response));
  await assert.rejects(downloadSeestarPlan("sh0xivw4",now,async()=>{throw Error("network");}));
});

test("midnight slots normalize once, never catch up expired windows, and repeating schedules use their own observing night",()=>{
  const plan=parseSeestarPlan(shared([target,{...target,start_min:30,duration_min:30}]),"sh0xivw4",now);
  assert.equal(plan.items[1].startMinute,1470);
  assert.equal(planSlots(plan,plan.night)[1].startsAt,Date.parse("2026-11-29T06:30:00Z"));
  assert.equal(currentPlanSlot(plan,Date.parse("2026-11-29T06:45:00Z"))?.startMinute,1470);
  assert.equal(currentPlanSlot(plan,Date.parse("2026-11-29T07:00:00Z")),null);
  assert.equal(currentPlanSlot(plan,now+86400_000),null);
  plan.repeat=true;assert.equal(currentPlanSlot(plan,now+86400_000)?.targetId,"m42");
  assert.equal(planNight(Date.parse("2026-11-29T11:00:00Z")),"2026-11-28");
  assert.throws(()=>parseSeestarPlan(shared([target,{...target,start_min:1440+30},{...target,start_min:30}]),"sh0xivw4",now));
});

test("site daylight saving gaps are skipped, repeated clock times select one instant, and noon date boundaries stay local",()=>{
  assert.equal(planInstant("2026-03-07",1440+150),null);
  assert.equal(planInstant("2026-10-31",1440+90),Date.parse("2026-11-01T06:30:00Z"));
  assert.equal(planNight(Date.parse("2026-03-08T16:30:00Z")),"2026-03-07");
  assert.equal(planNight(Date.parse("2026-03-08T17:30:00Z")),"2026-03-08");
  const autumn=parseSeestarPlan(shared([{...target,start_min:90,duration_min:60}]),"sh0xivw4",Date.parse("2026-11-01T05:00:00Z"));
  const slot=planSlots(autumn,"2026-10-31")[0];
  assert.equal(slot.startsAt,Date.parse("2026-11-01T06:30:00Z"));
  assert.equal(slot.endsAt,Date.parse("2026-11-01T07:30:00Z"));
  assert.equal(slot.endsAt-slot.startsAt,60*60_000);
});

test("capture blocks fit the plan deadline, lease deadline and full currently safe window",()=>{
  const plan=parseSeestarPlan(shared(),"sh0xivw4",now),slot=currentPlanSlot(plan,now)!;
  const visible={type:"Nebula",altitudeDegrees:55,observingWindows:[{startsAt:new Date(now).toISOString(),endsAt:new Date(slot.endsAt).toISOString()}]};
  assert.equal(planCaptureMinutes(slot,visible,now),15);
  assert.equal(planCaptureMinutes(slot,visible,slot.endsAt-12*60_000),10);
  assert.equal(planCaptureMinutes(slot,visible,slot.endsAt-8*60_000),5);
  assert.equal(planCaptureMinutes(slot,visible,slot.endsAt-6*60_000),null);
  assert.equal(planCaptureMinutes(slot,visible,now,now+12*60_000),10);
  assert.equal(planCaptureMinutes(slot,{...visible,altitudeDegrees:34},now),null);
  assert.equal(planCaptureMinutes(slot,{...visible,observingWindows:[]},now),null);
});
