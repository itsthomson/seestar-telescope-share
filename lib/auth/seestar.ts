export type ProviderFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const LOGIN_URL = "https://api.seestar.com/v1/user/login";
const MAX_RESPONSE_BYTES = 64 * 1024;

export class SeestarAuthUnavailable extends Error {
  constructor() { super("Seestar sign-in is temporarily unavailable."); this.name = "SeestarAuthUnavailable"; }
}

async function readReply(response: Response): Promise<unknown> {
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) throw new SeestarAuthUnavailable();
  const reader = response.body?.getReader();
  if (!reader) throw new SeestarAuthUnavailable();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new SeestarAuthUnavailable();
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks, size).toString("utf8")) as unknown;
  } finally {
    try { await reader.cancel(); } catch { /* Do not propagate upstream data. */ }
    reader.releaseLock();
  }
}

/** A single account sign-in, with no device session allocation or credential persistence. */
export async function verifySeestarOwner(email: string, password: string, fetchImpl: ProviderFetch = fetch): Promise<boolean> {
  if (password.length < 8 || password.length > 32) return false;
  let response: Response | undefined;
  try {
    response = await fetchImpl(LOGIN_URL, {
      method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000),
      headers: {
        "content-type": "application/json; charset=UTF-8", "x-service-platform": "seestar", "X-Lang": "en", country_code: "US",
        "x-params": JSON.stringify({ channel: "google", platform: "android", model: "Seestar Share", country_code: "US", os_version: "34", app_version: "3.3.2" }),
      },
      body: JSON.stringify({ authKey: email, authType: "email", password, category: 1, language: 0 }),
    });
    if ([400, 401, 403].includes(response.status)) return false;
    if (!response.ok) throw new SeestarAuthUnavailable();
    const reply = await readReply(response);
    if (!reply || typeof reply !== "object" || !("data" in reply) || !reply.data || typeof reply.data !== "object" || !("accessToken" in reply.data)) throw new SeestarAuthUnavailable();
    const token = reply.data.accessToken;
    if (typeof token !== "string" || !token || token.length > 16_384 || /[\r\n]/.test(token)) throw new SeestarAuthUnavailable();
    return true;
  } catch { throw new SeestarAuthUnavailable(); }
  finally { try { await response?.body?.cancel(); } catch { /* A successful body has already been consumed. */ } }
}
