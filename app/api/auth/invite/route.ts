import { authHeaders } from "../../../../lib/auth/http.ts";
export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export async function POST() {
  return Response.json({error:"Use the shared portal password to join.",code:"invite_retired"},{status:410,headers:authHeaders});
}
