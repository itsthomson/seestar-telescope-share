import type { SqlDatabase, SqlValue } from "../../db/sqlite.ts";
import type { PortalConfig } from "../auth/config.ts";
import type { PortalRecord } from "../auth/credentials.ts";
import { authenticateSession, portalCredentialDigest } from "../auth/core.ts";
import { sessionTokenFromCookie } from "../auth/http.ts";
import { tokenHash } from "../auth/password.ts";
import { assertSameOrigin, ObservatoryError } from "./domain.ts";
import { boundedJson, errorResponse, noStore } from "./http.ts";
import { nightlyStatus, setNightlyEnabled } from "./nightly.ts";

export async function nightlyOwner(request:Request,db:SqlDatabase,config:PortalConfig|null,now:number) {
  const token=sessionTokenFromCookie(request.headers.get("cookie"));
  const portal=await db.prepare("SELECT * FROM portal_auth WHERE id='primary'").first<PortalRecord>();
  const user=await authenticateSession(db,config,token,now);
  if(!portal || !user)throw new ObservatoryError("unauthenticated","Sign in to manage nightly observing.",401);
  if(!user.isOwner)throw new ObservatoryError("forbidden","Only the owner can manage nightly observing.",403);
  const proof={sql:`EXISTS(SELECT 1 FROM portal_auth p JOIN auth_accounts a ON a.id=p.owner_id
    JOIN auth_sessions s ON s.user_id=a.id WHERE p.id='primary' AND a.id=? AND s.token_hash=?
    AND p.owner_hash=? AND p.owner_version=? AND s.grant_version=? AND s.credential_digest=?
    AND s.expires_at>? AND a.password_hash='portal:owner')`,
    values:[user.userId,tokenHash(token!),portal.owner_hash,portal.owner_version,portal.owner_version,portalCredentialDigest(portal,"owner"),now] as SqlValue[]};
  return {user,proof};
}

export async function nightlyRequest(request: Request, db: SqlDatabase, config: PortalConfig|null, configured: boolean, now=Date.now()) {
  try {
    if(request.method!=="GET" && request.method!=="POST")return new Response(null,{status:405,headers:{...noStore,allow:"GET, POST"}});
    if(request.method==="POST")assertSameOrigin(request);
    const {user,proof}=await nightlyOwner(request,db,config,now);
    if(request.method==="POST") {
      if(new URL(request.url).search)throw new ObservatoryError("invalid_request","Use the nightly observing settings address.");
      const body=await boundedJson(request,1024);
      if(!body || typeof body!=="object" || Array.isArray(body) || Object.keys(body).length!==1 || !("enabled" in body) || typeof body.enabled!=="boolean")throw new ObservatoryError("invalid_request","Choose whether nightly observing is enabled.");
      if(body.enabled && !configured)throw new ObservatoryError("nightly_unconfigured","Nightly observing has not been activated on this server.",409);
      if(!await setNightlyEnabled(db,body.enabled,user.userId,user.fullName||"Owner",now,crypto.randomUUID(),proof))throw new ObservatoryError("unauthenticated","Sign in again to change nightly observing.",401);
    }
    return Response.json(await nightlyStatus(db,configured),{headers:noStore});
  } catch(error) {return errorResponse(error);}
}
