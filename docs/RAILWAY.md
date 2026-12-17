# Railway deployment

Use separate web and bridge services. Keep production secrets and volumes isolated from pull requests and previews. Deploy only reviewed commits from a protected branch.

| Service | Build | Persistent volume | Networking |
| --- | --- | --- | --- |
| `seestar-share` | Root `Dockerfile` | `/data`; `DB_PATH=/data/seestar.sqlite` | Public HTTPS application |
| Private telescope bridge | `services/bridge/Dockerfile`, repository root context | Its own `/data` | Railway private networking only |

Run one replica per service.

## Build and health settings

Configure each service explicitly in Railway. Set `RAILWAY_DOCKERFILE_PATH=Dockerfile` for the web service and `RAILWAY_DOCKERFILE_PATH=services/bridge/Dockerfile` for the bridge. The Docker context must include `services/bridge`, `services/gateway` and `services/starfront-wireguard`. The userspace WireGuard stage builds the pinned official Go dependency and runs its offline tests; it requires no privileged runtime.

The reference configuration lives at `docs/railway.example.json`. There must be no root `railway.json` that silently applies the web Dockerfile or web healthcheck to the bridge. Railway source configuration can override dashboard settings even when the visible settings look correct.

| Setting | Web | Bridge |
| --- | --- | --- |
| Builder | Dockerfile | Dockerfile |
| Healthcheck | `/api/health` | `/healthz` |
| Replicas | 1 | 1 |
| Public domain | Railway HTTPS domain | None |
| TCP proxy | None | None |
| Shutdown draining | Normal web shutdown | 180 seconds |

Do not override the image start commands with `npm start`. The bridge gateway binds dual stack `::` for Railway private IPv6/IPv4 networking; telescope and adapter listeners remain loopback only.

## Web runtime variables

| Key | Value | Secret |
| --- | --- | --- |
| `DB_PATH` | `/data/seestar.sqlite` | No |
| `APP_ORIGIN` | `https://example.org` | No |
| `OWNER_EMAIL` | Stable private owner identity, retained for existing deployment migration; not a login field | Yes |
| `PORTAL_AUTH_KEY` | Optional independent encryption key of at least 32 characters; otherwise derives from `GATEWAY_TOKEN` | Yes |
| `OBSERVATORY_MODE` | `live` for the telescope; `simulator` for explicit simulation | No |
| `LIVE_CONTROL_ENABLED` | `true` for live observing; both web and gateway enforce it | No |
| `GATEWAY_URL` | `http://<bridge-service>.railway.internal:<gateway-port>` | No |
| `GATEWAY_TOKEN` | The bridge's long shared authentication token | Yes |

Visitors enter their name and the shared portal password. It does not send a visitor's password to Seestar. On first use the web server generates shared and private-owner passwords, saves scrypt hashes and an encrypted recovery pair in SQLite, and retains them through restarts. Keep the encryption key and database together when restoring backups; changing or losing the key fails closed. Do not put either generated password in source or deployment output.

Open `/owner/access` in the already authenticated owner's browser to migrate from the former login, explicitly reveal/copy the generated pair, then use the private password at `/owner/login`. The first new owner sign-in closes the legacy recovery path. Share only the ordinary portal URL and shared password with observers; they supply a name when signing in. New shared-login requests contain exactly `name` and `password`; owner login remains password-only. An authenticated owner can set a chosen shared password in Access settings; this revokes existing shared sessions and is blocked during unresolved physical observing work. Existing `OWNER_AUTH_MODE` and `OWNER_SESSION_VERSION` values are used only to validate the pre-migration owner recovery session; fresh Seestar logins and email invitations are retired.

`APP_ORIGIN` can also use `https://${{RAILWAY_PUBLIC_DOMAIN}}`. Keep Railway's supplied `PORT`; the images bind their servers accordingly. Never put credentials or tokens in `NEXT_PUBLIC_*`, source, issue bodies, deployment messages or command arguments.

### Reset a forgotten shared password

Open an authenticated Railway SSH session on the **production web service** with the existing volume mounted. The web image includes `/app/scripts/set-shared-password.mjs`. It reads the new password from standard input and uses the service’s configured database and encryption key. In a Bash shell, use a hidden prompt:

```bash
IFS= read -rs -p 'New shared password: ' portal_password && {
  builtin printf '\n' >&2
  builtin printf '%s' "$portal_password" | node /app/scripts/set-shared-password.mjs
}
unset portal_password
```

A change revokes shared sessions and releases idle shared control. A repeat with the same password preserves sessions. If a live observation is unresolved, reconcile it in the portal before retrying the change.

## Recorded hardware acceptance

The web image packages `scripts/hardware-acceptance.mjs` as an administrator-only
startup tool. It is off unless `HARDWARE_ACCEPTANCE_OPERATION_ID` is set. Ordinary
development and CI must leave that setting absent. It adds no public endpoint and
uses the existing migrated private-owner credential in memory to sign in through
the normal API. It does not generate credentials, create an owner, take over a
lease, or bypass any telescope safety check.

After the selected transport has passed read-only device checks, an explicitly
recorded test on the configured telescope may use these **web-service** settings:

| Setting | Acceptance value |
| --- | --- |
| `HARDWARE_ACCEPTANCE_OPERATION_ID` | A new canonical version-4 UUID for this one attempt |
| `HARDWARE_ACCEPTANCE_TARGET_ID` | One allowed catalog ID, such as `m31` |
| `HARDWARE_ACCEPTANCE_WINDOW_SECONDS` | Exactly `900`, anchored to the first durable runtime claim |
| `OBSERVATORY_MODE` / `LIVE_CONTROL_ENABLED` | `live` / `true`; the bridge must independently allow live control |

The capture duration is fixed at five minutes. Relative activation must not be
combined with `HARDWARE_ACCEPTANCE_NOT_BEFORE` or
`HARDWARE_ACCEPTANCE_EXPIRES_AT`; the alternative absolute mode requires both
ISO timestamps and a window of at most fifteen minutes. At least six minutes
must remain before submitting the start. The bridge must use `device-plan`. Archive-only acceptance keeps previews disabled.
A separately recorded preview acceptance explicitly enables bridge
`LIVE_PREVIEW_ENABLED=true` and web `HARDWARE_ACCEPTANCE_REQUIRE_PREVIEWS=true`;
it requires two changing verified stack JPEGs, the exact terminal archive and
confirmed handback. Actual fresh safe roof readings plus the complete night and
target window remain mandatory.

Set `HARDWARE_ACCEPTANCE_PREFLIGHT_ONLY=true` with a new operation UUID to record
only a read-only readiness snapshot. It signs in through the existing owner
session flow and reports fixed non-secret fields: idle/occupied state, roof state
and freshness, connection phase, target planning availability and whether the
nightly worker is configured. It never acquires, reconnects, starts a capture or
requests an image. Preflight and capture modes are bound into the durable
operation fingerprint; changing mode requires a new UUID. Clear the operation
UUID after inspecting the result.

A confirmed released connection with an otherwise empty observatory and fresh
safe roof can be acquired once through the ordinary API. The helper then waits
up to 90 seconds for verified native readiness, within the original activation
deadline, before starting. A queued person cancels admission. Timeout or changed
control can release only the helper's own unused generation, and no run may have
been admitted under that generation. An acquisition or observing timeout is
never replayed.

The private operation journal is committed with full SQLite synchronization
before any control request. Reusing the UUID never resets its window or repeats
a start, even after a timeout or restart. An existing controller, run or queue
aborts the test. An empty but temporarily unready observatory permits only
bounded read-only state polling. Unknown work retains its lease and requires
normal reconciliation; the tool never sends an automatic stop. A definite
rejection can release only a generation with no admitted run. A terminal owned
capture uses its exact UUID as the release precondition.

The fixed `hardware_acceptance` log reports outcome, verified JPEG byte count,
hash and handback status, never passwords, cookies, response payloads or image
bytes. `jpeg_verified` certifies the exact owned native-archive export, not a
browser display or official-app reconnect. Clear the operation UUID after its
recorded result. Keep `RAILWAY_DEPLOYMENT_OVERLAP_SECONDS=0` and one web replica;
[Railway also prevents simultaneous mounted deployments for a volume](https://docs.railway.com/volumes/reference#caveats).
These deployment ownership guarantees are required for abandoned guarded-command
startup recovery. A stopped bridge alone never resolves an unknown physical run.

## Bridge runtime variables

The optional bridge setting `TELESCOPE_CLOUD_SPLIT_MEDIA=true` uses separate
native control and media sessions under the same existing cloud allocation.
It is default-off and requires the eager bridge lifetime (`--idle 0`).
The supervisor derives `NATIVE_MEDIA_ISOLATED=true` for the gateway only in
this cloud mode; never set that hint independently. The gateway continues real
control heartbeats during image transfers and requires an actual success within
five seconds before publication. Its image deadline is at most 60 seconds and
never beyond the owned run. Child teardown is joined before the one original
cloud stop. Enable live previews only for a separately recorded qualification
requiring two changing verified JPEGs, the terminal archive and confirmed
handback. A healthy deploy or passing synthetic transport suite is insufficient.

See [BRIDGE.md](BRIDGE.md) for the complete contract. Do not select WireGuard without provider provisioning. The optional `starfront-wireguard` mode needs `STARFRONT_WIREGUARD_CONFIG_B64` (secret provider profile), `STARFRONT_TELESCOPE_IP` and the private `TELESCOPE_EXPECTED_SERIAL_SHA256`; it requires no Seestar cloud credentials and never falls back to cloud. Missing or invalid network configuration keeps `/healthz` healthy, supervisor state `unconfigured`, and observing disabled with `starfront_network_required`. The Go forwarder uses no TUN device or `CAP_NET_ADMIN`; its fixed loopback listeners do not imply a successful VPN handshake or native identity. The gateway must separately confirm the expected scope and safety before any future hardware qualification.

`TELESCOPE_TRANSPORT=cloud` remains the default compatibility mode and requires runtime-secret `SEESTAR_EMAIL` and `SEESTAR_PASSWORD`. Both modes require `GATEWAY_TOKEN`, with `TELESCOPE_CONTROL_MODE=device-plan` for device-owned finite observing. The `rpc-mosaic` compatibility code remains separate; its deadline depends on the gateway process.

No roof assignment or building setting is required. The bridge automatically combines the current `/issafe` readings from all documented Starfront monitors (1–10 and 15–20). Every monitor must report fresh true before observing; false, unavailable or stale readings block readiness. Legacy `STARFRONT_ROOF_ID` and saved building settings no longer affect readiness. Discord announcements remain linked context.

## Deployment verification

1. Deploy the exact source commit and wait for each Railway deployment to report success. Inspect bridge build logs for the Go/Python image, not a Next.js build.
2. Check public `/api/health`, private `/healthz` and authenticated gateway `/status`. Health is process/storage liveness, not proof of a working telescope connection.
3. Sign in with the shared portal password and private owner password separately. Confirm anonymous visitors cannot read/control the portal, shared observers cannot access owner credentials/settings, and no Seestar account email appears in public state.
4. With network configuration absent, confirm healthy process state, fixed `starfront_network_required`, no transport/adapter children and no cloud allocation. After provisioning, separately verify the expected telescope serial, model, firmware, site and clock; verify fresh observatory-wide roof telemetry without any assignment step.
5. Keep live control disabled on an unconfigured or unverified transport. Any new bounded allowed-target trial still requires fresh owned events, the exact terminal saved JPEG, physical stop and transport release. Confirm official-app reconnect separately. A stopped run without an image does not pass image acceptance.
6. Verify two shared-password browsers receive distinct controller identities and cannot use one another's control lease. Verify session expiry, logout and password-rotation revocation. Check persistence through service restart and backup restoration separately.

Back up both volumes privately and test restoration.

Volumes are unavailable during build and pre-deploy. Database migrations apply at runtime with checksums. Do not run pre-deploy SQLite writes against an unavailable volume. A green build or assigned URL is not hardware acceptance. Keep results in a private operations log.

## Nightly idle-time observing

The web image includes `scripts/nightly-observing.mjs`. Its worker is disabled unless the web service has `NIGHTLY_OBSERVING_ENABLED=true` and a new canonical version-4 `NIGHTLY_OBSERVING_ACTIVATION_ID`. Keep the normal `OBSERVATORY_MODE` and both services’ live-control settings; the worker cannot enable gateway control or change roofs. Never set these activation variables in tests, CI or previews.

Activation is recorded durably in the private `_seestar_nightly` runtime journal on the existing web volume. Reusing an activation UUID preserves an owner pause and pending command outcomes. The dedicated shared-operator session is renewed through the ordinary login API; credentials are recovered only inside the existing private runtime, never added to source or logs. The journal includes its private session cookie and must stay within the same protected database/backup boundary as portal authentication.

The worker checks every 15 seconds, starts only after ten minutes without human control activity, and selects an eligible target at least 35° high. In automatic mode it chooses 25 minutes when the target’s window covers another two minutes and the lease covers another minute. Otherwise it tries 15 minutes with the same margins. Server and gateway guards independently revalidate the exact capture. Each Starfront observing night spans local midnight and has a 32-attempt limit. Unknown outcomes block new work. No movement is replayed, no owner takeover is used, and no reconnect retry is sent.

People join the ordinary queue to request priority. A guarded release confirms the owned run’s stop and transport handback before a human can acquire. Owner Settings includes pause/resume and worker status; pausing during known work requests guarded handback. A worker crash leaves the native finite plan and existing lease/safety fences in force. Check allowlisted `nightly_observing` log events and the owner status panel when a worker needs attention. A healthy deployment or simulated night does not constitute full-night hardware acceptance.
