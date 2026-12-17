import { CaptureEnhancer, enhancedCaptureRequest, EnhancementError } from "../../../../lib/observatory/enhancement";
import { ObservatoryError } from "../../../../lib/observatory/domain";
import { errorResponse } from "../../../../lib/observatory/http";
import { exportCapture, liveImage } from "../../../../lib/observatory/service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
const enhancer = new CaptureEnhancer();

export async function GET(request: Request) {
  try {
    return await enhancedCaptureRequest(request, {
      findCapture: exportCapture,
      loadImage: id => liveImage("capture", { runId: id }),
      enhancer,
    });
  } catch (error) {
    return errorResponse(error instanceof EnhancementError ? new ObservatoryError(error.code, error.message, error.status) : error);
  }
}
