# Telescope gateway

The Python gateway implements authenticated narrow telemetry reads, finite observing commands, roof safety, native plan-event monitoring, owned saved-JPEG retrieval and transport handback. It runs in the dedicated private Railway bridge described in [BRIDGE.md](BRIDGE.md). Simulator mode is separate and never passes generated images or progress off as telescope data.

Both gateway images include the same checked-in `data/openngc-index.json` and its checksum-verified `data/catalog/` shards
fixed-coordinate catalog as the web app. Missing or invalid catalog data fails
startup closed. Build the standalone image from the repository root with
`docker build -f services/gateway/Dockerfile .`; its Compose file selects that
root automatically. Expanded catalog entries retain the existing independent
coordinate, night, Sun-separation and horizon checks. Planet entries are for
catalog browsing only and cannot enter the finite deep-sky capture path.

## Control paths

`TELESCOPE_CONTROL_MODE=device-plan` uses the telescope's native `ViewPlan` through the selected private transport. Each capture carries one named telephoto target and a device-owned finite end. The gateway verifies the telescope's site and `America/Chicago` clock, converts catalog coordinates and rounds the native minute-granular end early with a 30 second margin. Active monitoring now consumes current-epoch ViewPlan, Target, View and Stack events without active function-tree or device-state reads; static identity is validated once per connection epoch. The broad `iscope_get_app_state` request is not used. Missing events or reconnection produce an unknown outcome, not an inferred completion. The device timer continues if the web service or gateway disappears. Physical stop latency still requires device observation.

`TELESCOPE_CONTROL_MODE=rpc-mosaic` uses the pinned adapter's single-panel scheduler plus the gateway's persistent deadline monitor. It remains available for compatibility, but its deadline does not survive the entire bridge being killed. New Railway operation uses the native device-plan path.

No client can submit arbitrary device RPCs, arbitrary coordinates, URLs, filesystem paths or roof commands. New observing requests require a current lease generation, allowed catalog target, night/altitude/Sun checks, fresh safe roof telemetry and no unresolved active run. A timeout after submission is unknown; it is never automatically replayed as a new motion command.

## Network and authentication

The web backend calls the gateway over Railway private networking with `Authorization: Bearer <GATEWAY_TOKEN>`. The token must have at least 32 characters. The browser never receives it. Existing Seestar credentials remain private runtime secrets for the explicit cloud transport; the WireGuard path instead needs Starfront's network configuration and the telescope's private IP. Neither is exposed in public state or entered through the portal.

`TELESCOPE_TRANSPORT=starfront-wireguard` selects a userspace private-network forwarder in the existing Railway bridge, restricted to the telescope's single private IP. Missing or invalid provider configuration returns fixed reason `starfront_network_required`, `connected:false`, `ready:false` and `liveControlEnabled:false`. The web connection state is `unconfigured` and shows “Connect Starfront’s private network” with “Starfront network configuration is required.” Process health remains healthy so Railway can run the service while configuration is absent. This mode starts no cloud transport and never falls back to Telescope Network. Supply the provider-issued WireGuard configuration and telescope IP through Railway runtime secrets as described in [BRIDGE.md](BRIDGE.md); no new host, kernel VPN privileges or secret-entry UI is required. The path has no hardware or JPEG acceptance yet.

Only the gateway's private HTTP listener binds dual stack outside loopback. The unrestricted JSON-RPC, telescope HTTP, SMB, native Alpaca and adapter interfaces remain on `127.0.0.1`. No public bridge domain or TCP proxy is needed. Responses use `Cache-Control: no-store`; logs and errors omit upstream secrets and request payloads.

| Endpoint | Behavior |
| --- | --- |
| `GET /healthz` | Unauthenticated, minimal process liveness for Railway |
| `GET /health` | Authenticated process health and configuration flags; not device readiness |
| `GET /status` | Bounded normalized telescope, roof, bridge and run state |
| `POST /commands` | Validated `start`, `stop` or `release`; durable idempotency and generation fencing |
| `POST /session` | Connect or disconnect the private bridge; stop confirmation precedes disconnect |
| `GET /safety/roof` | Read the automatic observatory-wide roof safety result |
| `POST /safety/roof` | Retired assignment endpoint; returns HTTP 410 |
| `GET /preview?runId=<uuid>` | Owned saved JPEG after terminal confirmation; a fresh owned-stack JPEG only when experimental previews are enabled |
| `GET /capture?runId=<uuid>` | Confirmed terminal run's exact owned saved JPEG, when available |
| `GET /latest-image` | Latest locally verified JPEG from a completed or stopped shared observing run; 404 before the first capture |

All routes except `/healthz` require gateway authentication. The web API additionally enforces owner/operator/viewer permissions. No roof-assignment mutation is required or accepted.

The gateway combines all documented Starfront ASCOM safety monitors (1–10 and 15–20) into one observatory-wide result, reading their current `/issafe` endpoints concurrently. Only fresh strict boolean `Value:true` from every monitor permits observing. Any valid false reading makes the aggregate unsafe; otherwise an unavailable, malformed or stale response makes it unknown. Mixed readings never enable observing or claim every roof is physically closed. Requests bypass caches, and supplied HTTP `Date` or `Age` headers must not indicate a response older than 60 seconds. A failed poll never reuses an earlier safe result.

`checkedAt` records completion of the gateway's poll, not when a roof sensor changed. This driver does not provide the optional DeviceState `TimeStamp`, so the application does not invent a sensor measurement time. The browser displays the age of its latest check and treats aging status conservatively.

The result has `scope:"observatory"`, no selected `monitorId`, and the monitored IDs and individual results for diagnostics. Old saved building selections and `STARFRONT_ROOF_ID` do not narrow or disable these checks. The pane presents a single status with no building setup. The application never opens or closes roofs. [Official Discord roof announcements](https://discord.com/channels/1249909998952382515/1258622700214030410) remain linked context.

## Command semantics

A start request includes canonical UUID `requestId` and `runId`, integer `leaseGeneration`, an ISO `expiresAt`, a catalog `target`, and `durationSeconds`. Stop/release omit target and duration. Deadlines are bounded to the next hour; observing is additionally clamped to the lease and native plan deadline.

A repeated UUID with identical payload returns its stored result. Reusing it for a different payload conflicts. Lower generations are rejected. The gateway records an unknown intent before transmitting a physical request, so a restart cannot silently replay motion.

Acceptance means the telescope acknowledged a request; completion comes from observed device state. Stop confirmation checks actual view/plan termination rather than trusting the adapter scheduler's local stopped flag. Release keeps control paused until the bridge reports stopped. The supervisor then releases the cloud session; the vendor may retain a short occupied-session window before the official app can reconnect.

## Images

Live previews require explicit configuration. The adapter's continuous imager stays disabled. The native path does not poll the adapter's `snapshot.jpg` route. The bounded preview client requires a native integer `code:0` and `result:0` acknowledgement of `preview.image_transfer_mode:"Jpg"`, rejects raw headers before reading their payload, and checks exact plan and connection-epoch ownership around each transfer.

The [official app profile](https://github.com/zmerlynn/seestar-spec/blob/v1/spec/transport/p2p-tunnel/seestar-profile.md#port-mapping-profile) separates control and media into two IOTC sessions sharing the allocated device identity and credentials. The generic tunnel also supports multiple forwarded ports as separate channels on one authenticated DTLS/RDT session. The pinned proxy's [bulk/control fairness test](https://github.com/zmerlynn/seestar-wormhole/blob/5f781a4788a975788bf0405f3e32ca3157f1efb3/internal/proxy/fair_pause_test.go) exercises 4 MiB of bulk responses with twelve responsive control exchanges, and its [pressure test](https://github.com/zmerlynn/seestar-wormhole/blob/5f781a4788a975788bf0405f3e32ca3157f1efb3/internal/proxy/progress_under_pressure_test.go) verifies the complete 4 MiB byte count and hash at 64 KiB/s alongside control traffic, both within one cloud allocation. These are virtual protocol tests, not live-preview acceptance. Channels on one RDT session still share ordered-delivery stalls; separate IOTC sessions provide independent transport queues. The adapter's continuous imager stays disabled.

The one-shot image worker is admitted only after an actual successful native
heartbeat in the same connection epoch, no older than five seconds. During its
single 30-second window, capped by the native plan deadline, routine synchronous
gateway heartbeats reuse that proof without refreshing its `nativeCheckedAt`
timestamp. The adapter's existing asynchronous heartbeat remains unchanged.
An independent expiry timer, connection failure, ownership change, terminal
evidence, unsafe roof, stop or release cancels the local image socket. Ending a
window forces an actual heartbeat before another image can be admitted. Control
commands never use cached acknowledgements. Before/after image proof also
requires identical plan, target and view ownership interval boundaries. Fixed
wire diagnostics retain only bounded phases, byte counts, validated header
numbers and failure categories, never native error text or image payloads.
These software guards do not establish physical preview delivery.

The plain JPEG branch (`imageType=4`, `dataType=2`) validates its actual dimensions
from bounded JPEG marker/SOF segments instead of requiring nonzero transport
header dimensions. A [primary S30 Pro client](https://github.com/astronomyk/seestarpy/blob/315c4bb9f6b728de0e1187012b59c30f56f00b93/docs/info/image_stream_protocol.rst#L164)
reports zero width and height in JPEG headers, with dimensions inside the JPEG.
The gateway caps actual geometry at 8,192 pixels per axis and 16,777,216 total
pixels, a local resource limit covering this verified 2,160 × 3,840 device output.
The existing 16 MiB JPEG body bound, request identity, frame ownership, marker and
browser-decode checks remain. Raw/zip geometry stays strict. Fixed numeric header
classification is recorded after structural validation and before semantic
checks, so a rejected field no longer erases the diagnostic; no native text or
image bytes are logged.

A completed gallery capture requires authoritative terminal confirmation. The gateway first uses an exact owned native output path from the terminal plan event, with the exact owned SSUUID album as a fallback. If the native output is FITS and its JPEG companion returns HTTP 404, one durably claimed `fits_to_jpg` conversion can request that owned JPEG; this is not FITS download/export. Images are retrieved through telescope HTTP 80. The gateway can also retain a live JPEG whose exact run, connection epoch, timestamp and content hash were verified at acquisition. It labels that source as the last verified stack, with the frame count only when the before/after image checks agree. Native archive images and verified previews use separate files and provenance. Unknown jobs remain unpublished as completed captures.

With previews disabled, the console reports native status and event progress during a run and shows no substitute image. While idle, `/api/observatory/latest-image` can display the latest confirmed shared capture already stored locally by the gateway. This read-only route makes no native album request and returns 404 before the first verified shared capture. Its browser URL changes when capture identity or source changes, rather than downloading on every idle status poll.


## Account diagnostic

The read-only account check uses Node 24:

```sh
node scripts/check-seestar.mjs
```

It prompts for the existing email and a hidden password, signs in to the official account API and pages the device catalog, including shared devices. It accepts no password argument, password environment variable or credential file. It neither allocates a telescope session nor sends device commands. Output contains only HTTP status, authentication success, counts, known model labels and numeric availability.

## Verification record

Run simulator tests before review. Hardware acceptance is separate and requires explicit authorization. Keep device records, deployment details and all diagnostic output private.

## Primary implementation references

- [Account login](https://github.com/zmerlynn/seestar-spec/blob/v1/spec/auth/account-login/login.md)
- [Cloud device catalog and allocation](https://github.com/zmerlynn/seestar-spec/blob/v1/spec/auth/cloud-auth/http-api.md)
- [Cloud-loopback verification behavior](https://github.com/zmerlynn/seestar-spec/blob/v1/spec/control/session-handshake/verification-and-roles.md#enforcement)
- [Native ViewPlan schema and timers](https://github.com/zmerlynn/seestar-spec/blob/v1/spec/control/plan-scheduling.md)
- [Pinned adapter implementation](https://github.com/smart-underworld/seestar_alp/tree/7a2349e771c993cfa004572389870aede21f925f)
- [Pinned transport implementation](https://github.com/zmerlynn/seestar-wormhole/tree/5f781a4788a975788bf0405f3e32ca3157f1efb3)
