import { ObservatoryError } from "../../../../lib/observatory/domain";
import { CATALOG } from "../../../../lib/observatory/domain";
import { exportCapture, liveImage } from "../../../../lib/observatory/service";
import { errorResponse, noStore } from "../../../../lib/observatory/http";
import { simulatedPreview } from "../../../../lib/observatory/preview";
export const dynamic = "force-dynamic";
export async function GET(request: Request) {
  try {
    const id = new URL(request.url).searchParams.get("id");
    if (!id || !/^[0-9a-f-]{36}$/i.test(id)) throw new ObservatoryError("not_found", "Capture not found.", 404);
    const row = await exportCapture(id); if (!row) throw new ObservatoryError("not_found", "Capture not found.", 404);
    if (row.mode === "live") {
      const image = await liveImage("capture",{ runId:id });
      return new Response(image.bytes,{ headers: { ...noStore,"content-type":image.contentType,"content-disposition":`attachment; filename="${image.targetId}-seestar-${id.slice(0,8)}.${image.extension}"`,"x-content-type-options":"nosniff","content-security-policy":"default-src 'none'; sandbox" } });
    }
    const target = CATALOG.find(t => t.id === row.target_id)!;
    return new Response(simulatedPreview(target.id,target.name), { headers: { ...noStore, "content-type": "image/svg+xml", "content-disposition": `attachment; filename="${target.id}-simulated-${row.id.slice(0,8)}.svg"`, "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" } });
  } catch (error) { return errorResponse(error); }
}
