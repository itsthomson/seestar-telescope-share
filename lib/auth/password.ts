import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const N = 16_384, R = 8, P = 1, BYTES = 32;
const HASH = /^scrypt\$16384\$8\$1\$([A-Za-z0-9_-]{22})\$([A-Za-z0-9_-]{43})$/;
export const tokenHash = (value: string) => createHash("sha256").update(value).digest("hex");
export const randomToken = () => randomBytes(32).toString("base64url");
export const validPasswordHash = (value: string) => HASH.test(value);

function derive(password: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(password, salt, BYTES, { N, r: R, p: P, maxmem: 64 * 1024 * 1024 }, (error, key) => error ? reject(error) : resolve(key)));
}
export async function hashPassword(password: string, minimumLength: 8 | 12 = 12): Promise<string> {
  if (password.length < minimumLength || password.length > 512) throw new Error(`Choose a password between ${minimumLength} and 512 characters.`);
  const salt = randomBytes(16), key = await derive(password, salt);
  return `scrypt$${N}$${R}$${P}$${salt.toString("base64url")}$${key.toString("base64url")}`;
}
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const match = HASH.exec(encoded);
  if (!match || !password || password.length > 512) return false;
  const expected = Buffer.from(match[2], "base64url");
  const actual = await derive(password, Buffer.from(match[1], "base64url"));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
// Same cost for an unknown account, without generating a stored credential.
export async function dummyPasswordCheck(password: string): Promise<void> {
  await derive(password.slice(0, 512), Buffer.alloc(16));
}
