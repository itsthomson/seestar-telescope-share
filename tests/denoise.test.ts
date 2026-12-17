import test from "node:test";
import assert from "node:assert/strict";
import { denoiseRgb } from "../lib/observatory/denoise.ts";

function random(seed = 8831) {
  return () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed + 0.5) / 4294967296; };
}
function fixture(width = 384, height = 320, seed = 8831) {
  const rng = random(seed), clean = new Uint8Array(width * height * 3), noisy = new Uint8Array(clean.length), background = new Float32Array(clean.length);
  const stars = [{ x: 103.3, y: 111.7, amplitude: 155, sigma: 1.8 }, { x: 263.2, y: 218.4, amplitude: 80, sigma: 2 }, { x: 188.2, y: 92.8, amplitude: 14, sigma: 2.2 }];
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const broad = 9 * Math.exp(-((x - width * .57) ** 2 / (2 * 38 ** 2) + (y - height * .62) ** 2 / (2 * 55 ** 2)));
    const filament = 5 * Math.exp(-((y - height * .4 - 13 * Math.sin(x / 80)) ** 2) / (2 * 11 ** 2));
    const star = stars.reduce((sum, s) => sum + s.amplitude * Math.exp(-((x - s.x) ** 2 + (y - s.y) ** 2) / (2 * s.sigma ** 2)), 0);
    const at = (y * width + x) * 3;
    for (let c = 0; c < 3; c++) {
      background[at + c] = 35 + 2 * x / width + broad * [0.7, 0.9, 1.4][c] + filament;
      const value = background[at + c] + star * [0.96, 1, 1.02][c];
      clean[at + c] = Math.round(value);
      const noise = Math.sqrt(-2 * Math.log(rng())) * Math.cos(2 * Math.PI * rng()) * 5;
      noisy[at + c] = Math.round(Math.max(0, Math.min(255, value + noise)));
    }
  }
  return { width, height, clean, noisy, background, stars };
}
const luma = (data: Uint8Array, pixel: number) => .2126 * data[pixel * 3] + .7152 * data[pixel * 3 + 1] + .0722 * data[pixel * 3 + 2];
function rmse(data: Uint8Array, ref: Uint8Array, width: number, x0: number, y0: number, w: number, h: number) {
  let sum = 0;
  for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) for (let c = 0; c < 3; c++) sum += (data[(y * width + x) * 3 + c] - ref[(y * width + x) * 3 + c]) ** 2;
  return Math.sqrt(sum / (w * h * 3));
}
function aperture(data: Uint8Array, background: Float32Array, width: number, sx: number, sy: number) {
  let flux = 0, cx = 0, cy = 0;
  for (let y = Math.floor(sy) - 6; y <= Math.ceil(sy) + 6; y++) for (let x = Math.floor(sx) - 6; x <= Math.ceil(sx) + 6; x++) {
    const at = y * width + x, value = luma(data, at) - (.2126 * background[at * 3] + .7152 * background[at * 3 + 1] + .0722 * background[at * 3 + 2]);
    flux += value; cx += value * x; cy += value * y;
  }
  return { flux, x: cx / flux, y: cy / flux };
}

test("multiscale denoising reduces sky error while retaining bright cores, faint stars and broad nebulosity", async () => {
  const f = fixture(), before = new Uint8Array(f.noisy), result = await denoiseRgb(f.noisy, f.width, f.height);
  assert.equal(result.applied, true); assert.deepEqual(f.noisy, before); assert.equal(result.data.length, f.noisy.length);
  const inputError = rmse(f.noisy, f.clean, f.width, 12, 170, 90, 110), outputError = rmse(result.data, f.clean, f.width, 12, 170, 90, 110);
  assert.ok(outputError < inputError * .5, `${outputError} versus ${inputError}`);
  for (const s of f.stars) {
    const clean = aperture(f.clean, f.background, f.width, s.x, s.y), noisy = aperture(f.noisy, f.background, f.width, s.x, s.y), output = aperture(result.data, f.background, f.width, s.x, s.y);
    const fraction = output.flux / clean.flux, center = Math.hypot(output.x - clean.x, output.y - clean.y);
    assert.ok(fraction > (s.amplitude < 20 ? .72 : .94) && fraction < 1.09, `aperture fraction ${fraction} for amplitude ${s.amplitude}`);
    const inputCenterError = Math.hypot(noisy.x - clean.x, noisy.y - clean.y);
    const introducedShift = Math.hypot(output.x - noisy.x, output.y - noisy.y);
    assert.ok(center <= inputCenterError + .05, `centroid error ${center} exceeds noisy input ${inputCenterError}`);
    assert.ok(introducedShift < (s.amplitude < 20 ? .25 : .05), `introduced centroid shift ${introducedShift}`);
  }
  let broadBias = 0, broadCount = 0;
  for (let y = 170; y < 250; y++) for (let x = 170; x < 250; x++) { broadBias += luma(result.data, y * f.width + x) - luma(f.clean, y * f.width + x); broadCount++; }
  assert.ok(Math.abs(broadBias / broadCount) < .35, `diffuse surface brightness bias ${broadBias / broadCount}`);
  assert.deepEqual((await denoiseRgb(f.noisy, f.width, f.height)).data, result.data);
});

test("overlapping halos make the result independent of tile boundaries", async () => {
  const f = fixture(544, 352), small = await denoiseRgb(f.noisy, f.width, f.height, { tileSize: 128 }), large = await denoiseRgb(f.noisy, f.width, f.height, { tileSize: 512 });
  let max = 0;
  for (let i = 0; i < small.data.length; i++) max = Math.max(max, Math.abs(small.data[i] - large.data[i]));
  assert.equal(max, 0);
});

test("clean constant and smooth low-noise fields do not acquire artifacts", async () => {
  const data = new Uint8Array(96 * 96 * 3);
  for (let i = 0; i < 96 * 96; i++) data.set([37, 42, 49], i * 3);
  const result = await denoiseRgb(data, 96, 96);
  assert.equal(result.applied, false); assert.deepEqual(result.data, data);
  const ramp = Uint8Array.from({ length: data.length }, (_, i) => 20 + Math.floor((i / 3 % 96) / 8));
  const gradient = await denoiseRgb(ramp, 96, 96); assert.deepEqual(gradient.data, ramp);
});

test("bounded geometry and tile validation reject malformed input", async () => {
  for (const [w, h, n] of [[0, 1, 0], [8193, 1, 8193 * 3], [64, 64, 5], [4097, 4097, 0]]) await assert.rejects(() => denoiseRgb(new Uint8Array(n), w, h), RangeError);
  await assert.rejects(() => denoiseRgb(new Uint8Array(96 * 96 * 3), 96, 96, { tileSize: 513 }), RangeError);
  assert.equal((await denoiseRgb(new Uint8Array(12 * 8 * 3), 12, 8)).applied, false);
});


test("shared source support avoids systematic bright color shifts and severe faint-source loss", async () => {
  const width = 192, height = 160, seeds = [8831, 12345, 5767, 22321, 574, 88838, 67121, 31, 87755, 9001];
  for (const { color, amplitude } of [{ color: [1, .5, .3], amplitude: 120 }, { color: [.3, .6, 1], amplitude: 120 }, { color: [1, 1, 1], amplitude: 14 }, { color: [1, .5, .3], amplitude: 30 }, { color: [.3, .6, 1], amplitude: 30 }]) {
    const responses: number[][] = [];
    for (const seed of seeds) {
      const rng = random(seed), base = new Uint8Array(width * height * 3), star = new Uint8Array(base.length), clean = new Uint8Array(base.length);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) for (let c = 0; c < 3; c++) {
        const signal = amplitude * Math.exp(-((x - 96.2) ** 2 + (y - 76.4) ** 2) / (2 * 2.2 ** 2)) * color[c];
        const noise = Math.sqrt(-2 * Math.log(rng())) * Math.cos(2 * Math.PI * rng()) * 5, at = (y * width + x) * 3 + c;
        base[at] = Math.round(Math.max(0, 35 + noise)); star[at] = Math.round(Math.max(0, 35 + signal + noise)); clean[at] = Math.round(35 + signal);
      }
      const baseOutput = await denoiseRgb(base, width, height), starOutput = await denoiseRgb(star, width, height), actual = [0, 0, 0], truth = [0, 0, 0];
      // Paired noise realizations isolate the nonlinear star response instead
      // of mistaking diffuse background for retained stellar flux.
      for (let y = 64; y <= 88; y++) for (let x = 84; x <= 108; x++) for (let c = 0; c < 3; c++) {
        const at = (y * width + x) * 3 + c; actual[c] += starOutput.data[at] - baseOutput.data[at]; truth[c] += clean[at] - 35;
      }
      const luminanceResponse = (.2126 * actual[0] + .7152 * actual[1] + .0722 * actual[2]) / (.2126 * truth[0] + .7152 * truth[1] + .0722 * truth[2]);
      responses.push([...actual.map((value, c) => value / truth[c]), luminanceResponse]);
    }
    for (let channel = 0; channel < 3; channel++) {
      const mean = responses.reduce((sum, values) => sum + values[channel], 0) / responses.length;
      assert.ok(Math.abs(mean - 1) < (amplitude >= 100 ? .05 : .25), `systematic channel response ${mean} for amplitude ${amplitude}, color ${color}`);
      if (amplitude >= 100) assert.ok(responses.every(values => values[channel] > .85 && values[channel] < 1.15), "individual bright realizations retain bounded color/flux response");
    }
    // Weak-channel relative flux is noisy. The ensemble bound catches severe
    // suppression without presenting JPEG display values as photometry.
    const meanLuminance = responses.reduce((sum, values) => sum + values[3], 0) / responses.length;
    assert.ok(Math.abs(meanLuminance - 1) < (amplitude >= 100 ? .05 : .2), `ensemble luminance response ${meanLuminance}`);
  }
});

test("a cooperative deadline rejects without leaving a background processing task", async () => {
  const f = fixture(), original = new Uint8Array(f.noisy);
  await assert.rejects(() => denoiseRgb(f.noisy, f.width, f.height, { deadlineMs: 1 }), /deadline exceeded/);
  assert.deepEqual(f.noisy, original);
  const clean = new Uint8Array(32 * 32 * 3).fill(40);
  assert.equal((await denoiseRgb(clean, 32, 32)).applied, false);
});
