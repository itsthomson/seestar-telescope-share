import { getDatabase } from "../../../../db/sqlite.ts";
import { portalConfig } from "../../../../lib/auth/config.ts";
import { exploreRequest } from "../../../../lib/observatory/explore.ts";

export const dynamic="force-dynamic";
export async function GET(request:Request) { return exploreRequest(request,getDatabase(),portalConfig()); }
export async function POST(request:Request) { return exploreRequest(request,getDatabase(),portalConfig()); }
