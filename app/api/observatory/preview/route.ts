import { getChatGPTUser } from "../../../chatgpt-auth";
import { CATALOG, ObservatoryError } from "../../../../lib/observatory/domain";
import { errorResponse, noStore } from "../../../../lib/observatory/http";
import { simulatedPreview } from "../../../../lib/observatory/preview";
import { liveImage, runtime } from "../../../../lib/observatory/service";
export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  try {
    if (!await getChatGPTUser()) throw new ObservatoryError("unauthenticated", "Sign in to view this observatory.", 401);
    const params = new URL(request.url).searchParams;
    for(const key of params.keys())if(!["runId","target","frame","revision","source"].includes(key)||params.getAll(key).length!==1)throw new ObservatoryError("invalid_image_request","Choose a valid image request.");
    const revision=params.get("revision")??undefined;
    if(revision!==undefined&&(!/^[a-f0-9]{64}$/.test(revision)||!params.has("runId")))throw new ObservatoryError("invalid_image_request","Choose a valid image revision.");
    if(params.has("source")&&!["verified_preview","native_archive"].includes(params.get("source")!))throw new ObservatoryError("invalid_image_request","Choose a valid image source.");
    if((params.get("frame")||"").length>64)throw new ObservatoryError("invalid_image_request","Choose a valid image revision.");
    if (runtime().OBSERVATORY_MODE === "live" || params.has("runId")) {
      const runId = params.get("runId") ?? undefined;
      const targetId = params.get("target") ?? undefined;
      if (runId && !/^[0-9a-f-]{36}$/i.test(runId)) throw new ObservatoryError("not_found", "Capture not found.", 404);
      if (!runId && !CATALOG.some(target => target.id === targetId)) throw new ObservatoryError("not_found", "Target not found.", 404);
      const image = await liveImage("preview",{ runId,targetId,revision });
      const proof=image.preview;
      return new Response(image.bytes, { headers: { ...noStore,"content-type":image.contentType,"x-content-type-options":"nosniff","content-security-policy":"default-src 'none'; sandbox",...(proof?{
        "x-seestar-run-id":proof.runId,"x-seestar-preview-sha256":proof.revision,"x-seestar-preview-observed-at":proof.observedAt,
        "x-seestar-preview-frame-start":String(proof.frameStart),"x-seestar-preview-frame-end":String(proof.frameEnd),"x-seestar-preview-fresh":String(proof.fresh),
      }:{}) } });
    }
    const target = CATALOG.find(t => t.id === params.get("target"));
    if (!target) throw new ObservatoryError("not_found", "Target not found.", 404);
    return new Response(simulatedPreview(target.id,target.name), { headers: { ...noStore, "content-type": "image/svg+xml", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" } });
  } catch (error) { return errorResponse(error); }
}
