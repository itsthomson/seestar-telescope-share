// Host-only operation. Supply the exact new password on stdin (no trailing newline).
import { isAbsolute } from "node:path";
import { SqliteDatabase } from "../db/sqlite.ts";
import { portalConfig } from "../lib/auth/config.ts";
import { AuthError, setHostSharedPassword } from "../lib/auth/core.ts";

async function readPassword() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 2048) throw new AuthError("invalid_password", "Password input is too long.");
    chunks.push(chunk);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new AuthError("invalid_password", "Password input must be valid UTF-8.");
  }
}

async function main() {
  if (process.argv.length !== 2 || process.stdin.isTTY) {
    throw new Error("Pipe the exact password bytes to node scripts/set-shared-password.mjs on standard input.");
  }
  const filename = process.env.DB_PATH;
  if (!filename || !isAbsolute(filename)) throw new Error("Set DB_PATH to the absolute path of the existing portal database.");
  const config = portalConfig();
  if (!config) throw new Error("The private portal encryption key is required.");
  const password = await readPassword();
  let db;
  try {
    db = new SqliteDatabase(filename, { existingOnly: true });
    const result = await setHostSharedPassword(db, config, password);
    console.log(result === "updated" ? "Shared password updated." : "Shared password already set.");
  } catch (error) {
    if (error instanceof AuthError && ["rotation_blocked", "invalid_password"].includes(error.code)) throw error;
    throw new Error("Cannot update shared access. Check the existing portal database and its matching encryption key.");
  } finally {
    db?.close();
  }
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
