import assert from "node:assert/strict";
import test from "node:test";
import { readSavedImage, readSavedImageWithFallback } from "../components/observatory/saved-image.ts";

const signal = new AbortController().signal;
const asFetch = (callback: (url: string | URL | Request, init?: RequestInit) => Promise<Response>) => callback as typeof fetch;

test("a confirmed empty shared gallery is separate from an unavailable image", async () => {
  const empty = new Response(JSON.stringify({ code: "image_empty" }), { status: 404 });
  assert.deepEqual(await readSavedImage("/saved", signal, asFetch(async () => empty)), { status: "empty" });
  for (const response of [new Response("", { status: 503 }), new Response("not found", { status: 404 }), new Response(JSON.stringify({ code: "image_unavailable" }), { status: 404 }), new Response("login page")]) {
    assert.deepEqual(await readSavedImage("/saved", signal, asFetch(async () => response)), { status: "unavailable" });
  }
  assert.deepEqual(await readSavedImage("/saved", signal, asFetch(async () => { throw new Error("offline"); })), { status: "unavailable" });
});

test("saved images are fetched once with same-origin credentials and preserve the returned JPEG bytes", async () => {
  const jpeg = new Uint8Array([255, 216, 255, 224, 0, 16, 255, 217]);
  let requests = 0;
  const result = await readSavedImage("/saved", signal, asFetch(async (url, options) => {
    requests++;
    assert.equal(url, "/saved");
    assert.equal(options?.credentials, "same-origin");
    assert.equal(options?.cache, "no-store");
    assert.equal(options?.signal, signal);
    return new Response(jpeg, { headers: { "content-type": "image/jpeg" } });
  }));
  assert.equal(requests, 1);
  assert.equal(result.status, "ready");
  if (result.status === "ready") assert.deepEqual(new Uint8Array(await result.blob.arrayBuffer()), jpeg);
});


test("saved display enhancement falls back only to its original and reports the displayed version", async () => {
  const jpeg = new Uint8Array([255, 216, 255, 224, 255, 217]), requested: string[] = [];
  const fetcher = asFetch(async url => { requested.push(String(url)); return url === "/enhanced" ? new Response("busy", {status:503}) : new Response(jpeg,{headers:{"content-type":"image/jpeg"}}); });
  const fallback = await readSavedImageWithFallback("/enhanced", "/exact-original", signal, fetcher);
  assert.deepEqual(requested,["/enhanced","/exact-original"]); assert.equal(fallback.status,"ready"); assert.equal(fallback.enhanced,false);
  if(fallback.status === "ready")assert.deepEqual(new Uint8Array(await fallback.blob.arrayBuffer()),jpeg);
  requested.length=0;
  const enhanced=await readSavedImageWithFallback("/enhanced","/exact-original",signal,asFetch(async url=>{requested.push(String(url));return new Response(jpeg,{headers:{"content-type":"image/jpeg"}});}));
  assert.equal(enhanced.enhanced,true);assert.deepEqual(requested,["/enhanced"]);
  requested.length=0;
  const original=await readSavedImageWithFallback("/exact-original",undefined,signal,fetcher);
  assert.equal(original.enhanced,false);assert.deepEqual(requested,["/exact-original"]);
});

test("canceling a derivative read prevents a fallback request after the capture changes", async () => {
  const controller=new AbortController();let calls=0;
  const result=await readSavedImageWithFallback("/enhanced","/old-original",controller.signal,asFetch(async()=>{calls++;controller.abort();return new Response("canceled",{status:503});}));
  assert.equal(result.status,"unavailable");assert.equal(result.enhanced,false);assert.equal(calls,1);
});
