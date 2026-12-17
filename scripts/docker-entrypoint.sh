#!/bin/sh
set -eu
# Railway mounts volumes only at runtime, with root ownership. Drop privileges
# after preparing this service's data directory; never run the web app as root.
if [ "$(id -u)" = "0" ]; then
  mkdir -p /data
  chown -R node:node /data
  exec gosu node "$0" "$@"
fi
# Explicit, one-time deployment-administrator acceptance only. The helper waits
# for this server, validates its activation window and durably claims before any
# control request. Ordinary development, tests and CI never set this UUID.
if [ -n "${HARDWARE_ACCEPTANCE_OPERATION_ID:-}" ]; then
  node /app/scripts/hardware-acceptance.mjs &
fi
if [ "${NIGHTLY_OBSERVING_ENABLED:-false}" = "true" ]; then
  (while :; do node /app/scripts/nightly-observing.mjs || true; sleep 30; done) &
fi
exec "$@"
