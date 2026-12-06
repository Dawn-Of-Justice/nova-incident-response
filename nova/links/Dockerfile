# nova-links: Nova's public, read-only link service (see server.mjs). No dependencies.
FROM node:24-bookworm-slim
WORKDIR /app
COPY server.mjs render.mjs ./
USER node
ENV NODE_ENV=production
CMD ["node", "server.mjs"]
