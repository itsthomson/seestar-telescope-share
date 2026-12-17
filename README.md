# Seestar Share

A shared browser control room for a Seestar S30 Pro. One observer controls the telescope while others watch, join the queue and explore saved photos.

Start in simulator mode. You can develop and test without a telescope, bridge or cloud account. See [Contributing](CONTRIBUTING.md) for setup and [Security](SECURITY.md) for private reporting.

- [Product specification](docs/SPEC.md)
- [Railway deployment](docs/RAILWAY.md)
- [Gateway API and verification](docs/GATEWAY.md)
- [Private bridge operation](docs/BRIDGE.md)
- [Catalog sources](docs/CATALOG-SOURCES.md) and [photograph credits](docs/IMAGE-CREDITS.md)

## Architecture

Next.js standalone on Node 24 serves the console and authenticated API. Its dedicated SQLite volume stores users, sessions, leases, captures and audit history. A second Railway service runs the authenticated Python gateway, `seestar_alp` and the selected private transport. `TELESCOPE_TRANSPORT=starfront-wireguard` uses a userspace WireGuard forwarder restricted to the telescope's single private IP; the existing cloud transport remains a separate explicit mode. Unrestricted telescope ports stay on the bridge's loopback interfaces. Provider configuration is supplied through Railway runtime secrets, with no new host or kernel VPN privileges and no browser credential-entry flow.

The public portal asks for a name and one shared password. Every browser gets a distinct operator session, so observers can queue and take turns without personal accounts. The supplied name appears on the controller card and in the queue. A separate private password protects owner access at `/owner/login`. Seestar credentials stay at the private bridge; portal sign-in never calls Seestar or exposes its account details.

The console provides Observe, Gallery and Activity views, plus owner-only Access settings; control leases and queue; owner takeover and stop recovery; bounded captures; idempotency and an audit trail. Observatory-wide roof checks run automatically. Unknown, stale or unsafe roof telemetry blocks observing.

## Develop

Requirements: Node 24.14+, npm and Python 3.11+.

```sh
npm ci
npm run db:generate
npm run dev
```

For local development, set `OWNER_EMAIL`, `APP_ORIGIN=http://localhost:3000`, a persistent `DB_PATH` and a random `PORTAL_AUTH_KEY` of at least 32 characters in an ignored `.env.local`. Production can derive its recovery encryption key from the existing private `GATEWAY_TOKEN`. The generated shared and owner passwords persist in SQLite as verification hashes and an encrypted recovery pair. Simulator mode does not require a telescope connection. Do not use a Seestar account password for portal access.

An existing deployment owner migrates through `/owner/access`, reveals the generated pair, then signs in with the private owner password. That closes the old-session recovery path. Share the ordinary portal URL and shared password with observers; keep the owner password private. See [RAILWAY.md](docs/RAILWAY.md) for deployment and recovery details.

For a fresh local database or administrator recovery with a private database copy and its matching encryption key, run `npm run auth:portal -- --show` in the source checkout. This explicitly prints the portal and owner passwords to that administrator's terminal; never run it in CI, application startup or shared logs. Without `--show` it reveals nothing.

```sh
npm test
npm run test:gateway
python3 -m unittest discover -s services/bridge -p 'test_*.py' -v
npm run typecheck
npm run build
npm run test:smoke
```

Migrations apply at runtime when the database opens. Production requires one replica and a persistent `/data` volume for each service. Configure Railway settings explicitly; `docs/railway.example.json` is a reference, not an auto-discovered deployment file.

## License

[MIT](LICENSE) covers original project code. Catalog data, images, vendored code and upstream patch material retain their respective licenses. See [third-party notices](NOTICE.md).
