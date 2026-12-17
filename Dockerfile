FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json .npmrc ./
RUN npm ci --include=dev --include=optional --no-audit --no-fund

FROM dependencies AS builder
COPY . .
RUN npm run build

FROM node:24-bookworm-slim AS runner
WORKDIR /app
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 HOSTNAME=0.0.0.0 PORT=3000 DB_PATH=/data/seestar.sqlite OBSERVATORY_MODE=simulator LIVE_CONTROL_ENABLED=false
RUN apt-get update && apt-get install -y --no-install-recommends gosu ca-certificates && rm -rf /var/lib/apt/lists/* && mkdir -p /data && chown node:node /data
COPY --from=builder --chown=node:node /app/.next/standalone ./
COPY scripts/docker-entrypoint.sh /usr/local/bin/seestar-entrypoint
RUN chmod 755 /usr/local/bin/seestar-entrypoint
EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/seestar-entrypoint"]
CMD ["node", "server.js"]
