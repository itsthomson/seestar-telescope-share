import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

export type SqlValue = string | number | bigint | Uint8Array | null;
export type SqlResult<T = Record<string, unknown>> = {
  success: true;
  results: T[];
  meta: { changes: number; last_row_id?: number };
};
export interface SqlStatement {
  bind(...values: SqlValue[]): SqlStatement;
  run<T = Record<string, unknown>>(): Promise<SqlResult<T>>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<SqlResult<T>>;
}
export interface SqlDatabase {
  prepare(sql: string): SqlStatement;
  batch<T = Record<string, unknown>>(statements: SqlStatement[]): Promise<SqlResult<T>[]>;
}

type Journal = { entries: { idx: number; tag: string }[] };
type AppliedMigration = { name: string; checksum: string };

/** Apply immutable, tracked migrations at startup after Railway mounts /data. */
export function applyMigrations(raw: DatabaseSync, directory: string): void {
  const journalPath = resolve(directory, "meta", "_journal.json");
  if (!existsSync(journalPath)) throw new Error("The checked-in migration journal is missing.");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
  if (!Array.isArray(journal.entries)) throw new Error("The migration journal is invalid.");
  const entries = journal.entries;
  const names = new Set<string>();
  const migrations = entries.map((entry, index) => {
    if (entry.idx !== index || !/^\d+_[a-zA-Z0-9_-]+$/.test(entry.tag) || names.has(entry.tag)) {
      throw new Error("Migration ordering or names are invalid.");
    }
    names.add(entry.tag);
    const sql = readFileSync(resolve(directory, `${entry.tag}.sql`), "utf8");
    return { name: entry.tag, sql, checksum: createHash("sha256").update(sql).digest("hex") };
  });
  raw.exec("CREATE TABLE IF NOT EXISTS _seestar_migrations (name TEXT PRIMARY KEY NOT NULL, checksum TEXT NOT NULL, applied_at INTEGER NOT NULL)");
  raw.exec("BEGIN IMMEDIATE");
  try {
    const applied = raw.prepare("SELECT name,checksum FROM _seestar_migrations").all() as AppliedMigration[];
    for (const record of applied) {
      if (!names.has(record.name)) throw new Error(`Applied migration is missing from this release: ${record.name}`);
    }
    for (const migration of migrations) {
      const old = applied.find(record => record.name === migration.name);
      if (old) {
        if (old.checksum !== migration.checksum) throw new Error(`Applied migration changed: ${migration.name}`);
        continue;
      }
      raw.exec(migration.sql);
      raw.prepare("INSERT INTO _seestar_migrations(name,checksum,applied_at) VALUES (?,?,?)").run(migration.name, migration.checksum, Date.now());
    }
    raw.exec("COMMIT");
  } catch (error) {
    raw.exec("ROLLBACK");
    throw error;
  }
}

class Statement implements SqlStatement {
  owner: SqliteDatabase;
  sql: string;
  values: SqlValue[];
  constructor(owner: SqliteDatabase, sql: string, values: SqlValue[] = []) {
    this.owner = owner; this.sql = sql; this.values = values;
  }
  bind(...values: SqlValue[]): SqlStatement { return new Statement(this.owner, this.sql, values); }
  execute<T = Record<string, unknown>>(): SqlResult<T> {
    const statement = this.owner.raw.prepare(this.sql);
    if (statement.columns().length) return { success: true, results: statement.all(...this.values) as T[], meta: { changes: 0 } };
    const result = statement.run(...this.values);
    return { success: true, results: [], meta: { changes: Number(result.changes), last_row_id: Number(result.lastInsertRowid) } };
  }
  async run<T = Record<string, unknown>>(): Promise<SqlResult<T>> { return this.execute<T>(); }
  async first<T = Record<string, unknown>>(): Promise<T | null> { return (this.owner.raw.prepare(this.sql).get(...this.values) as T | undefined) ?? null; }
  async all<T = Record<string, unknown>>(): Promise<SqlResult<T>> { return { success: true, results: this.owner.raw.prepare(this.sql).all(...this.values) as T[], meta: { changes: 0 } }; }
}

export class SqliteDatabase implements SqlDatabase {
  readonly raw: DatabaseSync;
  readonly filename: string;
  constructor(filename: string, options: { migrationsDirectory?: string; existingOnly?: boolean } = {}) {
    this.filename = filename;
    let location = filename;
    if (options.existingOnly) {
      const uri = pathToFileURL(resolve(filename));
      uri.searchParams.set("mode", "rw");
      location = uri.href; // SQLite opens an existing file for writes and cannot create a missing one.
    } else if (filename !== ":memory:") {
      mkdirSync(dirname(resolve(filename)), { recursive: true });
    }
    this.raw = new DatabaseSync(location);
    try {
      this.raw.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
      if (!options.existingOnly) {
        this.raw.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
        applyMigrations(this.raw, options.migrationsDirectory ?? resolve(process.cwd(), "drizzle"));
      }
    } catch (error) { this.raw.close(); throw error; }
  }
  prepare(sql: string): SqlStatement { return new Statement(this, sql); }
  async batch<T = Record<string, unknown>>(statements: SqlStatement[]): Promise<SqlResult<T>[]> {
    // No await may appear inside this transaction: all statements run before
    // another request can interleave on the same Node event loop connection.
    if (statements.some(statement => !(statement instanceof Statement) || statement.owner !== this)) throw new Error("A transaction cannot mix database connections.");
    this.raw.exec("BEGIN IMMEDIATE");
    try {
      const results = statements.map(statement => (statement as Statement).execute<T>());
      this.raw.exec("COMMIT");
      return results;
    } catch (error) { this.raw.exec("ROLLBACK"); throw error; }
  }
  close(): void { this.raw.close(); }
}

type ProcessDatabase = typeof globalThis & { __seestarDatabase?: SqliteDatabase };

export function getDatabase(): SqliteDatabase {
  const state = globalThis as ProcessDatabase;
  const filename = process.env.DB_PATH || resolve(process.cwd(), ".data", "seestar.sqlite");
  if (process.env.NODE_ENV === "production" && !process.env.DB_PATH) throw new Error("Production requires DB_PATH on a persistent Railway volume.");
  if (state.__seestarDatabase && state.__seestarDatabase.filename !== filename) throw new Error("DB_PATH changed in this process. Restart the service to change databases.");
  state.__seestarDatabase ??= new SqliteDatabase(filename, { migrationsDirectory: process.env.MIGRATIONS_DIR });
  return state.__seestarDatabase;
}
