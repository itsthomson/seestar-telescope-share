import test from "node:test";
import assert from "node:assert/strict";
import { parseCatalogPage } from "../components/observatory/api-contract.ts";

const target = {
  id: "jupiter", name: "Jupiter", catalog: "Jupiter", type: "Planet", description: "Date-based apparent planet position.",
  raHours: 7.8, decDegrees: 22.1, imageUrl: "", minimumMinutes: 0,
  altitudeDegrees: 41, visible: true, observableTonight: true,
  observingWindows: [{startsAt:"2026-11-28T03:00:00.000Z",endsAt:"2026-11-28T08:00:00.000Z"}],
  aliases: ["Jupiter"], magnitude: -2.5, majorAxisArcminutes: null,
  captureSupported: false, captureReason: "Planet capture is not supported by this observing workflow.",
  visibilityReason: "Above the observing horizon.",
};
const page = () => ({ targets: [target], total: 1, page: 1, pageSize: 24,
  site: { name: "Starfront Observatory, Texas", latitudeDegrees: 31.5475, longitudeDegrees: -99.3817, minAltitudeDegrees: 30 },
  serverTime: "2026-11-28T03:00:00.000Z", counts: { planet: 7 },
});

test("catalog browser boundary preserves unsupported-planet locks and physical metadata", () => {
  const parsed = parseCatalogPage(page());
  assert.equal(parsed.targets[0].captureSupported, false);
  assert.equal(parsed.targets[0].captureReason, target.captureReason);
  assert.equal(parsed.targets[0].observableTonight, true);
  assert.deepEqual(parsed.targets[0].observingWindows,target.observingWindows);
  assert.equal(parsed.targets[0].magnitude, -2.5);
  assert.equal(parsed.targets[0].majorAxisArcminutes, null);
  assert.deepEqual(parsed.targets[0].aliases, ["Jupiter"]);
  assert.equal(parsed.site.minAltitudeDegrees, 30);
});
test("catalog boundary rejects malformed or reversed observing windows",()=>{
  for(const observingWindows of [
    [{startsAt:"tonight",endsAt:"tomorrow"}],
    [{startsAt:"2026-11-28T08:00:00.000Z",endsAt:"2026-11-28T03:00:00.000Z"}],
    [{startsAt:"2026-11-28T03:00:00.000Z",endsAt:"2026-11-28T03:04:59.000Z"}],
    Array.from({length:5},()=>target.observingWindows[0]),
  ])assert.throws(()=>parseCatalogPage({...page(),targets:[{...target,observingWindows}]}),/could not be verified/);
});

test("catalog browser boundary rejects invalid coordinates instead of adopting partial targets", () => {
  for (const values of [{ raHours: 24 }, { raHours: -1 }, { decDegrees: 91 }, { decDegrees: Number.NaN }, { altitudeDegrees: Infinity }]) {
    assert.throws(() => parseCatalogPage({ ...page(), targets: [{ ...target, ...values }] }), /catalog response could not be verified/);
  }
});

test("catalog browser boundary bounds result pages and rejects contradictory pagination", () => {
  assert.throws(() => parseCatalogPage({ ...page(), total: 0 }), /could not be verified/);
  assert.throws(() => parseCatalogPage({ ...page(), page: 0 }), /could not be verified/);
  assert.throws(() => parseCatalogPage({ ...page(), pageSize: 49 }), /could not be verified/);
  assert.throws(() => parseCatalogPage({ ...page(), total: 49, pageSize: 48, targets: Array.from({ length: 49 }, () => target) }), /could not be verified/);
  assert.throws(() => parseCatalogPage({ ...page(), pageSize: 1, targets: [target, target] }), /could not be verified/);
  assert.throws(() => parseCatalogPage({ ...page(), serverTime: "yesterday" }), /could not be verified/);
});

test("an empty catalog search is a valid bounded result rather than a status failure", () => {
  const parsed = parseCatalogPage({ ...page(), targets: [], total: 0 });
  assert.deepEqual(parsed.targets, []);
  assert.equal(parsed.total, 0);
});
