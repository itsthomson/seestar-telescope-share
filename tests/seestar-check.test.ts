import test from "node:test";
import assert from "node:assert/strict";
import { checkSeestar } from "../scripts/check-seestar.mjs";

const credentials = { email: "observer@example.invalid", password: "Example-only-password" };
const token = "private-token-never-print";
const reply = (data: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(data), { status, headers });

test("Seestar diagnostic signs in and pages catalog without allocating a telescope", async () => {
  const calls: { url: string; options: RequestInit }[] = [];
  const statuses: unknown[] = [];
  const rows = Array.from({ length: 100 }, () => ({ deviceModel: "Seestar S30 Pro", deviceStatus: 1 }));
  const fetchImpl = async (url: string, options: RequestInit) => {
    calls.push({ url, options });
    if (calls.length === 1) return reply({ data: { accessToken: token } });
    return reply({ data: { total: 101, items: calls.length === 2 ? rows : [{ deviceModel: "Seestar S50", deviceStatus: 4 }] } });
  };
  const result = await checkSeestar({ ...credentials, fetchImpl, onStatus: (value: unknown) => statuses.push(value) });
  assert.equal(result.authenticated, true);
  assert.equal(result.devices.length, 101);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].url, "https://api.seestar.com/v1/user/login");
  assert.deepEqual(JSON.parse(calls[0].options.body as string), { authKey: credentials.email, authType: "email", password: credentials.password, category: 1, language: 0 });
  assert.equal((calls[1].options.headers as Record<string, string>).Authorization, token);
  assert.equal(new URL(calls[1].url).searchParams.get("isContainShared"), "3");
  assert.equal(new URL(calls[2].url).searchParams.get("current"), "2");
  assert.ok(calls.every(call => !call.url.includes("online-link")));
  assert.ok(calls.every(call => call.options.redirect === "error" && call.options.signal));
  assert.deepEqual(statuses, [{ stage: "login", httpStatus: 200 }, { stage: "catalog", httpStatus: 200 }, { stage: "catalog", httpStatus: 200 }]);
  assert.equal(JSON.stringify({ result, statuses }).includes(token), false);
});

test("Seestar diagnostic never surfaces rejected credentials, upstream bodies or network errors", async () => {
  for (const status of [400, 401, 500]) {
    await assert.rejects(checkSeestar({ ...credentials, fetchImpl: async () => reply({ msg: token, password: credentials.password }, status) }), { message: "authentication_rejected" });
  }
  await assert.rejects(checkSeestar({ ...credentials, fetchImpl: async () => { throw new Error(`${token} ${credentials.password}`); } }), { message: "login_network_error" });
  await assert.rejects(checkSeestar({ ...credentials, fetchImpl: async () => reply({ data: {} }) }), { message: "missing_or_invalid_token" });
});

test("Seestar diagnostic bounds and validates vendor responses", async () => {
  for (const response of [new Response("not JSON"), reply([]), reply({ data: {} }, 200, { "content-length": "1048577" }), new Response("x".repeat(1048577))]) {
    await assert.rejects(checkSeestar({ ...credentials, fetchImpl: async () => response }), (error: Error) => ["malformed_response", "response_too_large"].includes(error.message));
  }
  for (const data of [{ items: [], total: null }, { items: [], total: 1 }, { items: [{}], total: 0 }, { items: [], total: 10001 }]) {
    let count = 0;
    await assert.rejects(checkSeestar({ ...credentials, fetchImpl: async () => ++count === 1 ? reply({ data: { accessToken: token } }) : reply({ data }) }), (error: Error) => ["malformed_catalog", "incomplete_catalog"].includes(error.message));
  }
});

test("Seestar diagnostic returns only known model labels and bounded numeric state", async () => {
  let count = 0;
  const result = await checkSeestar({ ...credentials, fetchImpl: async () => ++count === 1 ? reply({ data: { accessToken: token } }) : reply({ data: { total: 1, items: [{ deviceModel: token, deviceStatus: token, deviceSn: "private-serial", latitude: 123 }] } }) });
  assert.deepEqual(result, { authenticated: true, devices: [{ model: "Unknown model", status: null }] });
  assert.equal(JSON.stringify(result).includes(token), false);
  assert.equal(JSON.stringify(result).includes("private-serial"), false);
});
