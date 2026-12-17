import { assertSameOrigin, parseAction } from "../../../../lib/observatory/domain";
import { act } from "../../../../lib/observatory/service";
import { boundedJson, errorResponse, noStore } from "../../../../lib/observatory/http";
export const dynamic = "force-dynamic";
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
    const body = await boundedJson(request);
    const state = await act(parseAction(body)); return Response.json({ ok: true, state }, { headers: noStore });
  } catch (error) { return errorResponse(error); }
}
