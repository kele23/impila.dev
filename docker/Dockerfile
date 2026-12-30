############################################
# Base runtime: Node 24, Docker CLI and console tooling
############################################
FROM node:24-bookworm-slim AS base

# Console tooling: bash-completion powers Tab completion in the web terminal
# (see docker/console.bashrc); keep it in sync with the MainTerminal work.
RUN apt update && apt install --yes --no-install-recommends \
    curl \
    ca-certificates \
    gnupg \
    unzip \
    dumb-init \
    bash-completion \
    && install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/debian/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg \
    && chmod a+r /etc/apt/keyrings/docker.gpg \
    && echo \
         "deb [arch=\"$(dpkg --print-architecture)\" signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian \
         \"$(. /etc/os-release && echo \"$VERSION_CODENAME\")\" stable" | \
         tee /etc/apt/sources.list.d/docker.list > /dev/null \
    && apt update \
    && apt --yes --no-install-recommends install \
         docker-ce-cli \
         docker-compose-plugin \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g tsx@4 pnpm@11.28.5

COPY docker/console.bashrc /etc/dockge-console.bashrc
RUN printf '\n# Added by impila image: see /etc/dockge-console.bashrc\nif [ -f /etc/dockge-console.bashrc ]; then\n    . /etc/dockge-console.bashrc\nfi\n' >> /etc/bash.bashrc

############################################
# Healthcheck binary
############################################
FROM golang:1.21.4-bookworm AS build_healthcheck

WORKDIR /app
COPY ./scripts/healthcheck.go ./scripts/healthcheck.go
RUN go build -o ./scripts/healthcheck ./scripts/healthcheck.go

############################################
# Build
############################################
FROM base AS build
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# pnpm reads pnpm-workspace.yaml (allowBuilds) to run native install scripts.
# node-pty ships prebuilds for Node 24; no toolchain needed (SQLite is built into Node).
# Development dependencies are required by the Vite + Nitro build.
RUN pnpm install --frozen-lockfile --store-dir /tmp/pnpm-store
COPY index.html ./
COPY src ./src
COPY server ./server
COPY public ./public
COPY common ./common
COPY vite.config.ts nitro.config.ts tsconfig.json tsconfig.app.json ./
# Release tag injected by the release workflow; empty for local/unreleased builds.
ARG IMPILA_RELEASE_VERSION=""
ENV IMPILA_RELEASE_VERSION=${IMPILA_RELEASE_VERSION}
RUN pnpm build

############################################
# Main image
############################################
FROM base AS release
WORKDIR /app
ARG IMPILA_RELEASE_VERSION=""
ENV IMPILA_RELEASE_VERSION=${IMPILA_RELEASE_VERSION}
# The container stays root by design. Under rootless Docker, container UID 0 is
# mapped to the unprivileged host user, and the user-owned socket, data and stack
# bind mounts appear root-owned inside. See compose.rootless.yaml and README
# "Rootless Docker (recommended)". Rootful setups are flagged by the app.
COPY --chown=node:node --from=build_healthcheck /app/scripts/healthcheck /app/scripts/healthcheck
COPY --from=build /app/.output /app/.output
COPY --chown=node:node package.json ./package.json
COPY --chown=node:node scripts/self-update-helper.mjs ./scripts/self-update-helper.mjs
COPY --chown=node:node docker/console.bashrc /etc/dockge-console.bashrc
RUN mkdir ./data

# It is just for safety, as by default it is disabled in the latest Node.js now.
# See https://github.com/microsoft/node-pty/issues/630#issuecomment-1987212447
ENV UV_USE_IO_URING=0
# Nitro listens on HOST/PORT; IMPILA_HOSTNAME/IMPILA_PORT and IMPILA_SSL_* are mapped onto them at runtime.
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
