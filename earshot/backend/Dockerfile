# Earshot backend. Node runs the TypeScript directly (type stripping), so there is no build step
# for the backend. The dashboard frontend (earshot/frontend) is built in its own stage into plain
# static files that the backend serves.
# Secrets are never in the image: they come from Secret Manager at start-up (src/secrets.ts).
#
# The build context must hold the backend's files plus two extra folders, `frontend/` (a copy of
# earshot/frontend) and `fixtures/` (the two alert-*.json files from the repository's fixtures/):
# deploy/deploy.sh and deploy/stage-context.sh assemble exactly that. A plain `docker build .`
# in earshot/backend does not have them.

FROM node:24-bookworm-slim AS dashboard
WORKDIR /frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend ./
RUN npm run build

FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    PORT=3001 \
    EARSHOT_DB_PATH=/data/earshot.sqlite \
    DASHBOARD_PORT=8080 \
    DASHBOARD_HOST=127.0.0.1

WORKDIR /app

# Dependencies first, so code changes don't reinstall them. @discordjs/opus may fetch a prebuilt
# binary; if it cannot, prism-media falls back to opusscript (pure JavaScript).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY tsconfig.json ./
COPY src ./src
# The dashboard's static files, and the alerts its "replay test alert" button sends.
COPY --from=dashboard /frontend/dist ./public
COPY fixtures ./fixtures

# The SQLite database lives on a mounted persistent disk.
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]

USER node
# Only the webhook port. The dashboard (DASHBOARD_PORT, 8080) listens on the loopback address
# inside the container and is deliberately not exposed: on the VM the container shares the
# host's network (--network host), so it is reachable only from the VM itself, over an SSH tunnel.
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/index.ts"]
