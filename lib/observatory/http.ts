import { ObservatoryError } from "./domain.ts";

export async function boundedJson(request: Request, limit = 4096): Promise<unknown> {
  const declared = request.headers.get("content-length");
  if (declared && Number(declared) > limit) throw new ObservatoryError("request_too_large", "This request is too large.", 413);
  const reader = request.body?.getReader();
  if (!reader) throw new ObservatoryError("invalid_json", "Send a valid JSON action.");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new ObservatoryError("request_too_large", "This request is too large.", 413);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new ObservatoryError("invalid_json", "Send a valid JSON action."); }
}
export function errorResponse(error: unknown) {
  const safe = error instanceof ObservatoryError ? error : new ObservatoryError("internal_error", "The observatory is temporarily unavailable.", 500);
  return Response.json({ error: safe.message, code: safe.code }, { status: safe.status, headers: { "cache-control": "no-store" } });
}
export const noStore = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
