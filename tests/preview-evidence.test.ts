import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { gatewayRun, GatewayError, previewEvidence, readGatewayImage } from "../lib/observatory/gateway.ts";

const id="15f63267-076a-4b46-ae14-29cb23310f43";
const bytes=Buffer.from([0xff,0xd8,0xff,0x01,0x02,0xff,0xd9]);
const revision=createHash("sha256").update(bytes).digest("hex");
const config={GATEWAY_URL:"http://telescope.railway.internal:8080",GATEWAY_TOKEN:"synthetic-preview-token-"+"x".repeat(32)};
const stamp=()=>new Date(Date.now()-1000).toISOString();
const headers=(observedAt=stamp())=>new Headers({"content-type":"image/jpeg","x-seestar-run-id":id,"x-seestar-preview-sha256":revision,
  "x-seestar-preview-observed-at":observedAt,"x-seestar-preview-frame-start":"3","x-seestar-preview-frame-end":"4","x-seestar-preview-fresh":"true"});
const protocol=(error:unknown)=>error instanceof GatewayError&&error.kind==="protocol";

test("preview response binds its exact owned revision, JPEG bytes, timestamp and frame interval",async()=>{
  const observedAt=stamp();
  const image=await readGatewayImage(config,"preview",id,(async(url,init)=>{
    assert.equal(String(url),`http://telescope.railway.internal:8080/preview?runId=${id}&revision=${revision}`);
    assert.equal((init?.headers as Record<string,string>).authorization,`Bearer ${config.GATEWAY_TOKEN}`);
    return new Response(bytes,{headers:headers(observedAt)});
  }) as typeof fetch,revision);
  assert.deepEqual(image.preview,{runId:id,revision,observedAt,frameStart:3,frameEnd:4,fresh:true});
  assert.deepEqual(Buffer.from(image.bytes),bytes);
  assert.equal("imageFrames" in image,false,"an interval is not an exact pixel frame count");
});

test("invalid or mixed preview evidence cannot be paired with an image",async()=>{
  for(const [key,value] of [["x-seestar-run-id","aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"],["x-seestar-preview-sha256","f".repeat(64)],
    ["x-seestar-preview-frame-start","5"],["x-seestar-preview-frame-start","0"],["x-seestar-preview-frame-end","1000000"],
    ["x-seestar-preview-observed-at","1"],["x-seestar-preview-observed-at",new Date(Date.now()+60000).toISOString()],
    ["x-seestar-preview-fresh","True"]]){
    const bad=headers();bad.set(key,value);
    await assert.rejects(()=>readGatewayImage(config,"preview",id,(async()=>new Response(bytes,{headers:bad})) as typeof fetch,revision),protocol,key);
  }
  const missing=headers();missing.delete("x-seestar-preview-frame-start");
  assert.throws(()=>previewEvidence(missing,{runId:id,revision}),protocol);
  await assert.rejects(()=>readGatewayImage(config,"preview",id,(async()=>new Response(Buffer.concat([bytes,Buffer.from([1])]),{headers:headers()})) as typeof fetch,revision),protocol);
  await assert.rejects(()=>readGatewayImage(config,"preview",id,(async()=>new Response(bytes,{headers:{"content-type":"image/jpeg"}})) as typeof fetch,revision),protocol);
});

test("old verified previews remain explicitly stale and native archive reads retain their existing format",async()=>{
  const old=headers(new Date(Date.now()-200000).toISOString());
  assert.throws(()=>previewEvidence(old,{runId:id,revision}),protocol);
  old.set("x-seestar-preview-fresh","false");
  assert.equal(previewEvidence(old,{runId:id,revision})?.fresh,false);
  const archive=await readGatewayImage(config,"preview",id,(async()=>new Response(bytes,{headers:{"content-type":"image/jpeg"}})) as typeof fetch);
  assert.equal(archive.preview,undefined);
});

test("status preview metadata is bounded and normalized independently of observing progress",()=>{
  const now=Date.now(),observedAt=new Date(now-1000).toISOString();
  const raw={id,state:"stacking",startedAt:new Date(now-60000).toISOString(),frames:12,previewAvailable:true,
    previewFresh:true,previewObservedAt:observedAt.replace("Z","+00:00"),previewFrames:4,previewFrameStart:3,previewRevision:revision};
  const run=gatewayRun(raw)!;
  assert.equal(run.frames,12);assert.equal(run.previewFrames,4);assert.equal(run.previewFrameStart,3);
  assert.equal(run.previewObservedAt,observedAt);assert.equal(run.previewFresh,true);
  for(const values of [{previewRevision:"bad"},{previewFrameStart:5},{previewFrames:0},{previewObservedAt:"1"},{previewObservedAt:new Date(now-120000).toISOString()}]){
    assert.equal(gatewayRun({...raw,...values})?.previewRevision,undefined);
  }
  const stale=gatewayRun({...raw,startedAt:new Date(now-300000).toISOString(),previewObservedAt:new Date(now-200000).toISOString()})!;
  assert.equal(stale.previewRevision,revision);assert.equal(stale.previewFresh,false);
});
