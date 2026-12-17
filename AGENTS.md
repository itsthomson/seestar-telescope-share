# Working on Seestar Share

- Read docs/SPEC.md before changing product behavior. Keep its implemented/pending claims aligned with the code.
- Default to simulator mode. Never fabricate real telemetry, previews, weather, or successful hardware operations.
- Never commit credentials. Telescope credentials stay at the persistent gateway; the web application holds a separate gateway credential.
- Every mutation needs authenticated identity, server-side authorization, same-origin validation, and a validated input shape.
- Preserve atomic single-controller leases, monotonic generations, payload-bound idempotency keys, and durable command outcomes.
- A network timeout is an unknown physical outcome. Reconcile it; do not replay a movement command automatically.
- Unknown or stale roof safety is unsafe for a new observing job. Keep observatory roof operation outside the application.
- A viewer must not gain control by manipulating the UI or request payload. Application membership and hosting audience are independent.
- Run the domain/API tests and production build after functional changes. Add regression tests for concurrency, authorization, or live-control changes.
- No live telescope actions during tests, CI, preview, or ordinary development. Hardware acceptance is an explicit, recorded operation on the configured device.
