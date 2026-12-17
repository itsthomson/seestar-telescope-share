import { emitKeypressEvents, createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const LOGIN_URL = "https://api.seestar.com/v1/user/login";
const CATALOG_URL = "https://api-ithings.zwoastro.com/v1/my-device";
const MAX_RESPONSE_BYTES = 1024 * 1024;
const PAGE_SIZE = 100;
const MAX_DEVICES = 10000;
const MODELS = new Set(["Seestar S50", "Seestar S50 Pro", "Seestar S30", "Seestar S30 Pro", "Seestar S30 Plus", "Seestar S80"]);
const HEADERS = {
  "content-type": "application/json; charset=UTF-8",
  "x-service-platform": "seestar",
  "X-Lang": "en",
  country_code: "US",
  "x-params": JSON.stringify({ channel: "google", platform: "android", model: "Seestar Share diagnostic", country_code: "US", os_version: "34", app_version: "3.3.2" }),
};

// All diagnostics are fixed strings. Never propagate upstream bodies or errors.
export class SeestarCheckError extends Error {
  constructor(code) { super(code); this.name = "SeestarCheckError"; this.code = code; }
}

async function boundedJson(response) {
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) {
    await response.body?.cancel();
    throw new SeestarCheckError("response_too_large");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new SeestarCheckError("malformed_response");
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new SeestarCheckError("response_too_large");
      }
      chunks.push(value);
    }
    const body = Buffer.concat(chunks, size).toString("utf8");
    const value = JSON.parse(body);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch (error) {
    if (error instanceof SeestarCheckError) throw error;
    throw new SeestarCheckError("malformed_response");
  } finally { reader.releaseLock(); }
}

async function requestJson(fetchImpl, stage, url, options, onStatus) {
  let response;
  try {
    response = await fetchImpl(url, { ...options, redirect: "error", signal: AbortSignal.timeout(15000) });
  } catch { throw new SeestarCheckError(`${stage}_network_error`); }
  onStatus({ stage, httpStatus: response.status });
  if (!response.ok) {
    try { await response.body?.cancel(); } catch { /* Never include upstream errors. */ }
    throw new SeestarCheckError(stage === "login" ? "authentication_rejected" : "catalog_rejected");
  }
  return boundedJson(response);
}

/**
 * Authenticates and lists the account catalog only; never allocates a device session.
 * @param {{email:string,password:string,fetchImpl?:(url:string,options:RequestInit)=>Promise<Response>,onStatus?:(status:{stage:string,httpStatus:number})=>void,onAuthenticated?:()=>void}} options
 * @returns {Promise<{authenticated:boolean,devices:Array<{model:string,status:number|null}>}>}
 */
export async function checkSeestar({ email, password, fetchImpl = (url, options) => fetch(url, options), onStatus = () => {}, onAuthenticated = () => {} }) {
  if (typeof email !== "string" || email.length > 4096 || !/^\w+([-+.]\w+)*@\w+([-.]\w+)*\.\w+([-.]\w+)*$/.test(email)) {
    throw new SeestarCheckError("invalid_email");
  }
  if (typeof password !== "string" || password.length < 8 || password.length > 32) throw new SeestarCheckError("invalid_password_length");
  const login = await requestJson(fetchImpl, "login", LOGIN_URL, {
    method: "POST", headers: HEADERS,
    body: JSON.stringify({ authKey: email, authType: "email", password, category: 1, language: 0 }),
  }, onStatus);
  const token = login.data?.accessToken;
  if (typeof token !== "string" || !token || token.length > 16384 || /[\r\n]/.test(token)) throw new SeestarCheckError("missing_or_invalid_token");
  onAuthenticated();
  const devices = [];
  let total;
  for (let current = 1; current <= MAX_DEVICES / PAGE_SIZE; current++) {
    const url = new URL(CATALOG_URL);
    url.search = new URLSearchParams({ current: String(current), pageSize: String(PAGE_SIZE), isContainShared: "3" }).toString();
    const page = await requestJson(fetchImpl, "catalog", url.toString(), { headers: { ...HEADERS, Authorization: token } }, onStatus);
    const data = page.data;
    if (!data || !Array.isArray(data.items) || data.items.length > PAGE_SIZE || !Number.isSafeInteger(data.total) || data.total < 0 || data.total > MAX_DEVICES || (total !== undefined && total !== data.total)) {
      throw new SeestarCheckError("malformed_catalog");
    }
    total = data.total;
    for (const item of data.items) {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new SeestarCheckError("malformed_catalog");
      devices.push({ model: MODELS.has(item.deviceModel) ? item.deviceModel : "Unknown model", status: Number.isInteger(item.deviceStatus) && item.deviceStatus >= 0 && item.deviceStatus <= 4 ? item.deviceStatus : null });
    }
    if (devices.length > total) throw new SeestarCheckError("malformed_catalog");
    if (devices.length === total) return { authenticated: true, devices };
    if (!data.items.length) throw new SeestarCheckError("incomplete_catalog");
  }
  throw new SeestarCheckError("incomplete_catalog");
}

async function hiddenPassword(input = process.stdin, output = process.stderr) {
  if (!input.isTTY || typeof input.setRawMode !== "function") throw new SeestarCheckError("interactive_terminal_required");
  output.write("Seestar password (hidden): ");
  emitKeypressEvents(input);
  const wasRaw = Boolean(input.isRaw);
  input.setRawMode(true);
  input.resume();
  return new Promise((resolve, reject) => {
    let value = "";
    let overflow = false;
    const cleanup = () => { input.off("keypress", onKey); input.setRawMode(wasRaw); input.pause(); output.write("\n"); };
    const onKey = (text, key) => {
      if ((key?.ctrl && (key.name === "c" || key.name === "d")) || key?.name === "escape") { cleanup(); reject(new SeestarCheckError("cancelled")); }
      else if (key?.name === "return" || key?.name === "enter") { cleanup(); if (overflow) reject(new SeestarCheckError("invalid_password_length")); else resolve(value); }
      else if (key?.name === "backspace") value = Array.from(value).slice(0, -1).join("");
      else if (text && !key?.ctrl && !key?.meta) { if (value.length + text.length > 512) overflow = true; else value += text; }
    };
    input.on("keypress", onKey);
  });
}

export async function main() {
  if (process.argv.length > 2) throw new SeestarCheckError("arguments_not_accepted");
  if (!process.stdin.isTTY) throw new SeestarCheckError("interactive_terminal_required");
  let email = process.env.SEESTAR_EMAIL;
  if (!email) {
    const prompt = createInterface({ input: process.stdin, output: process.stderr });
    email = await new Promise(resolve => prompt.question("Seestar email: ", resolve));
    prompt.close();
  }
  const password = await hiddenPassword();
  const result = await checkSeestar({ email, password, onStatus: ({ stage, httpStatus }) => process.stdout.write(`${stage === "login" ? "Account login" : "Device catalog"} HTTP: ${httpStatus}\n`), onAuthenticated: () => process.stdout.write("Authentication: succeeded\n") });
  process.stdout.write(`Devices: ${result.devices.length}\n`);
  for (const device of result.devices) process.stdout.write(`- ${device.model}; status: ${device.status ?? "unknown"}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(`Check failed: ${error instanceof SeestarCheckError ? error.code : "internal_error"}\n`);
    process.exitCode = 1;
  });
}
