import { smokeExplore } from "./smoke-explore.mjs";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:net";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { SqliteDatabase } from "../db/sqlite.ts";
import { portalConfig } from "../lib/auth/config.ts";
import { ensurePortalCredentials } from "../lib/auth/core.ts";
import { decryptPortalCredentials } from "../lib/auth/credentials.ts";

const root = path.resolve(".next/standalone");
const temporary = mkdtempSync(path.join(tmpdir(), "seestar-smoke-"));
const databasePath = path.join(temporary, "database.sqlite");
const probe = createServer();
await new Promise((resolve, reject) => { probe.once("error", reject); probe.listen(0, "127.0.0.1", resolve); });
const port = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const address = `http://127.0.0.1:${port}`;
const origin = "https://seestar-smoke.example.test";
const ownerEmail = "private-provider-account@example.test";
const environment = { APP_ORIGIN: origin, OWNER_EMAIL: ownerEmail, OWNER_AUTH_MODE: "seestar", OWNER_SESSION_VERSION: "1", GATEWAY_TOKEN: randomBytes(48).toString("base64url") };
const config = portalConfig(environment);
assert.ok(config);
const initialDb = new SqliteDatabase(databasePath);
let credentials;
try { credentials = decryptPortalCredentials(config, await ensurePortalCredentials(initialDb, config)); }
finally { initialDb.close(); }
const { sharedPassword, ownerPassword } = credentials;
let child, output = "", checks = 0;
const checked = () => { checks++; };

async function launch() {
  output = "";
  child = spawn(process.execPath, [path.join(root, "server.js")], {
    cwd: root,
    env: { ...process.env, ...environment, NODE_ENV: "production", HOSTNAME: "127.0.0.1", PORT: String(port), DB_PATH: databasePath, OBSERVATORY_MODE: "simulator", LIVE_CONTROL_ENABLED: "false", NEXT_TELEMETRY_DISABLED: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", value => { output = (output + value).slice(-12000); });
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Standalone server exited before readiness: ${output}`);
    try { if ((await fetch(`${address}/api/health`)).status === 200) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error(`Standalone server readiness timed out: ${output}`);
}
async function stop() {
  if (!child || child.exitCode !== null) return;
  const exited = once(child, "exit"); child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  try { await exited; } finally { clearTimeout(timer); }
}
const cookies = response => response.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
async function request(route, { cookie = "", body, originHeader = origin, headers = {} } = {}) {
  return fetch(`${address}${route}`, {
    method: body === undefined ? "GET" : "POST", redirect: "manual",
    headers: { ...(cookie ? { cookie } : {}), origin: originHeader, "sec-fetch-site": "same-origin", ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
async function act(cookie, action, fields = {}) {
  const response = await request("/api/observatory/action", { cookie, body: { action, idempotencyKey: randomUUID(), ...fields } });
  const result = await response.json();
  assert.equal(response.status, 200, `Action ${action} failed: ${JSON.stringify(result)}`);
  return result.state;
}
async function stateFor(cookie) {
  const response = await request("/api/observatory", { cookie });
  assert.equal(response.status, 200);
  const state = await response.json();
  assert.equal("email" in state.user, false);
  assert.equal(JSON.stringify(state).includes(ownerEmail), false);
  for (const secret of [sharedPassword, ownerPassword, environment.GATEWAY_TOKEN]) assert.equal(JSON.stringify(state).includes(secret), false);
  return state;
}
async function signIn(kind, password, name = "Smoke observer") {
  const response = await request(kind === "owner" ? "/api/auth/owner/login" : "/api/auth/login", { body: kind === "owner" ? { password } : { name, password } });
  assert.equal(response.status, 200); const cookie = cookies(response); assert.ok(cookie);
  for (const flag of ["HttpOnly", "Secure", "SameSite=lax"]) assert.ok(response.headers.getSetCookie().join(";").toLowerCase().includes(flag.toLowerCase()));
  return cookie;
}

try {
  const nightlyDisabled=spawnSync(process.execPath,["scripts/nightly-observing.mjs"],{cwd:root,encoding:"utf8",timeout:15000,env:{...environment,NODE_ENV:"production",OBSERVATORY_MODE:"simulator",NIGHTLY_OBSERVING_ENABLED:"false"}});
  assert.equal(nightlyDisabled.status,0,"Packaged nightly worker must import safely with automation disabled");checked();
  await launch(); checked();
  assert.equal((await request("/")).status, 307); checked();
  const loginPage = await (await request("/login")).text();
  assert.match(loginPage, /type="password"/); assert.match(loginPage, /Your name/); assert.doesNotMatch(loginPage, /type="email"/);
  for (const secret of [ownerEmail, sharedPassword, ownerPassword, environment.GATEWAY_TOKEN]) assert.equal(loginPage.includes(secret), false); checked();
  assert.equal((await request("/api/observatory", { headers: { "oai-authenticated-user-id": "forged-owner", "oai-authenticated-user-email": ownerEmail } })).status, 401); checked();
  assert.equal((await request("/api/observatory/catalog?q=horsehead")).status,401); checked();
  assert.equal((await request("/api/auth/login", { body: { name: "Smoke observer", password: sharedPassword }, originHeader: "https://attacker.example" })).status, 403); checked();
  assert.equal((await request("/api/auth/login", { body: { email: ownerEmail, password: sharedPassword } })).status, 400); checked();
  assert.equal((await request("/api/auth/login", { body: { name: "Smoke observer", password: "incorrect synthetic password" } })).status, 401); checked();

  // Shared users can enter first, without any owner signup, provider request or email.
  const firstCookie = await signIn("shared", sharedPassword, "Ada Lovelace"), secondCookie = await signIn("shared", sharedPassword, "Grace Hopper");
  const first = await stateFor(firstCookie), second = await stateFor(secondCookie);
  assert.equal(first.user.role, "operator"); assert.equal(second.user.role, "operator");
  assert.notEqual(first.user.id, second.user.id); assert.notEqual(firstCookie, secondCookie); assert.equal(first.user.name, "Ada Lovelace"); assert.equal(second.user.name, "Grace Hopper"); checked();
  const explore="/api/observatory/explore";
  assert.equal((await request(explore)).status,401);
  const chart=await request(explore+"?sky=1",{cookie:firstCookie});
  assert.equal(chart.status,200);
  assert.ok((await chart.json()).some(t=>t.id==="hip32349"));checked();
  const saved=await request(explore,{cookie:firstCookie,body:{kind:"save",target:"m31",on:true}});
  assert.equal(saved.status,200);
  assert.deepEqual((await saved.json()).saved,["m31"]);
  assert.deepEqual((await (await request(explore,{cookie:secondCookie})).json()).saved,[]);checked();
  assert.equal((await request("/api/observatory/chat")).status,401);checked();
  const chatBody={id:randomUUID(),text:"Synthetic simulator chat message"};
  const chatSend=await request("/api/observatory/chat",{cookie:firstCookie,body:chatBody});assert.equal(chatSend.status,201);const chatMessage=(await chatSend.json()).message;assert.equal(chatMessage.author,"Ada Lovelace");checked();
  const sharedChat=await (await request("/api/observatory/chat",{cookie:secondCookie})).json();assert.equal(sharedChat.messages[0].text,chatBody.text);assert.equal(sharedChat.messages[0].mine,false);checked();
  assert.equal((await request("/api/observatory/chat",{cookie:firstCookie,body:chatBody})).status,200);checked();
  assert.equal((await request("/api/observatory/chat",{cookie:firstCookie,body:{id:randomUUID(),text:"No cross-origin send"},originHeader:"https://attacker.example"})).status,403);checked();
  assert.equal((await request("/api/auth/portal-credentials")).status, 401); checked();
  assert.equal((await request("/api/auth/portal-credentials", { cookie: firstCookie })).status, 403); checked();
  assert.equal((await request("/api/observatory/action", { cookie: firstCookie, body: { action: "takeover", idempotencyKey: randomUUID() } })).status, 403); checked();
  assert.equal((await request("/api/observatory/action", { cookie: firstCookie, body: { action: "roof", status: "open", idempotencyKey: randomUUID() } })).status, 403); checked();
  for (const route of ["/api/auth/invite", "/api/auth/setup"]) assert.equal((await request(route, { cookie: firstCookie, body: {} })).status, 410); checked();

  const ownerCookie = await signIn("owner", ownerPassword);
  assert.equal((await request("/api/observatory/nightly")).status,401);checked();
  assert.equal((await request("/api/observatory/nightly",{cookie:firstCookie})).status,403);checked();
  const nightlyStatus=await request("/api/observatory/nightly",{cookie:ownerCookie});assert.equal(nightlyStatus.status,200);assert.equal((await nightlyStatus.json()).configured,false);checked();
  assert.equal((await request("/api/observatory/nightly",{cookie:ownerCookie,body:{enabled:true}})).status,409);checked();
  assert.equal((await request("/api/observatory/nightly",{cookie:ownerCookie,body:{enabled:false}})).status,200);checked();
  let state = await stateFor(ownerCookie); assert.equal(state.user.role, "owner"); checked();
  const catalogReply=await request("/api/observatory/catalog?q=horsehead&pageSize=24",{cookie:ownerCookie});
  assert.equal(catalogReply.status,200);const catalogPage=await catalogReply.json();assert.ok(catalogPage.targets.some(target=>target.id==="b33"));assert.ok(catalogPage.targets.length<=24);checked();
  const planetsReply=await request("/api/observatory/catalog?type=planet",{cookie:firstCookie});assert.equal(planetsReply.status,200);const planetsPage=await planetsReply.json();assert.equal(planetsPage.total,7);assert.ok(planetsPage.targets.every(target=>target.captureSupported===false));checked();
  const selectedReply=await request("/api/observatory?targetId=b33",{cookie:ownerCookie});assert.equal(selectedReply.status,200);const selectedState=await selectedReply.json();assert.ok(selectedState.targets.some(target=>target.id==="b33"));assert.ok(selectedState.targets.length<70);checked();
  assert.equal((await request("/api/observatory/catalog?pageSize=9999",{cookie:ownerCookie})).status,400);checked();
  const recovery = await request("/api/auth/portal-credentials", { cookie: ownerCookie });
  assert.equal(recovery.status, 200); assert.match(recovery.headers.get("cache-control"), /no-store/);
  const recovered = await recovery.json();
  assert.equal(recovered.sharedPassword, sharedPassword); assert.equal(recovered.ownerPassword, ownerPassword); assert.equal(recovered.shareUrl, origin); checked();
  assert.equal((await request("/api/auth/portal-credentials", { cookie: ownerCookie, headers: { "sec-fetch-site": "cross-site" } })).status, 403); checked();

  state = await act(firstCookie, "acquire"); const firstGeneration = state.lease.generation; assert.equal(state.lease.holderName, "Ada Lovelace");
  assert.equal((await request("/api/observatory/action", { cookie: secondCookie, body: { action: "acquire", idempotencyKey: randomUUID() } })).status, 409); checked();
  assert.equal((await request("/api/observatory/action", { cookie: secondCookie, body: { action: "stop", generation: firstGeneration, idempotencyKey: randomUUID() } })).status, 409); checked();
  state = await act(secondCookie, "join-queue"); assert.equal(state.queue[0].userId, second.user.id); assert.equal(state.queue[0].name, "Grace Hopper"); checked();
  await act(secondCookie, "leave-queue"); await act(firstCookie, "release", { generation: firstGeneration }); checked();

  // Physical-device actions are never exercised by this simulator smoke check.
  await act(ownerCookie, "roof", { status: "open" });
  state = await act(ownerCookie, "acquire"); const generation = state.lease.generation;
  const planetStart=await request("/api/observatory/action",{cookie:ownerCookie,body:{action:"start",targetId:"jupiter",durationMinutes:5,generation,idempotencyKey:randomUUID()}});assert.equal(planetStart.status,409);assert.equal((await stateFor(ownerCookie)).run,null);checked();
  state = await act(ownerCookie, "start", { targetId: "m31", durationMinutes: 5, generation }); assert.equal(state.run.targetId, "m31"); checked();
  state = await act(ownerCookie, "stop", { generation }); assert.equal(state.captures.length, 1); checked();
  const exported = await request(state.captures[0].downloadUrl, { cookie: ownerCookie }); assert.equal(exported.status, 200); assert.match(await exported.text(), /simulat/i); checked();
  await act(ownerCookie, "roof", { status: "closed" });
  assert.equal((await request("/api/observatory/action", { cookie: ownerCookie, body: { action: "start", targetId: "m31", durationMinutes: 5, generation, idempotencyKey: randomUUID() } })).status, 409); checked();
  await act(ownerCookie, "release", { generation });
  await stop(); await launch();
  state = await stateFor(ownerCookie); assert.equal(state.captures.length, 1); assert.equal(state.user.role, "owner");
  assert.equal((await stateFor(firstCookie)).user.id, first.user.id); checked();
  const persistedChat=await (await request("/api/observatory/chat",{cookie:secondCookie})).json();assert.equal(persistedChat.messages[0].id,chatBody.id);checked();
  await smokeExplore(address, firstCookie);
  // A chosen short shared passphrase is set through the authenticated owner API.
  // Synthetic fixture only: no real production password is embedded in source.
  const chosenPassword = "ambermoon";
  assert.equal((await request("/api/auth/portal-credentials", { cookie: firstCookie, body: { sharedPassword: chosenPassword } })).status, 403); checked();
  assert.equal((await request("/api/auth/portal-credentials", { cookie: ownerCookie, body: { sharedPassword: chosenPassword }, originHeader: "https://attacker.example" })).status, 403); checked();
  assert.equal((await request("/api/auth/portal-credentials", { cookie: ownerCookie, body: { sharedPassword: chosenPassword } })).status, 200); checked();
  assert.equal((await request("/api/observatory", { cookie: firstCookie })).status, 401); checked();
  assert.equal((await request("/api/observatory/chat",{cookie:firstCookie})).status,401);checked();
  const newCookie = await signIn("shared", chosenPassword, "Named observer");
  assert.equal((await stateFor(newCookie)).user.name, "Named observer"); checked();
  const updatedRecovery = await request("/api/auth/portal-credentials", { cookie: ownerCookie });
  assert.equal(updatedRecovery.status, 200); const updatedPair = await updatedRecovery.json();
  assert.equal(updatedPair.sharedPassword, chosenPassword); assert.equal(updatedPair.ownerPassword, ownerPassword); checked();
  assert.equal((await request("/api/auth/logout", { cookie: newCookie, body: {} })).status, 200);
  assert.equal((await request("/api/observatory", { cookie: newCookie })).status, 401); checked();
  const hostPassword = randomBytes(18).toString("hex");
  const hostReset = spawnSync(process.execPath, ["scripts/set-shared-password.mjs"], {
    cwd: root,
    input: hostPassword,
    encoding: "utf8",
    timeout: 15_000,
    env: { ...environment, DB_PATH: databasePath, NODE_ENV: "production" },
  });
  assert.equal(hostReset.status, 0, "Packaged host password command failed");
  assert.equal(hostReset.stdout.trim(), "Shared password updated.");
  assert.equal((await request("/api/auth/login", { body: { name: "Retired guest", password: chosenPassword } })).status, 401);
  const hostResetCookie = await signIn("shared", hostPassword, "New guest");
  assert.equal((await stateFor(hostResetCookie)).user.name, "New guest");
  assert.equal((await stateFor(ownerCookie)).user.role, "owner"); checked();
  console.log(`Railway standalone smoke checks passed: ${checks} (password-only access, distinct operators, owner isolation, secrets hidden, fencing, observing simulation, restart persistence).`);
} finally {
  await stop(); rmSync(temporary, { recursive: true, force: true });
}
