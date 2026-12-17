import { AuthError, SESSION_MS } from "./core.ts";
import { boundedJson } from "../observatory/http.ts";
import { assertSameOrigin, ObservatoryError } from "../observatory/domain.ts";

export const authHeaders = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
export function cookieName(production = process.env.NODE_ENV === "production"): string { return production ? "__Host-seestar_session" : "seestar_session"; }
export function sessionTokenFromCookie(header: string | null, production = process.env.NODE_ENV === "production"): string | null {
  const name = cookieName(production);
  const pair = header?.split(";").map(part => part.trim()).find(part => part.startsWith(`${name}=`));
  const token = pair?.slice(name.length + 1);
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}
export function attachSession(response: Response, token: string, clear = false): Response {
  const production = process.env.NODE_ENV === "production";
  response.headers.append("set-cookie", `${cookieName(production)}=${clear ? "" : token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${clear ? 0 : Math.floor(SESSION_MS / 1000)}${production ? "; Secure" : ""}`);
  return response;
}
export function appOrigin(request: Request): string {
  let url: URL;
  try { url = new URL(process.env.APP_ORIGIN || request.url); }
  catch { throw new AuthError("origin_unconfigured", "The observatory address is not configured.", 503); }
  if (!["http:", "https:"].includes(url.protocol) || (process.env.NODE_ENV === "production" && url.protocol !== "https:")) throw new AuthError("origin_unconfigured", "The observatory address is not configured.", 503);
  return url.origin;
}
/** Secret reads require a same-origin script fetch, never cross-site navigation. */
export function assertPrivateAuthRead(request: Request): void {
  const expected = appOrigin(request), origin = request.headers.get("origin"), site = request.headers.get("sec-fetch-site");
  if (site === "cross-site" || (origin ? origin !== expected : site !== "same-origin")) throw new AuthError("origin_rejected", "Open owner access from this portal.",403);
}
export async function authBody(request: Request): Promise<Record<string, unknown>> {
  assertSameOrigin(request);
  const body = await boundedJson(request);
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new AuthError("invalid_request", "Send a valid sign-in request.");
  return body as Record<string, unknown>;
}
export function authError(error: unknown): Response {
  if (error instanceof AuthError || error instanceof ObservatoryError) return Response.json({ error: error.message, code: error.code }, { status: error.status, headers: authHeaders });
  return Response.json({ error: "Sign-in is temporarily unavailable.", code: "auth_unavailable" }, { status: 500, headers: authHeaders });
}
