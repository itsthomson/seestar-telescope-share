import test from "node:test";
import assert from "node:assert/strict";
import { boundedJson } from "../lib/observatory/http.ts";
import { ObservatoryError } from "../lib/observatory/domain.ts";

const code = (value: string) => (e: unknown) => e instanceof ObservatoryError && e.code === value;
test("JSON body is bounded by UTF-8 bytes before complete allocation", async () => {
  const oversized = new Request("https://scope.example", { method: "POST", body: JSON.stringify({ text: "🌌".repeat(1100) }) });
  await assert.rejects(boundedJson(oversized), code("request_too_large"));
  const declared = new Request("https://scope.example", { method: "POST", headers: { "content-length": "5000" }, body: "{}" });
  await assert.rejects(boundedJson(declared), code("request_too_large"));
});
test("JSON parser accepts valid input and rejects invalid input", async () => {
  assert.deepEqual(await boundedJson(new Request("https://scope.example", { method: "POST", body: '{"action":"acquire"}' })), { action: "acquire" });
  await assert.rejects(boundedJson(new Request("https://scope.example", { method: "POST", body: "{" })), code("invalid_json"));
});
