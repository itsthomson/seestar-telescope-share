import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { SqliteDatabase, type SqlDatabase, type SqlStatement } from "../db/sqlite.ts";
import { authenticateSession, ensurePortalCredentials, login, logout, portalCredentialDigest, SESSION_MS } from "../lib/auth/core.ts";
import type { PortalConfig } from "../lib/auth/config.ts";
import { decryptPortalCredentials } from "../lib/auth/credentials.ts";
import { randomToken, tokenHash } from "../lib/auth/password.ts";
import { enqueueObserver, pruneQueue } from "../lib/observatory/store.ts";

const now = 1_800_000_000_000;
const config: PortalConfig = { encryptionKey: "synthetic-queue-eligibility-encryption-key-for-offline-tests", legacyOwner: null };

async function portalFixture(t: TestContext) {
  const db = new SqliteDatabase(":memory:");
  t.after(() => db.close());
  const portal = await ensurePortalCredentials(db, config, now);
  return { db, portal, passwords: decryptPortalCredentials(config, portal) };
}

async function queueGuest(db: SqliteDatabase, password: string, name = "Queued observer") {
  const signedIn = await login(db, config, password, { name, now });
  assert.equal(await enqueueObserver(db, { userId: signedIn.user.userId, email: signedIn.user.email, name, now }), true);
  return signedIn;
}

function queued(db: SqliteDatabase) {
  return db.raw.prepare("SELECT user_id,name,joined_at FROM queue ORDER BY joined_at,user_id").all().map(row => ({ ...row }));
}

function protectedState(db: SqliteDatabase) {
  return Object.fromEntries(["observatory", "members", "runs", "commands", "auth_accounts", "auth_sessions", "auth_invites", "portal_auth", "audit"].map(table => [table,
    db.raw.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => ({ ...row })),
  ]));
}

// Pause the queue mutation before SQLite starts it. Authentication can change
// during the request, but the eventual DELETE must inspect current sessions.
function pauseAuthenticatedQueueDelete(db: SqliteDatabase) {
  let entered!: () => void, resume!: () => void;
  const waiting = new Promise<void>(resolve => { entered = resolve; });
  const released = new Promise<void>(resolve => { resume = resolve; });
  const originals = new WeakMap<SqlStatement, { statement: SqlStatement; sql: string }>();
  let paused = false;
  const before = async (sql: string) => {
    if (!paused && /DELETE\s+FROM\s+queue/i.test(sql) && /auth_sessions/i.test(sql)) {
      paused = true;
      entered();
      await released;
    }
  };
  const wrap = (statement: SqlStatement, sql: string): SqlStatement => {
    const wrapped: SqlStatement = {
      bind: (...values) => wrap(statement.bind(...values), sql),
      async run<T>() { await before(sql); return statement.run<T>(); },
      first: <T>() => statement.first<T>(),
      all: <T>() => statement.all<T>(),
    };
    originals.set(wrapped, { statement, sql });
    return wrapped;
  };
  const observed: SqlDatabase = {
    prepare: sql => wrap(db.prepare(sql), sql),
    async batch<T>(statements: SqlStatement[]) {
      const inner = statements.map(statement => {
        const original = originals.get(statement);
        assert.ok(original, "transaction did not use the observed database");
        return original;
      });
      await before(inner.map(value => value.sql).join("\n"));
      return db.batch<T>(inner.map(value => value.statement));
    },
  };
  return { db: observed, waiting, resume };
}

async function waitForDelete(waiting: Promise<void>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([waiting, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("authenticated queue DELETE did not reach its atomic session check")), 2000); })]);
  } finally { clearTimeout(timer); }
}

test("portal session expiry prunes only the queue and preserves live ownership and unknown outcomes", async t => {
  const { db, passwords } = await portalFixture(t);
  const guest = await queueGuest(db, passwords.sharedPassword);
  db.raw.prepare("INSERT INTO runs(id,target_id,requested_by_id,requested_by,state,mode,started_at,ends_at,duration_minutes,generation) VALUES ('unconfirmed','m31',?,'Observer','unknown','live',?,?,5,7)").run(guest.user.userId, now, now + 300_000);
  db.raw.prepare("UPDATE observatory SET holder_id=?,holder_name='Observer',lease_expires=?,generation=7,active_run_id='unconfirmed'").run(guest.user.userId, now + SESSION_MS + 1000);
  db.raw.prepare("INSERT INTO commands(id,user_id,fingerprint,action,status,created_at,error_code,error_message) VALUES ('old-stop',?,?,'stop','unknown',?,'command_unknown','Unconfirmed outcome')").run(guest.user.userId, JSON.stringify([["action", "stop"]]), now - 1000);
  const before = protectedState(db);
  assert.equal(await authenticateSession(db, config, guest.token, now + SESSION_MS), null);
  await pruneQueue(db, now + SESSION_MS);
  assert.deepEqual(queued(db), []);
  assert.deepEqual(protectedState(db), before);
});

test("logout removes only that unreachable queue principal while another authenticated observer remains", async t => {
  const { db, passwords } = await portalFixture(t);
  const first = await queueGuest(db, passwords.sharedPassword, "First");
  const second = await queueGuest(db, passwords.sharedPassword, "Second");
  await logout(db, first.token);
  const before = protectedState(db);
  await pruneQueue(db, now);
  assert.deepEqual(queued(db).map(row => row.user_id), [second.user.userId]);
  assert.deepEqual(protectedState(db), before);
  assert.equal(await authenticateSession(db, config, first.token, now), null);
  assert.ok(await authenticateSession(db, config, second.token, now));
});

test("valid reauthentication preserves an old queue position without a joined-at timeout", async t => {
  const { db, passwords } = await portalFixture(t);
  const first = await queueGuest(db, passwords.sharedPassword);
  const refreshed = await login(db, config, passwords.sharedPassword, { name: "Renamed observer", existingToken: first.token, now: now + SESSION_MS - 1 });
  assert.equal(refreshed.user.userId, first.user.userId);
  assert.equal(await authenticateSession(db, config, first.token, now + SESSION_MS), null);
  assert.ok(await authenticateSession(db, config, refreshed.token, now + SESSION_MS + 1));
  await pruneQueue(db, now + SESSION_MS + 1);
  assert.deepEqual(queued(db), [{ user_id: first.user.userId, name: "Renamed observer", joined_at: now }]);
});

test("any remaining valid session retains the queue entry when a sibling session expires", async t => {
  const { db, passwords, portal } = await portalFixture(t);
  const guest = await queueGuest(db, passwords.sharedPassword);
  const secondToken = randomToken();
  db.raw.prepare("INSERT INTO auth_sessions(token_hash,user_id,credential_digest,grant_version,expires_at) VALUES (?,?,?,?,?)").run(tokenHash(secondToken), guest.user.userId, portalCredentialDigest(portal, "shared"), portal.shared_version, now + SESSION_MS + 1000);
  assert.ok(await authenticateSession(db, config, guest.token, now));
  assert.ok(await authenticateSession(db, config, secondToken, now));
  await pruneQueue(db, now + SESSION_MS);
  assert.equal(queued(db)[0]?.user_id, guest.user.userId);
  assert.ok(await authenticateSession(db, config, secondToken, now + SESSION_MS));
});

test("future sessions cannot retain a principal rejected by current portal authentication", async t => {
  for (const mismatch of ["legacy-marker", "legacy-email", "empty-email-principal", "invalid-email-principal", "digest", "version", "member-email", "member-principal", "viewer", "missing-account"] as const) {
    await t.test(mismatch, async sub => {
      const { db, passwords } = await portalFixture(sub);
      const guest = await queueGuest(db, passwords.sharedPassword);
      const id = guest.user.userId;
      if (mismatch === "legacy-marker") db.raw.prepare("UPDATE auth_accounts SET password_hash='legacy-password' WHERE id=?").run(id);
      if (mismatch === "legacy-email" || mismatch === "empty-email-principal" || mismatch === "invalid-email-principal") {
        const email = mismatch === "legacy-email" ? "old-guest@example.test" : mismatch === "empty-email-principal" ? "observer_@portal.invalid" : "observer_g@portal.invalid";
        db.raw.prepare("UPDATE auth_accounts SET email=? WHERE id=?").run(email, id);
        db.raw.prepare("UPDATE members SET email=? WHERE user_id=?").run(email, id);
      }
      if (mismatch === "digest") db.raw.prepare("UPDATE auth_sessions SET credential_digest=? WHERE user_id=?").run(tokenHash("obsolete credential digest"), id);
      if (mismatch === "version") db.raw.prepare("UPDATE auth_sessions SET grant_version=grant_version+1 WHERE user_id=?").run(id);
      if (mismatch === "member-email") db.raw.prepare("UPDATE members SET email='different@example.test' WHERE user_id=?").run(id);
      if (mismatch === "member-principal") db.raw.prepare("UPDATE members SET user_id='different-principal' WHERE user_id=?").run(id);
      if (mismatch === "viewer") db.raw.prepare("UPDATE members SET role='viewer' WHERE user_id=?").run(id);
      if (mismatch === "missing-account") db.raw.prepare("DELETE FROM auth_accounts WHERE id=?").run(id);
      assert.equal(await authenticateSession(db, config, guest.token, now), null);
      const before = protectedState(db);
      await pruneQueue(db, now);
      assert.deepEqual(queued(db), []);
      assert.deepEqual(protectedState(db), before);
    });
  }
});

test("queue email validation matches authentication's minimum valid principal grammar", async t => {
  const { db, passwords } = await portalFixture(t);
  const guest = await queueGuest(db, passwords.sharedPassword);
  const email = "observer_a@portal.invalid";
  db.raw.prepare("UPDATE auth_accounts SET email=? WHERE id=?").run(email, guest.user.userId);
  db.raw.prepare("UPDATE members SET email=? WHERE user_id=?").run(email, guest.user.userId);
  assert.ok(await authenticateSession(db, config, guest.token, now));
  await pruneQueue(db, now);
  assert.equal(queued(db)[0]?.user_id, guest.user.userId);
});

test("stable owner queue identity survives without a browser session or operator membership", async t => {
  const { db, portal } = await portalFixture(t);
  db.raw.prepare("INSERT INTO queue(user_id,name,joined_at) VALUES (?,'Owner',?)").run(portal.owner_id, now - 10 * SESSION_MS);
  assert.equal(db.raw.prepare("SELECT count(*) AS n FROM auth_sessions").get()!.n, 0);
  await pruneQueue(db, now);
  assert.equal(queued(db)[0]?.user_id, portal.owner_id);
});

test("non-portal fixtures retain existing membership eligibility without requiring auth accounts", async t => {
  const db = new SqliteDatabase(":memory:");
  t.after(() => db.close());
  db.raw.prepare("INSERT INTO observatory(id,owner_id,owner_email,generation,roof_status,roof_updated_at) VALUES ('primary','owner','owner@example.test',0,'unknown',?)").run(now);
  db.raw.prepare("INSERT INTO members(email,user_id,name,role,invited_at) VALUES ('alice@example.test','alice','Alice','operator',?)").run(now);
  db.raw.prepare("INSERT INTO queue(user_id,name,joined_at) VALUES ('owner','Owner',0),('alice','Alice',1),('orphan','Orphan',2)").run();
  await pruneQueue(db, now);
  assert.deepEqual(queued(db).map(row => row.user_id), ["owner", "alice"]);
});

test("a valid same-principal refresh winning before atomic pruning preserves its queue position", async t => {
  const { db, passwords } = await portalFixture(t);
  const first = await queueGuest(db, passwords.sharedPassword);
  const gate = pauseAuthenticatedQueueDelete(db);
  const pruning = pruneQueue(gate.db, now + SESSION_MS);
  try {
    await waitForDelete(gate.waiting);
    const refreshed = await login(db, config, passwords.sharedPassword, { name: "Still queued", existingToken: first.token, now: now + SESSION_MS - 1 });
    assert.equal(refreshed.user.userId, first.user.userId);
    assert.ok(await authenticateSession(db, config, refreshed.token, now + SESSION_MS));
  } finally { gate.resume(); await pruning; }
  assert.deepEqual(queued(db), [{ user_id: first.user.userId, name: "Still queued", joined_at: now }]);
});

test("logout winning before atomic pruning cannot retain an entry from an earlier session snapshot", async t => {
  const { db, passwords } = await portalFixture(t);
  const guest = await queueGuest(db, passwords.sharedPassword);
  const gate = pauseAuthenticatedQueueDelete(db);
  const pruning = pruneQueue(gate.db, now);
  try {
    await waitForDelete(gate.waiting);
    await logout(db, guest.token);
  } finally { gate.resume(); await pruning; }
  assert.deepEqual(queued(db), []);
});

test("a newer credential generation cannot be pruned using an earlier digest snapshot", async t => {
  const { db, passwords, portal } = await portalFixture(t);
  const guest = await queueGuest(db, passwords.sharedPassword);
  const gate = pauseAuthenticatedQueueDelete(db);
  const pruning = pruneQueue(gate.db, now);
  try {
    await waitForDelete(gate.waiting);
    // Isolate the credential-generation race without rotation's separate queue
    // cleanup: the principal has a genuinely valid current session at DELETE.
    const next = { ...portal, shared_version: portal.shared_version + 1 };
    await db.batch([
      db.prepare("UPDATE portal_auth SET shared_version=? WHERE id='primary'").bind(next.shared_version),
      db.prepare("UPDATE auth_sessions SET credential_digest=?,grant_version=? WHERE user_id=?").bind(portalCredentialDigest(next, "shared"), next.shared_version, guest.user.userId),
    ]);
    assert.ok(await authenticateSession(db, config, guest.token, now));
  } finally { gate.resume(); await pruning; }
  assert.deepEqual(queued(db), [{ user_id: guest.user.userId, name: "Queued observer", joined_at: now }]);
  // A subsequent fresh snapshot also accepts the new session generation.
  await pruneQueue(db, now);
  assert.equal(queued(db)[0]?.user_id, guest.user.userId);
});
