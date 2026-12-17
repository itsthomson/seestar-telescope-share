import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { SqliteDatabase } from "../db/sqlite.ts";
import { parseObservatoryState } from "../components/observatory/api-contract.ts";
import { getState } from "../lib/observatory/service.ts";

const id = "e225ffba-d9bc-48ee-93e0-2b9a09d5140a";
const now = Date.parse("2026-11-30T14:37:00Z");
const iso = (value: number) => new Date(value).toISOString();
const config = { GATEWAY_URL: "http://bridge.railway.internal:8080", GATEWAY_TOKEN: "synthetic-capture-metadata-" + "x".repeat(32) };

async function captureState(t: TestContext, metadata: Record<string, unknown>) {
  const db = new SqliteDatabase(":memory:"); t.after(() => db.close());
  db.raw.prepare("INSERT INTO observatory(id,owner_id,owner_email,generation,roof_status,roof_updated_at) VALUES('primary','owner','owner@example.com',0,'open',?)").run(now);
  db.raw.prepare("INSERT INTO runs(id,target_id,requested_by_id,requested_by,state,mode,started_at,ends_at,finished_at,duration_minutes,generation) VALUES(?,'m45','owner','Owner','completed','live',?,?,?,15,0)").run(id, now - 900_000, now, now);
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (url: URL | string | Request, init?: RequestInit) => {
    assert.equal(String(url), "http://bridge.railway.internal:8080/status");
    assert.equal(init?.method, undefined, "gallery metadata must not issue device mutations");
    return Response.json({ connected: false, ready: false, liveControlEnabled: false, observedAt: iso(now),
      run: null, recentRuns: [{ id, state: "completed", startedAt: iso(now - 900_000), finishedAt: iso(now),
        frames: 37, exposureSeconds: 10, captureAvailable: true, previewAvailable: true,
        imageObservedAt: iso(now), imageSource: "native_archive", ...metadata }] });
  });
  const context = { db, now, mode: "live" as const, config,
    user: { id: "owner", name: "Owner", email: "owner@example.com", role: "owner" as const },
    row: db.raw.prepare("SELECT * FROM observatory WHERE id='primary'").get() as NonNullable<Parameters<typeof getState>[0]>["row"] };
  return parseObservatoryState(await getState(context));
}

test("native captures expose real observed progress separately from an unreported image count", async t => {
  const state = await captureState(t, {});
  assert.equal(state.captures.length, 1);
  assert.equal(state.captures[0].frames, 0, "native JPEG frame count is not inferred from session progress");
  assert.equal(state.captures[0].observedFrames, 37);
  assert.equal(state.captures[0].imageSource, "native_archive");
  assert.equal(state.connection.status, "disconnected", "saved session evidence survives a released connection");
});

test("a saved preview keeps its exact frame count even when the session advanced later", async t => {
  const state = await captureState(t, { imageSource: "verified_preview", imageFrames: 7 });
  assert.equal(state.captures[0].frames, 7);
  assert.equal(state.captures[0].observedFrames, 37);
});

test("missing progress is not replaced by the requested duration or an estimated frame count", async t => {
  const state = await captureState(t, { frames: 0 });
  assert.equal(state.captures[0].durationSeconds, 900);
  assert.equal(state.captures[0].frames, 0);
  assert.equal(state.captures[0].observedFrames, undefined);
});

test("the browser rejects malformed observed-frame evidence", async t => {
  const state = await captureState(t, {});
  for (const observedFrames of [0, -1, 1.5, Infinity, 100_000_001, "37"]) {
    assert.throws(() => parseObservatoryState({ ...state, captures: [{ ...state.captures[0], observedFrames }] }), /invalid status/);
  }
});
