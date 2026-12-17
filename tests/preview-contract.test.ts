import test from "node:test";
import assert from "node:assert/strict";
import { parseObservatoryState } from "../components/observatory/api-contract.ts";
import { previewRequestFor } from "../components/observatory/live-preview.ts";

const id="11111111-1111-4111-8111-111111111111",stamp="2026-11-29T03:01:00.000Z",revision="a".repeat(64);
const fixture=()=>({mode:"live",user:{id:"observer",name:"Observer",role:"viewer"},lease:null,leaseGeneration:7,queue:[],
  run:{id,targetId:"m45",targetName:"Pleiades",requestedBy:"Operator",state:"stacking",durationMinutes:5,
    startedAt:"2026-11-29T03:00:00.000Z",endsAt:"2026-11-29T03:05:00.000Z",elapsedSeconds:60,remainingSeconds:240,
    frames:6,exposureSeconds:10,mode:"live",generation:7,previewUrl:`/api/observatory/preview?runId=${id}&revision=${revision}`,
    previewEnabled:true,previewAvailable:true,previewFresh:true,previewObservedAt:stamp,previewFrameStart:4,previewFrames:5,previewRevision:revision},
  captures:[],audit:[],roof:{status:"unknown",updatedAt:stamp,source:"Safety feed",ageSeconds:0},
  connection:{status:"connected",detail:"Connected",checkedAt:stamp},targets:[],members:[],stats:{captures:0,sessions:1,integrationMinutes:0},liveControlEnabled:false,serverTime:stamp});

test("the browser status boundary retains verified preview revision, timestamp and bracketed frames",()=>{
  const state=parseObservatoryState(fixture()),request=previewRequestFor(state,false,Date.parse(stamp));
  assert.ok(request); assert.equal(request.revision,revision); assert.equal(request.observedAt,stamp);
  assert.equal(request.frameStart,4); assert.equal(request.frameEnd,5);
});

test("malformed preview manifests fail closed at the browser boundary",()=>{
  for(const fields of [{previewEnabled:"true"},{previewRevision:"wrong"},{previewObservedAt:"yesterday"},{previewFrames:1000000},{previewFrameStart:0}]){
    const value=fixture(); assert.throws(()=>parseObservatoryState({...value,run:{...value.run,...fields}}),/invalid status response/);
  }
});

test("a legacy run without a verified manifest never triggers a preview image read",()=>{
  const value=fixture(); const {previewAvailable,previewFresh,previewObservedAt,previewFrameStart,previewFrames,previewRevision,...run}=value.run;
  assert.equal(previewRequestFor(parseObservatoryState({...value,run}),false,Date.parse(stamp)),null);
});

test("an explicitly unavailable live view is preserved and cannot trigger a preview read",()=>{
  const value=fixture(),state=parseObservatoryState({...value,run:{...value.run,previewEnabled:false}});
  assert.equal(state.run?.previewEnabled,false);
  assert.equal(previewRequestFor(state,false,Date.parse(stamp)),null);
});
