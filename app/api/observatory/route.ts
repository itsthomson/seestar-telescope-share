import { getState } from "../../../lib/observatory/service";
import { errorResponse, noStore } from "../../../lib/observatory/http";
export const dynamic = "force-dynamic";
export async function GET(request:Request) { try { const params=new URL(request.url).searchParams;return Response.json(await getState(undefined,params.get("targetId")??undefined), { headers: noStore }); } catch (error) { return errorResponse(error); } }
