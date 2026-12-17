import { getDatabase } from "../../../../db/sqlite.ts";
import { portalConfig } from "../../../../lib/auth/config.ts";
import { autoplanRequest } from "../../../../lib/observatory/autoplan-api.ts";
export const dynamic="force-dynamic";
export const runtime="nodejs";
function handle(request:Request) {return autoplanRequest(request,getDatabase(),portalConfig());}
export const GET=handle;
export const POST=handle;
