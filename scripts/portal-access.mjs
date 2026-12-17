// Explicit host-administrator recovery, never called by the application or CI.
import { getDatabase } from "../db/sqlite.ts";
import { portalConfig } from "../lib/auth/config.ts";
import { ensurePortalCredentials } from "../lib/auth/core.ts";
import { decryptPortalCredentials } from "../lib/auth/credentials.ts";

if (process.argv.length !== 3 || process.argv[2] !== "--show") {
  console.error("Host administrator only. Use npm run auth:portal -- --show to provision or recover portal passwords from the configured private database and key.");
  process.exitCode = 1;
} else {
  const config = portalConfig();
  if (!config) {
    console.error("Configure the private owner identity and PORTAL_AUTH_KEY or GATEWAY_TOKEN first.");
    process.exitCode = 1;
  } else {
    try {
      const pair = decryptPortalCredentials(config, await ensurePortalCredentials(getDatabase(), config));
      console.log(JSON.stringify({ shareUrl: process.env.APP_ORIGIN || "http://localhost:3000", ...pair }, null, 2));
    } catch {
      console.error("Portal credentials could not be recovered. Check the configured database and encryption key.");
      process.exitCode = 1;
    }
  }
}
