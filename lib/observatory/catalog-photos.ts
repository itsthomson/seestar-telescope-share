import type { ReferenceImage } from "./types.ts";

// Curated, licensed photographs only. Never use these as live previews or saved
// observations. Keys are canonical catalog IDs, including explicit wide fields.
const by = "https://creativecommons.org/licenses/by/4.0/";
const bySa = "https://creativecommons.org/licenses/by-sa/4.0/";
function nocturne(file: string, fieldDescription?: string, telescope = "Seestar S30 Pro"): ReferenceImage {
  return { url: `https://nocturneastro.com/img/samples/${file}.jpg`, sourceUrl: "https://nocturneastro.com/sample-data.html", author: "Nocturne (nocturneastro.com)", telescope, license: "CC BY 4.0", licenseUrl: by, ...(fieldDescription ? { fieldDescription } : {}) };
}
function commons(file: string, url: string, telescope: string, author = "DW. Lohmann", license = "CC BY-SA 4.0", fieldDescription?: string): ReferenceImage {
  return { url, sourceUrl: `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(file.replaceAll(" ", "_"))}`, author, telescope, license, licenseUrl: license === "CC0 1.0" ? "https://creativecommons.org/publicdomain/zero/1.0/" : license === "CC BY 4.0" ? by : bySa, ...(fieldDescription ? { fieldDescription } : {}) };
}

const bodeField = commons("Messier 81, Messier 82, and NGC 3077.jpg", "https://thumb.wikimedia.org/wikipedia/commons/thumb/d/d1/Messier_81%2C_Messier_82%2C_and_NGC_3077.jpg/960px-Messier_81%2C_Messier_82%2C_and_NGC_3077.jpg", "Seestar S30 Pro", "LobedHomunculus", "CC BY 4.0", "Wide field containing M81, M82 and NGC 3077.");
// The description identifies the S50 even though Commons also tags this S30.
const leoField = commons("Leo Trio.jpg", "https://upload.wikimedia.org/wikipedia/commons/5/5f/Leo_Trio.jpg", "Seestar S50", "DW. Lohmann", "CC BY-SA 4.0", "Wide field containing M65, M66 and NGC 3628.");
const rosetteField = commons("NGC 2238.jpg", "https://upload.wikimedia.org/wikipedia/commons/8/84/NGC_2238.jpg", "Seestar S30", "DW. Lohmann", "CC BY-SA 4.0", "Rosette Nebula field containing NGC 2237, NGC 2238 and the NGC 2244 cluster (catalog alias NGC 2239).");
const horseheadField = commons("Pferdekopf IC 434.jpg", "https://upload.wikimedia.org/wikipedia/commons/5/55/Pferdekopf_IC_434.jpg", "Seestar S30", "DW. Lohmann", "CC BY-SA 4.0", "Horsehead Nebula (B33) silhouetted against the IC 434 emission nebula.");
const lagoonField = nocturne("m8", "Wide field containing the Lagoon Nebula (M8) and Trifid Nebula (M20).");
// Nocturne identifies a Seestar capture of both objects but does not specify
// the model for this particular sample. Do not infer an S30 Pro model.
const eagleField = nocturne("m16", "Wide field containing the Eagle Nebula (M16) and Omega Nebula (M17).", "Seestar (model unspecified)");

export const CATALOG_PHOTOS: Readonly<Partial<Record<string, ReferenceImage>>> = {
  m31: nocturne("m31_mosaic"),
  m42: commons("Stacked 63 M 42 10.0s LP 20251119-214118.jpg", "https://upload.wikimedia.org/wikipedia/commons/0/03/Stacked_63_M_42_10.0s_LP_20251119-214118.jpg", "Seestar S50", "どがさん", "CC0 1.0"),
  m45: nocturne("m45"),
  m33: commons("Stacked 150 M 33 10.0s IRCUT 20251119-212614.jpg", "https://upload.wikimedia.org/wikipedia/commons/a/a8/Stacked_150_M_33_10.0s_IRCUT_20251119-212614.jpg", "Seestar S50", "どがさん", "CC0 1.0"),
  ngc7000: commons("NGC 7000 - Der Nordamerikanebel.jpg", "https://thumb.wikimedia.org/wikipedia/commons/thumb/5/50/NGC_7000_-_Der_Nordamerikanebel.jpg/960px-NGC_7000_-_Der_Nordamerikanebel.jpg", "Seestar S30 Pro", "Martinkaessler", "CC BY 4.0"),
  m81: bodeField,
  m82: bodeField,
  ngc3077: bodeField,
  m8: lagoonField,
  m20: lagoonField,
  m16: eagleField,
  m17: eagleField,
  ic1805: nocturne("ic1805"),
  ngc281: nocturne("ngc281"),
  m13: commons("M13-1.jpg", "https://upload.wikimedia.org/wikipedia/commons/c/cf/M13-1.jpg", "Seestar S30"),
  m63: commons("M63-6.jpg", "https://upload.wikimedia.org/wikipedia/commons/4/40/M63-6.jpg", "Seestar S30"),
  m94: commons("M94-1.jpg", "https://upload.wikimedia.org/wikipedia/commons/6/63/M94-1.jpg", "Seestar S50"),
  m101: commons("The Pinwheel Galaxy (Messier 101).jpg", "https://thumb.wikimedia.org/wikipedia/commons/thumb/c/c3/The_Pinwheel_Galaxy_%28Messier_101%29.jpg/960px-The_Pinwheel_Galaxy_%28Messier_101%29.jpg", "Seestar S30 Pro", "LobedHomunculus", "CC BY 4.0"),
  m65: leoField,
  m66: leoField,
  ngc3628: leoField,
  ic1396: commons("IC 1396 (2026).jpg", "https://thumb.wikimedia.org/wikipedia/commons/thumb/5/56/IC_1396_%282026%29.jpg/960px-IC_1396_%282026%29.jpg", "Seestar S30 Pro", "LobedHomunculus", "CC BY 4.0"),
  ic1848: commons("Baby-Nebel.jpg", "https://upload.wikimedia.org/wikipedia/commons/2/24/Baby-Nebel.jpg", "Seestar S30"),
  ic410: commons("IC 410 - 2.jpg", "https://upload.wikimedia.org/wikipedia/commons/4/40/IC_410_-_2.jpg", "Seestar S30"),
  ngc1499: commons("Kalifornia Nebel 1.jpg", "https://thumb.wikimedia.org/wikipedia/commons/thumb/e/e3/Kalifornia_Nebel_1.jpg/960px-Kalifornia_Nebel_1.jpg", "Seestar S30"),
  ngc2174: commons("NGC 2174 - C.jpg", "https://upload.wikimedia.org/wikipedia/commons/a/a7/NGC_2174_-_C.jpg", "Seestar S30"),
  ngc2237: rosetteField,
  ngc2238: rosetteField,
  ngc2239: rosetteField,
  ngc2264: commons("NGC 2264 Konusnebel-EDIT.jpg", "https://upload.wikimedia.org/wikipedia/commons/4/4d/NGC_2264_Konusnebel-EDIT.jpg", "Seestar S30"),
  ngc2359: commons("NGC 2359-01.jpg", "https://upload.wikimedia.org/wikipedia/commons/9/9c/NGC_2359-01.jpg", "Seestar S50"),
  ngc7293: commons("NGC7293 Helix Nebula.jpg", "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/a6/NGC7293_Helix_Nebula.jpg/960px-NGC7293_Helix_Nebula.jpg", "Seestar S50", "Claudio Ferreira C"),
  ngc6992: commons("Östlicher Schleiernebel NGC 6992.jpg", "https://upload.wikimedia.org/wikipedia/commons/2/2f/%C3%96stlicher_Schleiernebel_NGC_6992.jpg", "Seestar S50"),
  ngc7789: commons("NGC---7789.jpg", "https://upload.wikimedia.org/wikipedia/commons/c/c3/NGC---7789.jpg", "Seestar S30"),
  ic5070: commons("Pelikannebel IC 5070.jpg", "https://upload.wikimedia.org/wikipedia/commons/0/0a/Pelikannebel_IC_5070.jpg", "Seestar S30"),
  b33: horseheadField,
  ic434: horseheadField,
};
