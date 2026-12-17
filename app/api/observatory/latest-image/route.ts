import { getChatGPTUser } from "../../../chatgpt-auth";
import { ObservatoryError } from "../../../../lib/observatory/domain";
import { GatewayError, readGatewayLatestImage } from "../../../../lib/observatory/gateway";
import { errorResponse, noStore } from "../../../../lib/observatory/http";
import { runtime } from "../../../../lib/observatory/service";

export const dynamic = "force-dynamic";

/** The latest verified shared-session JPEG saved by the gateway. */
export async function GET() {
  try {
    if (!await getChatGPTUser()) throw new ObservatoryError("unauthenticated","Sign in to view this observatory.",401);
    const config = runtime();
    if (config.OBSERVATORY_MODE !== "live") throw new ObservatoryError("image_unavailable","Saved telescope images are available in live mode.",404);
    let image;
    try { image = await readGatewayLatestImage(config); }
    catch (error) {
      if (error instanceof GatewayError && error.code === "image_empty") {
        throw new ObservatoryError("image_empty","No shared observation has saved an image yet.",404);
      }
      throw new ObservatoryError("image_unavailable","A saved telescope image is not currently available.",503);
    }
    return new Response(image.bytes,{headers:{
      ...noStore,"content-type":image.contentType,"x-content-type-options":"nosniff",
      "content-security-policy":"default-src 'none'; sandbox",
      ...(image.imageName ? {"x-seestar-image-name":image.imageName} : {}),
      ...(image.lastModified ? {"last-modified":image.lastModified} : {}),
    }});
  } catch (error) { return errorResponse(error); }
}
