import { cpSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
const destination = path.resolve(".next/standalone");
if (!existsSync(path.join(destination, "server.js"))) throw new Error("Next standalone build is missing server.js");
mkdirSync(path.join(destination, ".next"), { recursive: true });
for (const [source, target] of [["public", "public"], [".next/static", ".next/static"], ["drizzle", "drizzle"], ["data/catalog", "data/catalog"]]) {
  mkdirSync(path.dirname(path.join(destination,target)),{recursive:true});
  cpSync(source, path.join(destination, target), { recursive: true });
}
for(const filename of ["openngc-index.json","openngc-metadata.json","OPENNGC-LICENSE.txt"])cpSync(path.join("data",filename),path.join(destination,"data",filename));
// Node 24 runs these server-only TypeScript modules directly. Ship only the CLI dependency tree.
for (const source of [
  "scripts/set-shared-password.mjs",
  "scripts/hardware-acceptance.mjs",
  "scripts/nightly-observing.mjs",
  "lib/observatory/nightly.ts",
  "lib/observatory/autoplan-schedule.ts",
  "db/sqlite.ts",
  "lib/auth/config.ts",
  "lib/auth/core.ts",
  "lib/auth/credentials.ts",
  "lib/auth/password.ts",
]) {
  const target = path.join(destination, source);
  mkdirSync(path.dirname(target), { recursive: true });
  cpSync(source, target);
}
console.log("Prepared standalone server, static assets, runtime migrations and host password command.");
