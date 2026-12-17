import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, statfs, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import sharp from "sharp";
import { denoiseRgb } from "./denoise.ts";

export const ENHANCEMENT_VERSION = "sky-jpeg-v2";
export const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
export const MAX_IMAGE_PIXELS = 16_777_216;
const MAX_AXIS = 8192;
const MAX_WAITING = 8;
export const ENHANCEMENT_CACHE_BUDGET = 256 * 1024 * 1024;
export const ENHANCEMENT_CACHE_HEADROOM = 256 * 1024 * 1024;
type SourceImage = { bytes: Uint8Array; contentType: string };
export type EnhancedImage = { bytes: Uint8Array; originalSha256: string; sha256: string; width: number; height: number; version: string };
type Manifest = Omit<EnhancedImage, "bytes">;

export class EnhancementError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 503) { super(message); this.code = code; this.status = status; }
}
const unavailable = () => new EnhancementError("enhancement_unavailable", "The enhanced image is temporarily unavailable. The original is still available.");
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const validGeometry = (width: number, height: number) => Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 && width <= MAX_AXIS && height <= MAX_AXIS && width * height <= MAX_IMAGE_PIXELS;
const jpeg = (bytes: Uint8Array) => bytes.length >= 5 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 && bytes[bytes.length - 2] === 255 && bytes[bytes.length - 1] === 217;

/** Noise-adaptive display derivative of an already stretched JPEG. No resizing or synthetic detail. */
export async function processCaptureJpeg(bytes: Uint8Array): Promise<{ bytes: Uint8Array; width: number; height: number }> {
  if (bytes.byteLength > MAX_IMAGE_BYTES || !jpeg(bytes)) throw new EnhancementError("unsupported_image", "Only bounded telescope JPEGs can be enhanced.", 422);
  try {
    const input = Buffer.from(bytes); // Never allow processing to mutate the retained original.
    const metadata = await sharp(input, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: "warning" }).metadata();
    if (metadata.format !== "jpeg" || !validGeometry(metadata.width ?? 0, metadata.height ?? 0) || (metadata.pages ?? 1) !== 1) throw unavailable();
    const { data: decoded, info } = await sharp(input, { limitInputPixels: MAX_IMAGE_PIXELS, failOn: "warning" })
      .autoOrient().toColourspace("srgb").removeAlpha().raw().timeout({ seconds: 15 }).toBuffer({ resolveWithObject: true });
    if (info.channels !== 3 || !validGeometry(info.width, info.height)) throw unavailable();
    const { data } = await denoiseRgb(decoded, info.width, info.height);

    // Estimate sky color from a bounded lower-percentile sample, avoiding star peaks.
    const histogram = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
    const step = Math.max(1, Math.floor(info.width * info.height / 65_536));
    let samples = 0;
    for (let pixel = 0; pixel < info.width * info.height; pixel += step) {
      const offset = pixel * 3;
      for (let channel = 0; channel < 3; channel++) histogram[channel][data[offset + channel]]++;
      samples++;
    }
    const background = histogram.map(bins => {
      let accumulated = 0;
      for (let value = 0; value < 256; value++) { accumulated += bins[value]; if (accumulated >= samples * 0.2) return value; }
      return 0;
    });
    const neutral = Math.min(...background);
    const cast = background.map(value => Math.min(8, value - neutral));
    const black = Math.min(12, neutral * 0.3);
    // A shared mild stretch retains highlight headroom; a small floor avoids crushed blacks.
    const tables = cast.map(correction => Uint8Array.from({ length: 256 }, (_, value) => {
      const x = Math.max(0, Math.min(1, (value - correction - black) / (255 - black)));
      return Math.round(2 + 253 * (1.15 * x / (1 + 0.15 * x)));
    }));
    for (let offset = 0; offset < data.length; offset += 3) {
      data[offset] = tables[0][data[offset]];
      data[offset + 1] = tables[1][data[offset + 1]];
      data[offset + 2] = tables[2][data[offset + 2]];
    }
    const output = await sharp(data, { raw: { width: info.width, height: info.height, channels: 3 } })
      .jpeg({ quality: 94, chromaSubsampling: "4:4:4" }).timeout({ seconds: 15 }).toBuffer();
    if (output.byteLength > MAX_IMAGE_BYTES || !jpeg(output)) throw unavailable();
    return { bytes: new Uint8Array(output), width: info.width, height: info.height };
  } catch (error) { if (error instanceof EnhancementError) throw error; throw unavailable(); }
}

export function enhancementDirectory(databasePath = process.env.DB_PATH || resolve(process.cwd(), ".data", "seestar.sqlite")) {
  return join(dirname(resolve(databasePath)), "enhanced-captures");
}

/** Serializes image loading and CPU work so queued requests retain only small closures. */
export class CaptureEnhancer {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;
  private directory: string;
  private processor: typeof processCaptureJpeg;
  private version: string;
  private budget: number;
  private headroom: number;
  constructor(directory = enhancementDirectory(), processor = processCaptureJpeg, version = ENHANCEMENT_VERSION, cache: { budgetBytes?: number; minimumFreeBytes?: number } = {}) {
    if (!/^[a-z0-9-]{1,40}$/.test(version)) throw new Error("Invalid enhancement version.");
    this.directory = directory; this.processor = processor; this.version = version;
    this.budget = cache.budgetBytes ?? ENHANCEMENT_CACHE_BUDGET;
    this.headroom = cache.minimumFreeBytes ?? ENHANCEMENT_CACHE_HEADROOM;
    if (![this.budget, this.headroom].every(value => Number.isSafeInteger(value) && value >= 0)) throw new Error("Invalid enhancement cache budget.");
  }

  async enhance(load: () => Promise<SourceImage>): Promise<EnhancedImage> {
    if (this.pending >= MAX_WAITING + 1) throw new EnhancementError("enhancement_busy", "Image processing is busy. The original is still available.", 503);
    this.pending++;
    const before = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>(done => { release = done; });
    try { await before; return await this.perform(await load()); }
    finally { this.pending--; release(); }
  }

  private async perform(source: SourceImage): Promise<EnhancedImage> {
    if (source.contentType !== "image/jpeg" || source.bytes.byteLength > MAX_IMAGE_BYTES || !jpeg(source.bytes)) throw new EnhancementError("unsupported_image", "Only bounded telescope JPEGs can be enhanced.", 422);
    const originalSha256 = digest(source.bytes);
    const basename = join(this.directory, `${this.version}-${originalSha256}`);
    const cached = await this.cached(basename, originalSha256);
    if (cached) return cached;
    const output = await this.processor(source.bytes);
    if (!validGeometry(output.width, output.height) || output.bytes.byteLength > MAX_IMAGE_BYTES || !jpeg(output.bytes)) throw unavailable();
    const manifest: Manifest = { originalSha256, sha256: digest(output.bytes), width: output.width, height: output.height, version: this.version };
    const temporary = `${basename}.${randomUUID()}.tmp`;
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const metadata = JSON.stringify(manifest);
      if (!await this.reserveCacheSpace(output.bytes.byteLength + Buffer.byteLength(metadata), basename)) return { ...manifest, bytes: output.bytes };
      await writeFile(temporary, output.bytes, { mode: 0o600, flag: "wx" });
      await rename(temporary, `${basename}.jpg`);
      await writeFile(`${temporary}.json`, metadata, { mode: 0o600, flag: "wx" });
      // The verified manifest is the commit marker. Partial writes are cache misses.
      await rename(`${temporary}.json`, `${basename}.json`);
    } catch { /* Derivatives are disposable; cache failures never hide a successfully processed JPEG. */ }
    finally { await Promise.allSettled([unlink(temporary), unlink(`${temporary}.json`)]); }
    return { ...manifest, bytes: output.bytes };
  }

  private async reserveCacheSpace(required: number, replacing: string): Promise<boolean> {
    if (required > this.budget) return false;
    const groups = new Map<string, { paths: string[]; bytes: number; modified: number }>();
    let total = 0;
    for (const entry of await readdir(this.directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (/^[a-z0-9-]{1,40}-[a-f0-9]{64}\.[a-f0-9-]{36}\.tmp(?:\.json)?$/.test(entry.name)) {
        const filename = join(this.directory, entry.name), info = await stat(filename);
        // A crashed worker can leave its atomic-write temporary behind. Recent
        // temporary files count against the budget without disturbing a writer.
        if (info.mtimeMs < Date.now() - 60 * 60_000) await unlink(filename);
        else total += info.size;
        continue;
      }
      const match = /^([a-z0-9-]{1,40}-[a-f0-9]{64})\.(jpg|json)$/.exec(entry.name);
      if (!match) continue; // Never touch originals, database files, or unrelated entries.
      const filename = join(this.directory, entry.name), info = await stat(filename);
      const group = groups.get(match[1]) ?? { paths: [], bytes: 0, modified: info.mtimeMs };
      group.paths.push(filename); group.bytes += info.size; group.modified = Math.min(group.modified, info.mtimeMs);
      groups.set(match[1], group); total += info.size;
    }
    const ordered = [...groups.entries()].sort((a, b) => a[1].modified - b[1].modified);
    for (const [key, group] of ordered) {
      if (join(this.directory, key) !== replacing && total + required <= this.budget) continue;
      await Promise.all(group.paths.map(filename => unlink(filename)));
      total -= group.bytes;
    }
    if (total + required > this.budget) return false;
    const disk = await statfs(this.directory);
    return Number(disk.bavail) * Number(disk.bsize) - required >= this.headroom;
  }

  private async cached(basename: string, originalSha256: string): Promise<EnhancedImage | null> {
    try {
      if ((await stat(`${basename}.json`)).size > 1024 || (await stat(`${basename}.jpg`)).size > MAX_IMAGE_BYTES) return null;
      const manifest: unknown = JSON.parse(await readFile(`${basename}.json`, "utf8"));
      if (!manifest || typeof manifest !== "object") return null;
      const value = manifest as Manifest;
      if (value.version !== this.version || value.originalSha256 !== originalSha256 || !/^[a-f0-9]{64}$/.test(value.sha256) || !validGeometry(value.width, value.height)) return null;
      const bytes = new Uint8Array(await readFile(`${basename}.jpg`));
      return jpeg(bytes) && bytes.byteLength <= MAX_IMAGE_BYTES && digest(bytes) === value.sha256 ? { ...value, bytes } : null;
    } catch { return null; }
  }
}

type EnhancementDependencies = {
  findCapture: (id: string) => Promise<{ mode: string; target_id: string } | null>;
  loadImage: (id: string) => Promise<SourceImage>;
  enhancer: Pick<CaptureEnhancer, "enhance">;
};

/** findCapture reauthenticates and checks terminal state before any source/cache read. */
export async function enhancedCaptureRequest(request: Request, dependencies: EnhancementDependencies) {
  const params = new URL(request.url).searchParams;
  const id = params.get("id");
  if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
    || [...params.keys()].some(key => !["id", "download", "v"].includes(key) || params.getAll(key).length !== 1)
    || params.has("v") && !/^[a-zA-Z0-9._:-]{1,160}$/.test(params.get("v")!)
    || params.has("download") && params.get("download") !== "1") throw new EnhancementError("invalid_image_request", "Choose a valid saved capture.", 400);
  const capture = await dependencies.findCapture(id);
  if (!capture) throw new EnhancementError("not_found", "Capture not found.", 404);
  if (capture.mode !== "live") throw new EnhancementError("unsupported_image", "Automatic enhancement is available for saved telescope JPEGs.", 422);
  const image = await dependencies.enhancer.enhance(() => dependencies.loadImage(id));
  const target = /^[a-z0-9]{1,40}$/.test(capture.target_id) ? capture.target_id : "capture";
  return new Response(image.bytes as Uint8Array<ArrayBuffer>, { headers: {
    "cache-control": "no-store", "content-type": "image/jpeg", "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox", "x-seestar-image-processing": image.version,
    "x-seestar-original-sha256": image.originalSha256, "x-seestar-image-sha256": image.sha256,
    ...(params.has("download") ? { "content-disposition": `attachment; filename="${target}-seestar-${id.slice(0, 8)}-enhanced.jpg"` } : {}),
  } });
}
