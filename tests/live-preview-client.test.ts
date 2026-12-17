import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { LivePreviewStream, MAX_PREVIEW_BYTES, previewRequestFor, readLivePreview, type PreviewImage, type PreviewRequest, type PreviewState } from "../components/observatory/live-preview.ts";

const id = "11111111-1111-4111-8111-111111111111", otherId = "22222222-2222-4222-8222-222222222222";
const jpeg = new Uint8Array([255,216,255,224,0,16,255,217]);
const hash = createHash("sha256").update(jpeg).digest("hex"), otherHash = "a".repeat(64);
const observedAt = "2026-11-29T03:01:00.000Z";
const baseNow = Date.parse(observedAt);
const request: PreviewRequest = {runId:id,url:`/api/observatory/preview?runId=${id}&revision=${hash}`,revision:hash,observedAt,frameStart:4,frameEnd:5};
const image = (value: PreviewRequest): PreviewImage => ({...value,blob:new Blob([jpeg],{type:"image/jpeg"})});
const second = {...request,revision:otherHash,observedAt:"2026-11-29T03:01:05.000Z",frameStart:5,frameEnd:6};
const headers = () => ({"content-type":"image/jpeg","content-length":String(jpeg.length),"x-seestar-run-id":id,
  "x-seestar-preview-sha256":hash,"x-seestar-preview-observed-at":observedAt,"x-seestar-preview-frame-start":"4",
  "x-seestar-preview-frame-end":"5","x-seestar-preview-fresh":"true"});
const signal = new AbortController().signal;
const asFetch = (callback: (url: string | URL | Request, init?: RequestInit) => Promise<Response>) => callback as typeof fetch;
const status = () => ({mode:"live" as const,connection:{status:"connected" as const,detail:"Connected",checkedAt:observedAt},run:{
  id,targetId:"m45",targetName:"Pleiades",requestedBy:"Observer",state:"stacking" as const,durationMinutes:5,
  startedAt:"2026-11-29T03:00:00.000Z",endsAt:"2026-11-29T03:05:00.000Z",elapsedSeconds:60,remainingSeconds:240,
  frames:6,exposureSeconds:10,mode:"live" as const,generation:7,previewUrl:request.url,
  previewEnabled:true,previewAvailable:true,previewFresh:true,previewObservedAt:observedAt,previewFrameStart:4,previewFrames:5,previewRevision:hash,
}});

test("only a fresh owned live stack can authorize a preview read", () => {
  assert.deepEqual(previewRequestFor(status(),false,baseNow),request);
  assert.equal(previewRequestFor(null,false,baseNow),null);
  assert.equal(previewRequestFor(status(),true,baseNow),null);
  assert.equal(previewRequestFor({...status(),mode:"simulator"},false,baseNow),null);
  assert.equal(previewRequestFor({...status(),connection:{...status().connection,status:"disconnected"}},false,baseNow),null);
  for (const change of [{state:"unknown" as const},{state:"focusing" as const},{previewEnabled:false},{previewAvailable:false},{previewFresh:false},
    {previewRevision:"bad"},{previewObservedAt:"2026-11-29T02:59:00.000Z"},{previewFrames:3},{previewFrameStart:0},
    {previewUrl:"https://example.test/image.jpg"},{previewUrl:`/api/observatory/preview?runId=${otherId}&revision=${hash}`},
    {previewUrl:`https://observatory.invalid${request.url}`},{previewUrl:`//observatory.invalid${request.url}`},
    {previewUrl:`/\\observatory.invalid${request.url}`},{previewUrl:`${request.url}&url=https://example.test`},
    {previewUrl:`${request.url}&runId=${id}`}]) {
    assert.equal(previewRequestFor({...status(),run:{...status().run,...change}},false,baseNow),null);
  }
  const {previewEnabled,...legacyRun}=status().run;
  assert.deepEqual(previewRequestFor({...status(),run:legacyRun},false,baseNow),request,"a missing capability flag remains compatible with a complete fresh proof");
});

test("a stale snapshot's freshness expires by clock age even without another status response",()=>{
  assert.deepEqual(previewRequestFor(status(),false,baseNow+95_000),request);
  assert.equal(previewRequestFor(status(),false,baseNow+95_001),null);
  assert.deepEqual(previewRequestFor(status(),false,baseNow-5_000),request);
  assert.equal(previewRequestFor(status(),false,baseNow-5_001),null);
  assert.equal(previewRequestFor(status(),false,Number.NaN),null);
});

test("preview reads require body-bound run, revision, timestamp and frame metadata", async () => {
  let calls = 0;
  const result = await readLivePreview(request,signal,asFetch(async (url,options) => {
    calls++; assert.equal(url,request.url); assert.equal(options?.credentials,"same-origin");
    assert.equal(options?.cache,"no-store"); assert.equal(options?.redirect,"error");
    return new Response(jpeg,{headers:headers()});
  }));
  assert.equal(calls,1); assert.ok(result); assert.equal(result.frameStart,4); assert.equal(result.frameEnd,5);
  assert.equal(result.revision,hash); assert.deepEqual(new Uint8Array(await result.blob.arrayBuffer()),jpeg);
  for (const change of [{"x-seestar-run-id":otherId},{"x-seestar-preview-sha256":otherHash},
    {"x-seestar-preview-observed-at":"2026-11-29T03:01:01.000Z"},{"x-seestar-preview-frame-end":"6"},
    {"x-seestar-preview-frame-start":"3"},{"x-seestar-preview-fresh":"false"}]) {
    assert.equal(await readLivePreview(request,signal,asFetch(async () => new Response(jpeg,{headers:{...headers(),...change}}))),null);
  }
});

test("missing, oversized, non-JPEG and digest-mismatched images never become a displayed stack", async () => {
  const responses = [new Response("",{status:404}),new Response("",{status:503}),new Response(jpeg,{headers:{"content-type":"image/jpeg"}}),
    new Response(jpeg,{headers:{...headers(),"content-length":String(MAX_PREVIEW_BYTES+1)}}),
    new Response(new Uint8Array([255,216,255,9,0,16,255,217]),{headers:headers()}),
    new Response(new Uint8Array([1,2,3,4,5,6,7,8]),{headers:headers()}),new Response(jpeg,{headers:{...headers(),"content-length":"9"}})];
  for (const response of responses) assert.equal(await readLivePreview(request,signal,asFetch(async()=>response)),null);
  let cancelled=false;
  const streamed=new ReadableStream<Uint8Array>({start(controller){controller.enqueue(new Uint8Array(MAX_PREVIEW_BYTES+1));},cancel(){cancelled=true;}});
  const streamedHeaders=new Headers(headers()); streamedHeaders.delete("content-length");
  assert.equal(await readLivePreview(request,signal,asFetch(async()=>new Response(streamed,{headers:streamedHeaders}))),null);
  assert.equal(cancelled,true,"an undeclared oversized response must stop reading at the byte cap");
});

test("one request stays in flight and a successful revision is not fetched again", async () => {
  let now=baseNow,calls=0,resolve!: (value: PreviewImage|null)=>void;
  let state: PreviewState = {runId:"",image:null,loading:false,unavailable:false};
  const stream = new LivePreviewStream({now:()=>now,publish:value=>{state=value;},prepare:async()=>"blob:first",release:()=>{},
    load:async()=>{calls++;return new Promise<PreviewImage|null>(done=>{resolve=done;});}});
  stream.update(id,request); const pending=stream.tick(); await stream.tick(); assert.equal(calls,1);
  resolve(image(request)); await pending; assert.equal(state.image?.revision,hash);
  now=baseNow+30_000; await stream.tick(); assert.equal(calls,1); stream.close();
});

test("unchanged JPEG bytes with a newer manifest still verify timestamp and frame progression", async () => {
  let now=baseNow,calls=0; let state:PreviewState={runId:"",image:null,loading:false,unavailable:false};
  const stream=new LivePreviewStream({now:()=>now,publish:value=>{state=value;},load:async value=>{calls++;return image(value);},prepare:async()=>`blob:${calls}`,release:()=>{}});
  stream.update(id,request); await stream.tick();
  const later={...request,observedAt:second.observedAt,frameStart:5,frameEnd:6};
  now=baseNow+5000; stream.update(id,later); await stream.tick();
  assert.equal(calls,2); assert.equal(state.image?.revision,hash); assert.equal(state.image?.observedAt,later.observedAt); assert.equal(state.image?.frameEnd,6);
  now=baseNow+30000; await stream.tick(); assert.equal(calls,2); stream.close();
});

test("a failed next revision retains the old stack and retries at a bounded cadence", async () => {
  let now=baseNow,calls=0,fail=false;
  let state: PreviewState = {runId:"",image:null,loading:false,unavailable:false}; const released:string[]=[];
  const stream = new LivePreviewStream({now:()=>now,publish:value=>{state=value;},prepare:async()=>`blob:${calls}`,release:src=>released.push(src),
    load:async value=>{calls++;return fail?null:image(value);}});
  stream.update(id,request); await stream.tick(); const old=state.image;
  stream.update(id,second); now=baseNow+4999; await stream.tick(); assert.equal(calls,1);
  now=baseNow+5000; fail=true; await stream.tick(); assert.equal(calls,2); assert.deepEqual(state.image,old); assert.equal(state.unavailable,true); assert.deepEqual(released,[]);
  now=baseNow+19999; await stream.tick(); assert.equal(calls,2);
  now=baseNow+20000; fail=false; await stream.tick(); assert.equal(calls,3); assert.equal(state.image?.revision,otherHash); assert.deepEqual(released,["blob:1"]);
  stream.close();
});

test("losing eligibility stops reads while retaining the same run's last verified image", async () => {
  let now=baseNow,calls=0; let state:PreviewState={runId:"",image:null,loading:false,unavailable:false}; const released:string[]=[];
  const stream=new LivePreviewStream({now:()=>now,publish:value=>{state=value;},prepare:async()=>"blob:good",release:src=>released.push(src),load:async value=>{calls++;return image(value);}});
  stream.update(id,request); await stream.tick(); stream.update(id,null); now=baseNow+50_000; await stream.tick();
  assert.equal(calls,1); assert.equal(state.image?.src,"blob:good"); assert.deepEqual(released,[]);
  stream.update("",null); assert.equal(state.image,null); assert.deepEqual(released,["blob:good"]); stream.close();
});

test("pausing for a pending control command aborts a read before its old response can replace the held stack",async()=>{
  let now=baseNow,calls=0,resolve!: (value:PreviewImage|null)=>void,fetchSignal:AbortSignal|undefined;
  let state:PreviewState={runId:"",image:null,loading:false,unavailable:false};
  const stream=new LivePreviewStream({now:()=>now,publish:value=>{state=value;},prepare:async()=>"blob:good",release:()=>{},
    load:async(value,signal)=>{calls++;if(calls===1)return image(value);fetchSignal=signal;return new Promise<PreviewImage|null>(done=>{resolve=done;});}});
  stream.update(id,request);await stream.tick();now=baseNow+5000;stream.update(id,second);const pending=stream.tick();
  assert.equal(state.loading,true);stream.update(id,null);
  assert.equal(fetchSignal?.aborted,true);assert.equal(state.loading,false);assert.equal(state.image?.revision,hash);
  resolve(image(second));await pending;await stream.tick();
  assert.equal(calls,2);assert.equal(state.image?.revision,hash);stream.close();
});

test("clock expiry stops stale retries and aborts an aged in-flight snapshot without clearing the good image",async()=>{
  let now=baseNow,calls=0,resolve!: (value:PreviewImage|null)=>void,fetchSignal:AbortSignal|undefined;
  let state:PreviewState={runId:"",image:null,loading:false,unavailable:false};
  const stream=new LivePreviewStream({now:()=>now,publish:value=>{state=value;},prepare:async()=>"blob:good",release:()=>{},
    load:async(value,signal)=>{calls++;if(calls===1)return image(value);fetchSignal=signal;return new Promise<PreviewImage|null>(done=>{resolve=done;});}});
  stream.update(id,request);await stream.tick();now=baseNow+5000;stream.update(id,second);const pending=stream.tick();
  now=baseNow+100001;await stream.tick();assert.equal(fetchSignal?.aborted,true);
  resolve(image(second));await pending;assert.equal(state.image?.revision,hash);assert.equal(state.loading,false);
  stream.update(id,second);await stream.tick();assert.equal(calls,2,"even a repeated old status snapshot cannot restart expired reads");
  stream.close();
});

test("a late reply from another run cannot replace the current stack", async () => {
  let resolve!: (value:PreviewImage|null)=>void; let state:PreviewState={runId:"",image:null,loading:false,unavailable:false};
  const other={...second,runId:otherId,url:`/api/observatory/preview?runId=${otherId}&revision=${otherHash}`};
  const stream=new LivePreviewStream({now:()=>baseNow,publish:value=>{state=value;},prepare:async()=>"blob:current",release:()=>{},
    load:async value=>value.runId===id?new Promise<PreviewImage|null>(done=>{resolve=done;}):image(value)});
  stream.update(id,request); const pending=stream.tick(); stream.update(otherId,other); await stream.tick();
  resolve(image(request)); await pending; assert.equal(state.runId,otherId); assert.equal(state.image?.revision,otherHash); stream.close();
});

test("a failed decode keeps the last good image and a late prepared URL is reclaimed", async () => {
  let now=baseNow,fail=false,delay=false,resolve!: (value:string)=>void; const released:string[]=[];
  let state:PreviewState={runId:"",image:null,loading:false,unavailable:false};
  const stream=new LivePreviewStream({now:()=>now,publish:value=>{state=value;},load:async value=>image(value),release:src=>released.push(src),
    prepare:async()=>{if(fail)throw new Error("decode");return delay?new Promise<string>(done=>{resolve=done;}):"blob:good";}});
  stream.update(id,request); await stream.tick(); fail=true; now=baseNow+5000; stream.update(id,second); await stream.tick();
  assert.equal(state.image?.src,"blob:good"); assert.equal(state.unavailable,true); assert.deepEqual(released,[]);
  fail=false; delay=true; now=baseNow+20000; const pending=stream.tick(); await Promise.resolve();
  stream.update(otherId,null); resolve("blob:late"); await pending;
  assert.equal(state.image,null); assert.deepEqual(released,["blob:good","blob:late"]); stream.close();
});
