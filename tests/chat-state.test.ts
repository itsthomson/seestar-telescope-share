import test from "node:test";
import assert from "node:assert/strict";
import { chatCursorAfter,mergeChatMessages } from "../components/observatory/chat-state.ts";
import type { ChatMessage } from "../lib/chat/types.ts";
const message=(sequence:number):ChatMessage=>({id:String(sequence),sequence,author:"Observer",text:`Message ${sequence}`,createdAt:"2026-11-29T04:00:00Z",mine:false});
test("a send acknowledged ahead of polling cannot skip intervening messages",()=>{
  let cursor=50,messages=[message(50)];
  messages=mergeChatMessages(messages,[message(201)]);cursor=chatCursorAfter(cursor,[message(201)],"sent");
  assert.equal(cursor,50);
  for(const start of [51,101,151]){
    const page=Array.from({length:50},(_,i)=>message(start+i));
    messages=mergeChatMessages(messages,page);cursor=chatCursorAfter(cursor,page,"poll");
  }
  assert.equal(cursor,200);assert.equal(messages.length,152);
  assert.deepEqual(messages.map(message=>message.sequence),Array.from({length:152},(_,i)=>i+50));
  cursor=chatCursorAfter(cursor,[message(201)],"poll");assert.equal(cursor,201);
  messages=mergeChatMessages(messages,[message(201)]);assert.equal(messages.length,152,"a later echo deduplicates the send receipt");
});
test("loading earlier messages preserves the current catch-up position and message ordering",()=>{
  const previous=[message(100),message(101)],older=[message(1),message(2)];
  assert.equal(chatCursorAfter(101,older,"history"),101);
  assert.deepEqual(mergeChatMessages(previous,older).map(message=>message.sequence),[1,2,100,101]);
  assert.equal(chatCursorAfter(0,previous,"initial"),101);
  assert.equal(chatCursorAfter(101,[],"poll"),101);
});
