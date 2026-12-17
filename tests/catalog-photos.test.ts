import test from "node:test";
import assert from "node:assert/strict";
import { CATALOG, FEATURED_IDS, targetFor } from "../lib/observatory/domain.ts";
import { CATALOG_PHOTOS } from "../lib/observatory/catalog-photos.ts";
import { parseCatalogQuery, queryCatalog, stateCatalogTargets } from "../lib/observatory/catalog.ts";
import { parseCatalogPage } from "../components/observatory/api-contract.ts";

const now = Date.parse("2026-11-28T08:00:00Z");
const query = (params = "") => parseCatalogPage(queryCatalog(parseCatalogQuery(new URLSearchParams(params)), now));

test("licensed Seestar photos attach to canonical objects across catalog and telemetry reads", () => {
  const ids = Object.keys(CATALOG_PHOTOS);
  assert.equal(ids.length, 37);
  assert.equal(CATALOG.filter(target => target.referenceImage).length, ids.length);
  for (const id of ids) {
    const image = CATALOG_PHOTOS[id]!;
    const target = targetFor(id, now);
    assert.ok(target, `Photo must match a real canonical target: ${id}`);
    assert.deepEqual(target.referenceImage, image);
    assert.match(image.telescope, /^Seestar/);
    assert.ok(image.author);
    assert.ok(["CC BY 4.0", "CC BY-SA 4.0", "CC0 1.0"].includes(image.license));
    assert.equal(new URL(image.licenseUrl).hostname, "creativecommons.org");
    for (const link of [image.url, image.sourceUrl, image.licenseUrl]) assert.equal(new URL(link).protocol, "https:");
    const match = query(`q=${encodeURIComponent(target.catalog)}`).targets.find(candidate => candidate.id === id);
    assert.deepEqual(match?.referenceImage, image, `Catalog API must retain photo attribution for ${id}`);
    assert.deepEqual(stateCatalogTargets([id], now).find(candidate => candidate.id === id)?.referenceImage, image);
    // Catalog photographs never replace a run preview or export URL.
    assert.notEqual(target.imageUrl, image.url);
  }
});

test("shared wide-field photos retain their field description through the browser boundary", () => {
  for (const group of [["m81", "m82", "ngc3077"], ["m65", "m66", "ngc3628"], ["ngc2237", "ngc2238", "ngc2239"], ["b33", "ic434"], ["m8", "m20"], ["m16", "m17"]]) {
    const first = targetFor(group[0], now)!.referenceImage!;
    assert.ok(first.fieldDescription);
    for (const id of group) assert.deepEqual(targetFor(id, now)!.referenceImage, first);
    const parsed = query(`q=${group[0]}`).targets.find(target => target.id === group[0])!;
    assert.equal(parsed.referenceImage?.fieldDescription, first.fieldDescription);
  }
  assert.match(query("q=NGC%202244").targets[0].referenceImage!.fieldDescription!, /Rosette/);
  assert.equal(targetFor("m65", now)!.referenceImage!.telescope, "Seestar S50");
  assert.equal(targetFor("m16", now)!.referenceImage!.telescope, "Seestar (model unspecified)");
});

test("photo-first browsing preserves exact search matches, complete results and view-only planets", () => {
  const first = query();
  assert.equal(first.total, CATALOG.length + 7);
  assert.deepEqual(first.targets.slice(0, 6).map(target => target.id), [...FEATURED_IDS]);
  assert.ok(first.targets.every(target => target.referenceImage), "Available photos should populate the opening catalog page");
  assert.equal(query("q=NGC%201").targets[0].id, "ngc1", "Exact unphotographed matches still rank first");
  assert.equal(targetFor("ngc1", now)?.referenceImage, undefined);
  const planets = query("type=planet");
  assert.equal(planets.total, 7);
  assert.ok(planets.targets.every(target => !target.referenceImage && target.captureSupported === false));
});
