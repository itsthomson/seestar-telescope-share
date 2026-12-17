import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { SqliteDatabase } from "../db/sqlite.ts";
import { authenticateSession, ensurePortalCredentials, login } from "../lib/auth/core.ts";
import { decryptPortalCredentials } from "../lib/auth/credentials.ts";

const script = fileURLToPath(new URL("../scripts/set-shared-password.mjs", import.meta.url));
function tempDirectory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "host-password-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function fixture(t: TestContext) {
  const dir = tempDirectory(t);
  const path = join(dir, "portal.sqlite");
  const config = { encryptionKey: randomBytes(32).toString("hex"), legacyOwner: null };
  const db = new SqliteDatabase(path);
  t.after(() => db.close());
  const row = await ensurePortalCredentials(db, config);
  return { dir, path, db, config, row, pair: decryptPortalCredentials(config, row) };
}

function invoke(dir: string, input: string | Buffer, env: Record<string, string>, credentials: string[] = []) {
  const child = spawnSync(process.execPath, [script], { cwd: dir, env: { NODE_ENV: "test", ...env }, input, encoding: "utf8", timeout: 15_000 });
  if (child.error) throw child.error;
  assert.notEqual(child.status, null, "CLI must exit normally");
  const output = child.stdout + child.stderr;
  for (const secret of credentials) assert.ok(!output.includes(secret), "CLI exposed a credential");
  return child.status;
}

test("host can change the shared password without an owner login and retry without logging out the new guest", async (t) => {
  const { dir, path, db, config, row, pair } = await fixture(t);
  const before = await login(db, config, pair.sharedPassword, {name: "First visitor"});
  const password = "  Nébula-" + randomBytes(12).toString("hex") + "\n";
  const env = { DB_PATH: path, PORTAL_AUTH_KEY: config.encryptionKey };
  const secrets = [password.trim(), pair.sharedPassword, pair.ownerPassword, config.encryptionKey];
  assert.equal(invoke(dir, password, env, secrets), 0);
  assert.equal(await authenticateSession(db, config, before.token), null);
  await assert.rejects(login(db, config, pair.sharedPassword, {name: "Old guest"}), {code: "invalid_credentials"});
  const after = await login(db, config, password, {name: "Second visitor"});
  assert.equal(after.user.displayName, "Second visitor");
  assert.equal(after.user.isOwner, false);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM auth_sessions").first<{n: number}>())?.n, 1);
  const updated = await ensurePortalCredentials(db, config);
  assert.equal(updated.shared_version, row.shared_version + 1);
  assert.equal(updated.owner_hash, row.owner_hash);
  assert.deepEqual(decryptPortalCredentials(config, updated), { sharedPassword: password, ownerPassword: pair.ownerPassword });

  assert.equal(invoke(dir, password, env, secrets), 0);
  assert.deepEqual(await ensurePortalCredentials(db, config), updated);
  assert.equal((await authenticateSession(db, config, after.token))?.userId, after.user.userId);
});

test("missing database or key, an incorrect key, and invalid input fail without changing stored credentials", async (t) => {
  const { dir, path, db, config, row, pair } = await fixture(t);
  const password = randomBytes(24).toString("hex");
  const absent = join(dir, "absent.sqlite");
  const env = { DB_PATH: path, PORTAL_AUTH_KEY: config.encryptionKey };
  for (const options of [
    { PORTAL_AUTH_KEY: config.encryptionKey },
    { ...env, DB_PATH: absent },
    { DB_PATH: path },
    { ...env, PORTAL_AUTH_KEY: randomBytes(32).toString("hex") },
  ] as Record<string, string>[]) {
    assert.notEqual(invoke(dir, password, options, [password, pair.ownerPassword]), 0);
  }
  assert.notEqual(invoke(dir, "short", env), 0);
  assert.notEqual(invoke(dir, Buffer.from([0xff, ...Buffer.from(password)]), env), 0);
  assert.equal(existsSync(join(dir, ".data")), false);
  assert.equal(existsSync(absent), false);
  assert.deepEqual(await ensurePortalCredentials(db, config), row);
});

test("host reset preserves the current password and guest session during an unresolved live observation", async (t) => {
  const { dir, path, db, config, row, pair } = await fixture(t);
  const guest = await login(db, config, pair.sharedPassword, {name: "Observing visitor"});
  await db.prepare("INSERT INTO runs(id,target_id,requested_by_id,requested_by,state,mode,started_at,ends_at,duration_minutes,generation) VALUES ('r','m31',?,?,'unknown','live',0,300000,5,1)")
    .bind(guest.user.userId, guest.user.displayName).run();
  const password = randomBytes(18).toString("hex");
  assert.notEqual(invoke(dir, password, { DB_PATH: path, GATEWAY_TOKEN: config.encryptionKey }, [password, pair.ownerPassword]), 0);
  assert.deepEqual(await ensurePortalCredentials(db, config), row);
  assert.equal((await authenticateSession(db, config, guest.token))?.userId, guest.user.userId);
});
