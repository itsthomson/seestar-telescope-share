import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { PortalConfig } from "./config.ts";

export type PortalPasswords = { sharedPassword: string; ownerPassword: string };
export type PortalRecord = {
  id: string; owner_id: string; shared_hash: string; owner_hash: string;
  recovery_ciphertext: string; shared_version: number; owner_version: number;
  created_at: number; migration_closed_at: number | null;
};
const keyFor = (config: PortalConfig) => Buffer.from(hkdfSync("sha256", config.encryptionKey, "seestar-share:portal-auth:v1", "credential-recovery", 32));
const aad = (ownerId: string) => Buffer.from(`seestar-share:portal-credentials:v1:${ownerId}`);
export const newPortalPassword = () => randomBytes(18).toString("base64url");

export function encryptPortalCredentials(config: PortalConfig, ownerId: string, passwords: PortalPasswords): string {
  const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", keyFor(config), nonce);
  cipher.setAAD(aad(ownerId));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(passwords), "utf8"), cipher.final()]);
  return ["v1", nonce.toString("base64url"), cipher.getAuthTag().toString("base64url"), encrypted.toString("base64url")].join(".");
}
/** Server-only recovery; callers must authorize the owner before returning it. */
export function decryptPortalCredentials(config: PortalConfig, record: PortalRecord): PortalPasswords {
  const parts = record.recovery_ciphertext.split(".");
  if (parts.length !== 4 || parts[0] !== "v1" || parts.slice(1).some(value => !/^[A-Za-z0-9_-]+$/.test(value))) throw new Error("Portal credentials are unavailable.");
  const nonce = Buffer.from(parts[1], "base64url"), tag = Buffer.from(parts[2], "base64url"), data = Buffer.from(parts[3], "base64url");
  if (nonce.length !== 12 || tag.length !== 16 || data.length > 4096) throw new Error("Portal credentials are unavailable.");
  const cipher = createDecipheriv("aes-256-gcm", keyFor(config), nonce);
  cipher.setAAD(aad(record.owner_id)); cipher.setAuthTag(tag);
  const value: unknown = JSON.parse(Buffer.concat([cipher.update(data), cipher.final()]).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Portal credentials are unavailable.");
  const pair = value as Record<string, unknown>;
  if (Object.keys(pair).length !== 2 || typeof pair.sharedPassword !== "string" || pair.sharedPassword.length < 8 || pair.sharedPassword.length > 512 || typeof pair.ownerPassword !== "string" || !/^[A-Za-z0-9_-]{24}$/.test(pair.ownerPassword)) throw new Error("Portal credentials are unavailable.");
  return { sharedPassword: pair.sharedPassword, ownerPassword: pair.ownerPassword };
}
