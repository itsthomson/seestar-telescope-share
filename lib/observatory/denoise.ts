/** Deterministic display-space denoising. No synthesis, resampling or sky-floor replacement. */
const LEVELS = 4;
const HALO = 2 * (1 + 2 + 4 + 8);
const MAX_PIXELS = 16_777_216;
const MAX_SAMPLES = 16_384;
const MIN_SIGMA = 0.75;
const MAD_NORMAL = 0.6744897501960817;
const yRed = 0.2126, yBlue = 0.0722;
type Noise = [number[], number[], number[]];
export type DenoiseResult = { data: Uint8Array; applied: boolean; noiseSigma: number[] };

function reflected(position: number, size: number): number {
  if (size === 1) return 0;
  const period = 2 * (size - 1);
  const wrapped = ((position % period) + period) % period;
  return wrapped < size ? wrapped : period - wrapped;
}

function plane(input: Uint8Array, width: number, height: number, left: number, top: number, w: number, h: number, channel: number, values = new Float32Array(w * h)) {
  for (let y = 0; y < h; y++) {
    const sourceRow = reflected(top + y, height) * width;
    for (let x = 0; x < w; x++) {
      const offset = (sourceRow + reflected(left + x, width)) * 3;
      const red = input[offset], green = input[offset + 1], blue = input[offset + 2];
      values[y * w + x] = channel === 0 ? yRed * red + (1 - yRed - yBlue) * green + yBlue * blue
        : channel === 1 ? red - green : blue - green;
    }
  }
  return values;
}

/** Separable, undecimated B3-spline smoothing; reflected edges preserve constants. */
function smooth(input: Float32Array, width: number, height: number, step: number, horizontal: Float32Array, output: Float32Array) {
  const xmap = new Int32Array(width * 5), ymap = new Int32Array(height * 5);
  for (let x = 0; x < width; x++) for (let tap = 0; tap < 5; tap++) xmap[x * 5 + tap] = reflected(x + (tap - 2) * step, width);
  for (let y = 0; y < height; y++) for (let tap = 0; tap < 5; tap++) ymap[y * 5 + tap] = reflected(y + (tap - 2) * step, height) * width;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const at = x * 5;
      horizontal[row + x] = (input[row + xmap[at]] + 4 * input[row + xmap[at + 1]] + 6 * input[row + xmap[at + 2]] + 4 * input[row + xmap[at + 3]] + input[row + xmap[at + 4]]) / 16;
    }
  }
  for (let y = 0; y < height; y++) {
    const at = y * 5, row = y * width;
    for (let x = 0; x < width; x++) output[row + x] = (horizontal[ymap[at] + x] + 4 * horizontal[ymap[at + 1] + x] + 6 * horizontal[ymap[at + 2] + x] + 4 * horizontal[ymap[at + 3] + x] + horizontal[ymap[at + 4] + x]) / 16;
  }
  return output;
}

function median(values: number[]) {
  if (!values.length) return 0;
  values.sort((a, b) => a - b);
  const middle = values.length >> 1;
  return values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2;
}

/** Pooled signed coefficient MAD, avoiding a per-tile strength change at tile boundaries. */
function coefficientSigma(values: number[]) {
  const center = median(values);
  return median(values.map(value => Math.abs(value - center))) / MAD_NORMAL;
}

async function estimateNoise(input: Uint8Array, width: number, height: number, checkDeadline: () => void): Promise<Noise> {
  const samples: number[][][] = Array.from({ length: 3 }, () => Array.from({ length: LEVELS }, () => []));
  const sampleSide = Math.min(64, width, height);
  const columns = Math.min(4, Math.ceil(width / sampleSide)), rows = Math.min(4, Math.ceil(height / sampleSide));
  const stride = Math.max(1, Math.ceil(Math.sqrt(columns * rows * sampleSide * sampleSide / MAX_SAMPLES)));
  const side = sampleSide + 2 * HALO, count = side * side;
  const raw = new Float32Array(count), horizontal = new Float32Array(count), coarseA = new Float32Array(count), coarseB = new Float32Array(count);
  for (let gy = 0; gy < rows; gy++) for (let gx = 0; gx < columns; gx++) {
    const left = Math.round((width - sampleSide) * (columns === 1 ? 0.5 : gx / (columns - 1)));
    const top = Math.round((height - sampleSide) * (rows === 1 ? 0.5 : gy / (rows - 1)));
    const w = sampleSide + 2 * HALO, h = w;
    for (let channel = 0; channel < 3; channel++) {
      let current: Float32Array = plane(input, width, height, left - HALO, top - HALO, w, h, channel, raw);
      for (let scale = 0; scale < LEVELS; scale++) {
        checkDeadline();
        const coarse = smooth(current, w, h, 1 << scale, horizontal, scale % 2 === 0 ? coarseA : coarseB);
        for (let y = HALO; y < HALO + sampleSide; y += stride) for (let x = HALO; x < HALO + sampleSide; x += stride) samples[channel][scale].push(current[y * w + x] - coarse[y * w + x]);
        current = coarse;
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    }
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  const noise: number[][] = [];
  for (const scales of samples) {
    const estimated: number[] = [];
    for (const coefficients of scales) {
      checkDeadline();
      estimated.push(coefficientSigma(coefficients));
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    // Coarse structures can bias a coefficient MAD upwards. Cap rather than
    // treating astronomical structure as progressively stronger sky noise.
    noise.push(estimated.map((sigma, index) => Math.min(sigma, estimated[0] * [1, 0.65, 0.4, 0.25][index])));
  }
  return noise as Noise;
}

function firm(value: number, lower: number, upper: number) {
  const magnitude = Math.abs(value);
  if (magnitude <= lower) return 0;
  if (magnitude >= upper || upper <= lower) return value;
  return Math.sign(value) * upper * (magnitude - lower) / (upper - lower);
}

function denoisePlane(input: Float32Array, width: number, height: number, sigmas: number[], chroma: boolean, checkDeadline: () => void, horizontal: Float32Array, coarseA: Float32Array, coarseB: Float32Array, result: Float32Array) {
  result.fill(0);
  let current = input;
  for (let scale = 0; scale < LEVELS; scale++) {
    checkDeadline();
    const coarse = smooth(current, width, height, 1 << scale, horizontal, scale % 2 === 0 ? coarseA : coarseB);
    const sigma = sigmas[scale];
    const lower = sigma * (chroma ? 1.5 : 1.0), upper = sigma * (chroma ? 4.5 : 3.5);
    for (let index = 0; index < result.length; index++) {
      const detail = current[index] - coarse[index];
      result[index] += sigma > 0 ? firm(detail, lower, upper) : detail;
    }
    current = coarse;
  }
  // Never threshold the broad coarsest plane: gradients, sky level, diffuse
  // nebulosity and stellar halos are not replaced with a uniform background.
  for (let index = 0; index < result.length; index++) result[index] += current[index];
  return result;
}

/** A shared, feathered RGB protection footprint for coherent stellar signal. */
function protectSources(luminance: Float32Array, width: number, height: number, sigma: number, horizontal: Float32Array, first: Float32Array, second: Float32Array, mask: Float32Array) {
  smooth(luminance, width, height, 1, horizontal, first);
  smooth(first, width, height, 2, horizontal, second);
  const lower = Math.max(0.35, 4 * sigma), range = Math.max(0.35, 2 * sigma);
  for (let index = 0; index < mask.length; index++) mask[index] = Math.max(0, Math.min(1, (first[index] - second[index] - lower) / range));
  // Two monotone-deque max passes expand the coherent signal footprint. Its
  // radius-10 dilation and radius-4 feather plus band support fit the halo.
  const radius = 10, queue = new Int32Array(Math.max(width, height));
  for (let y = 0; y < height; y++) {
    const row = y * width; let head = 0, tail = 0, right = -1;
    for (let x = 0; x < width; x++) {
      while (right < Math.min(width - 1, x + radius)) {
        right++;
        while (tail > head && mask[row + queue[tail - 1]] <= mask[row + right]) tail--;
        queue[tail++] = right;
      }
      while (head < tail && queue[head] < x - radius) head++;
      first[row + x] = mask[row + queue[head]];
    }
  }
  for (let x = 0; x < width; x++) {
    let head = 0, tail = 0, bottom = -1;
    for (let y = 0; y < height; y++) {
      while (bottom < Math.min(height - 1, y + radius)) {
        bottom++;
        while (tail > head && first[queue[tail - 1] * width + x] <= first[bottom * width + x]) tail--;
        queue[tail++] = bottom;
      }
      while (head < tail && queue[head] < y - radius) head++;
      second[y * width + x] = first[queue[head] * width + x];
    }
  }
  smooth(second, width, height, 1, horizontal, first);
  smooth(first, width, height, 1, horizontal, mask);
}

/**
 * Four-scale à trous firm shrinkage in reversible luminance/chroma coordinates.
 * The original RGB buffer is untouched; all tiles share pooled noise estimates.
 * tileSize is an internal resource/testing choice, not a user-facing strength.
 */
export async function denoiseRgb(input: Uint8Array, width: number, height: number, options: { tileSize?: number; deadlineMs?: number } = {}): Promise<DenoiseResult> {
  const tileSize = options.tileSize ?? 192;
  const deadlineMs = options.deadlineMs ?? 25_000;
  if (!Number.isFinite(deadlineMs) || deadlineMs < 1 || deadlineMs > 25_000) throw new RangeError("Invalid denoising deadline");
  const deadline = performance.now() + deadlineMs;
  const checkDeadline = () => { if (performance.now() >= deadline) throw new Error("Denoising deadline exceeded"); };
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 8192 || height > 8192 || width * height > MAX_PIXELS || input.length !== width * height * 3) throw new RangeError("Invalid bounded RGB geometry");
  if (!Number.isInteger(tileSize) || tileSize < 64 || tileSize > 512) throw new RangeError("Invalid denoising tile size");
  if (Math.min(width, height) < 16) return { data: new Uint8Array(input), applied: false, noiseSigma: [0, 0, 0] };
  const noise = await estimateNoise(input, width, height, checkDeadline);
  const noiseSigma = noise.map(scales => scales[0]);
  if (Math.max(...noiseSigma) < MIN_SIGMA) return { data: new Uint8Array(input), applied: false, noiseSigma };
  // Noisy chroma can be reduced without needlessly touching a clean luminance.
  const active = noiseSigma.map(sigma => sigma >= MIN_SIGMA);
  const output = new Uint8Array(input.length);
  const capacity = (Math.min(width, tileSize) + 2 * HALO) * (Math.min(height, tileSize) + 2 * HALO);
  const workspace = Array.from({ length: 8 }, () => new Float32Array(capacity));
  for (let top = 0; top < height; top += tileSize) for (let left = 0; left < width; left += tileSize) {
    const tileWidth = Math.min(tileSize, width - left), tileHeight = Math.min(tileSize, height - top);
    const w = tileWidth + 2 * HALO, h = tileHeight + 2 * HALO;
    const [raw, horizontal, coarseA, coarseB, protection, ...channels] = workspace.map(buffer => buffer.subarray(0, w * h));
    plane(input, width, height, left - HALO, top - HALO, w, h, 0, raw);
    protectSources(raw, w, h, noise[0][1], horizontal, coarseA, coarseB, protection);
    for (let channel = 0; channel < 3; channel++) {
      plane(input, width, height, left - HALO, top - HALO, w, h, channel, raw);
      if (active[channel]) denoisePlane(raw, w, h, noise[channel], channel !== 0, checkDeadline, horizontal, coarseA, coarseB, channels[channel]);
      else channels[channel].set(raw);
    }
    for (let y = 0; y < tileHeight; y++) for (let x = 0; x < tileWidth; x++) {
      const index = (y + HALO) * w + x + HALO, destination = ((top + y) * width + left + x) * 3;
      const luminance = channels[0][index], redDifference = channels[1][index], blueDifference = channels[2][index];
      const green = luminance - yRed * redDifference - yBlue * blueDifference;
      const preserve = protection[index], denoise = 1 - preserve;
      output[destination] = Math.round(Math.max(0, Math.min(255, (green + redDifference) * denoise + input[destination] * preserve)));
      output[destination + 1] = Math.round(Math.max(0, Math.min(255, green * denoise + input[destination + 1] * preserve)));
      output[destination + 2] = Math.round(Math.max(0, Math.min(255, (green + blueDifference) * denoise + input[destination + 2] * preserve)));
    }
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  return { data: output, applied: true, noiseSigma };
}
