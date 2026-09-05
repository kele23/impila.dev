############################################
# Healthcheck Binary
############################################
ARG BASE_IMAGE=louislam/dockge:base
FROM louislam/dockge:build-healthcheck AS build_healthcheck

############################################
# Build
############################################
FROM ${BASE_IMAGE} AS build
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# pnpm reads pnpm-workspace.yaml (allowBuilds) to run native install scripts.
# node-pty and @louislam/sqlite3 ship prebuilds for node 22; no toolchain needed.
RUN pnpm install --frozen-lockfile --prod --store-dir /tmp/pnpm-store

############################################
# ⭐ Main Image
############################################
FROM ${BASE_IMAGE} AS release
WORKDIR /app
COPY --chown=node:node --from=build_healthcheck /app/extra/healthcheck /app/extra/healthcheck
COPY --from=build /app/node_modules /app/node_modules
COPY --chown=node:node . .
RUN mkdir ./data


# It is just for safe, as by default, it is disabled in the latest Node.js now.
# Read more:
# - https://github.com/sagemathinc/cocalc/issues/6963
# - https://github.com/microsoft/node-pty/issues/630#issuecomment-1987212447
ENV UV_USE_IO_URING=0

VOLUME /app/data
EXPOSE 5001
HEALTHCHECK --interval=60s --timeout=30s --start-period=60s --retries=5 CMD extra/healthcheck
ENTRYPOINT ["/usr/bin/dumb-init", "--"]
CMD ["tsx", "./backend/index.ts"]

############################################
# Mark as Nightly
############################################
FROM release AS nightly
RUN pnpm run mark-as-nightly
