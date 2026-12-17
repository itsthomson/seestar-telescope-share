import { getDatabase } from "../../../../db/sqlite.ts";
import { logout } from "../../../../lib/auth/core.ts";
import { attachSession, authBody, authError, authHeaders, sessionTokenFromCookie } from "../../../../lib/auth/http.ts";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export async function POST(request: Request) {
  try {
    await authBody(request);
    const token = sessionTokenFromCookie(request.headers.get("cookie"));
    if (token) await logout(getDatabase(), token);
    return attachSession(Response.json({ ok: true }, { headers: authHeaders }), "", true);
  } catch (error) { return authError(error); }
}
