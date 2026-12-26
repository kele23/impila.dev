############################################
# Healthcheck Binary
############################################
# The fork base image (docker/Base.Dockerfile) carries pnpm, the console
# tooling and bash-completion. It is NOT the upstream louislam/dockge:base.
# Build it locally first: see "pnpm run build:image-local" below.
ARG BASE_IMAGE=dockge-fork:base
FROM louislam/dockge:build-healthcheck AS build_healthcheck

############################################
# Build
############################################
FROM ${BASE_IMAGE} AS build
ARG BASE_IMAGE
# Fail fast with an actionable message if the upstream base image is used:
# it only ships npm, which used to surface as a bare "pnpm: not found".
RUN if ! command -v pnpm >/dev/null 2>&1; then \
        echo "ERROR: pnpm is missing from BASE_IMAGE=${BASE_IMAGE}." >&2; \
        echo "Build the fork base first: docker build -f docker/Base.Dockerfile -t dockge-fork:base ." >&2; \
        echo "or run the whole local build: pnpm run build:image-local" >&2; \
        exit 1; \
    fi
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# pnpm reads pnpm-workspace.yaml (allowBuilds) to run native install scripts.
# node-pty ships prebuilds for node 24; no toolchain needed (SQLite is built into Node).
# Development dependencies are required by the Vite + Nitro build.
RUN pnpm install --frozen-lockfile --store-dir /tmp/pnpm-store
COPY index.html ./
COPY src ./src
COPY server ./server
COPY public ./public
COPY common ./common
COPY vite.config.ts nitro.config.ts tsconfig.json tsconfig.app.json ./
RUN pnpm build

############################################
# ⭐ Main Image
############################################
FROM ${BASE_IMAGE} AS release
WORKDIR /app
COPY --chown=node:node --from=build_healthcheck /app/scripts/healthcheck /app/scripts/healthcheck
COPY --from=build /app/.output /app/.output
COPY --chown=node:node package.json ./package.json
COPY --chown=node:node docker/console.bashrc /etc/dockge-console.bashrc
RUN mkdir ./data


# It is just for safe, as by default, it is disabled in the latest Node.js now.
# Read more:
# - https://github.com/sagemathinc/cocalc/issues/6963
# - https://github.com/microsoft/node-pty/issues/630#issuecomment-1987212447
ENV UV_USE_IO_URING=0
# Nitro listens on HOST/PORT; the runtime maps DOCKGE_HOSTNAME/DOCKGE_PORT
# (and DOCKGE_SSL_*) onto them so the legacy environment keeps working.
ENV HOST=0.0.0.0
ENV PORT=5001

VOLUME /app/data
EXPOSE 5001
HEALTHCHECK --interval=60s --timeout=30s --start-period=60s --retries=5 CMD scripts/healthcheck
ENTRYPOINT ["/usr/bin/dumb-init", "--"]
CMD ["node", ".output/server/index.mjs"]

############################################
# Mark as Nightly
############################################
FROM release AS nightly
COPY scripts/mark-as-nightly.ts ./scripts/mark-as-nightly.ts
COPY --from=build /app/node_modules/dayjs ./node_modules/dayjs
RUN pnpm run mark-as-nightly
