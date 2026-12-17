import type { SqlDatabase, SqlValue } from "../../db/sqlite.ts";
import { authenticateSession, portalCredentialDigest } from "../auth/core.ts";
import type { PortalConfig } from "../auth/config.ts";
import type { PortalRecord } from "../auth/credentials.ts";
import { sessionTokenFromCookie } from "../auth/http.ts";
import { tokenHash } from "../auth/password.ts";
import { assertSameOrigin, ObservatoryError } from "../observatory/domain.ts";
import { boundedJson, errorResponse, noStore } from "../observatory/http.ts";
import type { ChatMessage } from "./types.ts";

const PAGE_SIZE=50;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Row = { sequence:number; id:string; user_id:string; author:string; body:string; created_at:number };
const messageFor=(row:Row,userId:string):ChatMessage=>({id:row.id,sequence:row.sequence,author:row.author,text:row.body,createdAt:new Date(row.created_at).toISOString(),mine:row.user_id===userId});
const denied=()=>new ObservatoryError("unauthenticated","Sign in to use the observatory.",401);

export async function identity(db:SqlDatabase,config:PortalConfig|null,request:Request,now:number) {
  const token=sessionTokenFromCookie(request.headers.get("cookie"));
  if(!token)throw denied();
  // Capture the credential generation before authentication, then bind it to
  // the SQL transaction so rotation, logout and revocation cannot race a send.
  const portal=await db.prepare("SELECT * FROM portal_auth WHERE id='primary'").first<PortalRecord>();
  const user=await authenticateSession(db,config,token,now);
  if(!portal||!user)throw denied();
  const kind=user.isOwner?"owner":"shared",version=user.isOwner?portal.owner_version:portal.shared_version;
  const member=user.isOwner?"p.owner_id=a.id":"a.id<>p.owner_id AND EXISTS(SELECT 1 FROM members m WHERE m.user_id=a.id AND m.email=a.email AND m.role='operator')";
  const sql=`EXISTS(SELECT 1 FROM portal_auth p JOIN auth_accounts a ON a.id=? JOIN auth_sessions s ON s.user_id=a.id AND s.token_hash=? WHERE p.id='primary' AND p.${kind}_hash=? AND p.${kind}_version=? AND s.credential_digest=? AND s.grant_version=? AND s.expires_at>? AND a.password_hash=? AND a.email=? AND ${member})`;
  const values:SqlValue[]=[user.userId,tokenHash(token),user.isOwner?portal.owner_hash:portal.shared_hash,version,portalCredentialDigest(portal,kind),version,now,`portal:${kind}`,user.email];
  return {user,sql,values};
}

export function parseChatMessage(value:unknown):{id:string;text:string} {
  if(!value||typeof value!=="object"||Array.isArray(value))throw new ObservatoryError("invalid_message","Write a message of 1–2,000 characters.");
  const body=value as Record<string,unknown>;
  if(Object.keys(body).length!==2||Object.keys(body).some(key=>!["id","text"].includes(key))||typeof body.id!=="string"||!UUID.test(body.id)||typeof body.text!=="string")throw new ObservatoryError("invalid_message","Send a message with a unique ID and text.");
  const text=body.text.replace(/\r\n?/g,"\n").trim();
  if(!text||text.length>2000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text))throw new ObservatoryError("invalid_message","Write a message of 1–2,000 characters.");
  return {id:body.id.toLowerCase(),text};
}
function cursorFor(request:Request) {
  const params=new URL(request.url).searchParams;
  const keys=[...params.keys()];
  if(keys.length>1||keys.some(key=>!["after","before"].includes(key)))throw new ObservatoryError("invalid_chat_query","Choose a valid chat history page.");
  if(!keys.length)return {kind:"latest" as const,sequence:0};
  const kind=keys[0] as "after"|"before",value=params.get(kind)!;
  if(!/^\d{1,16}$/.test(value)||!Number.isSafeInteger(Number(value))||Number(value)<(kind==="before"?1:0))throw new ObservatoryError("invalid_chat_query","Choose a valid chat history page.");
  return {kind,sequence:Number(value)};
}

/** Chat uses only portal storage and authentication; it never calls the gateway. */
export async function chatRequest(request:Request,db:SqlDatabase,config:PortalConfig|null,now?:number):Promise<Response> {
  try {
    const clock=()=>now??Date.now();
    if(request.method!=="GET"&&request.method!=="POST")return Response.json({error:"Use GET or POST for chat."},{status:405,headers:{...noStore,allow:"GET, POST"}});
    if(request.method==="POST")assertSameOrigin(request);
    const auth=await identity(db,config,request,clock());
    if(request.method==="GET"){
      const cursor=cursorFor(request),forward=cursor.kind==="after";
      const predicate=cursor.kind==="latest"?"1":`sequence ${forward?">":"<"} ?`;
      auth.values[6]=clock();
      const results=await db.batch<Row|{allowed:number}>([
        db.prepare(`SELECT ${auth.sql} AS allowed`).bind(...auth.values),
        db.prepare(`SELECT sequence,id,user_id,author,body,created_at FROM chat_messages WHERE ${auth.sql} AND ${predicate} ORDER BY sequence ${forward?"ASC":"DESC"} LIMIT ?`).bind(...auth.values,...(cursor.kind==="latest"?[]:[cursor.sequence]),PAGE_SIZE+1),
      ]);
      if((results[0].results[0] as {allowed:number})?.allowed!==1)throw denied();
      const rows=(results[1].results as Row[]).slice(0,PAGE_SIZE);
      if(!forward)rows.reverse();
      return Response.json({messages:rows.map(row=>messageFor(row,auth.user.userId)),hasMore:results[1].results.length>PAGE_SIZE,serverTime:new Date(clock()).toISOString()},{headers:noStore});
    }
    if(new URL(request.url).search)throw new ObservatoryError("invalid_chat_query","Send messages to the chat address without filters.");
    const message=parseChatMessage(await boundedJson(request,16384));
    const sentAt=clock();auth.values[6]=sentAt;
    const results=await db.batch<Row|{allowed:number}>([
      db.prepare(`SELECT ${auth.sql} AS allowed`).bind(...auth.values),
      db.prepare(`INSERT INTO chat_messages(id,user_id,author,body,created_at) SELECT ?,a.id,CASE WHEN a.password_hash='portal:owner' THEN 'Owner' ELSE a.display_name END,?,? FROM auth_accounts a WHERE a.id=? AND ${auth.sql} AND NOT EXISTS(SELECT 1 FROM chat_messages WHERE id=?) AND (SELECT count(*) FROM chat_messages WHERE user_id=? AND created_at>?)<20 ON CONFLICT(id) DO NOTHING`).bind(message.id,message.text,sentAt,auth.user.userId,...auth.values,message.id,auth.user.userId,sentAt-60000),
      db.prepare("SELECT sequence,id,user_id,author,body,created_at FROM chat_messages WHERE id=?").bind(message.id),
    ]);
    if((results[0].results[0] as {allowed:number})?.allowed!==1)throw denied();
    const row=results[2].results[0] as Row|undefined;
    if(!row)throw new ObservatoryError("chat_rate_limited","You’re sending messages too quickly. Try again shortly.",429);
    if(row.user_id!==auth.user.userId||row.body!==message.text)throw new ObservatoryError("message_conflict","That message ID has already been used. Refresh chat before trying again.",409);
    return Response.json({message:messageFor(row,auth.user.userId)},{status:results[1].meta.changes?201:200,headers:noStore});
  }catch(error){
    const response=errorResponse(error);
    if(response.status===429)response.headers.set("retry-after","60");
    return response;
  }
}
