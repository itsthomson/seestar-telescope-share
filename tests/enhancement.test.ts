import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { CaptureEnhancer, ENHANCEMENT_VERSION, EnhancementError, MAX_IMAGE_BYTES, enhancedCaptureRequest, processCaptureJpeg } from "../lib/observatory/enhancement.ts";

const id = "11111111-1111-4111-8111-111111111111";
async function fixture(cast = true) {
  const raw = Buffer.alloc(64 * 64 * 3);
  for (let pixel = 0; pixel < 64 * 64; pixel++) {
    const star = pixel >= 30 * 64 + 30 && pixel <= 32 * 64 + 32 && pixel % 64 >= 30 && pixel % 64 <= 32;
    raw.set(star ? [230, 230, 230] : cast ? [48, 40, 44] : [40, 40, 40], pixel * 3);
  }
  return sharp(raw, { raw: { width: 64, height: 64, channels: 3 } }).jpeg({ quality: 100, chromaSubsampling: "4:4:4" }).toBuffer();
}
const source = (bytes: Uint8Array) => async () => ({ bytes, contentType: "image/jpeg" });
const errorCode = (code: string) => (error: unknown) => error instanceof EnhancementError && error.code === code;

test("enhancement preserves original bytes and image geometry, reduces sky cast and retains stars", async () => {
  const original = await fixture(), before = Buffer.from(original);
  const result = await processCaptureJpeg(original);
  assert.deepEqual(original, before);
  assert.equal(result.width, 64); assert.equal(result.height, 64);
  const { data } = await sharp(result.bytes).raw().toBuffer({ resolveWithObject: true });
  assert.ok(Math.max(...data.subarray(0, 3)) - Math.min(...data.subarray(0, 3)) <= 3, "background cast is corrected without independently stretching colors");
  assert.ok(data[0] >= 20 && data[0] < 40, "background remains visible and becomes darker");
  const peak = (31 * 64 + 31) * 3;
  assert.ok(data[peak] > 215 && data[peak] < 255, "bright star retains intensity and highlight headroom");
  assert.deepEqual((await processCaptureJpeg(original)).bytes, result.bytes, "the same original has a deterministic derivative");
});

test("invalid, oversized, unsupported and extreme-geometry images fail closed", async () => {
  for (const bytes of [new Uint8Array(), new Uint8Array([255, 216, 255, 217]), new Uint8Array(MAX_IMAGE_BYTES + 1)]) {
    await assert.rejects(() => processCaptureJpeg(bytes), errorCode("unsupported_image"));
  }
  const huge = await sharp({ create: { width: 8193, height: 1, channels: 3, background: "black" } }).jpeg().toBuffer();
  await assert.rejects(() => processCaptureJpeg(huge), errorCode("enhancement_unavailable"));
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "black" } }).png().toBuffer();
  await assert.rejects(() => processCaptureJpeg(png), errorCode("unsupported_image"));
});

test("JPEG orientation is applied to the derivative without modifying the source", async () => {
  const original = await sharp({ create: { width: 12, height: 8, channels: 3, background: "navy" } }).jpeg().withMetadata({ orientation: 6 }).toBuffer();
  const before = Buffer.from(original), result = await processCaptureJpeg(original);
  assert.equal(result.width, 8); assert.equal(result.height, 12); assert.deepEqual(original, before);
  assert.equal((await sharp(result.bytes).metadata()).orientation, undefined);
});

test("cache binds source bytes and processing version, survives a new worker and repairs partial/corrupt output", async () => {
  const directory = await mkdtemp(join(tmpdir(), "seestar-enhance-"));
  try {
    const original = await fixture(), other = await fixture(false);
    let processed = 0;
    const processor = async (bytes: Uint8Array) => { processed++; return processCaptureJpeg(bytes); };
    const first = await new CaptureEnhancer(directory, processor).enhance(source(original));
    const cached = await new CaptureEnhancer(directory, processor).enhance(source(original));
    assert.deepEqual(cached, first); assert.equal(processed, 1);
    const replaced = await new CaptureEnhancer(directory, processor).enhance(source(other));
    assert.notEqual(replaced.originalSha256, first.originalSha256); assert.equal(processed, 2);
    await new CaptureEnhancer(directory, processor, "sky-jpeg-test-next").enhance(source(original));
    assert.equal(processed, 3, "processing version invalidates old derivatives");
    const key = `${ENHANCEMENT_VERSION}-${first.originalSha256}`;
    await writeFile(join(directory, `${key}.jpg`), new Uint8Array([255, 216, 255, 0, 255, 217]));
    const repaired = await new CaptureEnhancer(directory, processor).enhance(source(original));
    assert.deepEqual(repaired, first); assert.equal(processed, 4);
    assert.equal((await readdir(directory)).some(name => name.includes(".tmp")), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("processing admits one source at a time, bounds waiting work, and recovers after failure", async () => {
  const directory = await mkdtemp(join(tmpdir(), "seestar-enhance-queue-"));
  try {
    const bytes = await fixture();
    let release!: () => void, loaded = 0, active = 0, maximum = 0;
    const barrier = new Promise<void>(done => { release = done; });
    const enhancer = new CaptureEnhancer(directory, async value => {
      active++; maximum = Math.max(maximum, active);
      try { await barrier; return await processCaptureJpeg(value); } finally { active--; }
    });
    const load = async () => { loaded++; return { bytes, contentType: "image/jpeg" }; };
    const pending = Array.from({ length: 9 }, () => enhancer.enhance(load));
    await assert.rejects(() => enhancer.enhance(load), errorCode("enhancement_busy"));
    await new Promise<void>(done => setImmediate(done));
    assert.equal(loaded, 1, "queued work does not fetch and retain JPEG bodies");
    release(); await Promise.all(pending);
    assert.equal(maximum, 1); assert.equal(loaded, 9);
    await assert.rejects(() => enhancer.enhance(async () => { throw new Error("source unavailable"); }), /source unavailable/);
    assert.ok((await enhancer.enhance(load)).bytes.byteLength > 0, "failed requests release their queue slot");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("derivative cache evicts old pairs within its budget while preserving unrelated files", async () => {
  const directory = await mkdtemp(join(tmpdir(), "seestar-enhance-budget-"));
  try {
    const original = await fixture(), other = await fixture(false);
    const outputs = await Promise.all([processCaptureJpeg(original), processCaptureJpeg(other)]);
    const budget = Math.max(...outputs.map(output => output.bytes.byteLength)) + 512;
    await writeFile(join(directory, "original.jpg"), original);
    const abandoned = join(directory, `${ENHANCEMENT_VERSION}-${"a".repeat(64)}.${id}.tmp`);
    await writeFile(abandoned, "abandoned temporary");
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    await utimes(abandoned, old, old);
    const enhancer = new CaptureEnhancer(directory, processCaptureJpeg, ENHANCEMENT_VERSION, { budgetBytes: budget });
    const first = await enhancer.enhance(source(original)), second = await enhancer.enhance(source(other));
    const files = (await readdir(directory)).filter(name => name !== "original.jpg");
    assert.equal(files.length, 2);
    assert.ok(files.every(name => name.includes(second.originalSha256)));
    assert.ok(files.every(name => !name.includes(first.originalSha256)));
    let size = 0;
    for (const filename of files) size += (await stat(join(directory, filename))).size;
    assert.ok(size <= budget); assert.deepEqual(await readFile(join(directory, "original.jpg")), original);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("recent atomic-write temporaries count against the cache budget and are left intact", async () => {
  const directory = await mkdtemp(join(tmpdir(), "seestar-enhance-temporary-"));
  try {
    const bytes = await fixture();
    const temporary = `${ENHANCEMENT_VERSION}-${"a".repeat(64)}.${id}.tmp`;
    await writeFile(join(directory, temporary), Buffer.alloc(1024));
    const enhancer = new CaptureEnhancer(directory, processCaptureJpeg, ENHANCEMENT_VERSION, { budgetBytes: 1024 });
    assert.ok((await enhancer.enhance(source(bytes))).bytes.byteLength > 0);
    assert.deepEqual(await readdir(directory), [temporary]);
    assert.equal((await stat(join(directory, temporary))).size, 1024);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("low disk headroom or an unwritable cache still returns the processed JPEG without caching", async () => {
  const directory = await mkdtemp(join(tmpdir(), "seestar-enhance-space-"));
  try {
    const bytes = await fixture();
    const result = await new CaptureEnhancer(directory, processCaptureJpeg, ENHANCEMENT_VERSION, { minimumFreeBytes: Number.MAX_SAFE_INTEGER }).enhance(source(bytes));
    assert.ok(result.bytes.byteLength > 0); assert.deepEqual(await readdir(directory), []);
    const blocked = join(directory, "unwritable-directory");
    await writeFile(blocked, "not a directory");
    assert.deepEqual((await new CaptureEnhancer(blocked).enhance(source(bytes))).bytes, result.bytes);
    assert.equal(await readFile(blocked, "utf8"), "not a directory");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("enhancement endpoint reauthenticates before reading images or cached derivatives", async () => {
  let read = 0, cache = 0;
  const request = new Request(`https://observatory.example/api/observatory/enhanced?id=${id}`);
  const dependencies = { findCapture: async () => { throw new Error("unauthenticated"); }, loadImage: async () => { read++; return { bytes: new Uint8Array(), contentType: "image/jpeg" }; }, enhancer: { enhance: async () => { cache++; throw new Error("cache was read"); } } };
  await assert.rejects(() => enhancedCaptureRequest(request, dependencies), /unauthenticated/);
  assert.equal(read, 0); assert.equal(cache, 0);
  await assert.rejects(() => enhancedCaptureRequest(request, { ...dependencies, findCapture: async () => null }), errorCode("not_found"));
  await assert.rejects(() => enhancedCaptureRequest(request, { ...dependencies, findCapture: async () => ({ mode: "simulator", target_id: "m45" }) }), errorCode("unsupported_image"));
  assert.equal(read, 0); assert.equal(cache, 0);
});

test("enhancement endpoint strictly validates selection and returns distinct provenance and download headers", async () => {
  const original = await fixture(), result = await processCaptureJpeg(original);
  let authenticated = 0;
  const dependencies = { findCapture: async () => { authenticated++; return { mode: "live", target_id: "m45" }; }, loadImage: source(original), enhancer: { enhance: async (load: ReturnType<typeof source>) => { await load(); return { ...result, sha256: "a".repeat(64), originalSha256: "b".repeat(64), version: ENHANCEMENT_VERSION }; } } };
  for (const query of [`id=${id}&id=${id}`, `id=${id}&download=0`, `id=${id}&target=m45`, `id=${id}&v=../../file`, `id=not-a-run`]) {
    await assert.rejects(() => enhancedCaptureRequest(new Request(`https://observatory.example/api/observatory/enhanced?${query}`), dependencies), errorCode("invalid_image_request"));
  }
  assert.equal(authenticated, 0);
  const response = await enhancedCaptureRequest(new Request(`https://observatory.example/api/observatory/enhanced?id=${id}&download=1&v=native_archive-2026-11-30T14:30:00.000Z`), dependencies);
  assert.equal(authenticated, 1);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("content-type"), "image/jpeg");
  assert.match(response.headers.get("content-disposition")!, /m45-seestar-11111111-enhanced.jpg/);
  assert.equal(response.headers.get("x-seestar-image-processing"), ENHANCEMENT_VERSION);
  assert.equal(response.headers.get("x-seestar-original-sha256"), "b".repeat(64));
  assert.equal(response.headers.has("x-seestar-preview-sha256"), false, "processed bytes never carry original live-preview integrity claims");
});
