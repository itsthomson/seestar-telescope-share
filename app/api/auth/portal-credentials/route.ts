import { getDatabase } from "../../../../db/sqlite.ts";
import { portalConfig } from "../../../../lib/auth/config.ts";
import { AuthError, revealPortalCredentials, setSharedPassword } from "../../../../lib/auth/core.ts";
import { appOrigin, assertPrivateAuthRead, authBody, authError, authHeaders, sessionTokenFromCookie } from "../../../../lib/auth/http.ts";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export async function GET(request: Request) {
  try {
    assertPrivateAuthRead(request);
    const token = sessionTokenFromCookie(request.headers.get("cookie"));
    if (!token) throw new AuthError("unauthenticated","Owner sign-in is required.",401);
    const pair = await revealPortalCredentials(getDatabase(),portalConfig(),token);
    return Response.json({...pair,shareUrl:appOrigin(request)},{headers:{...authHeaders,"cache-control":"private, no-store",vary:"Cookie"}});
  } catch (error) { return authError(error); }
}
export async function POST(request: Request) {
  try {
    const body = await authBody(request);
    if (Object.keys(body).length !== 1 || typeof body.sharedPassword !== "string") throw new AuthError("invalid_request","Enter the new shared password.",400);
    const token = sessionTokenFromCookie(request.headers.get("cookie"));
    if (!token) throw new AuthError("unauthenticated","Owner sign-in is required.",401);
    await setSharedPassword(getDatabase(),portalConfig(),token,body.sharedPassword);
    return Response.json({ok:true},{headers:authHeaders});
  } catch (error) { return authError(error); }
}
