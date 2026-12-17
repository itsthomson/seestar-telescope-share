# Railway telescope bridge

The bridge runs a selected private transport, pinned `seestar_alp` adapter and
this repository's authenticated Python gateway in one dedicated Railway service.
`TELESCOPE_TRANSPORT=starfront-wireguard` uses the official WireGuard Go userspace
implementation to reach the telescope's local network. `cloud` retains the pinned
`seestar-wormhole` compatibility path. There is no automatic fallback between them.
No telescope or unrestricted adapter port is public.

Build from the repository root with Dockerfile `services/bridge/Dockerfile`.
Attach its own volume at `/data`, use one replica, and do not generate a public
domain or TCP proxy. The web service reaches the gateway over Railway private
networking. Railway's `$PORT` is the authenticated gateway's port, default 8080.
Set `RAILWAY_DOCKERFILE_PATH=services/bridge/Dockerfile`, process healthcheck
`/healthz` and shutdown draining 180 seconds explicitly in Railway. The root build
context must include `services`; the reference `docs/railway.example.json` is
not an active configuration file.

| Listener | Bind | Purpose |
| --- | --- | --- |
| Gateway `$PORT` | `::` dual stack | Authenticated application API, private Railway IPv6/IPv4 network |
| 8099 | `127.0.0.1` | Supervisor lifecycle, never proxied to visitors |
| 4700 | `127.0.0.1` | Telescope JSON-RPC via selected transport |
| 8081 | `127.0.0.1` | Telescope HTTP via selected transport |
| 32323 | `127.0.0.1` | Telescope native ASCOM Alpaca via selected transport |
| 4445 | `127.0.0.1` | Telescope SMB via selected transport |
| 5555 /7556 /5432 | `127.0.0.1` | Private adapter API, imaging and upstream UI |

The legacy cloud transport retains a loopback port 4800 listener; WireGuard does
not bind it unless `STARFRONT_WIREGUARD_IMAGE_PORT=true` is explicitly set.
Optional isolated media uses separate control and image sessions. Each published JPEG requires fresh proof of ownership and heartbeat.
No LAN discovery, wildcard transport bind or externally published device port
is enabled. Child processes run as UID/GID 65532; only their dedicated `/data`
volume is prepared before privileges are dropped.

## Runtime configuration

| Variable | Use |
| --- | --- |
| `TELESCOPE_TRANSPORT` | `cloud` by default for compatibility; `starfront-wireguard` for Starfront local network access |
| `STARFRONT_WIREGUARD_CONFIG_B64` | Runtime secret: base64-encoded provider WireGuard profile, at most 64 KiB decoded |
| `WG_CONFIG_FILE` | Alternative private profile file input; the supervisor copies it to its own mode 0600 temporary file |
| `STARFRONT_TELESCOPE_IP` | Exact private IPv4 telescope destination supplied by Starfront |
| `TELESCOPE_EXPECTED_SERIAL_SHA256` | Required in WireGuard mode: private SHA-256 of the expected native device serial; wrong scopes fail readiness |
| `STARFRONT_WIREGUARD_IMAGE_PORT` | Default `false`; optional experimental loopback 4800 forwarder |
| `SEESTAR_EMAIL` | Existing telescope account, runtime secret, required only in cloud mode |
| `SEESTAR_PASSWORD` | Existing telescope password, runtime secret, required only in cloud mode |
| `GATEWAY_TOKEN` | Long independent gateway authentication secret |
| `TELESCOPE_CONTROL_MODE` | `device-plan` for a telescope-owned finite observing timer |
| `LIVE_CONTROL_ENABLED` | `true` to permit observing after readiness and safety checks |
| `LIVE_PREVIEW_ENABLED` | Default `false`. Requires separate hardware acceptance. |
| `TELESCOPE_CLOUD_SPLIT_MEDIA` | Default `false`; separate control/media actors share one allocation and join before the primary cloud stop |
| `TELESCOPE_READONLY_DIAGNOSTIC_ID` | Optional canonical UUID for one explicitly requested, durable, read-only cloud archive-list probe; leave unset during normal operation |
| `TELESCOPE_RDT_SINGLE_ACK` | Default `false`; explicit cloud-only interoperability test using exact per-packet DATA acknowledgements; encryption and replay protection stay enabled |
| `TELESCOPE_CLOUD_TCP_ONLY` | Default `false`; explicitly use the existing authenticated cloud TCP relay, with no UDP discovery or fallback and no new cloud allocation |
| `TELESCOPE_CLOUD_TCP_START_PORT` | Optional exact native listener `80`, `443`, `21047`, `8080` or `8000`; requires TCP-only mode. Empty retains the existing port-80 start. Connection failures try at most one rotation; an authenticated refusal stays terminal for that endpoint |
| `TELESCOPE_CLOUD_SOCKET_DIAGNOSTIC` | Default `false`; exact `true` enables bounded independent UDP receive counters before actor posting, including copied length and actual truncation flags. Adds no telescope request, socket permission or buffer growth |
| `TELESCOPE_CLOUD_UDP_RELAY_ONLY` | Default `false`; use the existing authenticated UDP relay while forbidding direct peer paths and TCP fallback; cannot be combined with TCP-only |
| `SEESTAR_SERIAL` /`SEESTAR_MODEL` | Optional exact catalog selection; unnecessary for one unambiguous account device |
| `SEESTAR_SITE_LAT` /`SEESTAR_SITE_LON` | Optional verified observing-site coordinates for adapter calculations; never inferred from hosting-server IP |
| `BRIDGE_AUTO_START` | Default `true`; set `false` to keep transport stopped until the current controller connects |

Cloud credentials are Railway runtime secrets passed only to the cloud transport
process, never in arguments, adapter configuration, files, gateway environment or logs.
The WireGuard profile is decoded/copied into a mode 0600 ephemeral container file;
only its path and the exact scope IP reach the WireGuard child. Neither its secret,
path nor scope IP reaches the gateway or adapter environment. WireGuard mode does
not read the cloud account, allocate a cloud session or invoke the cloud binary.
The transport's installation UUID, gateway journal and actual
saved capture files persist under `/data`. The selected
telescope retains its own site and clock. The proxy's site-protection policy
remains enabled.

### Connection status and explicit recovery

Transport startup does not prove that the adapter has finished connecting to
the telescope. The gateway reports `telescope_connecting` for at most 60 seconds
of initial transient connection failures in an observed attempt, with connected,
ready and live-control flags false. A successful native identity check ends that
grace period; a later drop remains a real failure. Unfinished or unknown runs
are never hidden by startup presentation. An acknowledged lifecycle start updates
the status cache without an additional native request or a stale in-flight poll
overwriting the new state.

The current idle controller can explicitly reconnect through the web application.
A healthy or still-starting connection is retained. A fresh disconnected running
attempt can request one private supervisor teardown/start cycle; stale telemetry
and an existing handback do not trigger a restart. Page loads and monitor polls
never request this recovery. Supervisor cleanup owns captured process identities,
and attempt fences prevent delayed cleanup or obsolete queued workers from
terminating or relaunching a newer attempt. These are software regression checks,
not new hardware acceptance.

### Starfront network configuration

Starfront documents free WireGuard access for owners' hosted telescopes, with the
scope IP and configuration supplied by support. Rental telescopes are excluded.
See [their access guide](https://starfront.zendesk.com/hc/en-us/articles/51349163984532-Transfer-Files-from-Your-Seestar-Windows)
and [hosting options](https://starfront.zendesk.com/hc/en-us/articles/54959102467604-Rental-vs-Hosting-Your-Own-Seestar).
The Seestar account password cannot supply this network configuration.

The static Go forwarder uses WireGuard's userspace network stack: no TUN device,
host routes, shell hooks or `CAP_NET_ADMIN`. It accepts one peer and restricts
encrypted destinations to the single telescope IPv4 address (`/32`), regardless of
the provider profile's broader routes. Local services bind loopback at fixed ports.
`--check-config` validates the profile without DNS, sockets or network activity.

With `TELESCOPE_TRANSPORT=starfront-wireguard`, absent or invalid configuration
keeps the gateway healthy and the supervisor `unconfigured`, `ready:false`, with
the fixed reason `starfront_network_required`. Missing inputs spawn no transport
or adapter. A provided profile must pass the network-free validator before either
starts. Start requests cannot trigger a cloud fallback.

The forwarder's `listening` event proves only that local loopback listeners are
bound. It does not prove a VPN handshake, telescope identity or observing safety.
The gateway independently verifies the expected serial hash, model, site, clock
and fresh roof state. Native JSON LAN verification differs from cloud-loopback
verification; an authorized interoperability key may still be required. Hardware
acceptance over Starfront WireGuard remains pending. Keep `LIVE_CONTROL_ENABLED=false`
until that path is configured and explicitly qualified.

Roof safety checks cover the observatory automatically; no building assignment or `STARFRONT_ROOF_ID` setting is required.

### One-time read-only transport probe

When a private shell is unavailable, a deployment administrator can set
`TELESCOPE_READONLY_DIAGNOSTIC_ID` to a new canonical UUID on the existing bridge.
The gateway waits for a verified current cloud connection, with device-plan mode,
live control and previews disabled, the bridge running and no unfinished run in
the journal. It then atomically claims the UUID in a separate durable diagnostic
table before requesting the fixed native `get_albums` getter. A definite successful
native reply permits one `test_connection` read afterward. Errors and timeouts do
not repeat the archive request, and restarting with the same UUID cannot replay
it. No observing job, stop, motion, image conversion or new cloud allocation is
part of this probe.

The gateway emits only bounded outcome, elapsed time and serialized response JSON
byte-count summaries. These are not wire byte counts; native content and account,
target and file identifiers stay private. Existing transport progress logs provide
the accompanying queue and receive-gap evidence. This adds no HTTP endpoint and
is off by default in development and CI. Clear the setting after its recorded
result; a new UUID explicitly requests a separate probe. An unfinished or unknown
observing run must be reconciled independently before this diagnostic is eligible.
The probe's optional kernel ingress summary contains bounded namespace-wide
IPv4/UDP interval deltas, or an explicit unavailable/reset status without values.
It does not attribute a host error to the telescope; delayed fragment expiry may
occur outside the getter interval. Raw kernel counters and file contents are not logged.

`run_adapter.py` disables the upstream adapter's automatic master-control claim,
client rename, automatic battery-shutdown callback and user-script callbacks.
It also disables IP geolocation and narrows implicit all-sections device reads
to identity/location, avoiding the upstream focuser open/close side effect and
the optional mount query's long waits. Explicit, authenticated gateway commands own
control and observing behavior. Its heartbeat sends the documented `test_connection` request without changing explicit coordinate queries. No startup schedule is passed.

The wrapper records allowlisted native ViewPlan, Target, View and Stack events together with a local connection epoch. Reconnection invalidates earlier event evidence; the gateway must not infer an owned plan's completion from stale events or an idle view alone. Active monitoring now uses these events without function-tree or device-state reads, and validates static identity once per connection epoch. The fourth device test still stopped receiving events after Stack frame 1; the receiver was waiting for socket input rather than blocked in an event callback, while plain RPC, SMB and HTTP also timed out. Idle responsiveness and event ownership therefore do not establish a reliable capture transport. After terminal confirmation, the gateway retrieves the exact owned native output through telescope HTTP 80, with the exact owned SSUUID album as a fallback. A missing JPEG companion to verified native FITS output can trigger one durably claimed disk conversion. Actual JPEG delivery through this path remains unverified.

In cloud mode, transport is already authenticated and the device serves its tunnel
connections through loopback. The primary protocol record states that these
connections do not require LAN challenge-response authentication. No
`interop_pem`, `get_verify_str` or `verify_client` is configured by default. Generated `[device].verify_injection=false` also avoids mutating cloud RPC parameters with the adapter's legacy compatibility field; it does not bypass account or cloud-session authentication.
An optional existing interoperability key can be supplied as
`SEESTAR_INTEROP_PEM_B64` only for a separately verified client path; it is decoded
to a mode 0600 memory-backed `/dev/shm` file, never the persistent volume.

## Connection and handback

The private supervisor serves:

- `GET /status`: process state, selected transport, local process readiness and bounded exit codes; no credentials/device IDs.
- `POST /start` with an empty body: start the transport and adapter asynchronously.
- `POST /stop` with an empty body: stop the adapter, then SIGINT the transport;
  return 202 while cleanup runs. The gateway remains available.

In cloud mode, the transport acquires its session eagerly (`--idle 0`). The supervisor
keeps state `starting` and waits up to 180 seconds for the transport's confirmed
`ready` state before launching the adapter. Binding a loopback socket alone does
not start native RPC checks or consume the adapter's short timeout recovery budget.
Lifecycle stop cancels this wait and releases the transport.
In WireGuard mode, it waits for the fixed `wireguard_transport/listening` record
before starting the adapter; this readiness is independent of native identity.

The gateway must confirm that its active observing job is stopped before asking
the supervisor to release the transport. A stopped process is not itself proof
that a physical capture stopped. Wait for supervisor state `stopped` and then
the vendor's occupied-session window to clear in cloud mode before claiming native-app
handback. The upstream observed busy window can last 30–60 seconds after release.

Supervisor shutdown gives the gateway 25 seconds to stop/reconcile its owned job,
then the adapter 8 seconds and the transport 135 seconds. Configure a sufficiently
long Railway shutdown window of 180 seconds; an earlier platform SIGKILL cannot be corrected
inside the container. The Docker stop signal is SIGTERM. Process disappearance
does not prove physical completion, and no physical command is automatically
replayed by this supervisor.

If either adapter or transport exits, the other is stopped too, so an unusable
bridge does not silently retain an inaccessible cloud session. Raw child output
is discarded. Transport stderr is parsed in bounded records and only fixed
lifecycle labels, retry durations and counts are copied to platform logs.
Device identifiers, account details and free-form error text are discarded.
Fixed supervisor lifecycle messages
and authenticated status provide process health; device health comes from the
gateway's bounded telescope reads. A mode 0600 local `/tmp/seestar-bridge/adapter-health.json` snapshot contains only fixed diagnostic fields, connection/thread state and allowlisted exception class/file/line information; it never contains credentials, raw response bodies or error strings. When telescope validation fails, the gateway emits a fixed-schema diagnostic record at most once per reason per minute. That record includes only response field types, presence checks and the allowlisted adapter health fields. A native RPC timeout has the distinct reason `telescope_timeout`, instead of appearing as an invalid device identity.

The pinned cloud transport applies the source patches in `services/cloud-transport`.
Relay TCP packet writes share one five-second deadline, and a failed write fails
the pending DTLS receipt instead of waiting indefinitely. It does not replay
device commands. Existing ten-second transport diagnostics include fixed
UDP/TCP selection and bounded queue, send-completion and receive-gap counters.
Gateway status summaries reuse completed monitor reads once per minute. These
logs contain no native payloads, target names, run identifiers, addresses or
credentials, and add no telescope traffic. The Docker stage tests patched
upstream packages before building the binary.

Three consecutive exact timeouts from allowlisted passive reads can retire only
the captured control socket and request a reconnect. Recovery requires a readable
gateway journal with no nonterminal job or recent unresolved command, reserves
the journal writer while checking and dropping that socket, waits at least 60
seconds between attempts, and stops after three attempts per adapter process.
It never replays a command or restarts the cloud transport. Active or unknown
jobs block recovery regardless of age.

## Verification

Bridge unit tests exercise environment separation, partial-start cleanup,
shutdown ordering, passive startup, narrowed reads, imager suppression, connection epochs
and sanitized diagnostic snapshots, plus bounded idle socket recovery and journal
admission races, eager transport readiness and sanitized log draining, without
network access or real processes.

```sh
python3 -m unittest discover -s services/bridge -p 'test_*.py' -v
```

Source pins:

- [Transport5f781a4](https://github.com/zmerlynn/seestar-wormhole/tree/5f781a4788a975788bf0405f3e32ca3157f1efb3)
- [Adapter7a2349e](https://github.com/smart-underworld/seestar_alp/tree/7a2349e771c993cfa004572389870aede21f925f)
- [Cloud-loopback verification rule](https://github.com/zmerlynn/seestar-spec/blob/v1/spec/control/session-handshake/verification-and-roles.md#enforcement)
