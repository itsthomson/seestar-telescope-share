import { getDatabase } from "../../../../../db/sqlite.ts";
import { portalConfig } from "../../../../../lib/auth/config.ts";
import { AuthError, login } from "../../../../../lib/auth/core.ts";
import { attachSession, authBody, authError, authHeaders, sessionTokenFromCookie } from "../../../../../lib/auth/http.ts";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export async function POST(request: Request) {
  try {
    const body = await authBody(request);
    if (Object.keys(body).length !== 1 || typeof body.password !== "string" || !body.password || body.password.length > 512) throw new AuthError("invalid_request","Enter the owner password.",400);
    const result = await login(getDatabase(),portalConfig(),body.password,{kind:"owner",existingToken:sessionTokenFromCookie(request.headers.get("cookie"))});
    return attachSession(Response.json({ok:true},{headers:authHeaders}),result.token);
  } catch (error) { return authError(error); }
}
