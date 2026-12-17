import { getDatabase } from "../../../../db/sqlite.ts";
import { portalConfig } from "../../../../lib/auth/config.ts";
import { nightlyRequest } from "../../../../lib/observatory/nightly-api.ts";
export const dynamic="force-dynamic";
export const runtime="nodejs";
function handle(request:Request) {
  return nightlyRequest(request,getDatabase(),portalConfig(),process.env.NIGHTLY_OBSERVING_ENABLED==="true" && Boolean(process.env.NIGHTLY_OBSERVING_ACTIVATION_ID));
}
export const GET=handle;
export const POST=handle;
