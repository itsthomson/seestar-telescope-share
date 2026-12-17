import test from "node:test";
import assert from "node:assert/strict";
import { parseChatPage,parseSentMessage } from "../components/observatory/chat-contract.ts";
const message={id:"11111111-1111-4111-8111-111111111111",sequence:1,author:"Alice",text:"Hello, observatory",createdAt:"2026-11-29T03:00:00.000Z",mine:false};
const page={messages:[message],hasMore:false,serverTime:message.createdAt};
test("chat browser boundary preserves sender, text, identity indicator and cursor",()=>{
  assert.deepEqual(parseChatPage(page),page);assert.deepEqual(parseSentMessage({message}),message);
});
test("chat browser boundary rejects malformed messages and unbounded history pages",()=>{
  for(const patch of [{sequence:-1},{sequence:Infinity},{id:"not-a-uuid"},{text:"x".repeat(2001)},{author:""},{createdAt:"not-a-date"},{mine:"yes"}])assert.throws(()=>parseSentMessage({message:{...message,...patch}}),/wasn’t confirmed/);
  assert.throws(()=>parseChatPage({...page,messages:Array.from({length:51},()=>message)}),/could not be verified/);
  assert.throws(()=>parseChatPage({...page,hasMore:"yes"}),/could not be verified/);
});
