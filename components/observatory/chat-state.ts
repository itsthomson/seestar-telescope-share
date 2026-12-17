import type { ChatMessage } from "../../lib/chat/types.ts";
export type ChatBatchSource="initial"|"poll"|"history"|"sent";

export function mergeChatMessages(previous:ChatMessage[],incoming:ChatMessage[]) {
  return [...new Map([...previous,...incoming].map(message=>[message.id,message])).values()].sort((a,b)=>a.sequence-b.sequence);
}
/** A send receipt may jump over unseen messages. Only history-feed replies
 * advance the catch-up cursor, so a concurrent send cannot skip other people.
 */
export function chatCursorAfter(cursor:number,incoming:ChatMessage[],source:ChatBatchSource) {
  return source==="initial"||source==="poll"?Math.max(cursor,...incoming.map(message=>message.sequence)):cursor;
}
