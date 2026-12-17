import test from "node:test";
import assert from "node:assert/strict";
import { captureFrames, connectedObservingDetail, connectionFailureDetail, connectGateway, gatewayRun, GatewayError, gatewayOrigin, readGatewayImage, readGatewayLatestImage, readGatewayStatus, sendGatewayCommand } from "../lib/observatory/gateway.ts";

const secret = "private-gateway-token-keep-this-server-side";
const config = { GATEWAY_URL: "http://telescope.railway.internal:8080",GATEWAY_TOKEN:secret };
const id = "7b956ea1-8f39-4f9a-8d31-2852ca47f41d";
const asFetch = (callback: (url: string | URL | Request,init?: RequestInit)=>Promise<Response>) => callback as typeof fetch;
const json = (body: unknown,status=200) => new Response(JSON.stringify(body),{ status,headers:{"content-type":"application/json"} });

test("connection failures explain fixed telescope checks without echoing upstream data", () => {
  assert.match(connectionFailureDetail("telescope_disconnected"), /offline/);
  assert.match(connectionFailureDetail("device_clock_mismatch"), /clock/);
  assert.match(connectionFailureDetail("site_mismatch"), /location/);
  assert.match(connectionFailureDetail("upstream_unavailable"), /adapter/);
  assert.match(connectionFailureDetail("telescope_connecting"), /Connecting/);
  assert.equal(connectionFailureDetail(secret), connectionFailureDetail());
  assert.equal(connectionFailureDetail("__proto__"), connectionFailureDetail());
});

test("connect accepts only an acknowledged starting or running lifecycle and never retries",async()=>{
  for(const state of ["starting","running"]){
    let calls=0;
    await connectGateway(config,asFetch(async(url,init)=>{
      calls++;assert.equal(String(url),"http://telescope.railway.internal:8080/session");
      assert.equal(init?.method,"POST");assert.deepEqual(JSON.parse(String(init?.body)),{type:"connect"});
      return json({ok:true,bridge:{state}});
    }));
    assert.equal(calls,1);
  }
  for(const body of [{ok:false,bridge:{state:"unknown"}},{ok:true,bridge:{state:"stopping"}},{ok:true},{}]){
    let calls=0;
    await assert.rejects(()=>connectGateway(config,asFetch(async()=>{calls++;return json(body);})),(error:unknown)=>error instanceof GatewayError&&error.kind==="protocol");
    assert.equal(calls,1);
  }
  let calls=0;
  await assert.rejects(()=>connectGateway(config,asFetch(async()=>{calls++;return json({ok:false},409);})),(error:unknown)=>error instanceof GatewayError&&error.httpStatus===409);
  assert.equal(calls,1);
});

test("missing Starfront network configuration stays unconfigured without exposing private settings or enabling control",async()=>{
  const now = new Date().toISOString();
  for (const bridgeState of ["unconfigured","starting","stopped"]) {
    const status = await readGatewayStatus(config,asFetch(async()=>json({connected:true,observedAt:now,ready:true,liveControlEnabled:true,reason:"starfront_network_required",bridge:{state:bridgeState,wireguardConfig:secret},wireguardConfig:secret,run:null})));
    assert.equal(status.reason,"starfront_network_required");
    assert.equal(status.connected,false);
    assert.equal(status.ready,false);
    assert.equal(status.liveControlEnabled,false);
    assert.equal(connectionFailureDetail(status.reason),"Starfront network configuration is required.");
    assert.equal(JSON.stringify(status).includes(secret),false);
  }
});

test("connected unknown observing work explains stop confirmation instead of disabled live control",async()=>{
  const now = new Date().toISOString();
  const status = await readGatewayStatus(config,asFetch(async()=>json({connected:true,observedAt:now,ready:false,reason:"ready",liveControlEnabled:true,run:{id,state:"unknown",startedAt:now}})));
  assert.equal(connectedObservingDetail(status,true), "Telescope connected. The current observation requires stop confirmation before another can start.");
  assert.equal(connectedObservingDetail({...status,run:null,ready:true},true), "Telescope connected.");
  assert.match(connectedObservingDetail({...status,run:null,liveControlEnabled:false},true), /live observing is not enabled/);
});

test("owned observation without a confirmed stage stays observing instead of becoming unknown",async()=>{
  const now = new Date().toISOString();
  const run = {id,state:"observing",startedAt:now,frames:0,exposureSeconds:0,previewAvailable:false,captureAvailable:false};
  const status = await readGatewayStatus(config,asFetch(async()=>json({connected:true,observedAt:now,ready:true,reason:"ready",liveControlEnabled:true,run,recentRuns:[run]})));
  assert.equal(status.run?.state,"observing");
  assert.equal(status.recentRuns[0].state,"observing");
  assert.equal(status.run?.frames,0);
  assert.equal(status.run?.previewAvailable,false);
  assert.equal(connectedObservingDetail(status,true),"Telescope connected.");
});

test("private gateway URLs permit Railway and loopback HTTP but reject public plaintext and embedded credentials",()=>{
  for (const GATEWAY_URL of ["http://telescope.railway.internal:8080","http://127.0.0.1:8080","http://localhost:8080","http://[::1]:8080","https://scope.example"]) assert.ok(gatewayOrigin({...config,GATEWAY_URL}));
  for (const GATEWAY_URL of ["http://public.example","http://railway.internal.evil.example","http://notrailway.internal","https://user:pass@scope.example","https://scope.example/path","https://scope.example/?secret=x","ftp://localhost"]) assert.equal(gatewayOrigin({...config,GATEWAY_URL}),null);
  assert.equal(gatewayOrigin({...config,GATEWAY_TOKEN:"short"}),null);
});

test("gateway telemetry carries only normalized actual run metadata and server-only authorization",async()=>{
  const now = new Date().toISOString();
  const run = { id,state:"stacking",startedAt:now,finishedAt:null,frames:12,exposureSeconds:10,previewAvailable:true,captureAvailable:false,password:"upstream-private-data" };
  const status = await readGatewayStatus(config,asFetch(async(url,init)=>{
    assert.equal(String(url),"http://telescope.railway.internal:8080/status");
    assert.equal((init?.headers as Record<string,string>).authorization,`Bearer ${secret}`);
    assert.equal(init?.redirect,"error"); assert.equal(init?.cache,"no-store"); assert.ok(init?.signal);
    return json({connected:true,observedAt:now,ready:true,liveControlEnabled:true,roof:{state:"open",observedAt:now,checkedAt:now,reason:"safe",scope:"observatory",monitorIds:[1,2,3,4,5,6,7,8,9,10,15,16,17,18,19,20],monitorId:null},bridge:{state:"running"},run,recentRuns:[run,{...run,id:"not-a-uuid"}]});
  }));
  assert.equal(status.run?.frames,12); assert.equal(status.run?.exposureSeconds,10); assert.equal(status.recentRuns.length,1);
  assert.ok(status.roof); assert.equal("monitorId" in status.roof,false);
  assert.equal(status.roof?.checkedAt,now); assert.equal(status.roof?.reason,"safe"); assert.equal(status.roof?.sensorUpdatedAt,undefined);
  assert.equal(JSON.stringify(status).includes(secret),false); assert.equal(JSON.stringify(status).includes("upstream-private-data"),false);
});
test("legacy missing-assignment telemetry becomes neutral unavailable status without building state",async()=>{
  const now=new Date().toISOString();
  const status=await readGatewayStatus(config,asFetch(async()=>json({connected:true,observedAt:now,ready:false,liveControlEnabled:false,roof:{state:"unknown",observedAt:null,checkedAt:null,monitorId:null,reason:"missing_roof_assignment"}})));
  assert.equal(status.roof?.state,"unknown"); assert.equal(status.roof?.reason,"roof_feed_unavailable");
  assert.equal(status.roof?.checkedAt,null); assert.equal("monitorId" in status.roof!,false);
});

test("a definite gateway rejection is different from an ambiguous network or malformed response",async()=>{
  const rejected = await sendGatewayCommand(config,{requestId:id,type:"start"},asFetch(async()=>json({accepted:false,status:"rejected",error:{code:"roof_unsafe",message:secret}},409)));
  assert.deepEqual(rejected,{accepted:false,status:"rejected",error:{code:"roof_unsafe"}});
  for (const fetcher of [asFetch(async()=>{throw new Error(secret);}),asFetch(async()=>new Response(secret)),asFetch(async()=>json({accepted:true},200))]) {
    await assert.rejects(sendGatewayCommand(config,{requestId:id,type:"start"},fetcher),error=>error instanceof GatewayError && !error.message.includes(secret));
  }
});

test("live image proxy checks real file signatures and returns actual JPEG or FITS bytes",async()=>{
  const jpeg = new Uint8Array([255,216,255,224,0,16,255,217]);
  const image = await readGatewayImage(config,"preview",id,asFetch(async()=>new Response(jpeg,{headers:{"content-type":"image/jpeg"}})));
  assert.deepEqual(image.bytes,jpeg); assert.equal(image.extension,"jpg");
  const fits = new TextEncoder().encode("SIMPLE  =                    T".padEnd(2880," "));
  const capture = await readGatewayImage(config,"capture",id,asFetch(async()=>new Response(fits,{headers:{"content-type":"application/fits"}})));
  assert.deepEqual(capture.bytes,fits); assert.equal(capture.extension,"fits");
  for (const [kind,type,body] of [["preview","text/html","<script>private</script>"],["preview","image/jpeg","not-a-jpeg"],["preview","application/fits",fits]] as const) {
    await assert.rejects(readGatewayImage(config,kind,id,asFetch(async()=>new Response(body,{headers:{"content-type":type}}))),GatewayError);
  }
});

test("gateway responses cannot allocate unbounded JSON or image buffers",async()=>{
  await assert.rejects(readGatewayStatus(config,asFetch(async()=>new Response("{}",{headers:{"content-length":"1048577"}}))),GatewayError);
  await assert.rejects(readGatewayImage(config,"preview",id,asFetch(async()=>new Response("x",{headers:{"content-type":"image/jpeg","content-length":"16777217"}}))),GatewayError);
});
test("latest saved image is an authenticated read-only archive JPEG with bounded safe metadata",async()=>{
  const jpeg = new Uint8Array([255,216,255,224,0,16,255,217]);
  const image = await readGatewayLatestImage(config,asFetch(async(url,init)=>{
    assert.equal(String(url),"http://telescope.railway.internal:8080/latest-image");
    assert.equal(init?.method,undefined); assert.equal(init?.body,undefined);
    assert.equal((init?.headers as Record<string,string>).authorization,`Bearer ${secret}`);
    return new Response(jpeg,{headers:{"content-type":"image/jpeg","x-seestar-image-name":"M31-20261125.jpg","last-modified":"Wed, 25 Nov 2026 02:00:00 GMT"}});
  }));
  assert.deepEqual(image.bytes,jpeg); assert.equal(image.imageName,"M31-20261125.jpg"); assert.equal(image.lastModified,"Wed, 25 Nov 2026 02:00:00 GMT");
  const malformed = await readGatewayLatestImage(config,asFetch(async()=>new Response(jpeg,{headers:{"content-type":"image/jpeg","x-seestar-image-name":"../../private.jpg","last-modified":"invalid"}})));
  assert.equal(malformed.imageName,undefined); assert.equal(malformed.lastModified,undefined);
  await assert.rejects(readGatewayLatestImage(config,asFetch(async()=>new Response("not a photo",{headers:{"content-type":"image/jpeg"}}))),GatewayError);
});

test("only the known empty-gallery response becomes an empty shared image", async () => {
  const empty = asFetch(async () => json({ error: { code: "image_unavailable" } }, 404));
  await assert.rejects(readGatewayLatestImage(config, empty), error => error instanceof GatewayError && error.code === "image_empty");
  for (const fetcher of [
    asFetch(async () => json({ error: { code: "not_found" } }, 404)),
    asFetch(async () => new Response("upstream failure", { status: 404 })),
    asFetch(async () => new Response("x", { status: 404, headers: { "content-length": "4097" } })),
    asFetch(async () => json({ error: { code: "image_unavailable" } }, 503)),
  ]) {
    await assert.rejects(readGatewayLatestImage(config, fetcher), error => error instanceof GatewayError && error.code !== "image_empty");
  }
});


test("saved-image provenance retains exact image frames without borrowing later run progress", () => {
  const now = new Date().toISOString();
  const base = { id, state: "stopped", startedAt: now, frames: 40, exposureSeconds: 10, previewAvailable: true, captureAvailable: true, imageObservedAt: now };
  const preview = gatewayRun({ ...base, imageSource: "verified_preview", imageFrames: 7 })!;
  assert.equal(preview.imageSource, "verified_preview");
  assert.equal(preview.imageFrames, 7);
  assert.equal(captureFrames(preview), 7);
  assert.equal(captureFrames(gatewayRun({ ...base, imageSource: "verified_preview" })!), 0);
  assert.equal(captureFrames(gatewayRun({ ...base, imageSource: "native_archive" })!), 0);
  assert.equal(captureFrames(gatewayRun(base)!), 40);
  for (const imageFrames of [-1, 1.5, Infinity, 100_000_001, "7"]) {
    const run = gatewayRun({ ...base, imageSource: "verified_preview", imageFrames })!;
    assert.equal(run.imageFrames, undefined);
    assert.equal(captureFrames(run), 0);
  }
  const unknown = gatewayRun({ ...base, imageSource: "untrusted-value", imageFrames: 7 })!;
  assert.equal(unknown.imageSource, undefined);
  assert.equal(unknown.imageFrames, undefined);
});
