import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { SqliteDatabase } from "../db/sqlite.ts";
import { ensurePortalCredentials, login } from "../lib/auth/core.ts";
import { decryptPortalCredentials } from "../lib/auth/credentials.ts";
import { acceptanceConfig, runHardwareAcceptance } from "../scripts/hardware-acceptance.mjs";

const OP = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";
const OTHER_RUN = "33333333-3333-4333-8333-333333333333";
const COOKIE = "q".repeat(43);
// Two synthetic 2x2 RGB JPEGs, generated offline. No telescope image fixture.
const PREVIEW_JPEGS = [
  "ffd8ffe000104a46494600010100000100010000ffdb00430006040506050406060506070706080a100a0a09090a140e0f0c1017141818171416161a1d251f1a1b231c1616202c20232627292a29191f2d302d283025282928ffdb0043010707070a080a130a0a13281a161a2828282828282828282828282828282828282828282828282828282828282828282828282828282828282828282828282828ffc00011080002000203012200021101031101ffc4001500010100000000000000000000000000000008ffc40014100100000000000000000000000000000000ffc4001501010100000000000000000000000000000304ffc40014110100000000000000000000000000000000ffda000c03010002110311003f009b005007ffd9",
  "ffd8ffe000104a46494600010100000100010000ffdb00430006040506050406060506070706080a100a0a09090a140e0f0c1017141818171416161a1d251f1a1b231c1616202c20232627292a29191f2d302d283025282928ffdb0043010707070a080a130a0a13281a161a2828282828282828282828282828282828282828282828282828282828282828282828282828282828282828282828282828ffc00011080002000203012200021101031101ffc4001500010100000000000000000000000000000007ffc40014100100000000000000000000000000000000ffc40014010100000000000000000000000000000005ffc40014110100000000000000000000000000000000ffda000c03010002110311003f008e005c63ffd9",
].map(hex => Buffer.from(hex, "hex"));
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
type Reply = { status: number; headers: Record<string, string | string[]>; bytes: Buffer };
type Request = { path: string; port: number; headers: Record<string, string>; body?: Record<string, unknown>; limit: number; timeoutMs: number };
const reply = (value: unknown, status = 200, headers: Reply["headers"] = {}): Reply => ({ status, headers, bytes: Buffer.from(JSON.stringify(value)) });

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "hardware-acceptance-"));
  const filename = join(directory, "portal.sqlite");
  const db = new SqliteDatabase(filename);
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  const clock = { at: Date.parse("2026-11-27T23:00:00.000Z") };
  const encryptionKey = randomBytes(32).toString("hex");
  const config = { encryptionKey, legacyOwner: null };
  const portal = await ensurePortalCredentials(db, config, clock.at);
  const pair = decryptPortalCredentials(config, portal);
  await login(db, config, pair.ownerPassword, { kind: "owner", now: clock.at });
  const environment = { NODE_ENV: "production", OBSERVATORY_MODE: "live", LIVE_CONTROL_ENABLED: "true", PORT: "3000",
    APP_ORIGIN: "https://observatory.example.test", DB_PATH: filename, GATEWAY_TOKEN: encryptionKey,
    HARDWARE_ACCEPTANCE_OPERATION_ID: OP, HARDWARE_ACCEPTANCE_TARGET_ID: "m45",
    HARDWARE_ACCEPTANCE_NOT_BEFORE: new Date(clock.at).toISOString(),
    HARDWARE_ACCEPTANCE_EXPIRES_AT: new Date(clock.at + 12 * 60_000).toISOString() };
  const output: unknown[] = [], calls: Request[] = [], observedRunStates: string[] = [];
  let lease: { holderId: string; generation: number; expiresAt: string } | null = null;
  let run: Record<string, unknown> | null = null;
  let completed = false;
  const options = { mode: "success", occupied: false, staleRoof: false, imageValid: true, startRejected: false,
    unknownAcquire: false, loginRedirect: false, changedGenerationOnExport: false, newRunOnExport: false,
    initialUnreadyReads: 0, neverReady: false, existingUnknownRun: false,
    priorGenerationRunBeforeStart: false, switchStartResponseToNewerRun: false,
    previewFault: "", releaseUnconfirmed: false, changeControlAfterPreview: false,
    slowControl: "", controlDelayMs: 0, releasedInitially: false, connectionDelayReads: 0,
    connectionNeverReady: false, queueAfterAcquire: false, closedRoof: false };
  let previewRequests = 0;
  const previewBytes = (index: number) => {
    if (options.previewFault === "marker-only") return Buffer.from([255, 216, 255, 0, 255, 217]);
    const bytes = PREVIEW_JPEGS[options.previewFault === "same-bytes" ? 0 : index];
    if (options.previewFault === "bad-shape") {
      const invalid = Buffer.from(bytes);
      invalid.writeUInt16BE(0, invalid.indexOf(Buffer.from([255, 192])) + 7);
      return invalid;
    }
    return bytes;
  };
  const publicState = () => ({ mode: "live", user: { id: portal.owner_id, role: "owner", name: "Owner" },
    serverTime: new Date(clock.at).toISOString(), liveControlEnabled: !(run && options.previewFault === "control-unavailable"),
    connection: options.releasedInitially && !lease ? { status: "disconnected", phase: "released" } :
      options.connectionNeverReady && lease && !run ? { status: "disconnected", phase: "connecting" } :
      { status: run && options.previewFault === "control-unavailable" ? "disconnected" : "connected" },
    roof: { status: options.closedRoof ? "closed" : "open", updatedAt: new Date(clock.at - (options.staleRoof ? 60_001 : 0)).toISOString() },
    lease, queue: options.occupied || options.queueAfterAcquire && lease ? [{ userId: "another-observer" }] : [], run,
    targets: [{ id: "m45", visible: true, observableTonight: true }],
    captures: completed ? [{ id: RUN, mode: "live", imageSource: "native_archive" }] : [] });
  const http = async (request: Request): Promise<Reply> => {
    calls.push(request);
    assert.equal(request.port, 3000);
    assert.equal(request.headers.origin, environment.APP_ORIGIN);
    assert.equal(request.headers.host, "observatory.example.test");
    assert.equal(request.headers["sec-fetch-site"], "same-origin");
    assert.ok(request.timeoutMs > 0 && request.timeoutMs <= (request.body?.action ? 65_000 : 10_000));
    if (request.path === "/api/health") return reply({ ok: true });
    if (request.path === "/api/auth/owner/login") {
      assert.deepEqual(request.body, { password: pair.ownerPassword });
      if (options.loginRedirect) return reply({}, 302, { location: "https://attacker.example.test/" });
      return reply({ ok: true }, 200, { "set-cookie": [`__Host-seestar_session=${COOKIE}; Secure; HttpOnly; Path=/`] });
    }
    assert.equal(request.headers.cookie, `__Host-seestar_session=${COOKIE}`);
    if (request.path === "/api/auth/logout") return reply({ ok: true });
    if (request.path === "/api/observatory") {
      if (lease && !run && options.connectionDelayReads > 0) {
        options.connectionDelayReads--;
        return reply({ ...publicState(), liveControlEnabled: false, connection: { status: "disconnected", phase: "connecting" } });
      }
      if (options.priorGenerationRunBeforeStart && lease && !run) {
        db.raw.prepare("INSERT OR IGNORE INTO runs(id,target_id,requested_by_id,requested_by,state,mode,started_at,ends_at,finished_at,duration_minutes,generation) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
          .run(OTHER_RUN, "m45", portal.owner_id, "Owner", "completed", "live", clock.at - 20_000, clock.at - 10_000, clock.at - 10_000, 5, 1);
      }
      if (options.existingUnknownRun) return reply({ ...publicState(), run: { id: RUN, mode: "live", state: "unknown" } });
      if (options.neverReady || options.initialUnreadyReads > 0) {
        if (options.initialUnreadyReads > 0) options.initialUnreadyReads--;
        return reply({ ...publicState(), liveControlEnabled: false, connection: { status: "disconnected" }, roof: { status: "unknown" } });
      }
      if (run?.id === RUN) {
        if (options.mode === "late-success") {
          if (clock.at >= Date.parse(String(run.endsAt)) + 40_000) {
            completed = true; run = null;
            db.raw.prepare("UPDATE runs SET state='completed',finished_at=? WHERE id=?").run(clock.at, RUN);
          } else {
            run.state = "observing";
            db.raw.prepare("UPDATE runs SET state='observing' WHERE id=?").run(RUN);
          }
        } else if (options.mode === "previews" || options.mode === "previews-unknown") {
          const elapsed = clock.at - Date.parse(String(run.startedAt));
          if (elapsed >= 30_000) {
            if (options.mode === "previews-unknown") {
              run.state = "unknown";
              db.raw.prepare("UPDATE runs SET state='unknown' WHERE id=?").run(RUN);
            } else {
              completed = true; run = null;
              db.raw.prepare("UPDATE runs SET state='completed',finished_at=? WHERE id=?").run(clock.at, RUN);
            }
          } else {
            const index = elapsed >= 12_000 ? 1 : 0;
            const image = previewBytes(index);
            const frame = options.previewFault === "same-frames" ? 2 : (options.previewFault === "range-too-large" ? 1_000_000 : options.previewFault === "overlap" ? 3 : 2) + index;
            run.state = options.previewFault === "unknown-state" ? "unknown" : "stacking";
            run.frames = options.previewFault === "same-native" ? 3 : frame;
            run.previewAvailable = true; run.previewFresh = options.previewFault !== "not-fresh";
            run.previewObservedAt = new Date(Date.parse(String(run.startedAt)) + (options.previewFault === "same-time" ? 0 : index * 12_000)).toISOString();
            if (options.previewFault === "stale") run.previewObservedAt = new Date(clock.at - 90_001).toISOString();
            run.previewFrames = frame; run.previewFrameStart = options.previewFault === "overlap" ? 2 : frame;
            run.previewRevision = digest(image);
            run.previewUrl = `/api/observatory/preview?runId=${RUN}&revision=${run.previewRevision}`;
            if (options.previewFault === "foreign-url") run.previewUrl = `https://attacker.example.test/api/observatory/preview?runId=${RUN}&revision=${run.previewRevision}`;
            db.raw.prepare("UPDATE runs SET state=? WHERE id=?").run(String(run.state), RUN);
            if (options.changeControlAfterPreview && previewRequests && lease) lease.generation++;
          }
        } else if (options.mode === "recovering" && run.state === "unknown") {
          run.state = "observing";
          db.raw.prepare("UPDATE runs SET state='observing' WHERE id=?").run(RUN);
        } else if (options.mode === "success" || options.mode === "recovering") {
          completed = true; run = null;
          db.raw.prepare("UPDATE runs SET state='completed',finished_at=? WHERE id=?").run(clock.at, RUN);
        } else if (options.mode === "foreign-run") {
          db.raw.prepare("INSERT INTO runs(id,target_id,requested_by_id,requested_by,state,mode,started_at,ends_at,duration_minutes,generation) VALUES(?,?,?,?,?,?,?,?,?,?)")
            .run(OTHER_RUN, "m45", "another-observer", "Another observer", "observing", "live", clock.at, clock.at + 300_000, 5, 1);
          run = { ...run, id: OTHER_RUN };
        } else if (options.mode === "newer-generation" && lease) lease.generation++;
        observedRunStates.push(run ? String(run.state) : "completed");
      }
      return reply(publicState());
    }
    if (request.path === "/api/observatory/action") {
      const body = request.body!;
      assert.ok(/^[0-9a-f-]{36}$/.test(String(body.idempotencyKey)));
      if (body.action === "acquire") {
        assert.equal(options.initialUnreadyReads, 0, "acquisition preceded readiness");
        assert.equal(options.neverReady, false, "acquisition bypassed failed readiness");
        lease = { holderId: portal.owner_id, generation: 1, expiresAt: new Date(clock.at + 30 * 60_000).toISOString() };
        if (options.unknownAcquire) throw new Error("private acquisition error with credentials");
      } else if (body.action === "start") {
        assert.equal(body.durationMinutes, 5);
        assert.equal(body.targetId, "m45");
        assert.equal(body.generation, 1);
        if (options.startRejected) return reply({ code: "roof_unsafe" }, 409);
        if (options.mode === "start-timeout") throw new Error(`private password ${pair.ownerPassword}`);
        run = { id: RUN, mode: "live", targetId: "m45", generation: 1, state: "unknown",
          startedAt: new Date(clock.at).toISOString(), endsAt: new Date(clock.at + 300_000).toISOString() };
        db.raw.prepare("INSERT INTO runs(id,target_id,requested_by_id,requested_by,state,mode,started_at,ends_at,duration_minutes,generation) VALUES(?,?,?,?,?,?,?,?,?,?)")
          .run(RUN, "m45", portal.owner_id, "Owner", "unknown", "live", clock.at, clock.at + 300_000, 5, 1);
        observedRunStates.push("unknown");
        if (options.switchStartResponseToNewerRun) {
          db.raw.prepare("UPDATE runs SET state='stopped',finished_at=? WHERE id=?").run(clock.at, RUN);
          db.raw.prepare("INSERT INTO runs(id,target_id,requested_by_id,requested_by,state,mode,started_at,ends_at,duration_minutes,generation) VALUES(?,?,?,?,?,?,?,?,?,?)")
            .run(OTHER_RUN, "m45", portal.owner_id, "Owner", "observing", "live", clock.at, clock.at + 300_000, 5, 1);
          run = { ...run, id: OTHER_RUN };
        }
        if (options.mode === "malformed-start") return { ...reply({}), bytes: Buffer.from("invalid synthetic JSON") };
        if (options.mode === "failed-start-response") return reply({ code: "internal_error" }, 500);
      } else if (body.action === "release") {
        assert.equal(body.generation, 1);
        assert.equal(body.expectedRunId, fOwnedRunId());
        assert.equal(run, null, "release cannot stop an active or unknown run");
        if (options.releaseUnconfirmed) return reply({ code: "command_unknown" }, 500);
        lease = null;
      } else assert.fail("acceptance attempted an unexpected control action");
      // Admission/effects above precede the delayed acknowledgement. Model the
      // HTTP deadline as well, so a too-short client timeout fails this fixture.
      if (options.slowControl === body.action) {
        clock.at += options.controlDelayMs;
        if (options.controlDelayMs >= request.timeoutMs) throw new Error("synthetic control acknowledgement timeout");
      }
      return reply({ ok: true, state: publicState() });
    }
    if (request.path.startsWith(`/api/observatory/preview?runId=${RUN}&revision=`)) {
      assert.ok(run && run.id === RUN && run.state === "stacking");
      assert.equal(request.limit, 16 * 1024 * 1024);
      previewRequests++;
      if (options.previewFault === "timeout") throw new Error(`private image error ${pair.ownerPassword}`);
      const index = clock.at - Date.parse(String(run.startedAt)) >= 12_000 ? 1 : 0;
      let bytes = previewBytes(index);
      if (options.previewFault === "wrong-bytes") bytes = PREVIEW_JPEGS[1 - index];
      if (options.previewFault === "oversized") bytes = Buffer.alloc(16 * 1024 * 1024 + 1);
      const headers: Record<string, string> = { "content-type": "image/jpeg", "x-seestar-run-id": RUN,
        "x-seestar-preview-sha256": String(run.previewRevision), "x-seestar-preview-observed-at": String(run.previewObservedAt),
        "x-seestar-preview-frame-start": String(run.previewFrameStart), "x-seestar-preview-frame-end": String(run.previewFrames),
        "x-seestar-preview-fresh": "true" };
      const changes: Record<string, [string, string]> = { "header-run": ["x-seestar-run-id", OTHER_RUN],
        "header-sha": ["x-seestar-preview-sha256", "a".repeat(64)],
        "header-time": ["x-seestar-preview-observed-at", new Date(clock.at + 1).toISOString()],
        "header-start": ["x-seestar-preview-frame-start", String(Number(run.previewFrameStart) - 1)],
        "header-range": ["x-seestar-preview-frame-end", String(Number(run.previewFrames) + 1)],
        "header-fresh": ["x-seestar-preview-fresh", "false"] };
      if (changes[options.previewFault]) headers[changes[options.previewFault][0]] = changes[options.previewFault][1];
      return { status: 200, headers, bytes };
    }
    if (request.path === `/api/observatory/export?id=${RUN}`) {
      assert.ok(completed);
      if (options.changedGenerationOnExport && lease) lease.generation++;
      if (options.newRunOnExport) run = { id: "33333333-3333-4333-8333-333333333333", state: "observing" };
      const bytes = options.imageValid ? Buffer.from([255, 216, 255, 0, 1, 2, 255, 217]) : Buffer.from("private fake non-JPEG body");
      return { status: 200, headers: { "content-type": "image/jpeg" }, bytes };
    }
    assert.fail("acceptance used an unexpected route");
  };
  const fOwnedRunId = () => db.raw.prepare("SELECT id FROM runs WHERE generation=1 LIMIT 1").get()?.id ?? null;
  const invoke = () => runHardwareAcceptance({ environment, now: () => clock.at, sleep: async (ms: number) => { clock.at += ms; },
    http, output: (value: unknown) => output.push(value) });
  return { directory, filename, db, portal, pair, clock, environment, output, calls, observedRunStates,
    leaseState: () => lease, options, invoke };
}

test("hardware acceptance is absent by default and cannot create a database or call the network", async () => {
  let calls = 0;
  const result = await runHardwareAcceptance({ environment: {}, http: async () => { calls++; assert.fail("default path contacted a server"); },
    output: () => assert.fail("default path logged an enabled operation") });
  assert.equal(result.outcome, "disabled"); assert.equal(calls, 0);
});

test("hardware acceptance validates its UUID, fixed target, origin, activation window and live flags before opening state", async t => {
  const f = await fixture(t);
  for (const override of [
    { HARDWARE_ACCEPTANCE_OPERATION_ID: "not-a-uuid" }, { HARDWARE_ACCEPTANCE_TARGET_ID: "arbitrary-coordinates" },
    { APP_ORIGIN: "https://private:password@attacker.example.test" }, { APP_ORIGIN: "http://observatory.example.test" },
    { PORT: "3000/path" }, { LIVE_CONTROL_ENABLED: "false" }, { OBSERVATORY_MODE: "simulator" },
    { HARDWARE_ACCEPTANCE_EXPIRES_AT: new Date(f.clock.at + 16 * 60_000).toISOString() },
    { HARDWARE_ACCEPTANCE_NOT_BEFORE: new Date(f.clock.at + 1000).toISOString() },
  ]) assert.throws(() => acceptanceConfig({ ...f.environment, ...override }, f.clock.at));
  assert.equal(f.calls.length, 0);
  const missing = join(f.directory, "missing.sqlite");
  f.environment.DB_PATH = missing;
  assert.equal((await f.invoke()).outcome, "acceptance_unavailable");
  assert.equal(existsSync(missing), false);
});

test("hardware acceptance uses the real owner HTTP session and a single fenced five minute start, then verifies the exact JPEG", async t => {
  const f = await fixture(t);
  const result = await f.invoke();
  assert.equal(result.outcome, "jpeg_verified");
  assert.equal(result.jpegBytes, 8); assert.match(String(result.sha256), /^[0-9a-f]{64}$/);
  assert.equal(result.handbackConfirmed, true);
  assert.deepEqual(f.calls.filter(c => c.body?.action).map(c => c.body!.action), ["acquire", "start", "release"]);
  assert.equal(f.calls.filter(c => c.path.includes("/export")).length, 1);
  const logs = JSON.stringify(f.output);
  for (const secret of [f.pair.ownerPassword, f.pair.sharedPassword, COOKIE, f.environment.GATEWAY_TOKEN, "m45", RUN]) assert.ok(!logs.includes(secret));
  const record = f.db.raw.prepare("SELECT record FROM _seestar_hardware_acceptance WHERE operation_id=?").get(OP)!;
  assert.equal(JSON.parse(String(record.record)).runId, RUN);
  for (const secret of [f.pair.ownerPassword, f.pair.sharedPassword, COOKIE, f.environment.GATEWAY_TOKEN]) assert.ok(!String(record.record).includes(secret));
});

test("hardware acceptance atomically claims concurrent invocations and binds an operation UUID to its payload", async t => {
  const f = await fixture(t);
  const results = await Promise.all([f.invoke(), f.invoke()]);
  assert.deepEqual(results.map(r => r.outcome).sort(), ["already_claimed", "jpeg_verified"]);
  assert.equal(f.calls.filter(c => c.body?.action === "start").length, 1);
  const before = f.calls.length;
  f.environment.HARDWARE_ACCEPTANCE_TARGET_ID = "m42";
  assert.equal((await f.invoke()).outcome, "operation_conflict"); assert.equal(f.calls.length, before);
});

test("hardware acceptance never provisions credentials or migrates legacy recovery", async t => {
  const f = await fixture(t);
  const before = f.db.raw.prepare("SELECT shared_hash,owner_hash,recovery_ciphertext FROM portal_auth").get();
  f.db.raw.exec("UPDATE portal_auth SET migration_closed_at=NULL");
  assert.equal((await f.invoke()).outcome, "owner_unconfirmed"); assert.equal(f.calls.length, 0);
  assert.deepEqual(f.db.raw.prepare("SELECT shared_hash,owner_hash,recovery_ciphertext FROM portal_auth").get(), before);
  f.db.raw.exec("DELETE FROM portal_auth");
  assert.equal((await f.invoke()).outcome, "owner_unconfirmed");
  assert.equal(f.db.raw.prepare("SELECT count(*) AS n FROM portal_auth").get()!.n, 0);
});

test("hardware acceptance refuses occupied queues and stale safety before acquiring control", async t => {
  for (const mode of ["occupied", "staleRoof"] as const) {
    const f = await fixture(t); f.options[mode] = true;
    assert.equal((await f.invoke()).outcome, mode === "occupied" ? "observatory_occupied" : "safety_not_ready");
    assert.equal(f.calls.filter(c => c.body?.action).length, 0);
  }
});

test("hardware acceptance never replays timed out acquisition or start and preserves uncertain control", async t => {
  for (const phase of ["acquire", "start"]) {
    const f = await fixture(t);
    if (phase === "acquire") f.options.unknownAcquire = true; else f.options.mode = "start-timeout";
    assert.equal((await f.invoke()).outcome, phase === "acquire" ? "acquire_unknown" : "start_unknown");
    assert.equal(f.calls.filter(c => c.body?.action === "release" || c.body?.action === "stop").length, 0);
    const before = f.calls.length;
    assert.equal((await f.invoke()).outcome, "already_claimed"); assert.equal(f.calls.length, before);
    assert.ok(!JSON.stringify(f.output).includes(f.pair.ownerPassword));
  }
});

test("hardware acceptance does not poll or clean up a start with a malformed or failed HTTP result", async t => {
  for (const mode of ["malformed-start", "failed-start-response"]) {
    const f = await fixture(t); f.options.mode = mode;
    assert.equal((await f.invoke()).outcome, "start_unknown");
    const start = f.calls.findIndex(c => c.body?.action === "start");
    assert.ok(start >= 0);
    assert.equal(f.calls.slice(start + 1).filter(c => c.path === "/api/observatory" || c.path.includes("/export") || c.body?.action).length, 0);
    assert.equal(f.leaseState()?.holderId, f.portal.owner_id);
    assert.equal(f.db.raw.prepare("SELECT state FROM runs WHERE id=?").get(RUN)!.state, "unknown");
    const calls = f.calls.length;
    assert.equal((await f.invoke()).outcome, "already_claimed");
    assert.equal(f.calls.length, calls);
  }
});

test("hardware acceptance exports no unknown run and sends no stop or release for its unknown physical outcome", async t => {
  const f = await fixture(t); f.options.mode = "unknown";
  const before = f.clock.at;
  assert.equal((await f.invoke()).outcome, "run_unknown");
  assert.equal(f.clock.at - before, 360_000);
  assert.equal(f.leaseState()?.holderId, f.portal.owner_id);
  assert.equal(f.db.raw.prepare("SELECT state FROM runs WHERE id=?").get(RUN)!.state, "unknown");
  assert.equal(f.calls.filter(c => c.body?.action === "start").length, 1);
  assert.equal(f.calls.filter(c => c.path.includes("/export") || c.body?.action === "release" || c.body?.action === "stop").length, 0);
  const calls = f.calls.length;
  assert.equal((await f.invoke()).outcome, "already_claimed");
  assert.equal(f.calls.length, calls);
});

test("hardware acceptance passively reconciles an acknowledged unknown run through observing to its terminal JPEG", async t => {
  const f = await fixture(t); f.options.mode = "recovering";
  const result = await f.invoke();
  assert.equal(result.outcome, "jpeg_verified");
  assert.equal(result.handbackConfirmed, true);
  assert.deepEqual(f.observedRunStates, ["unknown", "observing", "completed"]);
  assert.deepEqual(f.calls.filter(c => c.body?.action).map(c => c.body!.action), ["acquire", "start", "release"]);
  assert.equal(f.calls.filter(c => c.path.includes("/export")).length, 1);
});

test("hardware acceptance does not adopt a foreign run or newer generation during unknown reconciliation", async t => {
  for (const mode of ["foreign-run", "newer-generation"]) {
    const f = await fixture(t); f.options.mode = mode;
    assert.equal((await f.invoke()).outcome, "control_changed");
    assert.equal(f.calls.filter(c => c.body?.action === "start").length, 1);
    assert.equal(f.calls.filter(c => c.path.includes("/export") || c.body?.action === "release" || c.body?.action === "stop").length, 0);
    const record = JSON.parse(String(f.db.raw.prepare("SELECT record FROM _seestar_hardware_acceptance WHERE operation_id=?").get(OP)!.record));
    assert.equal(record.runId, RUN);
    assert.equal(f.db.raw.prepare("SELECT state FROM runs WHERE id=?").get(RUN)!.state, "unknown");
  }
});

test("hardware acceptance safely releases an idle own lease after a definite rejected start", async t => {
  const f = await fixture(t); f.options.startRejected = true;
  assert.equal((await f.invoke()).outcome, "start_rejected");
  const released = f.calls.filter(c => c.body?.action === "release");
  assert.equal(released.length, 1); assert.equal(released[0].body!.expectedRunId, null);
});

test("hardware acceptance rejects redirects and false image bodies without leaking them", async t => {
  const redirect = await fixture(t); redirect.options.loginRedirect = true;
  assert.equal((await redirect.invoke()).outcome, "owner_unconfirmed");
  assert.ok(redirect.calls.every(c => c.path.startsWith("/api/")));
  const image = await fixture(t); image.options.imageValid = false;
  const result = await image.invoke(); assert.equal(result.outcome, "image_unverified");
  assert.equal(image.calls.filter(c => c.body?.action === "release").length, 1);
  assert.ok(!JSON.stringify(image.output).includes("private fake non-JPEG body"));
});

test("hardware acceptance never cleans up a changed generation or a newer owner run", async t => {
  for (const option of ["changedGenerationOnExport", "newRunOnExport"] as const) {
    const f = await fixture(t); f.options[option] = true;
    const result = await f.invoke();
    assert.equal(result.outcome, "jpeg_verified"); assert.equal(result.handbackConfirmed, false);
    assert.equal(f.calls.filter(c => c.body?.action === "release" || c.body?.action === "stop").length, 0);
  }
});

test("hardware acceptance bounds terminal polling and preserves an unconfirmed finite run", async t => {
  const f = await fixture(t); f.options.mode = "pending";
  const before = f.clock.at;
  assert.equal((await f.invoke()).outcome, "run_unknown");
  assert.ok(f.clock.at - before <= 360_000);
  assert.equal(f.calls.filter(c => c.body?.action === "start").length, 1);
  assert.equal(f.calls.filter(c => c.path.includes("/export") || c.body?.action === "release" || c.body?.action === "stop").length, 0);
});

test("hardware acceptance can anchor its fixed relative window at runtime after a delayed deployment", async t => {
  const f = await fixture(t);
  const environment = f.environment as Record<string, string>;
  delete environment.HARDWARE_ACCEPTANCE_NOT_BEFORE;
  delete environment.HARDWARE_ACCEPTANCE_EXPIRES_AT;
  environment.HARDWARE_ACCEPTANCE_WINDOW_SECONDS = "900";
  // The server first boots long after deployment configuration was submitted.
  f.clock.at += 2 * 60 * 60_000;
  const claimedAt = f.clock.at;
  assert.equal((await f.invoke()).outcome, "jpeg_verified");
  const row = f.db.raw.prepare("SELECT created_at,record FROM _seestar_hardware_acceptance WHERE operation_id=?").get(OP)!;
  const record = JSON.parse(String(row.record));
  assert.equal(row.created_at, claimedAt);
  assert.equal(record.notBefore, claimedAt);
  assert.equal(record.expiresAt, claimedAt + 900_000);
  const beforeCalls = f.calls.length;
  f.clock.at += 24 * 60 * 60_000;
  assert.equal((await f.invoke()).outcome, "already_claimed");
  assert.equal(f.calls.length, beforeCalls);
  assert.deepEqual(f.db.raw.prepare("SELECT created_at,record FROM _seestar_hardware_acceptance WHERE operation_id=?").get(OP), row);
});

test("hardware acceptance relative activation is mutually exclusive and cannot reset an unknown start", async t => {
  const f = await fixture(t);
  for (const window of ["900", "899", "901", "", "0900"]) {
    assert.throws(() => acceptanceConfig({ ...f.environment, HARDWARE_ACCEPTANCE_WINDOW_SECONDS: window }, f.clock.at));
  }
  const environment = f.environment as Record<string, string>;
  delete environment.HARDWARE_ACCEPTANCE_NOT_BEFORE;
  delete environment.HARDWARE_ACCEPTANCE_EXPIRES_AT;
  environment.HARDWARE_ACCEPTANCE_WINDOW_SECONDS = "900";
  for (const window of ["899", "901", "", "0900"]) {
    assert.throws(() => acceptanceConfig({ ...environment, HARDWARE_ACCEPTANCE_WINDOW_SECONDS: window }, f.clock.at));
  }
  f.options.mode = "start-timeout";
  assert.equal((await f.invoke()).outcome, "start_unknown");
  const row = f.db.raw.prepare("SELECT record FROM _seestar_hardware_acceptance WHERE operation_id=?").get(OP)!;
  const beforeCalls = f.calls.length;
  f.clock.at += 900_001;
  assert.equal((await f.invoke()).outcome, "already_claimed");
  assert.equal(f.calls.length, beforeCalls);
  assert.equal(f.calls.filter(c => c.body?.action === "start").length, 1);
  assert.deepEqual(f.db.raw.prepare("SELECT record FROM _seestar_hardware_acceptance WHERE operation_id=?").get(OP), row);
});

test("hardware acceptance waits only with passive state reads while the bridge becomes ready", async t => {
  const f = await fixture(t); f.options.initialUnreadyReads = 2;
  const before = f.clock.at;
  assert.equal((await f.invoke()).outcome, "jpeg_verified");
  assert.equal(f.clock.at - before, 6000); // Two readiness waits plus one terminal poll.
  const acquisition = f.calls.findIndex(c => c.body?.action === "acquire");
  assert.equal(f.calls.slice(0, acquisition).filter(c => c.path === "/api/observatory").length, 3);
  assert.equal(f.calls.filter(c => c.path === "/api/auth/owner/login").length, 1);
  assert.equal(f.calls.filter(c => c.body?.action === "acquire").length, 1);
  assert.equal(f.calls.filter(c => c.body?.action === "start").length, 1);
});

test("hardware acceptance stops its readiness wait with six minutes reserved and no control requests", async t => {
  const f = await fixture(t); f.options.neverReady = true;
  const before = f.clock.at;
  assert.equal((await f.invoke()).outcome, "safety_not_ready");
  assert.equal(f.clock.at - before, 6 * 60_000);
  assert.equal(f.calls.filter(c => c.body?.action).length, 0);
  assert.equal(f.calls.filter(c => c.path === "/api/auth/owner/login").length, 1);
});

test("hardware acceptance does not wait for an occupied queue or unknown run to disappear", async t => {
  for (const option of ["occupied", "existingUnknownRun"] as const) {
    const f = await fixture(t); f.options[option] = true; f.options.neverReady = true;
    const before = f.clock.at;
    assert.equal((await f.invoke()).outcome, "observatory_occupied");
    assert.equal(f.clock.at, before);
    assert.equal(f.calls.filter(c => c.path === "/api/observatory").length, 1);
    assert.equal(f.calls.filter(c => c.body?.action).length, 0);
  }
});

test("hardware acceptance does not start or clean up a generation already used by another owner session", async t => {
  const f = await fixture(t); f.options.priorGenerationRunBeforeStart = true;
  assert.equal((await f.invoke()).outcome, "control_changed");
  assert.deepEqual(f.calls.filter(c => c.body?.action).map(c => c.body!.action), ["acquire"]);
  assert.equal(f.calls.filter(c => c.path.includes("/export")).length, 0);
  assert.equal(f.db.raw.prepare("SELECT state FROM runs WHERE id=?").get(OTHER_RUN)!.state, "completed");
});

test("hardware acceptance cannot adopt a newer same-target run returned after its own accepted start", async t => {
  const f = await fixture(t); f.options.switchStartResponseToNewerRun = true;
  assert.equal((await f.invoke()).outcome, "start_unknown");
  assert.equal(f.calls.filter(c => c.body?.action === "start").length, 1);
  assert.equal(f.calls.filter(c => c.path.includes("/export") || c.body?.action === "release" || c.body?.action === "stop").length, 0);
  assert.equal(f.db.raw.prepare("SELECT count(*) AS n FROM runs WHERE generation=1").get()!.n, 2);
  const record = JSON.parse(String(f.db.raw.prepare("SELECT record FROM _seestar_hardware_acceptance WHERE operation_id=?").get(OP)!.record));
  assert.equal(record.runId, undefined, "a current-state response was incorrectly treated as an owned receipt");
});

test("preview acceptance requires an exact boolean and binds its mode without changing archive-only claims", async t => {
  const f = await fixture(t);
  for (const value of ["", "TRUE", "1", " true", "false "]) {
    assert.throws(() => acceptanceConfig({ ...f.environment, HARDWARE_ACCEPTANCE_REQUIRE_PREVIEWS: value }, f.clock.at));
  }
  assert.equal(acceptanceConfig(f.environment, f.clock.at)!.requirePreviews, false);
  assert.equal((await f.invoke()).outcome, "jpeg_verified");
  const before = f.calls.length;
  Object.assign(f.environment, { HARDWARE_ACCEPTANCE_REQUIRE_PREVIEWS: "false" });
  assert.equal((await f.invoke()).outcome, "already_claimed");
  Object.assign(f.environment, { HARDWARE_ACCEPTANCE_REQUIRE_PREVIEWS: "true" });
  assert.equal((await f.invoke()).outcome, "operation_conflict");
  assert.equal(f.calls.length, before);
});

test("preview acceptance verifies two owned progressing JPEGs, terminal archive and guarded handback", async t => {
  const f = await fixture(t); f.options.mode = "previews";
  Object.assign(f.environment, { HARDWARE_ACCEPTANCE_REQUIRE_PREVIEWS: "true" });
  const result = await f.invoke();
  assert.equal(result.outcome, "preview_verified");
  assert.equal(result.previewVerified, true); assert.equal(result.previewImages, 2);
  assert.equal(result.jpegBytes, 8); assert.equal(result.handbackConfirmed, true);
  assert.deepEqual(f.calls.filter(c => c.body?.action).map(c => c.body!.action), ["acquire", "start", "release"]);
  assert.equal(f.calls.filter(c => c.path.includes("/preview?")).length, 2);
  assert.equal(f.calls.filter(c => c.path.includes("/export?")).length, 1);
  const record = JSON.parse(String(f.db.raw.prepare("SELECT record FROM _seestar_hardware_acceptance WHERE operation_id=?").get(OP)!.record));
  assert.equal(record.requirePreviews, true);
  assert.deepEqual(record.previewSamples.map((sample: Record<string, unknown>) => sample.revision), PREVIEW_JPEGS.map(digest));
  assert.ok(record.previewSamples[1].observed > record.previewSamples[0].observed);
  assert.ok(record.previewSamples[1].frameStart >= record.previewSamples[0].frameEnd);
  assert.ok(record.previewSamples[1].frameEnd > record.previewSamples[0].frameEnd);
  assert.ok(record.previewSamples[1].nativeFrames > record.previewSamples[0].nativeFrames);
  const logs = JSON.stringify(f.output), journal = JSON.stringify(record);
  for (const secret of [f.pair.ownerPassword, f.pair.sharedPassword, COOKIE, f.environment.GATEWAY_TOKEN]) {
    assert.ok(!logs.includes(secret)); assert.ok(!journal.includes(secret));
  }
  for (const image of PREVIEW_JPEGS) assert.ok(!journal.includes(image.toString("base64")));
  assert.ok(!logs.includes(RUN)); assert.ok(!logs.includes("m45"));
  const calls = f.calls.length;
  assert.equal((await f.invoke()).outcome, "already_claimed");
  assert.equal(f.calls.length, calls, "restart repeated a completed preview acceptance");
});

test("preview acceptance rejects repeated images, timestamps and frozen frame progress without replaying capture", async t => {
  for (const fault of ["same-bytes", "same-time", "same-frames", "same-native", "overlap", "range-too-large", "not-fresh", "stale", "unknown-state", "foreign-url", "control-unavailable"]) {
    await t.test(fault, async sub => {
      const f = await fixture(sub); f.options.mode = "previews"; f.options.previewFault = fault;
      Object.assign(f.environment, { HARDWARE_ACCEPTANCE_REQUIRE_PREVIEWS: "true" });
      const result = await f.invoke();
      assert.equal(result.outcome, "preview_unverified"); assert.equal(result.previewVerified, false);
      assert.equal(result.handbackConfirmed, true, "confirmed terminal work was not safely handed back");
      assert.deepEqual(f.calls.filter(c => c.body?.action).map(c => c.body!.action), ["acquire", "start", "release"]);
      assert.equal(f.calls.filter(c => c.path.includes("/export?")).length, 1);
      assert.ok(f.calls.filter(c => c.path.includes("/preview?")).length <= 2);
      assert.ok(f.calls.every(c => !c.path.includes("attacker.example.test")));
    });
  }
});

test("preview acceptance binds real bounded JPEG bytes to every owned image header", async t => {
  for (const fault of ["wrong-bytes", "marker-only", "bad-shape", "oversized", "header-run", "header-sha", "header-time", "header-start", "header-range", "header-fresh", "timeout"]) {
    await t.test(fault, async sub => {
      const f = await fixture(sub); f.options.mode = "previews"; f.options.previewFault = fault;
      Object.assign(f.environment, { HARDWARE_ACCEPTANCE_REQUIRE_PREVIEWS: "true" });
      const result = await f.invoke();
      assert.equal(result.outcome, "preview_unverified"); assert.equal(result.previewImages, 0);
      assert.equal(result.handbackConfirmed, true);
      const previews = f.calls.filter(c => c.path.includes("/preview?"));
      assert.equal(previews.length, fault === "marker-only" ? 1 : 2);
      assert.equal(new Set(previews.map(c => c.path)).size, previews.length, "a failed image revision was repeatedly fetched");
      assert.equal(f.calls.filter(c => c.body?.action === "start").length, 1);
      assert.equal(f.calls.filter(c => c.body?.action === "stop").length, 0);
      assert.ok(!JSON.stringify(f.output).includes(f.pair.ownerPassword));
    });
  }
});

test("preview acceptance never uses valid images as physical completion or confirmed handback", async t => {
  const unknown = await fixture(t); unknown.options.mode = "previews-unknown";
  Object.assign(unknown.environment, { HARDWARE_ACCEPTANCE_REQUIRE_PREVIEWS: "true" });
  assert.equal((await unknown.invoke()).outcome, "run_unknown");
  assert.equal(unknown.calls.filter(c => c.path.includes("/preview?")).length, 2);
  assert.equal(unknown.calls.filter(c => c.path.includes("/export?") || c.body?.action === "release" || c.body?.action === "stop").length, 0);
  assert.ok(unknown.leaseState());
  const before = unknown.calls.length;
  assert.equal((await unknown.invoke()).outcome, "already_claimed"); assert.equal(unknown.calls.length, before);

  const handback = await fixture(t); handback.options.mode = "previews"; handback.options.releaseUnconfirmed = true;
  Object.assign(handback.environment, { HARDWARE_ACCEPTANCE_REQUIRE_PREVIEWS: "true" });
  const result = await handback.invoke();
  assert.equal(result.outcome, "handback_unconfirmed"); assert.equal(result.previewVerified, true);
  assert.equal(result.handbackConfirmed, false); assert.ok(handback.leaseState());
  assert.equal(handback.calls.filter(c => c.body?.action === "release").length, 1);

  const archive = await fixture(t); archive.options.mode = "previews"; archive.options.imageValid = false;
  Object.assign(archive.environment, { HARDWARE_ACCEPTANCE_REQUIRE_PREVIEWS: "true" });
  const rejected = await archive.invoke();
  assert.equal(rejected.outcome, "image_unverified"); assert.equal(rejected.handbackConfirmed, true);
  assert.equal(archive.calls.filter(c => c.path.includes("/preview?")).length, 2);
  assert.equal(archive.calls.filter(c => c.path.includes("/export?")).length, 1);
});

test("preview acceptance rejects a controller change during the byte/proof read without cleanup", async t => {
  const f = await fixture(t); f.options.mode = "previews"; f.options.changeControlAfterPreview = true;
  Object.assign(f.environment, { HARDWARE_ACCEPTANCE_REQUIRE_PREVIEWS: "true" });
  assert.equal((await f.invoke()).outcome, "control_changed");
  assert.equal(f.calls.filter(c => c.path.includes("/preview?")).length, 1);
  assert.equal(f.calls.filter(c => c.path.includes("/export?") || c.body?.action === "release" || c.body?.action === "stop").length, 0);
  assert.equal(f.leaseState()?.generation, 2);
});

test("hardware acceptance lets a single admitted start acknowledge after ten seconds", async t => {
  const f = await fixture(t); f.options.slowControl = "start"; f.options.controlDelayMs = 12_000;
  const result = await f.invoke();
  assert.equal(result.outcome, "jpeg_verified"); assert.equal(result.handbackConfirmed, true);
  const controls = f.calls.filter(c => c.body?.action);
  assert.deepEqual(controls.map(c => c.body!.action), ["acquire", "start", "release"]);
  assert.ok(controls.every(c => c.timeoutMs === 65_000));
  assert.ok(f.calls.filter(c => !c.body?.action).every(c => c.timeoutMs <= 10_000));
  const run = f.db.raw.prepare("SELECT started_at,state FROM runs WHERE id=?").get(RUN)!;
  assert.equal(run.started_at, f.clock.at - 14_000, "fixture did not admit the run before the slow acknowledgement");
  assert.equal(run.state, "completed");
});

test("a control acknowledgement beyond its deadline stays unknown and never repeats admitted work", async t => {
  const f = await fixture(t); f.options.slowControl = "start"; f.options.controlDelayMs = 65_001;
  assert.equal((await f.invoke()).outcome, "start_unknown");
  assert.equal(f.calls.filter(c => c.body?.action === "start").length, 1);
  assert.equal(f.calls.filter(c => c.body?.action === "stop" || c.body?.action === "release").length, 0);
  assert.equal(f.calls.filter(c => c.path.includes("/export?")).length, 0);
  assert.equal(f.db.raw.prepare("SELECT state FROM runs WHERE id=?").get(RUN)!.state, "unknown");
  assert.ok(f.leaseState());
  const calls = f.calls.length;
  assert.equal((await f.invoke()).outcome, "already_claimed"); assert.equal(f.calls.length, calls);
});

test("control deadlines remain bounded by the original activation near terminal handback", async t => {
  const f = await fixture(t); f.options.mode = "late-success";
  f.environment.HARDWARE_ACCEPTANCE_EXPIRES_AT = new Date(f.clock.at + 390_000).toISOString();
  const result = await f.invoke();
  assert.equal(result.outcome, "jpeg_verified"); assert.equal(result.handbackConfirmed, true);
  const release = f.calls.find(c => c.body?.action === "release")!;
  assert.equal(release.timeoutMs, 50_000, "handback extended its deadline beyond the remaining activation");
  assert.ok(f.clock.at < Date.parse(f.environment.HARDWARE_ACCEPTANCE_EXPIRES_AT));
});


test("read-only hardware preflight reports fixed safety fields and cannot acquire or start", async t => {
  const f = await fixture(t); f.options.releasedInitially = true; f.options.closedRoof = true;
  Object.assign(f.environment, { HARDWARE_ACCEPTANCE_PREFLIGHT_ONLY: "true", NIGHTLY_OBSERVING_ENABLED: "true" });
  const before = f.clock.at;
  const result = await f.invoke();
  assert.equal(result.outcome, "preflight");
  assert.equal(result.operationId, OP);
  assert.deepEqual(result.preflight, { idle: true, roofStatus: "closed", roofFresh: true,
    connectionStatus: "disconnected", connectionPhase: "released",
    targetVisible: true, targetObservableTonight: true, nightlyEnabled: true });
  assert.equal(f.clock.at, before);
  assert.equal(f.calls.filter(c => c.body?.action || c.path.includes("/preview") || c.path.includes("/export")).length, 0);
  const logs = JSON.stringify(f.output);
  for (const secret of [f.pair.ownerPassword, f.pair.sharedPassword, COOKIE, f.environment.GATEWAY_TOKEN, "m45", RUN]) assert.ok(!logs.includes(secret));
  Object.assign(f.environment, { HARDWARE_ACCEPTANCE_PREFLIGHT_ONLY: "false" });
  assert.equal((await f.invoke()).outcome, "operation_conflict");
  assert.equal(f.calls.filter(c => c.body?.action).length, 0);
  assert.throws(() => acceptanceConfig({ ...f.environment, HARDWARE_ACCEPTANCE_PREFLIGHT_ONLY: "yes" }, f.clock.at));
});

test("hardware preflight identifies occupied or stale safety without waiting or control", async t => {
  for (const option of ["occupied", "existingUnknownRun", "staleRoof"] as const) {
    const f = await fixture(t); f.options[option] = true;
    Object.assign(f.environment, { HARDWARE_ACCEPTANCE_PREFLIGHT_ONLY: "true" });
    const before = f.clock.at, result = await f.invoke();
    assert.equal(result.outcome, "preflight");
    if (option === "staleRoof") assert.equal(result.preflight?.roofFresh, false);
    else assert.equal(result.preflight?.idle, false);
    assert.equal(f.clock.at, before);
    assert.equal(f.calls.filter(c => c.body?.action).length, 0);
  }
});

test("hardware acceptance acquires a released connection once and waits for verified readiness before starting", async t => {
  const f = await fixture(t); f.options.releasedInitially = true; f.options.connectionDelayReads = 2;
  assert.equal((await f.invoke()).outcome, "jpeg_verified");
  assert.deepEqual(f.calls.filter(c => c.body?.action).map(c => c.body!.action), ["acquire", "start", "release"]);
  const acquisition = f.calls.findIndex(c => c.body?.action === "acquire");
  const start = f.calls.findIndex(c => c.body?.action === "start");
  assert.ok(f.calls.slice(acquisition + 1, start).filter(c => c.path === "/api/observatory").length >= 3);
  assert.equal(f.options.connectionDelayReads, 0);
});

test("hardware acceptance releases only its unused lease when connection readiness times out or a person queues", async t => {
  for (const option of ["connectionNeverReady", "queueAfterAcquire"] as const) {
    const f = await fixture(t); f.options.releasedInitially = true; f.options[option] = true;
    const before = f.clock.at, result = await f.invoke();
    assert.equal(result.outcome, option === "connectionNeverReady" ? "safety_not_ready" : "control_changed");
    assert.deepEqual(f.calls.filter(c => c.body?.action).map(c => c.body!.action), ["acquire", "release"]);
    assert.equal(f.leaseState(), null);
    assert.ok(f.clock.at - before <= 90_000);
  }
});
