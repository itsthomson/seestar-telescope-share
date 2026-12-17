import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { getDatabase } from "../db/sqlite.ts";
import { authenticateRecoveryOwner, authenticateSession, type AuthUser } from "../lib/auth/core.ts";
import { portalConfig } from "../lib/auth/config.ts";
import { cookieName } from "../lib/auth/http.ts";

// Compatibility name for existing observatory routes. On Railway identity comes
// only from a server-validated session; oai-authenticated-* headers are ignored.
export type ChatGPTUser = AuthUser;
export async function getChatGPTUser(): Promise<ChatGPTUser | null> {
  const config = portalConfig();
  if (!config) return null;
  const token = (await cookies()).get(cookieName())?.value;
  if (!token) return null;
  return authenticateSession(getDatabase(), config, token);
}
/** Only the private owner recovery page may use this migration capability. */
export async function getPortalRecoveryUser(): Promise<AuthUser | null> {
  const token = (await cookies()).get(cookieName())?.value;
  return token ? authenticateRecoveryOwner(getDatabase(),portalConfig(),token) : null;
}
export async function requireChatGPTUser(returnTo = "/"): Promise<ChatGPTUser> {
  const user = await getChatGPTUser();
  if (user) return user;
  redirect(chatGPTSignInPath(returnTo));
}
export function chatGPTSignInPath(returnTo = "/"): string {
  const safe = returnTo.startsWith("/") && !returnTo.startsWith("//") && !returnTo.includes("\\") ? returnTo : "/";
  return `/login?return_to=${encodeURIComponent(safe)}`;
}
export function chatGPTSignOutPath(): string { return "/login"; }
