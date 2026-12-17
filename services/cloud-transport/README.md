# Pinned cloud transport patches

The bridge builds `seestar-wormhole` at the exact revision in
`services/bridge/Dockerfile`. These source patches apply with `git apply --check`
before the binary is built. They retain the upstream license and transport
authentication; they do not add a telescope endpoint or replay device commands.

`iotc-write-deadline.patch` and `iotc_write.go` bound one complete relay TCP
datagram to five seconds, including partial writes. A failure completes the
pending DTLS receipt with an error and retires the attempt. The original loop
could wait indefinitely, stopping reliable transport send completions across all
service ports. An unread in-memory `net.Pipe` reproduces this defect: the original
loop hangs while the patched implementation returns a timeout.

`udp-receive-failure.patch` and `iotc_udp.go` surface an unexpected failure of
the shared UDP receiver to the transport owner. Previously that worker returned
silently, leaving every tunnel channel waiting until the separate liveness
budget expired. Cancellation closes quietly. Failure emits only the fixed
`udp_receive_failed` diagnostic, retires the attempt and lets normal teardown
unblock pending DTLS receipts; it never retries a datagram or device command.
Fault-injection tests use an in-memory receiver. This repairs a demonstrated
failure-reporting defect, not an established cause of the capture stall.

Transport progress diagnostics report fixed labels, bounded queue/counter values
and receive-gap state on the existing ten-second diagnostic schedule. They read
the transport actor's existing state without adding telescope traffic. The
supervisor projects only the documented fields and discards addresses, native
payloads and logger context. Gateway summaries likewise reuse completed status
reads once per minute and omit run identifiers, targets and credentials.

Additional bounded diagnostics report the first missing packet's relative gap,
whether the local cumulative acknowledgement has already passed that missing
packet, the peer version, DATA/retransmission and ACK counts, and DTLS replay
rejects. The replay counter includes both duplicate and too-old records; it does
not identify which condition occurred. No sequence identifiers or payloads are
logged, and encryption and replay protection are unchanged.

`dtls-receive-burst.patch` reserves an 8,192-packet encrypted receive queue in
the production proxy before Pion decoding. The native sender can burst up to
6,500 packets without negotiated receive credit; the previous 32-packet queue
logged `R028` losses during failed live-image attempts. A 16 MiB DTLS reservation
and 192 MiB aggregate session cap include this finite queue and its metadata.
The default packet constructor and outgoing queue retain 32 slots. Overflow is
still reported as recoverable loss; record validation, authenticated admission,
replay checks and ordered RDT delivery are unchanged. Tests retain an entire
synthetic native burst, check ownership and the overflow boundary, reject
underreserved factories and preserve the pre-handshake/control-traffic bounds.
Actual image transport requires separate configured-device acceptance.

`split-media.patch` and `split_media.go` add the explicit
`TELESCOPE_CLOUD_SPLIT_MEDIA=true` profile. One eagerly held primary cloud lease
supplies two separately authenticated IOTC/DTLS/RDT sessions, as in the native
app. The secondary borrows immutable credentials without another online-link or
cloud stop. Ports 80, 445, 4361, 4554, 4555, 4800, 4801 and 4804 use media;
4700, 4350 and the optional native Alpaca mapping stay on control. A media
failure has no shared-stream fallback. Primary shutdown cancels and joins the
secondary before cloud release, preserves cleanup errors and fences late
admissions and old-generation cleanup. Both session reservations remain bounded
at 192 MiB each; there is exactly one child. Concurrency, cancellation,
allocation ownership, port routing and failed cleanup have offline regression
coverage.
Full-night operation remains a separate qualification.

`TELESCOPE_RDT_SINGLE_ACK=true` explicitly selects the native protocol's exact
DATA_ACK receipts for an interoperability experiment, including with a version-5
peer. The default `auto` policy follows the peer version. Exact receipts never
acknowledge a missing packet or skip ordered delivery. This cloud-only setting
does not trigger an observing job or retry a gateway command. Its role in the
recorded failure requires a separate read-only device check.

`TELESCOPE_CLOUD_TCP_ONLY=true` selects the documented native TCP-only connection
mode inside the same authenticated cloud allocation. UDP master discovery and
selection are suppressed; failure of the existing TCP relay path cannot fall
back to UDP. The zero value preserves the normal race. No telescope account,
license, cipher, replay check or device-command semantics change. Authenticated
relay fixture tests cover establishment, payload delivery, failure and downgrade
refusal. A separate fixed DTLS decrypt-failure counter counts only the pinned
library's known failure site without formatting its arguments.

`tcp-start-port.patch` and `tcp_start_port.go` add the optional private
`TELESCOPE_CLOUD_TCP_START_PORT` setting. Only the exact native listener strings
`80`, `443`, `21047`, `8080` and `8000` are accepted, and only with an exclusive
TCP-only policy. Empty configuration retains the existing port-80 start for
both master and P2P-server connections. Connection failures rotate through each
native port at most once from the selected start; authenticated relay refusals
remain terminal for that endpoint. These are raw protocol listeners: port 443
does not substitute HTTPS for the existing authenticated DTLS/RDT tunnel.
The setting never reaches the gateway, adapter or WireGuard child. Authenticated
fixture tests verify the chosen master and P2P listeners, payload delivery,
bounded wraparound and refusal handling. Actual-device acceptance is separate.

`TELESCOPE_CLOUD_SOCKET_DIAGNOSTIC=true` enables an independent observer at the
sole UDP receiver, before cloning or posting an event to the actor. It retains
the 1,417-byte buffer and uses `ReadMsgUDPAddrPort` with no ancillary input or
socket option changes. Copied length and `MSG_TRUNC` distinguish a capacity hit
from an actually truncated datagram; the original length of a truncated datagram
is not reported. Fixed aggregate atomics are sampled outside actor queues every
ten seconds and once after the receiver's last update. Emit-completed counts
both accepted and declined returns, with declined also reported separately.
Default-off mode retains the existing `ReadFromUDPAddrPort` path. Neither mode
logs addresses, payloads, header fields, identifiers or native error text.
Tests cover actual localhost UDP sizes and truncation, blocked emit observation,
cancellation, the final snapshot and privacy without using the telescope.

The Docker stage runs the patched upstream packages' tests before building.
Tests use synthetic data, in-memory connections and localhost sockets, never the telescope. A green
suite or connected cloud session does not qualify physical capture, JPEG
delivery or official-app handback.
