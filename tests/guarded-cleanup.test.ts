import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteDatabase } from "../db/sqlite.ts";
import { fingerprint, ObservatoryError, parseAction } from "../lib/observatory/domain.ts";
import { acquireControl, reconcileReleasedControl, recoverGuardedCommandsOnStartup, recoverStoppedControl, reserveGuardedCommand, reserveRun, stopOrRelease } from "../lib/observatory/store.ts";
import type { ObservatoryAction } from "../lib/observatory/types.ts";

// These tests exercise the production SQLite transactions with no gateway or
// telescope. A command reservation stands in for permission to issue one effect.
const now = 1_800_000_000_000;
const RUN_A = "7b956ea1-8f39-4f9a-8d31-2852ca47f411";
const RUN_B = "7b956ea1-8f39-4f9a-8d31-2852ca47f412";
const requestId = () => crypto.randomUUID();

function storage(filename = ":memory:") {
  const db = new SqliteDatabase(filename);
  const raw = db.raw;
  raw.prepare("INSERT INTO observatory(id,owner_id,owner_email,generation,roof_status,roof_updated_at) VALUES ('primary','owner','owner@example.com',0,'open',0)").run();
  for (const user of ["alice", "bob", "viewer"]) {
    raw.prepare("INSERT INTO members(email,user_id,name,role,invited_at) VALUES (?,?,?,?,0)").run(`${user}@example.com`, user, user, user === "viewer" ? "viewer" : "operator");
  }
  return { db, raw };
}
const acquire = (userId = "alice", generation = 0, takeover = false) => ({ userId, email: `${userId}@example.com`, name: userId, generation, takeover, simulator: true, now, expiresAt: now + 1_800_000 });
const run = (id = RUN_A, userId = "alice", generation = 1) => ({ id, targetId: "m31", userId, email: `${userId}@example.com`, name: userId, generation, now: now + 1000, end: now + 301000, durationMinutes: 5, mode: "simulator" as const });
function guard(action: "stop" | "release", expectedRunId: string | null, options: { id?: string; userId?: string; generation?: number; recovery?: boolean; at?: number } = {}) {
  const id = options.id ?? requestId();
  const userId = options.userId ?? "alice";
  const generation = options.generation ?? 1;
  const payload = { action, expectedRunId, generation, idempotencyKey: id } as ObservatoryAction;
  return { id, userId, email: `${userId}@example.com`, generation, recovery: options.recovery ?? false, now: options.at ?? now + 2000, action, expectedRunId, fingerprint: fingerprint(payload) };
}
function terminal(raw: SqliteDatabase["raw"], id = RUN_A) {
  raw.prepare("UPDATE runs SET state='completed',finished_at=? WHERE id=?").run(now + 1500, id);
  raw.prepare("UPDATE observatory SET active_run_id=NULL WHERE active_run_id=?").run(id);
}
function control(raw: SqliteDatabase["raw"]) { const row = raw.prepare("SELECT holder_id,generation,active_run_id FROM observatory").get(); return row ? { ...row } : undefined; }
function command(raw: SqliteDatabase["raw"], id: string) { return raw.prepare("SELECT status,user_id,fingerprint FROM commands WHERE id=?").get(id); }
const proof = (at = now + 3000) => ({ bridgeState: "stopped", observedAt: at, now: at });

test("expected-run input is canonical, action-scoped, optional and included in the idempotency fingerprint", () => {
  const base = { generation: 1, idempotencyKey: requestId() };
  assert.equal(parseAction({ ...base, action: "stop", expectedRunId: RUN_A }).action, "stop");
  assert.equal(parseAction({ ...base, action: "release", expectedRunId: RUN_A }).action, "release");
  assert.equal(parseAction({ ...base, action: "release", expectedRunId: null }).action, "release");
  const ordinary = parseAction({ ...base, action: "stop" });
  assert.equal(Object.hasOwn(ordinary, "expectedRunId"), false);
  assert.notEqual(fingerprint(ordinary), fingerprint(parseAction({ ...base, action: "stop", expectedRunId: RUN_A })));
  for (const invalid of [RUN_A.toUpperCase(), "not-a-run", "", 1, [], {}, undefined]) {
    assert.throws(() => parseAction({ ...base, action: "stop", expectedRunId: invalid }), error => error instanceof ObservatoryError && error.status === 400);
  }
  assert.throws(() => parseAction({ ...base, action: "stop", expectedRunId: null }), ObservatoryError);
  for (const action of ["acquire", "takeover", "join-queue", "leave-queue", "start"]) {
    assert.throws(() => parseAction({ ...base, action, expectedRunId: RUN_A, targetId: "m31", durationMinutes: 5 }), ObservatoryError);
  }
});

test("a stale guarded cleanup cannot reserve an effect or mutate a newer run under the same lease", async t => {
  const { db, raw } = storage(); t.after(() => db.close());
  await acquireControl(db, acquire()); await reserveRun(db, run()); terminal(raw);
  assert.equal(await reserveRun(db, run(RUN_B)), true);
  const stale = guard("stop", RUN_A);
  assert.deepEqual(await reserveGuardedCommand(db, stale), { kind: "guard_rejected", authorized: true });
  assert.equal(command(raw, stale.id)!.status, "failed");
  assert.equal((await reserveGuardedCommand(db, { ...stale, expectedRunId: RUN_B, fingerprint: fingerprint({action:"stop",generation:1,idempotencyKey:stale.id,expectedRunId:RUN_B}) })).kind, "conflict");
  assert.equal(await stopOrRelease(db, { userId: "alice", email: "alice@example.com", generation: 1, now: now + 3000, release: true, expectedRunId: RUN_A }), false);
  assert.equal(raw.prepare("SELECT state FROM runs WHERE id=?").get(RUN_B)!.state, "slewing");
  assert.deepEqual(control(raw), { holder_id: "alice", generation: 1, active_run_id: RUN_B });
});

test("matching guarded stop and release preserve the normal lease and terminal-run behavior", async t => {
  for (const release of [false, true]) {
    const { db, raw } = storage(); t.after(() => db.close());
    await acquireControl(db, acquire()); await reserveRun(db, run());
    assert.deepEqual(await reserveGuardedCommand(db, guard(release ? "release" : "stop", RUN_A)), { kind: "new" });
    assert.equal(await stopOrRelease(db, { userId: "alice", email: "alice@example.com", generation: 1, now: now + 3000, release, expectedRunId: RUN_A }), true);
    assert.equal(raw.prepare("SELECT state FROM runs WHERE id=?").get(RUN_A)!.state, "stopped");
    assert.deepEqual(control(raw), { holder_id: release ? null : "alice", generation: release ? 2 : 1, active_run_id: null });
  }
});

test("release accepts the exact latest terminal run after clearing active work, and rejects older terminal history", async t => {
  for (const newer of [false, true]) {
    const { db, raw } = storage(); t.after(() => db.close());
    await acquireControl(db, acquire()); await reserveRun(db, run()); terminal(raw);
    if (newer) { await reserveRun(db, run(RUN_B)); terminal(raw, RUN_B); }
    const cleanup = guard("release", RUN_A);
    assert.deepEqual(await reserveGuardedCommand(db, cleanup), newer ? { kind: "guard_rejected", authorized: true } : { kind: "new" });
    assert.equal(await stopOrRelease(db, { userId: "alice", email: "alice@example.com", generation: 1, now: now + 3000, release: true, expectedRunId: RUN_A }), !newer);
    assert.equal(control(raw)!.holder_id, newer ? "alice" : null);
  }
});

test("idle-only release and a racing start have one winner in either SQLite admission order", async t => {
  for (const cleanupFirst of [false, true]) {
    const { db, raw } = storage(); t.after(() => db.close());
    await acquireControl(db, acquire());
    const cleanup = guard("release", null);
    if (cleanupFirst) {
      const [reservation, started] = await Promise.all([reserveGuardedCommand(db, cleanup), reserveRun(db, run())]);
      assert.deepEqual(reservation, { kind: "new" }); assert.equal(started, false);
      assert.equal(raw.prepare("SELECT count(*) AS n FROM runs").get()!.n, 0);
    } else {
      const [started, reservation] = await Promise.all([reserveRun(db, run()), reserveGuardedCommand(db, cleanup)]);
      assert.equal(started, true); assert.deepEqual(reservation, { kind: "guard_rejected", authorized: true });
      assert.equal(command(raw, cleanup.id)!.status, "failed");
      assert.equal(await stopOrRelease(db, { userId: "alice", email: "alice@example.com", generation: 1, now: now + 3000, release: true, expectedRunId: null }), false);
      assert.equal(control(raw)!.active_run_id, RUN_A);
    }
  }
});

test("knowing a run guard never grants a different holder, viewer or premature recovery control", async t => {
  const { db, raw } = storage(); t.after(() => db.close());
  await acquireControl(db, acquire()); await reserveRun(db, run());
  for (const options of [{ userId: "bob" }, { userId: "viewer" }, { userId: "owner", recovery: true }, { userId: "viewer", recovery: true, at: now + 1_800_001 }]) {
    const cleanup = guard("stop", RUN_A, options);
    assert.deepEqual(await reserveGuardedCommand(db, cleanup), { kind: "guard_rejected", authorized: false });
    assert.equal(command(raw, cleanup.id)!.status, "failed");
  }
  raw.prepare("UPDATE members SET role='viewer' WHERE user_id='alice'").run();
  const revoked = guard("stop", RUN_A);
  assert.deepEqual(await reserveGuardedCommand(db, revoked), { kind: "guard_rejected", authorized: false });
  assert.equal(raw.prepare("SELECT state FROM runs WHERE id=?").get(RUN_A)!.state, "slewing");
});

test("owner recovery keeps expiry, generation and expected-run fences", async t => {
  const { db, raw } = storage(); t.after(() => db.close());
  await acquireControl(db, acquire()); await reserveRun(db, run());
  const cleanup = guard("release", RUN_A, { userId: "owner", recovery: true, at: now + 1_800_001 });
  assert.deepEqual(await reserveGuardedCommand(db, cleanup), { kind: "new" });
  terminal(raw);
  assert.equal(await recoverStoppedControl(db, { ownerId: "owner", generation: 1, now: cleanup.now, release: true, expectedRunId: RUN_B }), false);
  assert.equal(await recoverStoppedControl(db, { ownerId: "owner", generation: 2, now: cleanup.now, release: true, expectedRunId: RUN_A }), false);
  assert.equal(await recoverStoppedControl(db, { ownerId: "owner", generation: 1, now: cleanup.now, release: true, expectedRunId: RUN_A }), true);
  assert.equal(control(raw)!.holder_id, null);
});

test("guard fingerprints preserve exact replay and reject a changed run under the same request ID", async t => {
  const { db, raw } = storage(); t.after(() => db.close());
  await acquireControl(db, acquire()); await reserveRun(db, run());
  const cleanup = guard("stop", RUN_A);
  assert.deepEqual(await reserveGuardedCommand(db, cleanup), { kind: "new" });
  const replay = await reserveGuardedCommand(db, cleanup);
  assert.equal(replay.kind, "existing");
  if (replay.kind === "existing") assert.equal(replay.status, "pending");
  const changed = guard("stop", RUN_B, { id: cleanup.id });
  assert.deepEqual(await reserveGuardedCommand(db, changed), { kind: "conflict" });
  assert.equal(raw.prepare("SELECT count(*) AS n FROM commands").get()!.n, 1);
});

test("pending and unknown guarded cleanup globally fence starts and takeover across generation changes", async t => {
  for (const state of ["pending", "unknown"]) {
    const { db, raw } = storage(); t.after(() => db.close());
    await acquireControl(db, acquire());
    const cleanup = guard("release", null);
    await reserveGuardedCommand(db, cleanup);
    raw.prepare("UPDATE commands SET status=? WHERE id=?").run(state, cleanup.id);
    raw.prepare("UPDATE observatory SET holder_id='owner',holder_name='Owner',generation=2").run();
    assert.equal(await reserveRun(db, run(RUN_B, "owner", 2)), false);
    assert.equal(await acquireControl(db, acquire("owner", 2, true)), false);
    raw.prepare("UPDATE observatory SET holder_id=NULL,holder_name=NULL,lease_expires=NULL").run();
    assert.equal(await acquireControl(db, acquire("bob", 2)), false);
    raw.prepare("UPDATE commands SET status='failed' WHERE id=?").run(cleanup.id);
    assert.equal(await acquireControl(db, acquire("bob", 2)), true);
  }
});

test("a stale cleanup outcome cannot clear a later run after its admission barrier is retired", async t => {
  const { db, raw } = storage(); t.after(() => db.close());
  await acquireControl(db, acquire()); await reserveRun(db, run());
  const cleanup = guard("stop", RUN_A);
  await reserveGuardedCommand(db, cleanup);
  terminal(raw);
  raw.prepare("UPDATE commands SET status='done' WHERE id=?").run(cleanup.id);
  assert.equal(await reserveRun(db, run(RUN_B)), true);
  assert.equal(await stopOrRelease(db, { userId: "alice", email: "alice@example.com", generation: 1, now: now + 4000, release: false, expectedRunId: RUN_A }), false);
  assert.equal(raw.prepare("SELECT state FROM runs WHERE id=?").get(RUN_B)!.state, "slewing");
  assert.equal(control(raw)!.active_run_id, RUN_B);
});

test("fresh bridge proof retires orphan unknown guards without changing a newer controller, but never a live pending request", async t => {
  for (const state of ["pending", "unknown"]) {
    const { db, raw } = storage(); t.after(() => db.close());
    await acquireControl(db, acquire()); await reserveRun(db, run()); terminal(raw);
    const cleanup = guard("release", RUN_A);
    await reserveGuardedCommand(db, cleanup);
    raw.prepare("UPDATE commands SET status=? WHERE id=?").run(state, cleanup.id);
    raw.prepare("UPDATE observatory SET holder_id='owner',holder_name='Owner',generation=2").run();
    const before = control(raw);
    assert.equal(await reconcileReleasedControl(db, proof(now + 1000)), false);
    assert.equal(await reconcileReleasedControl(db, proof()), state === "unknown");
    assert.deepEqual(control(raw), before);
    assert.equal(command(raw, cleanup.id)!.status, state === "unknown" ? "done" : "pending");
  }
});

test("a stopped bridge cannot retire an unknown physical run after its active pointer is lost", async t => {
  const { db, raw } = storage(); t.after(() => db.close());
  await acquireControl(db, acquire());
  assert.equal(await reserveRun(db, { ...run(), mode:"live" }), true);
  const cleanup = guard("release", RUN_A);
  assert.equal((await reserveGuardedCommand(db, cleanup)).kind, "new");
  raw.prepare("UPDATE commands SET status='unknown' WHERE id=?").run(cleanup.id);
  raw.prepare("UPDATE observatory SET active_run_id=NULL,holder_id='owner',holder_name='Owner',generation=2").run();
  const before = control(raw);
  assert.equal(await reconcileReleasedControl(db, proof()), false);
  assert.equal(command(raw, cleanup.id)!.status, "unknown");
  assert.equal(raw.prepare("SELECT state FROM runs WHERE id=?").get(RUN_A)!.state, "unknown");
  assert.deepEqual(control(raw), before);
  assert.equal(await acquireControl(db, acquire("owner", 2, true)), false);
  // This fixture stands in for the existing trusted exact-run terminal
  // reconciliation; a transport status must never perform this transition.
  terminal(raw);
  assert.equal(await reconcileReleasedControl(db, proof()), true);
  assert.equal(command(raw, cleanup.id)!.status, "done");
  assert.deepEqual(control(raw), before);
});

test("null cleanup requires no admitted observation in its lease before admission and after unknown recovery", async t => {
  for (const admittedBefore of [false, true]) {
    const { db, raw } = storage(); t.after(() => db.close());
    await acquireControl(db, acquire());
    if (admittedBefore) { await reserveRun(db, run()); terminal(raw); }
    const cleanup = guard("release", null);
    const reserved = await reserveGuardedCommand(db, cleanup);
    if (admittedBefore) {
      assert.deepEqual(reserved, {kind:"guard_rejected",authorized:true});
      assert.equal(command(raw, cleanup.id)!.status, "failed");
      continue;
    }
    assert.equal(reserved.kind, "new");
    raw.prepare("UPDATE commands SET status='unknown' WHERE id=?").run(cleanup.id);
    // Simulate an unexpected persisted run with an absent active pointer.
    // Even making that run terminal cannot turn an idle-only request into a
    // cleanup request for a capture that its payload never identified.
    raw.prepare("INSERT INTO runs(id,target_id,requested_by_id,requested_by,state,mode,started_at,ends_at,duration_minutes,generation) VALUES (?,'m31','alice','alice','unknown','live',?,?,5,1)").run(RUN_A,now+1000,now+301000);
    raw.prepare("UPDATE observatory SET holder_id='owner',holder_name='Owner',generation=2").run();
    const before = control(raw);
    assert.equal(await reconcileReleasedControl(db, proof()), false);
    terminal(raw);
    assert.equal(await reconcileReleasedControl(db, proof()), false);
    assert.equal(command(raw, cleanup.id)!.status, "unknown");
    assert.deepEqual(control(raw), before);
  }
});

test("only process-start recovery converts abandoned guarded pending to unknown, without replay or age expiry", async t => {
  const directory = mkdtempSync(join(tmpdir(), "seestar-guard-restart-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const filename = join(directory, "state.sqlite");
  const { db, raw } = storage(filename);
  await recoverGuardedCommandsOnStartup(db);
  await acquireControl(db, acquire());
  const cleanup = guard("release", null);
  await reserveGuardedCommand(db, cleanup);
  await recoverGuardedCommandsOnStartup(db);
  assert.equal(command(raw, cleanup.id)!.status, "pending");
  const sameProcessHandle = new SqliteDatabase(filename);
  await recoverGuardedCommandsOnStartup(sameProcessHandle);
  assert.equal(command(sameProcessHandle.raw, cleanup.id)!.status, "pending");
  sameProcessHandle.close();
  assert.equal(await reconcileReleasedControl(db, proof(now + 10_000_000)), false);
  assert.equal(command(raw, cleanup.id)!.status, "pending");
  db.close();
  // A fresh process has a fresh global registry. Merely opening a second
  // connection above must not be mistaken for a process restart.
  const processGlobal = globalThis as typeof globalThis & { __seestarGuardRecovery?: unknown };
  const previousRegistry = processGlobal.__seestarGuardRecovery;
  delete processGlobal.__seestarGuardRecovery;
  t.after(() => { processGlobal.__seestarGuardRecovery = previousRegistry; });
  const restarted = new SqliteDatabase(filename); t.after(() => restarted.close());
  await recoverGuardedCommandsOnStartup(restarted);
  assert.equal(command(restarted.raw, cleanup.id)!.status, "unknown");
  const replay = await reserveGuardedCommand(restarted, cleanup);
  assert.equal(replay.kind, "existing");
  assert.equal(restarted.raw.prepare("SELECT count(*) AS n FROM commands").get()!.n, 1);
  assert.equal(await acquireControl(restarted, acquire("owner", 1, true)), false);
  assert.equal(await reconcileReleasedControl(restarted, proof()), true);
  assert.equal(command(restarted.raw, cleanup.id)!.status, "done");
  assert.equal(control(restarted.raw)!.holder_id, null);
});
