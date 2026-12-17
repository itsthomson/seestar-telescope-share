import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync,rmSync,cpSync,readFileSync,writeFileSync } from "node:fs";
import { join,resolve } from "node:path";
import { tmpdir } from "node:os";
import { SqliteDatabase,type SqlDatabase,type SqlStatement } from "../db/sqlite.ts";
import { ensurePortalCredentials,login,logout,rotatePortalPassword,SESSION_MS } from "../lib/auth/core.ts";
import { decryptPortalCredentials } from "../lib/auth/credentials.ts";
import { cookieName } from "../lib/auth/http.ts";
import { chatRequest,parseChatMessage } from "../lib/chat/service.ts";
import type { ChatMessage, ChatPage } from "../lib/chat/types.ts";

const now=1_800_000_000_000;
const config={encryptionKey:"synthetic-private-chat-encryption-key-for-tests-only-64-characters",legacyOwner:null};
const url="https://scope.example/api/observatory/chat";
async function fixture(filename=":memory:") {
  const db=new SqliteDatabase(filename),portal=await ensurePortalCredentials(db,config,now),pair=decryptPortalCredentials(config,portal);
  const alice=await login(db,config,pair.sharedPassword,{name:"Alice",now});
  const bob=await login(db,config,pair.sharedPassword,{name:"Bob",now});
  const owner=await login(db,config,pair.ownerPassword,{kind:"owner",now});
  return {db,alice,bob,owner,pair};
}
function request(token?:string,body?:unknown,query="",origin="https://scope.example") {
  return new Request(url+query,{method:body===undefined?"GET":"POST",headers:{...(token?{cookie:`${cookieName()}=${token}`} : {}),origin,"sec-fetch-site":"same-origin","content-type":"application/json"},...(body===undefined?{}:{body:JSON.stringify(body)})});
}
const send=(db:SqlDatabase,token:string,text:string,id:string=randomUUID(),at=now)=>chatRequest(request(token,{id,text}),db,config,at);
const page=(db:SqlDatabase,token:string,query="",at=now)=>chatRequest(request(token,undefined,query),db,config,at);

test("chat requires a current portal session and ignores forged identity headers",async()=>{
  const {db}=await fixture();try {
    assert.equal((await chatRequest(request(),db,config,now)).status,401);
    const forged=request(undefined,{id:randomUUID(),text:"hello"});forged.headers.set("oai-authenticated-user-id","owner");
    assert.equal((await chatRequest(forged,db,config,now)).status,401);
    assert.equal((await db.prepare("SELECT count(*) AS n FROM chat_messages").first<{n:number}>())?.n,0);
  }finally{db.close();}
});
test("two signed-in observers share text messages with names derived from the session",async()=>{
  const {db,alice,bob}=await fixture();try {
    const reply=await send(db,alice.token,"Hello, everyone!\nNice skies.");assert.equal(reply.status,201);
    const sent=(await reply.json() as {message:ChatMessage}).message;assert.equal(sent.author,"Alice");assert.equal(sent.mine,true);
    const response=await page(db,bob.token);const data=await response.json() as ChatPage;
    assert.equal(response.headers.get("cache-control"),"no-store");assert.equal(data.messages.length,1);
    assert.equal(data.messages[0].text,"Hello, everyone!\nNice skies.");assert.equal(data.messages[0].mine,false);
    assert.equal("user_id" in data.messages[0],false);assert.equal("email" in data.messages[0],false);
    const forged=await chatRequest(request(alice.token,{id:randomUUID(),text:"hello",author:"Owner"}),db,config,now);
    assert.equal(forged.status,400);
    assert.equal((await db.prepare("SELECT generation FROM observatory").first<{generation:number}>())?.generation,0);
    assert.equal((await db.prepare("SELECT count(*) AS n FROM runs").first<{n:number}>())?.n,0);
    assert.equal((await db.prepare("SELECT count(*) AS n FROM commands").first<{n:number}>())?.n,0);
  }finally{db.close();}
});
test("chat rejects cross-origin writes, non-JSON requests and unbounded or malformed input",async()=>{
  const {db,alice}=await fixture();try {
    assert.equal((await chatRequest(request(alice.token,{id:randomUUID(),text:"hi"},"","https://attacker.example"),db,config,now)).status,403);
    const nonJson=request(alice.token,{id:randomUUID(),text:"hi"});nonJson.headers.set("content-type","text/plain");
    assert.equal((await chatRequest(nonJson,db,config,now)).status,415);
    for(const body of [{id:randomUUID(),text:"  "},{id:randomUUID(),text:"x".repeat(2001)},{id:"invalid",text:"hello"},{id:randomUUID(),text:"bad\u0000message"},[],{id:randomUUID(),text:"hello",userId:"owner"}])assert.equal((await chatRequest(request(alice.token,body),db,config,now)).status,400);
    assert.equal((await send(db,alice.token,"x".repeat(20000))).status,413);
    assert.equal((await send(db,alice.token,"🌌".repeat(1000))).status,201,"UTF-8 messages up to the character limit are accepted");
    const literal="<img src=x onerror=alert(1)>";assert.equal((await (await send(db,alice.token,literal)).json() as {message:ChatMessage}).message.text,literal,"messages remain plain text");
  }finally{db.close();}
});
test("safe retries deduplicate the message while changed text or another sender conflicts",async()=>{
  const {db,alice,bob}=await fixture();try {
    const id=randomUUID();const first=await send(db,alice.token," hello ",id);const retried=await send(db,alice.token,"hello",id);
    assert.equal(first.status,201);assert.equal(retried.status,200);assert.deepEqual(await first.json(),await retried.json());
    assert.equal((await send(db,alice.token,"different",id)).status,409);
    assert.equal((await send(db,bob.token,"hello",id)).status,409);
    assert.equal((await db.prepare("SELECT count(*) AS n FROM chat_messages").first<{n:number}>())?.n,1);
  }finally{db.close();}
});
test("message rate limiting is atomic and replays do not consume the allowance",async()=>{
  const {db,alice,bob}=await fixture();try {
    const results=await Promise.all(Array.from({length:24},(_,i)=>send(db,alice.token,`Message ${i}`)));
    assert.equal(results.filter(result=>result.status===201).length,20);assert.equal(results.filter(result=>result.status===429).length,4);
    const last=(await (await page(db,alice.token)).json() as ChatPage).messages.at(-1)!;
    assert.equal((await send(db,alice.token,last.text,last.id)).status,200);
    assert.equal((await send(db,bob.token,"Bob has a separate allowance")).status,201);
    assert.equal((await send(db,alice.token,"A minute later",randomUUID(),now+60001)).status,201);
  }finally{db.close();}
});
test("history is ordered, bounded and supports both earlier pages and catching up",async()=>{
  const {db,alice,bob}=await fixture();try {
    for(let i=0;i<112;i++)await send(db,alice.token,`Message ${i}`,randomUUID(),now+i*4000);
    const latest=await (await page(db,bob.token)).json() as ChatPage;
    assert.equal(latest.messages.length,50);assert.equal(latest.hasMore,true);assert.equal(latest.messages[0].sequence,63);
    const earlier=await (await page(db,bob.token,"?before=63")).json() as ChatPage;
    assert.equal(earlier.messages.length,50);assert.equal(earlier.messages[0].sequence,13);assert.equal(earlier.messages.at(-1)?.sequence,62);
    const after=await (await page(db,bob.token,"?after=0")).json() as ChatPage;
    assert.equal(after.messages[0].sequence,1);assert.equal(after.messages.at(-1)?.sequence,50);assert.equal(after.hasMore,true);
    const empty=await (await page(db,bob.token,"?after=112")).json() as ChatPage;assert.deepEqual(empty.messages,[]);
    for(const query of ["?after=-1","?before=0","?after=1&before=2","?after=1&after=2","?limit=99999","?after=9007199254740992"])assert.equal((await page(db,bob.token,query)).status,400);
  }finally{db.close();}
});
test("expired, logged-out, revoked, viewer and rotated sessions cannot use chat",async()=>{
  const {db,alice,bob,owner}=await fixture();try {
    assert.equal((await page(db,alice.token,"",now+SESSION_MS)).status,401);
    await logout(db,alice.token);assert.equal((await send(db,alice.token,"after logout")).status,401);
    await db.prepare("UPDATE members SET role='viewer' WHERE user_id=?").bind(bob.user.userId).run();
    assert.equal((await page(db,bob.token)).status,401);
    await db.prepare("UPDATE members SET role='operator' WHERE user_id=?").bind(bob.user.userId).run();
    await rotatePortalPassword(db,config,owner.token,"shared",now+1);
    assert.equal((await send(db,bob.token,"after rotation")).status,401);
    assert.equal((await send(db,owner.token,"Owner still has access",randomUUID(),now+2)).status,201);
  }finally{db.close();}
});
test("logout or role revocation winning before the transaction fences the message and history read",async()=>{
  for(const mutation of ["DELETE FROM auth_sessions WHERE user_id=?","UPDATE members SET role='viewer' WHERE user_id=?"]){
    const {db,alice,bob}=await fixture();try {
      await send(db,bob.token,"Private to signed-in observers");
      const intercepted:SqlDatabase={prepare:sql=>db.prepare(sql),batch:async<T>(statements:SqlStatement[])=>{await db.prepare(mutation).bind(alice.user.userId).run();return db.batch<T>(statements);}};
      assert.equal((await send(intercepted,alice.token,"Must not appear")).status,401);
      assert.equal((await db.prepare("SELECT count(*) AS n FROM chat_messages").first<{n:number}>())?.n,1);
      const read=await page(intercepted,alice.token);assert.equal(read.status,401);assert.equal((await read.text()).includes("Private to"),false);
    }finally{db.close();}
  }
});
test("chat history survives server/database restart and preserves other observatory state",async()=>{
  const directory=mkdtempSync(join(tmpdir(),"seestar-chat-")),filename=join(directory,"db.sqlite");
  const {db,alice,bob}=await fixture(filename);
  try {
    await send(db,alice.token,"See you after a refresh");db.close();
    const reopened=new SqliteDatabase(filename);try {
      const data=await (await page(reopened,bob.token)).json() as ChatPage;assert.equal(data.messages[0].text,"See you after a refresh");
      assert.equal((await reopened.prepare("SELECT generation FROM observatory").first<{generation:number}>())?.generation,0);
    }finally{reopened.close();}
  }finally{rmSync(directory,{recursive:true,force:true});}
});
test("a revocation racing a history read cannot expose previously stored messages",async()=>{
  const {db,alice,bob}=await fixture();try {
    await send(db,bob.token,"Only currently signed-in people may read this");
    const intercepted:SqlDatabase={prepare:sql=>db.prepare(sql),batch:async<T>(statements:SqlStatement[])=>{await db.prepare("DELETE FROM auth_sessions WHERE user_id=?").bind(alice.user.userId).run();return db.batch<T>(statements);}};
    const response=await page(intercepted,alice.token);assert.equal(response.status,401);assert.equal((await response.text()).includes("Only currently"),false);
  }finally{db.close();}
});
test("two database handles cannot create duplicate messages during concurrent retries",async()=>{
  const directory=mkdtempSync(join(tmpdir(),"seestar-chat-race-")),filename=join(directory,"db.sqlite");
  const {db,alice}=await fixture(filename),other=new SqliteDatabase(filename);
  try {
    const id=randomUUID(),responses=await Promise.all([send(db,alice.token,"Once",id),send(other,alice.token,"Once",id)]);
    assert.deepEqual(responses.map(response=>response.status).sort(),[200,201]);assert.equal((await (await page(other,alice.token)).json() as ChatPage).messages.length,1);
  }finally{db.close();other.close();rmSync(directory,{recursive:true,force:true});}
});
test("the additive chat migration upgrades existing storage without changing sessions or leases",async()=>{
  const directory=mkdtempSync(join(tmpdir(),"seestar-chat-upgrade-")),migrations=join(directory,"migrations"),filename=join(directory,"db.sqlite");
  try {
    cpSync(resolve("drizzle"),migrations,{recursive:true});const journalPath=join(migrations,"meta/_journal.json"),journal=JSON.parse(readFileSync(journalPath,"utf8"));journal.entries=journal.entries.filter((entry:{tag:string})=>entry.tag!=="0003_observatory_chat");writeFileSync(journalPath,JSON.stringify(journal));
    const old=new SqliteDatabase(filename,{migrationsDirectory:migrations});const portal=await ensurePortalCredentials(old,config,now),pair=decryptPortalCredentials(config,portal),alice=await login(old,config,pair.sharedPassword,{name:"Alice",now});old.close();
    const upgraded=new SqliteDatabase(filename);try {assert.equal((await send(upgraded,alice.token,"Upgraded safely")).status,201);assert.equal((await upgraded.prepare("SELECT holder_id FROM observatory").first<{holder_id:null}>())?.holder_id,null);}finally{upgraded.close();}
  }finally{rmSync(directory,{recursive:true,force:true});}
});
test("message normalization preserves paragraphs and rejects invalid shapes",()=>{
  assert.deepEqual(parseChatMessage({id:"11111111-1111-4111-8111-111111111111",text:"  First\r\nSecond  "}),{id:"11111111-1111-4111-8111-111111111111",text:"First\nSecond"});
});
