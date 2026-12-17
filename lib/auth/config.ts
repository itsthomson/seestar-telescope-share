import { tokenHash, validPasswordHash } from "./password.ts";

export type OwnerConfig =
  | { email: string; mode?: "password"; passwordHash: string }
  | { email: string; mode: "seestar"; sessionVersion: string };
/** Private server configuration. Never serialize this object into a page. */
export type PortalConfig = { encryptionKey: string; legacyOwner: OwnerConfig | null };
export function portalConfig(environment: Record<string, string | undefined> = process.env): PortalConfig | null {
  const encryptionKey = environment.PORTAL_AUTH_KEY || environment.GATEWAY_TOKEN || "";
  return encryptionKey.length >= 32 && encryptionKey.length <= 4096
    ? { encryptionKey, legacyOwner: ownerConfig(environment) } : null;
}
export function normalizeEmail(value: string): string { return value.trim().toLowerCase(); }
export function validEmail(value: string): boolean { return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value); }
export function ownerConfig(environment: Record<string, string | undefined> = process.env): OwnerConfig | null {
  const email = normalizeEmail(environment.OWNER_EMAIL || ""), passwordHash = environment.OWNER_PASSWORD_HASH || "";
  if (!validEmail(email)) return null;
  const mode = environment.OWNER_AUTH_MODE || "password";
  if (mode === "seestar") {
    const sessionVersion = environment.OWNER_SESSION_VERSION || "1";
    return /^[A-Za-z0-9_.-]{1,128}$/.test(sessionVersion) ? { email, mode, sessionVersion } : null;
  }
  return mode === "password" && validPasswordHash(passwordHash) ? { email, passwordHash } : null;
}
export function ownerUserId(config: OwnerConfig): string { return `owner_${tokenHash(config.email).slice(0, 32)}`; }
/** A provider marker is not a password hash and can never be used for offline sign-in. */
export function ownerCredential(config: OwnerConfig): string {
  return config.mode === "seestar" ? `provider:seestar:${tokenHash(config.email)}:${config.sessionVersion}` : config.passwordHash;
}
