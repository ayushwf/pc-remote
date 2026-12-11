# syntax=docker/dockerfile:1
#
# PC Remote server image: REST API + WebSocket relay + the phone web app (PWA), on PostgreSQL.
#
# Build from the REPOSITORY ROOT (the server bundles code from shared/ and serves web/):
#   docker build -f server/Dockerfile -t pc-remote-server .
#
# Required at runtime: DATABASE_URL (postgresql://...), JWT_SECRET (32+ random characters) and
# WEB_ORIGIN (the https:// address of the app; Render/Railway addresses are detected).
# Pending database migrations are applied every time the container starts.

ARG NODE_VERSION=26.13.1

# ---- base: Node.js + OpenSSL and CA certificates (used by Prisma's migration engine)
FROM node:${NODE_VERSION}-slim AS base
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# ---- toolchain: compilers for native modules (only used if no prebuilt binary matches)
FROM base AS toolchain
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
# Prisma generates a client for one database provider. This placeholder URL only selects
# PostgreSQL while building; nothing connects to it.
ENV DATABASE_URL=postgresql://build:build@localhost:5432/build \
    CHECKPOINT_DISABLE=1
# Manifests first, so dependency layers are cached until package.json/package-lock.json change.
# Every workspace manifest is copied because npm validates the whole workspace set.
COPY package.json package-lock.json tsconfig.base.json ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY web/package.json web/
COPY agent/package.json agent/
# The server's postinstall step runs `prisma generate`, which needs the schema.
COPY server/prisma server/prisma
COPY server/prisma.config.ts server/

# ---- deps: production dependencies of the server only (no dev tools, no web/agent packages)
FROM toolchain AS deps
RUN npm ci --omit=dev --workspace @pc-remote/server --no-audit --no-fund \
 && mkdir -p server/node_modules

# ---- build: bundle the server and build the phone app
FROM toolchain AS build
RUN npm ci --workspace @pc-remote/server --workspace @pc-remote/web --no-audit --no-fund
COPY shared shared
COPY server server
COPY web web
RUN npm run build --workspace @pc-remote/server \
 && npm run build --workspace @pc-remote/web

# ---- runtime
FROM base AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8080 \
    SERVE_WEB=true \
    WEB_DIST_DIR=/app/web/dist \
    CHECKPOINT_DISABLE=1
COPY --from=deps /app/node_modules /app/node_modules
COPY --from=deps /app/server/node_modules /app/server/node_modules
COPY --from=build /app/server/package.json /app/server/prisma.config.ts /app/server/
COPY --from=build /app/server/prisma /app/server/prisma
COPY --from=build /app/server/dist /app/server/dist
COPY --from=build /app/web/dist /app/web/dist
WORKDIR /app/server
# The official image's unprivileged user; the app never writes to its own files.
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# Apply pending migrations, then replace the shell with Node so it receives SIGTERM directly.
CMD ["sh", "-c", "/app/node_modules/.bin/prisma migrate deploy && exec node dist/index.js"]
