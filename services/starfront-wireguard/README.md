# Starfront private telescope transport

This foreground process runs the official WireGuard Go implementation and its
userspace gVisor network stack. It needs no kernel TUN device, host routes, root,
or `CAP_NET_ADMIN`. The private bridge starts it in `starfront-wireguard` mode
using the WireGuard configuration and telescope IP supplied by Starfront for the
owner's hosted telescope.

| Input | Meaning |
| --- | --- |
| `WG_CONFIG_FILE` | Private regular file containing Starfront's WireGuard configuration; mode `0600` or `0400` |
| `STARFRONT_TELESCOPE_IP` | Exact RFC1918 IPv4 telescope address, covered by the peer's supplied `AllowedIPs` |
| `STARFRONT_WIREGUARD_IMAGE_PORT` | Optional `true` to also bind the image socket; default disabled |

The supervisor can decode its `STARFRONT_WIREGUARD_CONFIG_B64` runtime secret to
the private file. The binary itself reads only the file and target above. Neither
the web service nor a browser receives the configuration.

The accepted configuration has one `[Interface]` with a private key and IPv4
address, and one `[Peer]` with a public key, endpoint and `AllowedIPs`. A 32-byte
preshared key is optional. `PersistentKeepalive` defaults to 25 seconds. Supplied
MTU values are bounded and capped at 1280. DNS and listen-port directives are
validated but do not alter the host or userspace resolver; UDP binds ephemerally.
Additional peers, duplicate directives, executable hooks and unsupported fields
are rejected. Endpoint hostnames resolve through the host resolver before the
WireGuard device starts.

Regardless of the supplied subnet or default route, the WireGuard peer receives
exactly one allowed destination: the configured telescope `/32`. The forwarder
can dial only the fixed services below and has no arbitrary-destination API.

| Loopback listener | Telescope service |
| --- | --- |
| `127.0.0.1:4700` | TCP 4700 native control |
| `127.0.0.1:8081` | TCP 80 native HTTP and saved images |
| `127.0.0.1:4445` | TCP 445 native SMB |
| `127.0.0.1:32323` | TCP 32323 native ASCOM Alpaca |
| `127.0.0.1:4800` | TCP 4800 images, only when explicitly enabled |

All listeners must bind before startup succeeds. At most 32 client connections
are admitted. TCP half-close is preserved, and shutdown closes listeners and
active connections. No motion command or telescope protocol initialization is
sent by this process.

`starfront-wireguard --check-config` validates the private file and target without
DNS, UDP, TCP or telescope access. Normal startup writes fixed JSON lifecycle
records to stderr. `phase=listening` confirms local listener readiness; it does
not claim an encrypted handshake, telescope connectivity, native authorization,
safe roof state or a successful observation. The gateway must verify those states.
Errors contain fixed codes; WireGuard library logging is disabled.

The module pins the official WireGuard source at
[`b3bc704ef0ee`](https://git.zx2c4.com/wireguard-go/commit/?id=b3bc704ef0ee21a36298601a9e1e5ff90377ac52)
and uses its [documented netstack integration](https://git.zx2c4.com/wireguard-go/tree/tun/netstack/examples/http_client.go).

```sh
go test -race ./...
CGO_ENABLED=0 GOOS=linux go build -trimpath -o starfront-wireguard .
```

Tests create two actual WireGuard peers on local UDP sockets and two userspace
IP/TCP stacks. They verify the encrypted handshake, a 280 KB exact transfer and
reply through the TCP forwarder, half-close, the one-host route and loopback bind.
Other tests cover configuration validation, service exposure and redacted errors.
They use generated test keys and synthetic bytes, never a telescope. A successful
local test or build is not Starfront hardware qualification.
