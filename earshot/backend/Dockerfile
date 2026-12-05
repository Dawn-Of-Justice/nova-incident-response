# Earshot backend. Node runs the TypeScript directly (type stripping), so there is no build step.
# Secrets are never in the image: they come from Secret Manager at start-up (src/secrets.ts).

FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    PORT=3001 \
    EARSHOT_DB_PATH=/data/earshot.sqlite

WORKDIR /app

# Dependencies first, so code changes don't reinstall them. @discordjs/opus may fetch a prebuilt
# binary; if it cannot, prism-media falls back to opusscript (pure JavaScript).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY tsconfig.json ./
COPY src ./src

# The SQLite database lives on a mounted persistent disk.
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]

USER node
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "src/index.ts"]
