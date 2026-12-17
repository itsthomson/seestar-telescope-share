import { z } from "zod";
import type { ChatMessage, ChatPage } from "../../lib/chat/types.ts";

const message=z.object({
  id:z.string().uuid(),sequence:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  author:z.string().min(1).max(80),text:z.string().min(1).max(2000),createdAt:z.string().datetime(),mine:z.boolean(),
});
const page=z.object({messages:z.array(message).max(50),hasMore:z.boolean(),serverTime:z.string().datetime()});
export function parseChatPage(value:unknown):ChatPage {
  const result=page.safeParse(value);
  if(!result.success)throw new Error("Chat messages could not be verified. Trying again shortly.");
  return result.data;
}
export function parseSentMessage(value:unknown):ChatMessage {
  const result=z.object({message}).safeParse(value);
  if(!result.success)throw new Error("Your message wasn’t confirmed. Try sending it again.");
  return result.data.message;
}
