# syntax=docker/dockerfile:1
# Multi-stage production image for browsed console (control plane + web UI + WS-RFB proxy).
# Build context: console/
#   docker build -f console/Dockerfile -t ghcr.io/davidliyutong/browsed-console:dev console

ARG NODE_VERSION=24
ARG PNPM_VERSION=12.8.1

# ---------------------------------------------------------------------------
# Shared build toolchain stage (installs pnpm once for web-build & server-build)
# ---------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-slim AS pnpm-base
ARG PNPM_VERSION
RUN npm install -g "pnpm@${PNPM_VERSION}"

# ---------------------------------------------------------------------------
# Stage 1: Build the React/Kumo SPA (web/ -> /src/web/dist)
# ---------------------------------------------------------------------------
FROM pnpm-base AS web-build
WORKDIR /src/web
COPY web/package.json web/pnpm-lock.yaml* web/pnpm-workspace.yaml* ./
RUN if [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile; else pnpm install; fi
COPY web/ ./
RUN pnpm build

# ---------------------------------------------------------------------------
# Stage 2: Bundle the Node/Hono control plane (server/ -> /src/server/dist/server.mjs)
# ---------------------------------------------------------------------------
FROM pnpm-base AS server-build
WORKDIR /src/server
COPY server/package.json server/pnpm-lock.yaml* server/pnpm-workspace.yaml* ./
RUN if [ -f pnpm-lock.yaml ]; then pnpm install --frozen-lockfile; else pnpm install; fi
COPY server/ ./
RUN pnpm build

# ---------------------------------------------------------------------------
# Stage 3: Minimal non-root runtime (strictly Unix-socket listener, zero TCP ports)
# ---------------------------------------------------------------------------
FROM node:${NODE_VERSION}-slim AS runtime

LABEL org.opencontainers.image.title="browsed-console" \
      org.opencontainers.image.description="browsed control plane, web UI, and WS-RFB proxy" \
      org.opencontainers.image.source="https://github.com/davidliyutong/browsed" \
      org.opencontainers.image.url="https://github.com/davidliyutong/browsed" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app

ENV NODE_ENV=production \
    STATIC_DIR=/app/static \
    DATA_DIR=/data \
    LISTEN_SOCKET=/run/console/http.sock \
    SOCKETS_DIR=/run/browsers \
    TRANSFERS_DIR=/var/lib/browsed/transfers

# Pre-create mountpoints owned by node (1000:1000) so Docker named volumes
# inherit non-root ownership on first initialization.
RUN install -d -o node -g node -m 0755 /app /data /run/browsers /var/lib/browsed/transfers \
    && install -d -o node -g node -m 0770 /run/console

COPY --from=server-build --chown=node:node /src/server/dist/ /app/
COPY --from=web-build --chown=node:node /src/web/dist/ /app/static/

USER node

VOLUME ["/data"]

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "const http=require('node:http');const req=http.get({socketPath:process.env.LISTEN_SOCKET||'/run/console/http.sock',path:'/api/health'},res=>process.exit(res.statusCode===200?0:1));req.on('error',()=>process.exit(1));req.setTimeout(3000,()=>{req.destroy();process.exit(1);});"]

CMD ["node", "/app/server.mjs"]
