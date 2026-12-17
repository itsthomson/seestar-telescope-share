import { getDatabase } from "../../../../db/sqlite.ts";
import { portalConfig } from "../../../../lib/auth/config.ts";
import { chatRequest } from "../../../../lib/chat/service.ts";

export const dynamic="force-dynamic";
export async function GET(request:Request) { return chatRequest(request,getDatabase(),portalConfig()); }
export async function POST(request:Request) { return chatRequest(request,getDatabase(),portalConfig()); }
