FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY self-host/package*.json ./self-host/
COPY worker/package*.json ./worker/
COPY client/package*.json ./client/
RUN npm --prefix self-host ci && npm --prefix worker ci && npm --prefix client ci
COPY self-host ./self-host
COPY worker ./worker
COPY client ./client
COPY LICENSE ./
RUN npm --prefix client run build && npm --prefix self-host run build

FROM node:24-bookworm-slim
LABEL org.opencontainers.image.licenses="AGPL-3.0-only"
WORKDIR /app/self-host
ENV NODE_ENV=production PORT=8788 DATA_DIR=/data MIGRATIONS_DIR=/app/worker/migrations CLIENT_DIR=/app/client/dist
COPY self-host/package*.json ./
RUN npm ci --omit=dev && mkdir /data && chown node:node /data
COPY --from=build /app/self-host/dist ./dist
COPY --from=build /app/worker/migrations /app/worker/migrations
COPY --from=build /app/client/dist /app/client/dist
USER node
EXPOSE 8788
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD node -e "fetch('http://127.0.0.1:8788/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/supervisor.mjs"]
