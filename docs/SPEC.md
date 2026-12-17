# Seestar Share specification

Target hardware is the Seestar S30 Pro at Starfront Observatories.

## Product

People with the shared portal password use one privately operated telescope through a browser. One operator chooses a catalog target while others watch, wait their turn and keep the resulting images. The telescope account stays private. Each browser receives a distinct session identity without creating a personal account.

The console uses a compact wordmark and four primary tabs for Observe, Explore, Gallery and Activity. Share stays visible; the account menu contains Help, sign-out and owner-only Settings. Menu navigation supports keyboard focus, arrow keys, Escape and outside dismissal. A short page heading shows the current section, Starfront location and Central time without the previous marketing headline, coordinates or repeated timezone labels. On narrow screens the primary tabs occupy a second compact row.

On desktop, the observing workspace has two independent columns: the telescope image, relevant run progress and sky catalog on the left; Observation, permanent chat and roof status on the right. The catalog follows the image with consistent spacing regardless of the sidebar height. Narrow screens stack the image, controls, chat, relevant progress, catalog and roof status in one column.

The observing workspace uses one image toolbar with download and fullscreen actions outside the photograph. Saved captures show the object's catalog designation and name, plus a “Last image” timestamp in Starfront local time (CT). The labels come from the exact saved observation or verified live stack, never the target selected for a future observation or the latest status poll. Saved images use their run-specific URL when available. The image remains uncropped, and run metrics appear only with a relevant observing run. Active or retained preview captions keep their frame evidence, age and uncertainty messages. The observation panel shows controller identity only when a lease exists, one target availability window, concise duration choices and the existing control actions. Empty queues use a single compact status line.

The implementation includes simulator and live paths. Simulator images and progress remain explicitly labeled. Live mode uses fresh ViewPlan events during active work and validates static identity once per connection epoch. Completed captures require terminal confirmation. The image path supports retaining a JPEG verified against the owned stack and its connection epoch, with a final native archive JPEG replacing it when available. A retained preview is labeled as the last verified stack and keeps its own frame evidence and observation time. Live previews require explicit configuration. An optional separate path uses Starfront's private WireGuard network in the existing Railway bridge; only that selection requires the provider's WireGuard configuration and this telescope's private IP, and has no hardware qualification yet. Missing WireGuard configuration keeps that selection healthy but explicitly unconfigured, with no cloud fallback. FITS download/export, continuous video, future reservations and full-night unattended qualification remain later work.

The target catalog attaches 28 licensed real Seestar photographs to 37 objects, including explicitly described shared wide fields. Photographed objects appear first while exact designation searches retain priority and all unphotographed entries remain browseable. Photos are labeled “Taken by Seestar”; source, photographer, telescope model where specified, field coverage and license information are consolidated on the credits page at `/credits`, accessible through Help. The original six featured thumbnails are retained. Other entries, including planets without verified reusable Seestar photos, use neutral category symbols. Failed photo loads show an unavailable placeholder and never retain the “Taken by Seestar” badge. Wide-field thumbnails show the full frame to avoid cropping out companion objects. Catalog photos come from other observers with differing exposures and processing; they do not substitute for live telescope images, owned captures or simulated results. Image provenance and the remaining coverage limitation are recorded in [IMAGE-CREDITS.md](IMAGE-CREDITS.md).

The expanded catalog bundles 9,743 OpenNGC galaxies, nebulae and star clusters that can reach the site's 30° geometric observing horizon, plus all seven non-Earth planets with date-dependent topocentric positions. This is comprehensive for the defined NGC/IC/addendum classes and site bounds; it does not imply every entry is detectable in one exposure or visible now. Source magnitudes, angular sizes, aliases, exclusions and the CC BY-SA 4.0 data license are recorded in [CATALOG-SOURCES.md](CATALOG-SOURCES.md), with public attribution on the credits page. No magnitude cutoff hides faint entries.

Authenticated catalog reads support bounded pages, name/designation search, category filters, above-horizon geometry and the current/upcoming nautical-night planning filter. The visibility selector defaults to “Visible tonight” and offers only that and “Full catalog”. Both catalog modes and bounded status context include calculated observing windows, displayed in Starfront local time (America/Chicago). Cards distinguish “Available now” from “Available later”; future windows show a relative countdown such as “(visible in 231 minutes)”. Targets unavailable now, including those rising later tonight, are greyed out and disabled in both cards and the target dropdown until their observing window opens, while keeping observing times and availability text readable. Capture suggestions explicitly say “5+ min suggested exposure” (with the target’s suggested duration). These are sky-planning estimates; live starts still require the authoritative full-duration guards. Frequent telescope status contains only featured, selected and run-related target context. Planet positions use pinned Astronomy Engine calculations rather than fixed deep-sky coordinates. Planets are browseable for planning but capture is explicitly disabled in both simulator and live mode: the currently supported finite deep-sky plan does not implement planetary capture. Browser controls, the action API and the private gateway independently preserve that boundary. New deep-sky starts still require normal identity, lease, canonical catalog coordinates, night, full-window altitude, Sun separation and roof checks.

Fixed deep-sky J2000 coordinates are precessed to the equator of the observing date before altitude and Sun-separation checks, consistently in catalog planning, web admission and the private gateway. The gateway uses the same precession for its native plan coordinates. The Sun's already date-dependent coordinates are not precessed a second time; planets retain Astronomy Engine's computed geometric altitudes. Catalog and durable run coordinates remain canonical J2000 values.

## Explore and replay

Signed-in observers can use Explore while waiting, controlling or watching. The sky map projects catalog positions over Starfront with a 24-hour time slider, a north-up finder, a run-target crosshair and separate markers for shortlisted and gallery objects. The finder assumes a centered 4.6° diagonal field. No pointing telemetry or plate solution is inferred. Bright stars are identification references only, with data attribution and license at /sky-credits.txt. Selecting an available deep-sky object opens Observe without commanding the telescope.

Personal shortlists and observation history follow the portal identity, which can change on sign-out. Messier progress uses the installed catalog. History counts completed sessions independently from currently available photos. Votes are shared within a mode, one per identity until the next site noon or the start of that target. Automatic mode considers the eight highest-ranked outstanding targets before its usual rotation. All existing eligibility, human priority, lease, safety, active plan and command checks remain in force.

Observe can replay up to 40 downsampled verified previews from the current or most recent run received while viewing Observe on this device. Replay is browser memory only. The darkroom uses up to six saved images of one target, scaled to a maximum 1,600-pixel edge. It fits star-based rotation, scale and translation, rejects weak or ambiguous matches, and averages overlapping display pixels. This is a display composite, not calibrated raw integration. Adjustments, histogram, comparisons and PNG export run locally. Simulations retain a visible label. Shared edits reference their source run IDs and store settings, author and reactions. The newest 60 are shown. Missing sources can prevent reopening an edit.

Identification labels on real images are manually rotatable estimates. The astronomer uses an available browser-local language model and falls back to catalog and session facts. There is no external AI service, tool access or command path. On-device AI, field accuracy and real-session alignment require separate validation on supported devices and images.


## Saved capture photos

Gallery photos and titles open an accessible large-image dialog with fit-to-screen and native-size viewing, downloads and an open-full-resolution action. Escape and the close button dismiss it and restore focus. Simulator images remain explicitly illustrative.

All saved live captures automatically request a denoised JPEG when viewed in the gallery or latest saved-image viewport. The versioned `sky-jpeg-v2` processor uses noise-adaptive multiscale luminance/chroma shrinkage, preserves the broad coarsest plane and protects coherent compact sources with the same original-pixel mask across RGB. Background/color correction and a mild contrast adjustment follow. This is deterministic server-side display processing, not Seestar app AI Enhance or the device AI worker; no generated details or telescope commands are involved. It preserves the image dimensions and original bytes but is not calibrated scientific processing or a guarantee of faint-source photometry. The enhanced image is a separate derivative cached by original image hash and processing version on the web volume. Processing is bounded and serialized, uses overlapping tiles and cooperative yields, and stops at a 25-second denoising deadline; the disposable cache is capped at 256 MiB and leaves 256 MiB free for the database. The latest saved-image viewport and large gallery view let observers switch between Enhanced and Original; enhanced downloads are separately named, and the original export bytes remain unchanged. If enhancement fails, both saved-image views display the matching original and say so. Active live previews retain their original delivery and integrity checks. Existing captures receive the same processing when viewed; active verified previews retain their original integrity manifests.

A saved image's verified frame count remains distinct from telescope session progress. Native archive JPEGs currently do not supply an exact image-bound count. Where real session progress exists, Gallery labels it “N frames observed” and explains that the JPEG's exact count is unreported; no progress is estimated from session length. Missing evidence is labeled “Frames not reported”.

## Shared chat

Signed-in observers and the owner see one shared observatory chat as a permanently open card beneath Observation on the Observe tab. The card sits in the controls column on desktop and follows the controls on narrow screens. Message history and the composer stay visible without a toggle, and drafts survive switching console tabs. Messages show server-derived sender names and Central-time timestamps, update automatically, and persist in the web service’s SQLite volume. Earlier history loads in bounded pages. The composer sends plain text up to 2,000 characters; Enter sends and Shift + Enter inserts a new line.

Chat has independent authenticated read/write endpoints and never calls the telescope gateway. Every write validates its same-origin JSON shape; session expiry, logout, membership revocation and credential rotation are checked again inside the database transaction. Payload-bound message IDs deduplicate safe retries, and each identity may send up to 20 messages per minute. Chat does not grant telescope control.

## Nightly observing

An explicitly activated server worker observes during otherwise unused Starfront nights. It waits ten minutes after human control activity, respects every current controller and queue entry, and, by default, rotates among featured and recently captured deep-sky targets using their full calculated observing windows and altitude. For each automatically selected target, the worker prefers a 25-minute capture and falls back to 15 minutes when the target’s window or remaining control lease is shorter. It requires a two-minute visibility margin and at least one minute left on the lease after the capture. Each observing night permits up to 32 admitted attempts. A short pause between captures allows handoff. There are no planetary, solar, manual-motion or roof operations.

The worker signs in as a dedicated ordinary operator named “Nightly autopilot”, never as the owner, and uses the existing same-origin observing API. SQLite acquisition and start predicates atomically reject a worker after a human queue request, owner pause, recent human activity or unresolved live work. Queueing gives people priority: the worker submits one payload-bound, expected-run release and waits for confirmed stop and transport handback. The next person takes control through the usual lease flow. Logged-in viewers may continue watching or chatting without reserving the telescope.

Fresh safe roof readings and the authoritative full-duration altitude, night and Sun-separation guards remain mandatory in both the application and gateway. A private persistent worker journal records intent before every command. Restarts, overlapping workers, expired leases and timeouts never replay an observing start. Uncertain outcomes pause new work; only read-only reconciliation may establish a known result. Completed native imagery receives a bounded delivery window before handback. Photos remain in the shared gallery with their real provenance.

The owner can import a Seestar AutoPlan share link in Settings → Nightly observing. Seestar generates AutoPlans in its app; the web app downloads an existing share from the fixed Seestar cloud endpoint and previews its canonical deep-sky targets and clock windows without sending device commands. Unknown or ambiguous objects, mismatched positions, wide/dual cameras, mosaic pointings, overlapping windows and oversized or malformed shares are rejected. No ZWO credentials or new public shares are created. Imported times are explicitly interpreted in Starfront Central Time because shared plans do not provide a verified timezone.

“Use this plan” explicitly activates the preview, with a visible repeat-nightly option or a single observing night. Importing alone never replaces an active schedule or enables a paused worker. The imported schedule supplies targets and windows; Seestar exposure, filter, autofocus and parking options are not imported. The worker runs ordinary finite 5-, 10- or 15-minute captures that fit inside each current window, then uses the existing guarded handback. Long slots can produce several separate captures. Future, elapsed, unsafe and missed slots wait or skip without falling back to automatic targets. Missing daylight-saving clock times are skipped and repeated times resolve once. The owner can return to automatic selection. Plan revisions and private target/deadline selections fence admission atomically; changing an active schedule prompts guarded handback. End-to-end acceptance using an owner-provided real AutoPlan share and a full-night hardware run remains pending.

The owner can pause or resume Nightly observing in Settings; authorization and session validity are rechecked in the settings transaction. An unconfirmed physical run still requires reconciliation. The deployment flag defaults off in ordinary development, tests, CI and production images; live activation requires an explicit recorded administrator activation UUID. Software tests cover the scheduler and its handoff rules. Full-night reliability on the configured device is a separate, still-pending qualification.

## Updating stacked-image view

When live previews are explicitly enabled, one gateway worker requests a bounded
JPEG only after an owned stack advances, at most once per frame and no faster
than every 15 seconds, with a 30-second total transfer deadline in shared-stream mode. It verifies the exact plan and connection epoch from the
adapter's event cache before and after transfer, without adding native heartbeat
requests. Stop, release, unsafe conditions, terminal state and shutdown cancel
an in-flight image socket; image transfer never holds the native command lock.

Image admission requires a successful same-epoch native heartbeat no older than
five seconds. In shared-stream mode, during that single bounded transfer, ordinary monitoring may reuse
the same proof instead of issuing an overlapping synchronous heartbeat. Its
`nativeCheckedAt` timestamp never advances without a real successful reply.
Cancellation, expiry, connection failure and terminal evidence revoke the media
window; another image requires a subsequent actual heartbeat. Movement and
cleanup commands never borrow an image window's acknowledgement. This scheduling
correction remains subject to physical image-transport qualification.

The JPEG-only path treats transport-header dimensions as metadata and validates
actual geometry from the JPEG's bounded SOF segments before accepting its bytes.
Only plain JPEG image type 4/data type 2 receives that exception; raw and zipped
pixel formats retain their header geometry checks. Actual JPEG dimensions must
be 1–8,192 pixels per axis and at most 16,777,216 pixels, within the existing
16 MiB body limit. Structurally valid header numbers remain available in fixed
diagnostics when a later semantic check fails; raw headers and payloads are not logged.

Before submitting a plan, the gateway durably records its connection epoch and
observed event-receipt baseline. The adapter's existing event cache tracks when
the current plan, target and view ownership intervals began. Ordinary progress
refreshes preserve those boundaries; an identity change or return from a
nonworking state advances them, including transitions between gateway polls.
An anonymous stack must follow the verified owned target and current interval
boundaries. Missing, foreign or incoherent evidence cannot publish a live image.
All three ownership intervals must remain unchanged across the image transfer,
including a foreign interval that starts and ends between gateway polls.

The cached JPEG is bound to its run, SHA-256, observed time and before/after
native frame counters. Only equal counters give an exact image frame count;
otherwise the UI shows the verified interval separately from observing progress.
Authenticated image reads bind an optional content revision and response headers
to the cached bytes under one lock and make no native requests. The web proxy
and browser verify the manifest and byte hash. The browser decodes before swapping,
limits concurrent requests and retains the previous same-run image if a newer
update fails. Freshness, uncertainty and connection loss change its label to
“Last verified stack”; another run cannot inherit that image. Native archive
images retain priority for completed captures and remain independently verified.

This is an updating deep-sky stack, not continuous video or planetary capture.
The opt-in hardware acceptance mode requires two distinct, progressing owned
preview JPEGs, a terminal native archive JPEG and confirmed guarded handback.
Software tests alone do not qualify the image transport on the configured device.
An explicitly activated read-only preflight records fixed safety and availability
fields without acquiring control, starting hardware or requesting images. Its
mode is bound to the operation UUID. A capture acceptance may acquire a confirmed
released, idle connection with fresh safe roof readings, then waits at most 90
seconds for verified native readiness before its single finite start. A queued
person or lost ownership prevents the start; idle cleanup refuses any generation
that has admitted a run.
The runner gives control acknowledgements up to 65 seconds while retaining
ten-second read/authentication deadlines, always bounded by the original
activation window. A timeout never replays an observing start.

## Implemented architecture

```mermaid
flowchart TD
  Browser["Shared browser console"] --> Web["Authenticated Next.js API"]
  Web --> DB["Persistent SQLite"]
  Web --> Gateway["Private Python gateway"]
  Gateway --> Adapter["Loopback telescope adapter"]
  Adapter --> Transport["Private telescope transport"]
  Transport --> Scope["Seestar S30 Pro"]
  Safety["Starfront observatory safety feeds"] --> Gateway
```

Two isolated Railway services use one replica and separate `/data` volumes. The public web service owns application sessions, memberships, queue, leases and observing history. The private bridge owns the transport session, command journal, device-plan monitoring and saved images. `TELESCOPE_TRANSPORT=starfront-wireguard` selects a userspace WireGuard forwarder restricted to the telescope's single private IP. Starfront's profile and that IP are Railway runtime configuration, not portal fields. The existing cloud transport remains an explicit separate mode; an unconfigured WireGuard selection never starts it. No new host or kernel VPN privileges are required, and no unrestricted telescope or adapter endpoint is exposed publicly.

The private bridge supports cloud transport and an optional provisioned WireGuard connection.

The portal distinguishes a released connection, startup, handback and an actual connection failure. Initial adapter connection can take longer than transport startup; a bounded 60-second initial warmup remains unconnected with observing disabled until native identity is verified. A later connection loss is not relabeled as startup. The current controller can explicitly request reconnection without releasing the lease, taking over or replaying an observation. Reconnect requires the current generation, authenticated operator identity, payload-bound idempotency and atomic exclusion against unfinished live work and guarded cleanup. Refresh status only reads status; it does not reconnect the telescope.

An administrator can explicitly request one fixed read-only archive-list diagnostic
through the bridge's runtime configuration when a private shell is unavailable.
It is off by default, requires a verified idle cloud connection with live control
and previews disabled, and durably claims its operation UUID before device I/O.
The same UUID cannot repeat after timeout or restart. Its logs contain bounded
outcomes, timings and serialized response sizes, never the archive contents. This
probe adds no public native-command endpoint and does not qualify capture.
Transport summaries distinguish a missing packet that the local receiver has
already acknowledged from an unacknowledged gap, with bounded relative gap size,
peer protocol version and DATA/retransmission/ACK counts. They expose no packet
sequence identifiers or payloads.
An explicit TCP-only cloud policy reuses the native authenticated relay within
the existing cloud allocation. It suppresses UDP discovery and fallback, uses
the same DTLS/RDT and telescope credentials, and fails closed if TCP cannot
connect. The default is automatic cloud transport.
An optional TCP-only starting listener can select one of the native protocol's
five ports. Empty configuration preserves the existing port-80 start. The
selection changes neither authentication nor encryption, keeps connection-failure
cycling bounded to five opens and never retries another port after an
authenticated server refusal.
An independent default-off UDP-relay-only policy suppresses direct peer
negotiation and TCP fallback while retaining the native allocation, path identity
and encryption checks. Conflicting relay policies fail configuration. This
permits a separately recorded route test and does not establish capture success.
An optional cloud-only exact-ACK compatibility policy is off by default and
preserves ordered delivery, authenticated encryption and replay protection. Its
fixed policy label and a bounded combined duplicate/too-old DTLS reject counter
support controlled interoperability diagnosis; they are not capture acceptance.
The independent fixed decrypt-failure counter likewise exposes no native errors
or ciphertext and changes no security setting.
An independent UDP socket observer is off by default. When explicitly enabled,
it counts successful reads before actor posting and reports aggregate copied
lengths, actual truncation flags and completed/declined emits every ten seconds
and at shutdown. It retains the existing receive buffer and default reader,
adds no device request or socket permission, and records no addresses or payloads.

For live observing, `TELESCOPE_CONTROL_MODE=device-plan` installs a finite single-target native plan on the telescope. Its timer survives loss of the hosted web app and bridge. Minute-granular end times round early with a margin. Active monitoring consumes authoritative current-epoch ViewPlan, Target, View and Stack events for the owned plan; it avoids active function-tree and device-state reads. Static identity is validated once per connection epoch. Event-only monitoring alone did not resolve the earlier first-frame stall. The explicit TCP port-21047 relay subsequently completed one finite capture and authenticated JPEG export; UDP, WireGuard and full-night operation remain unqualified. Monitoring adds safety checks, finite deadlines and stop reconciliation. Missing events or a reconnect leave the owned run unknown rather than inferring completion from an idle view. The compatibility `rpc-mosaic` path uses the adapter scheduler and gateway deadline instead.

The telescope retains its own site and clock. Gateway readiness checks real identity, Starfront location and `America/Chicago` time. Server calculations use the Starfront site. Neither a visitor's phone location nor the hosting server's IP location is copied to the telescope.

## Identity and sharing

The public portal asks for a name and the shared password. A valid shared password creates an operator session with a random internal identity and the provided display name. Names are trimmed and bounded to 1–80 characters, identify the current controller and queue, and do not determine permissions. There is no email field, personal signup or invitation flow. Sharing the password or choosing the same display name never makes two browsers the same controller.

The owner uses a separate private password at `/owner/login` to manage access and recover controls. Seestar credentials are not portal credentials and are never submitted by the browser to the vendor. They remain runtime secrets at the private telescope bridge. The public observatory state omits user email addresses and credentials.

The server generates the shared and owner passwords once, atomically persists scrypt hashes for verification, and encrypts the recoverable pair with a key derived from `PORTAL_AUTH_KEY` or the private `GATEWAY_TOKEN`. Only an authenticated owner can explicitly reveal them through the no-store owner access page. Nothing is logged or embedded in public pages. Changing or losing the encryption key fails closed.

Existing, valid owner sessions from the previous sign-in flow can access only the migration recovery page at `/owner/access`; they cannot control the telescope or use ordinary portal APIs. The first successful sign-in with the new owner password permanently closes that migration recovery path. Old guest sessions and invitation links cannot bypass the shared password. Sessions expire after 8 hours and use opaque, hashed tokens with Secure/HttpOnly/SameSite=Lax cookies. Browser identity headers are never trusted.

A shared operator's queue entry remains eligible while at least one current
portal session can authenticate that principal. Server-side pruning removes
unreachable expired, logged-out or legacy guest identities using current
credential, membership and session checks, rather than queue age. A renewed or
second valid session preserves the original queue time; the stable owner identity
keeps its existing eligibility. Pruning changes only queue entries; leases,
observing runs and durable command outcomes still require their existing control
and reconciliation paths.

| Role | Permissions |
| --- | --- |
| Shared password | Read telemetry, gallery and activity; queue, acquire/release lease and start/stop that session's observing work |
| Private owner password | Shared permissions; manage portal access, takeover and expired-lease stop recovery |

The owner can set a new shared password of 8–512 characters in Access settings. Password rotation invalidates the corresponding sessions and fences idle shared leases. An unresolved real observing job must be reconciled before changing shared access can hide its state. Reauthentication within a browser retains its principal and updates only that principal's current controller, queue and unfinished-run labels. A supplied name is self-reported; possession of the shared password grants access.

A deployment administrator can also set the shared password from inside the web service using its mounted database and matching encryption key. This path requires no portal login and uses the same transactional checks for unresolved observations and session revocation. Repeating the command with the current password preserves existing sessions.

## Observing flow

1. Sign in and inspect connection, current controller, observatory-wide roof status, target, progress and image freshness. No building assignment or roof setup is required.
2. Acquire an expiring control lease or join the queue. A single atomic database update prevents competing controllers.
3. Choose an allowed catalog target and a finite duration. The server checks identity, role, lease generation, full observing window, Sun separation and fresh safe roof telemetry from all supported Starfront monitors.
4. Follow separately acknowledged, executing, completed, stopped or unknown device states. A successful HTTP response alone never proves physical completion.
5. With previews disabled, follow native status and frame progress during the observation. After confirmed terminal state, retrieve only the exact owned native output or owned SSUUID album. The image path can also retain a verified preview if that experimental path is qualified later. Uncertain work stays unpublished as a completed capture. While idle, the latest locally verified shared capture can be viewed without making a native album request; no image is available before the first verified JPEG. Release stops and reconciles owned work, releases the cloud bridge and retains the lease until handback is confirmed.

## Concurrency and failures

Every control change increments a generation. Every command has a UUID and payload fingerprint, persisted before physical submission. Identical replays return the saved result; a changed payload or stale generation conflicts. A timeout is unknown and requires state reconciliation, never an automatic retry of motion.

Stop and release may include an optional `expectedRunId` precondition. A UUID
requires that exact latest run in the lease generation; a release with `null`
requires that no run was admitted in that generation. Pending or unknown guarded
cleanup blocks a new start or takeover across generations. Recovery never replays
the command, and a stopped transport cannot certify an unknown physical run's
completion. Existing clients without the precondition retain their usual flow.

When the cloud lifecycle supervisor is configured, native device work requires
its current `running` state. A still-connected adapter during startup, handback
or supervisor unavailability cannot admit a new observation or report readiness.
Idle release and explicit connection lifecycle operations remain available without
native device work; releasing an unresolved run still requires stop confirmation.

| Condition | Behavior |
| --- | --- |
| Any roof monitor unsafe, unavailable or stale | Block starts; monitor and request verified stop for owned work |
| Gateway or telescope unreachable | Show unavailable/unknown; do not invent telemetry or replay commands |
| Starfront private-network configuration missing or invalid | Keep process healthy, report `starfront_network_required`, disable controls and never fall back to cloud transport |
| Lease expires | End the finite job; preserve unresolved state and allow owner stop recovery |
| Web app restarts | Recover durable ownership, commands and observing records |
| Entire bridge disappears | Native device-plan timer still requests its finite stop; confirmation waits for reconnect |
| Physical stop unconfirmed | Keep the run unknown and control paused |
| Image unavailable or stale | Show no live image; never use a generated substitute |
| Native-app handback pending | Keep release pending until the transport is stopped |

The roof pane shows one observatory-wide status. The gateway polls the documented Starfront monitors 1–10 and 15–20 concurrently. Observing requires fresh true readings from every monitor; a false reading blocks readiness, and an incomplete or stale set cannot enable observing. Previous building settings are ignored. The software does not operate Starfront's roofs. Solar observing, arbitrary coordinates, manual jogging, firmware changes, resets, power cycling and storage deletion are outside guest controls.

## Verification status

Software checks run in simulation. Each installation needs separate hardware acceptance. Keep operational records private.
