export type SavedImage = { status: "ready"; blob: Blob } | { status: "empty" | "unavailable" };

/** Fetch once so an empty gallery remains distinct from a failed image request. */
export async function readSavedImage(url: string, signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<SavedImage> {
  try {
    const response = await fetcher(url, { credentials: "same-origin", cache: "no-store", signal });
    if (response.status === 404) {
      const error: unknown = await response.json();
      return { status: error && typeof error === "object" && "code" in error && error.code === "image_empty" ? "empty" : "unavailable" };
    }
    if (!response.ok || response.headers.get("content-type")?.split(";")[0].trim() !== "image/jpeg") return { status: "unavailable" };
    return { status: "ready", blob: await response.blob() };
  } catch {
    return { status: "unavailable" };
  }
}

/** A failed display derivative can only fall back to the same saved original. */
export async function readSavedImageWithFallback(url: string, originalUrl: string | undefined, signal: AbortSignal, fetcher: typeof fetch = fetch): Promise<SavedImage & { enhanced: boolean }> {
  const result = await readSavedImage(url, signal, fetcher);
  if (result.status === "ready") return { ...result, enhanced: Boolean(originalUrl && originalUrl !== url) };
  if (!originalUrl || originalUrl === url || signal.aborted) return { ...result, enhanced: false };
  return { ...await readSavedImage(originalUrl, signal, fetcher), enhanced: false };
}
