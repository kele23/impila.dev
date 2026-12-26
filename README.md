<div align="center" width="100%">
    <img src="./public/icon.svg" width="128" alt="impila mark" />
</div>

# impila

A self-hosted Docker Compose stack manager — a fancy, easy-to-use and reactive manager for your `compose.yaml` stacks.

[impila.dev](https://impila.dev) · Built on [Dockge](https://github.com/louislam/dockge) by [Louis Lam](https://github.com/louislam) (MIT, see [LICENSE](./LICENSE)). impila is a rebrand of this fork; the upstream project and its community remain the source of the original app.

> [!NOTE]
> The Docker image is published as `ghcr.io/kele23/impila.dev`. Environment variables use the `IMPILA_` prefix (renamed from the upstream `DOCKGE_` names, with no fallback); some on-disk and protocol names still use the upstream Dockge names (`data/dockge.db`, `x-dockge` YAML key, `isManagedByDockge`) so existing stacks keep working.

## Brand

- **Name:** `impila`, always lowercase — from the Italian *impilare*, "to stack".
- **Mark:** Offset Panes — three 27 × 14 panes stepping 6 × 10 on a 48-unit grid with 2.4-unit cut gaps; the front pane is accent.
- **Wordmark:** lowercase system sans, `impil` at 500 and `a` at 700, tracking -0.035em.
- **Palette:** Direction A Console (`--canvas #0b0f14`, `--surface #101720`, `--ink #e6edf3`, `--accent #4cc2ff`; light theme in [DESIGN.md](./docs/DESIGN.md)).
- **Kit:** the [brand sheet](./docs/brand/impila/brand-sheet.png), SVG lockups/marks, favicon PNGs and icon sources live in [`docs/brand/impila/`](./docs/brand/impila/). Runtime assets are in [`public/`](./public/).

## ⭐ Features

- 🧑‍💼 Manage your `compose.yaml` files
  - Create/Edit/Start/Stop/Restart/Delete
  - Update Docker Images
- ⌨️ Interactive Editor for `compose.yaml`
- 🦦 Interactive Web Terminal
- 🔌 MCP server - expose stacks, files, containers and bounded exec to MCP clients over Streamable HTTP with scoped API tokens (see [docs/MCP.md](./docs/MCP.md))
- 🕸️ Master-master peer mesh - Pair impila nodes with a one-time link or code and manage their stacks and terminals from one UI through an application-encrypted tunnel (see [docs/PEERING.md](./docs/PEERING.md))
- 🏪 Convert `docker run ...` commands into `compose.yaml`
- 📙 File based structure - impila won't kidnap your compose files, they are stored on your drive as usual. You can interact with them using normal `docker compose` commands

- 🚄 Reactive - Everything is just responsive. Progress (Pull/Up/Down) and terminal output are in real-time
- 🐣 Easy-to-use & fancy UI - If you love Uptime Kuma's UI/UX, you will love this one too

## 🔧 How to Install

Requirements:
- [Docker](https://docs.docker.com/engine/install/) 20+ / Podman
- (Podman only) podman-docker (Debian: `apt install podman-docker`)
- OS: major Linux distros able to run Docker/Podman (Ubuntu, Debian Bullseye or newer, Raspbian, CentOS, Fedora, ArchLinux); Docker Desktop on Windows/macOS works for the web UI, but impila needs access to the Docker socket
- Arch: amd64, arm64

Rootless Docker is recommended for new Linux installs: the daemon, impila and its stacks then run under your unprivileged user account. The dashboard reports the daemon mode and warns when Docker is running as root.

### Rootless Docker (recommended)

The repository includes a bootstrap script and a dedicated compose profile. Rootless Docker must be installed for the unprivileged user who will own impila; the script never calls `sudo` and prints the exact root commands when packages are missing.

Requirements: Linux with cgroup v2, enabled unprivileged user namespaces, an `/etc/subuid` and `/etc/subgid` range for your user, `newuidmap`/`newgidmap` (the `uidmap` package; `shadow-utils` on Fedora/RHEL), the Docker CLI, and a systemd user session. Docker Desktop and Podman are not supported by this profile.

```bash
git clone https://github.com/kele23/impila.dev.git
cd impila.dev

# One-time root package install. Debian/Ubuntu (Docker apt repository):
sudo apt-get update
sudo apt-get install -y docker-ce-rootless-extras docker-ce-cli uidmap
# Fedora/RHEL (Docker dnf repository): docker-ce-rootless-extras docker-ce-cli shadow-utils

# Preflight, install/start rootless Docker, enable linger, validate it and write .env.rootless
./scripts/setup-rootless.sh

# Use the rootless daemon for this shell and start impila
export DOCKER_HOST="unix:///run/user/$(id -u)/docker.sock"
docker compose --env-file .env.rootless -f compose.rootless.yaml up -d
```

Open http://localhost:5001 and create the admin account on the first run. The script is idempotent; it checks the host prerequisites, installs or reuses rootless Docker, enables linger, verifies that the daemon reports `rootless`, runs `hello-world`, and confirms that a container process runs under an unprivileged host UID. It writes `.env.rootless` with the socket path and user-owned `data` and `stacks` directories (override with `--data-dir`, `--stacks-dir` and `--env-file`). Use `--dry-run` to preview, `--skip-smoke` to skip container/network checks (for example offline), and `--upstream` to install the static rootless binaries from `https://get.docker.com/rootless` when no distro package is available. Run `./scripts/setup-rootless.sh --help` for all options.

**Why `user: "0:0"` in the rootless profile?** Rootless Docker maps container UID 0 to the unprivileged host user, so your socket, data and stack files appear root-owned inside the container. Keeping namespace root is what lets impila use the user-owned socket and write stack files, while the processes on the host remain your normal account, never host root. `compose.rootless.yaml` mounts only the rootless socket, keeps the console off, sets `no-new-privileges`, and does not set `PUID`/`PGID` (chown would move files to a subordinate UID). Never mount `/var/run/docker.sock` in this profile.

Rootless limits to know about: publishing ports below 1024 requires additional configuration (publish higher ports); if container networking or port publishing fails, install `slirp4netns` or `pasta` for your distribution. Linger must stay enabled for the daemon to start at boot without an active login. Passkeys still require a secure context (HTTPS or localhost). The dashboard shows `rootless`, `rootful`, `unavailable` or `unknown` for the detected Docker daemon, and the server logs the same result at startup. For updates, use `docker compose --env-file .env.rootless -f compose.rootless.yaml pull` followed by `up -d` with the same `DOCKER_HOST`.

Already running on rootful Docker? [Migrating from rootful to rootless Docker](./docs/ROOTLESS-MIGRATION.md) walks through adding a rootless node, pairing the nodes and moving stacks one at a time with rollback.

### Docker Compose (published image)

- Default stacks directory: `/opt/stacks`
- Default port: `5001`

```bash
mkdir -p /opt/stacks /opt/impila
cd /opt/impila

# Download the compose file (or copy compose.yaml from this repository)
curl -fsSL https://raw.githubusercontent.com/kele23/impila.dev/main/compose.yaml -o compose.yaml

# Start impila (pulls ghcr.io/kele23/impila.dev:latest)
docker compose up -d
```

Open http://localhost:5001 and create the admin account on the first run.

### Build from source with Docker

```bash
git clone https://github.com/kele23/impila.dev.git
cd impila.dev

# Build the image from docker/Dockerfile and start it
docker compose -f compose.build.yaml up -d --build
```

Published images support `linux/amd64` and `linux/arm64`.

### docker run

```bash
docker run -d --name impila --restart unless-stopped \
  -p 5001:5001 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v impila-data:/app/data \
  -v /opt/stacks:/opt/stacks \
  -e IMPILA_STACKS_DIR=/opt/stacks \
  ghcr.io/kele23/impila.dev:latest
```

### Configuration

- **Stacks directory**: the host path and the container path must be identical (for example `/opt/stacks:/opt/stacks`) and `IMPILA_STACKS_DIR` must match. Never map different paths (e.g. `/docker:/my-stacks`).
- **Data**: `./data:/app/data` stores the SQLite database (`dockge.db`) and settings.
- **Host console**: `IMPILA_ENABLE_CONSOLE=true` enables the web console (a root shell inside the container with the mounted Docker socket — use with care).
- **Port and host**: `IMPILA_PORT` (default `5001`) and `IMPILA_HOSTNAME`; the container exposes port `5001`.
- **HTTPS/WSS**: `IMPILA_SSL_KEY`, `IMPILA_SSL_CERT` and `IMPILA_SSL_KEY_PASSPHRASE` (for an encrypted private key).
- **Passkeys**: passkey sign-in requires a secure context (HTTPS or localhost). By default the RP ID is the request hostname and only the same origin is accepted; behind a reverse proxy set `IMPILA_WEBAUTHN_ORIGINS` (comma-separated, e.g. `https://impila.example.com`), optionally `IMPILA_WEBAUTHN_RP_ID` (e.g. `example.com`) and `IMPILA_WEBAUTHN_RP_NAME`. After the first passkey is enrolled, password login is disabled until an admin resets the credentials; recovery codes and the CLI `pnpm reset-password` are the fallbacks.
 - **Stack ownership**: `PUID` and `PGID` set the owner of stack files created by impila in rootful setups. Leave them unset in rootless mode: stack files already belong to your host user and chown would move them to a subordinate UID.
- **Private registries**: mount `/root/.docker/:/root/.docker`.

### Users, roles and tags

Admins manage accounts, one-time invite links, tags and per-user permissions from the **Users** page. Only admins create tags or change a stack's tags. A regular user only sees stacks on assigned instances whose tags have a **View** grant; stack operations, file edits and terminals require **Manage**, and creating a stack requires every chosen tag to have **Create**. The same grants scope personal API tokens/MCP tools, and MCP token scopes can only narrow access. Grant **View** if a user should inspect a stack without operating it.

Example `compose.yaml`:

```yaml
services:
  impila:
    image: ghcr.io/kele23/impila.dev:latest
    restart: unless-stopped
    ports:
      - "5001:5001"
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ./data:/app/data
      - /opt/stacks:/opt/stacks
    environment:
      - IMPILA_STACKS_DIR=/opt/stacks
      # - IMPILA_ENABLE_CONSOLE=true
      # - PUID=1000
      # - PGID=1000
```

## How to Update

```bash
cd /opt/impila
docker compose pull && docker compose up -d
```

For a source build: `git pull && docker compose -f compose.build.yaml up -d --build`.

For a rootless install (with `DOCKER_HOST` set as shown above):

```bash
docker compose --env-file .env.rootless -f compose.rootless.yaml pull
docker compose --env-file .env.rootless -f compose.rootless.yaml up -d
```

## Development

Project layout (single package at the repository root):

- `src/` — Vue 3 client (`src/app/` is the active app)
- `server/` — Nitro v3 backend (`server/routes/` HTTP + WebSocket routes for `/ws`, `/ws/peer`, `/api/peer/pair` and `/mcp`; `server/plugins/` startup/close hooks; `server/services/` auth/settings/stacks/files/terminals/peers; `server/peer/` node crypto, encrypted peer tunnel and manager; `server/db/` node:sqlite schema + migrations; `server/ws/` WebSocket RPC dispatch)
- `common/` — shared code and tests
- `public/` — static assets (favicons, manifest, `robots.txt`)
 - `scripts/` — build, release and maintenance helpers (including `setup-rootless.sh`, `reset-password.ts` and the Go healthcheck)
- `docs/` — design, planning and contribution documents

Requirements: Node.js >= 24 and pnpm 11.

```bash
pnpm install
pnpm dev        # single Vite + Nitro dev server on :5000 (UI, /api and WebSocket same-origin)
pnpm test
pnpm lint
pnpm check-ts
pnpm build      # client + Nitro server -> .output/
pnpm preview    # serve the production build
pnpm start      # run the production server: node .output/server/index.mjs
```

The Docker image is self-contained in `docker/Dockerfile` (multi-stage: Node 24 base with the
Docker CLI and console tooling, a Go healthcheck binary, the `pnpm install` + `pnpm build`
stage, and a release stage that copies `.output/` and starts `node .output/server/index.mjs`
with `HOST=0.0.0.0` and `PORT=5001`). Build it with
`docker build -f docker/Dockerfile -t ghcr.io/kele23/impila.dev:latest .` (or
`pnpm run build:image-local`), then run `docker compose up -d`; or build and run from source
with `docker compose -f compose.build.yaml up -d --build`. Images for `linux/amd64` and
`linux/arm64` are published to `ghcr.io/kele23/impila.dev` by `.github/workflows/docker.yml`
on `main` and `v*` tags.

Backend notes:

- The database uses Node 24's built-in `node:sqlite` (no native sqlite dependency). The
  database file is `<IMPILA_DATA_DIR>/dockge.db` and schema migrations in
  `server/db/migrations.ts` run automatically on startup, ordered by `PRAGMA user_version`.
- Realtime traffic uses a native WebSocket RPC endpoint at `/ws` (`server/routes/ws.ws.ts`,
  envelope and dispatch in `server/ws/`). Paired nodes connect through `/ws/peer` and pair
  through `POST /api/peer/pair`; every peer frame is application-layer encrypted and nodes must
  run the compatible peer protocol (v1). Legacy password-based agents and Socket.IO are removed;
  upgrade all nodes together. See [docs/PEERING.md](./docs/PEERING.md).
- Migration v3 (`peer-mesh`) adds the node identity, peer and invite tables and drops the legacy
  `agent` table (old agent rows and passwords are not migrated; re-pair the nodes).
- MCP: a stateless Streamable HTTP server at `/mcp` with hashed personal access tokens
  (`read`/`write`/`admin` scopes, managed from the account menu), 25 stack/file/container
  tools, per-token rate limits and an `mcp_audit` table. See [docs/MCP.md](./docs/MCP.md).
  The v1 endpoint manages the local instance only; mesh peers are not reachable through MCP yet.
- Runtime configuration (environment variables; the built server also accepts the matching
  `--port`, `--hostname`, `--dataDir`, `--stacksDir`, `--sslKey`, `--sslCert`,
  `--sslKeyPassphrase` and `--enableConsole` CLI flags):
  - `IMPILA_PORT` / `IMPILA_HOSTNAME` — listen port/host (mapped to Nitro's `PORT`/`HOST`;
    defaults `5001` and all interfaces). `PORT`, `HOST`, `NITRO_PORT` and `NITRO_HOST` are
    honoured too.
  - `IMPILA_DATA_DIR` — SQLite data directory (default `./data`)
  - `IMPILA_STACKS_DIR` — stacks directory (default `/opt/stacks`, `./stacks` on Windows)
  - `IMPILA_ENABLE_CONSOLE=true` — enable the host console (also gated by the
    `consoleAllow` setting)
  - `IMPILA_SSL_KEY` + `IMPILA_SSL_CERT` — serve HTTPS/WSS;
    `IMPILA_SSL_KEY_PASSPHRASE` decrypts an encrypted private key at startup
    (applied by the built server with `pnpm start`; the Vite dev/preview server stays HTTP
    unless TLS is configured in Vite)
  - `IMPILA_IS_CONTAINER=1`, `IMPILA_HIDE_LOG`, `UPTIME_KUMA_WS_ORIGIN_CHECK=bypass`,
    `TEST_CHECK_VERSION=1` — existing compatibility flags
- `pnpm reset-password` works directly against the SQLite database (no running impila server
  is needed): it resets the first user's password and the JWT secret and, when the server is
  reachable, disconnects existing browser sessions over `/ws`.

## Screenshots

Fresh screenshots of the Direction A console UI will be added here once the redesign is released. The [impila brand sheet](./docs/brand/impila/brand-sheet.png) is the current visual reference; legacy Dockge screenshots remain in the [upstream repository](https://github.com/louislam/dockge#screenshots).

<img src="./docs/brand/impila/brand-sheet.png" width="800" alt="impila brand sheet" />

## Motivations

- I have been using Portainer for some time, but for the stack management, I am sometimes not satisfied with it. For example, sometimes when I try to deploy a stack, the loading icon keeps spinning for a few minutes without progress. And sometimes error messages are not clear.
- Try to develop with ES Module + TypeScript

If you love this project, please consider giving it a ⭐.


## 🗣️ Community and Contribution

### Bug Report
Issue tracker: https://github.com/kele23/impila.dev/issues

### Ask for Help / Discussions
Discussions: https://github.com/kele23/impila.dev/discussions

### Translation
If you want to translate impila into your language, please read the [Translation Guide](./src/lang/README.md)

### Create a Pull Request

Be sure to read the [guide](./docs/CONTRIBUTING.md), as we don't accept all types of pull requests and don't want to waste your time.

## FAQ

#### "impila"?

"impila" is the Italian imperative of *impilare*, "to stack", and it is always written in lowercase. The origin of the upstream name "Dockge" is described in the [upstream FAQ](https://github.com/louislam/dockge#faq).

#### Can I manage a single container without `compose.yaml`?

The main objective of impila is to try to use the docker `compose.yaml` for everything. If you want to manage a single container, you can just use Portainer or Docker CLI.

#### Can I manage existing stacks?

Yes, you can. However, you need to move your compose file into the stacks directory:

1. Stop your stack
2. Move your compose file into `/opt/stacks/<stackName>/compose.yaml`
3. In impila, click the " Scan Stacks Folder" button in the top-right corner's dropdown menu
4. Now you should see your stack in the list

#### Is impila a Portainer replacement?

Yes or no. Portainer provides a lot of Docker features. While impila is currently only focusing on docker-compose with a better user interface and better user experience.

If you want to manage your container with docker-compose only, the answer may be yes.

If you still need to manage something like docker networks, single containers, the answer may be no.

#### Can I install both impila and Portainer?

Yes, you can.

## Others

impila is built on top of [Compose V2](https://docs.docker.com/compose/migrate/). `compose.yaml`  also known as `docker-compose.yml`.
