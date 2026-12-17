import test from "node:test";
import assert from "node:assert/strict";
import { connectionDisplay } from "../components/observatory/connection-display.ts";
import type { Connection } from "../lib/observatory/types.ts";
const connection:Connection={status:"disconnected",detail:"Waiting for the telescope.",checkedAt:"2026-11-29T02:22:25Z"};

test("startup is pending rather than an offline alert or enabled observing",()=>{
  const shown=connectionDisplay({mode:"live",connection:{...connection,phase:"connecting"}},false,true);
  assert.equal(shown.pill,"CONNECTING");assert.equal(shown.tone,"waiting");
  assert.doesNotMatch(shown.title,/offline|disconnected/);
});
test("intentional handback and a genuine disconnect remain distinct",()=>{
  const released=connectionDisplay({mode:"live",connection:{...connection,phase:"released"}},false,false);
  assert.equal(released.pill,"TAKE CONTROL");assert.equal(released.tone,"waiting");
  const failed=connectionDisplay({mode:"live",connection},false,false);
  assert.equal(failed.pill,"CONNECTION UNAVAILABLE");assert.equal(failed.tone,"unavailable");
  assert.equal(connectionDisplay({mode:"live",connection:{...connection,phase:"releasing"}},false,true).pill,"RELEASING");
});
test("stale and unconfigured states cannot display connected control",()=>{
  const connected={...connection,status:"connected" as const};
  assert.equal(connectionDisplay({mode:"live",connection:connected},true,true).pill,"STATUS UNAVAILABLE");
  assert.equal(connectionDisplay({mode:"live",connection:{...connection,status:"unconfigured",reason:"starfront_network_required"}},false,true).pill,"CONFIGURATION REQUIRED");
  assert.equal(connectionDisplay(null,false,true).pill,"CHECKING STATUS");
});
test("only a confirmed connection can display live control and simulation stays explicit",()=>{
  assert.equal(connectionDisplay({mode:"live",connection:{...connection,status:"connected"}},false,true).pill,"CONTROL ENABLED");
  assert.equal(connectionDisplay({mode:"live",connection:{...connection,status:"connected"}},false,false).pill,"CONTROL PAUSED");
  assert.equal(connectionDisplay({mode:"simulator",connection},false,true).pill,"NO HARDWARE COMMANDS");
});
