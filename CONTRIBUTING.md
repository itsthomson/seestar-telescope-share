# Contributing to Seestar Share

Feature ideas and bug reports are welcome in Issues. Describe what you tried, what you expected and what happened. For security or safety concerns, follow [SECURITY.md](SECURITY.md) privately.

## Run the simulator

Use Node 24.14 or later in the 24 series and Python 3.11 or newer. Fork the repository, create a branch and install dependencies with `npm ci`. In a fresh checkout, create an ignored local configuration once.

```sh
mkdir -p .data
(
  set -C
  umask 077
  cat > .env.local <<ENV
OBSERVATORY_MODE=simulator
LIVE_CONTROL_ENABLED=false
NIGHTLY_OBSERVING_ENABLED=false
OWNER_EMAIL=observer@example.invalid
APP_ORIGIN=http://localhost:3000
DB_PATH=$PWD/.data/simulator.sqlite
PORTAL_AUTH_KEY=$(node -p 'require("node:crypto").randomBytes(32).toString("hex")')
ENV
)
npm run db:generate
npm run auth:portal -- --show
npx next dev --hostname localhost
```

Open http://localhost:3000 and use the local shared password printed in your private terminal. Keep both passwords out of screenshots and logs. If you already have an environment file, use a fresh checkout for simulation. Leave gateway, hardware acceptance and telescope credentials unset.

## Send a change

Read [the specification](docs/SPEC.md) and update it alongside behavior changes. Add regression tests for authorization, concurrency and control changes. Keep simulator data clearly labeled. Treat a control timeout as an unknown outcome and never retry motion automatically. Block new jobs on stale or unknown roof safety.

```sh
npm test
npm run test:gateway
python3 -m unittest discover -s services/bridge -p 'test_*.py'
python3 -m unittest discover -s scripts -p 'test_import_openngc.py'
npm run typecheck
npm run build
npm run test:smoke
```

Include generated migrations with schema changes. Open a pull request describing the change and the checks you ran. Use synthetic examples and omit operational records. The owner reviews changes before deployment. Contributions and CI must never operate a physical telescope.
