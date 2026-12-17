import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { SqliteDatabase } from "../db/sqlite.ts";
import { acquireControl } from "../lib/observatory/store.ts";

function temporary() {
  const directory = mkdtempSync(join(tmpdir(), "seestar-sqlite-"));
  return { directory, database: join(directory, "data", "observatory.sqlite"), cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

test("startup creates the database directory, applies migrations once and persists across restart", async () => {
  const t = temporary();
  try {
    const db = new SqliteDatabase(t.database);
    const initial = await db.prepare("SELECT count(*) AS n FROM _seestar_migrations").first<{ n: number }>();
    assert.ok(initial && initial.n > 0);
    await db.prepare("INSERT INTO audit(id,actor_id,actor,action,detail,created_at) VALUES ('first','owner','Owner','test','Persistent row',1)").run();
    db.close();
    const reopened = new SqliteDatabase(t.database);
    assert.equal((await reopened.prepare("SELECT count(*) AS n FROM _seestar_migrations").first<{ n: number }>())?.n, initial.n);
    assert.equal((await reopened.prepare("SELECT detail FROM audit WHERE id='first'").first<{ detail: string }>())?.detail, "Persistent row");
    reopened.close();
  } finally { t.cleanup(); }
});

test("production transaction rolls back every statement on a failure", async () => {
  const db = new SqliteDatabase(":memory:");
  try {
    await assert.rejects(db.batch([
      db.prepare("INSERT INTO audit(id,actor_id,actor,action,detail,created_at) VALUES ('duplicate','owner','Owner','test','Must roll back',1)"),
      db.prepare("INSERT INTO audit(id,actor_id,actor,action,detail,created_at) VALUES ('duplicate','owner','Owner','test','Conflict',2)"),
    ]));
    assert.equal((await db.prepare("SELECT count(*) AS n FROM audit").first<{ n: number }>())?.n, 0);
  } finally { db.close(); }
});

test("transactions reject statements from another database before making writes", async () => {
  const first = new SqliteDatabase(":memory:");
  const second = new SqliteDatabase(":memory:");
  try {
    await assert.rejects(first.batch([second.prepare("SELECT 1")]), /cannot mix/);
    assert.equal((await first.prepare("SELECT count(*) AS n FROM audit").first<{ n: number }>())?.n, 0);
  } finally { first.close(); second.close(); }
});

test("database reopening detects edits to previously applied migrations", () => {
  const t = temporary();
  try {
    const directory = join(t.directory, "migrations");
    cpSync(resolve("drizzle"), directory, { recursive: true });
    const db = new SqliteDatabase(t.database, { migrationsDirectory: directory });
    db.close();
    const journal = JSON.parse(readFileSync(join(directory, "meta", "_journal.json"), "utf8"));
    const file = join(directory, journal.entries[0].tag + ".sql");
    writeFileSync(file, readFileSync(file, "utf8") + "\n-- changed after apply\n");
    assert.throws(() => new SqliteDatabase(t.database, { migrationsDirectory: directory }), /Applied migration changed/);
  } finally { t.cleanup(); }
});

test("failed migration is atomic and cannot leave half its schema installed", () => {
  const t = temporary();
  try {
    const directory = join(t.directory, "migrations");
    cpSync(resolve("drizzle"), directory, { recursive: true });
    const journalPath = join(directory, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8"));
    const index = journal.entries.length;
    const tag = `${String(index).padStart(4, "0")}_broken_test`;
    journal.entries.push({ idx: index, tag });
    writeFileSync(journalPath, JSON.stringify(journal));
    writeFileSync(join(directory, tag + ".sql"), "CREATE TABLE half_installed (id TEXT); INVALID SQL;");
    assert.throws(() => new SqliteDatabase(t.database, { migrationsDirectory: directory }));
    // Repair this unapplied migration; the table must not already exist.
    writeFileSync(join(directory, tag + ".sql"), "CREATE TABLE half_installed (id TEXT);");
    const db = new SqliteDatabase(t.database, { migrationsDirectory: directory });
    db.close();
  } finally { t.cleanup(); }
});

test("two connections to one file cannot both acquire the same telescope lease", async () => {
  const t = temporary();
  const first = new SqliteDatabase(t.database);
  const second = new SqliteDatabase(t.database);
  const now = Date.now();
  try {
    await first.prepare("INSERT INTO observatory(id,owner_id,owner_email,generation,roof_status,roof_updated_at) VALUES ('primary','owner','owner@example.com',0,'open',?)").bind(now).run();
    await first.prepare("INSERT INTO members(email,user_id,name,role,invited_at) VALUES ('other@example.com','other','Other','operator',?)").bind(now).run();
    const make = (userId: string) => ({ userId, email: `${userId}@example.com`, name: userId, now, expiresAt: now + 1800000, generation: 0, takeover: false, simulator: true });
    const results = await Promise.all([acquireControl(first, make("owner")), acquireControl(second, make("other"))]);
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal((await second.prepare("SELECT generation FROM observatory").first<{ generation: number }>())?.generation, 1);
  } finally { first.close(); second.close(); t.cleanup(); }
});
