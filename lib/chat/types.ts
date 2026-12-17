export type ChatMessage = { id:string; sequence:number; author:string; text:string; createdAt:string; mine:boolean };
export type ChatPage = { messages:ChatMessage[]; hasMore:boolean; serverTime:string };
