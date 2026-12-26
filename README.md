<div align="center" width="100%">
    <img src="./public/icon.svg" width="128" alt="impila mark" />
</div>

# impila

A self-hosted Docker Compose stack manager — a fancy, easy-to-use and reactive manager for your `compose.yaml` stacks.

[impila.dev](https://impila.dev) · Built on the [Dockge](https://github.com/louislam/dockge) fork by [Louis Lam](https://github.com/louislam) (MIT, see [LICENSE](./LICENSE)). impila is a rebrand of this fork; the upstream project and its community remain the source of the original app.

> [!NOTE]
> The Docker image (`louislam/dockge`), repository links and some on-disk names still use the upstream Dockge names so existing deployments keep working. Renaming them is tracked separately.

## Brand

- **Name:** `impila`, always lowercase — from the Italian *impilare*, "to stack".
- **Mark:** Offset Panes — three 27 × 14 panes stepping 6 × 10 on a 48-unit grid with 2.4-unit cut gaps; the front pane is accent.
- **Wordmark:** lowercase system sans, `impil` at 500 and `a` at 700, tracking -0.035em.
- **Palette:** Direction A Console (`--canvas #0b0f14`, `--surface #101720`, `--ink #e6edf3`, `--accent #4cc2ff`; light theme in [DESIGN.md](./DESIGN.md)).
- **Kit:** the [brand sheet](./docs/brand/impila/brand-sheet.png), SVG lockups/marks, favicon PNGs and icon sources live in [`docs/brand/impila/`](./docs/brand/impila/). Runtime assets are in [`frontend/public/`](./public/).

## ⭐ Features

- 🧑‍💼 Manage your `compose.yaml` files
  - Create/Edit/Start/Stop/Restart/Delete
  - Update Docker Images
- ⌨️ Interactive Editor for `compose.yaml`
- 🦦 Interactive Web Terminal
- 🕷️ (1.4.0 🆕) Multiple agents support - You can manage multiple stacks from different Docker hosts in one single interface
- 🏪 Convert `docker run ...` commands into `compose.yaml`
- 📙 File based structure - impila won't kidnap your compose files, they are stored on your drive as usual. You can interact with them using normal `docker compose` commands

- 🚄 Reactive - Everything is just responsive. Progress (Pull/Up/Down) and terminal output are in real-time
- 🐣 Easy-to-use & fancy UI - If you love Uptime Kuma's UI/UX, you will love this one too

## 🔧 How to Install

Requirements:
- [Docker](https://docs.docker.com/engine/install/) 20+ / Podman
- (Podman only) podman-docker (Debian: `apt install podman-docker`)
- OS:
  - Major Linux distros that can run Docker/Podman such as:
     - ✅ Ubuntu
     - ✅ Debian (Bullseye or newer)
     - ✅ Raspbian (Bullseye or newer)
     - ✅ CentOS
     - ✅ Fedora
     - ✅ ArchLinux
  - ❌ Debian/Raspbian Buster or lower is not supported
  - ❌ Windows (Will be supported later)
- Arch: armv7, arm64, amd64 (a.k.a x86_64)

### Basic

- Default Stacks Directory: `/opt/stacks`
- Default Port: 5001

```
# Create directories for your stacks and for impila's app data
mkdir -p /opt/stacks /opt/impila
cd /opt/impila

# Download the compose.yaml
curl https://raw.githubusercontent.com/louislam/dockge/master/compose.yaml --output compose.yaml

# Start the server
docker compose up -d

# If you are using docker-compose V1 or Podman
# docker-compose up -d
```

impila is now running on http://localhost:5001

### Advanced

If you want to store your stacks in another directory, you can generate your compose.yaml file by using the following URL with custom query strings.

```
# Download your compose.yaml
curl "https://dockge.kuma.pet/compose.yaml?port=5001&stacksPath=/opt/stacks" --output compose.yaml
```

- port=`5001`
- stacksPath=`/opt/stacks`

Also, once compose is generated/downloaded, add the `PUID` and `PGID` section below to your compose `environment:` section to set stack ownership, otherwise default is `root`

```
      # Both PUID and PGID must be set for it to do anything
      - PUID=1000 # Set the stack file/dir ownership to this user
      - PGID=1000 # Set the stack file/dir ownership to this group
```

Interactive compose.yaml generator is available on the upstream Dockge service (an impila.dev generator is planned):
https://dockge.kuma.pet

### -OR-
Copy and paste your compose from the following:

If you want to store your stacks in another directory, you can change the `DOCKGE_STACKS_DIR` environment variable and volumes.

compose:
```
services:
  dockge:
    image: louislam/dockge:1
    restart: unless-stopped
    ports:
      # Host Port:Container Port
      - 5001:5001
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ./data:/app/data
        
      # If you want to use private registries, you need to share the auth file with impila:
      # - /root/.docker/:/root/.docker

      # Stacks Directory
      # Your stacks directory in the host (The paths inside container must be the same as the host)
      # ⚠️ If you did it wrong, your data could end up be written into a wrong path.
      # ✔️ CORRECT EXAMPLE: - /my-stacks:/my-stacks (Both paths match)
      # ❌ WRONG EXAMPLE: - /docker:/my-stacks (Both paths do not match)
      - /opt/stacks:/opt/stacks
    environment:
      # Tell impila where your stacks directory is
      - DOCKGE_STACKS_DIR=/opt/stacks
      # Both PUID and PGID must be set for it to do anything
      - PUID=1000 # Set the stack file/dir ownership to this user
      - PGID=1000 # Set the stack file/dir ownership to this group
```

## How to Update

```bash
cd /opt/impila
docker compose pull && docker compose up -d
```

## Development

Project layout (single package at the repository root):

- `src/` — Vue 3 client (`src/app/` is the active app)
- `server/` — Nitro v3 backend (`server/routes/` HTTP + `/ws` routes, `server/plugins/` startup/close hooks, `server/services/` auth/settings/stacks/files/terminals/agents, `server/db/` node:sqlite schema + migrations, `server/ws/` WebSocket RPC dispatch)
- `common/` — shared code and tests
- `public/` — static assets (favicons, manifest, `robots.txt`)
- `scripts/` — build, release and maintenance helpers (including `reset-password.ts` and the Go healthcheck)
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

The Docker image is multi-stage: the build stage runs `pnpm install --frozen-lockfile` and
`pnpm build`; the runtime image copies `.output/`, starts `node .output/server/index.mjs`
with `HOST=0.0.0.0` and `PORT=5001`, and keeps the console tooling from the base image.
Build it with `pnpm run build:image-local` (base image first) or
`docker build -f docker/Dockerfile .`.

Backend notes:

- The database uses Node 24's built-in `node:sqlite` (no native sqlite dependency). The
  database file is `<DOCKGE_DATA_DIR>/dockge.db` and schema migrations in
  `server/db/migrations.ts` run automatically on startup, ordered by `PRAGMA user_version`.
- Realtime traffic uses a native WebSocket RPC endpoint at `/ws` (`server/routes/ws.ws.ts`,
  envelope and dispatch in `server/ws/`). Remote Dockge agents must use the same protocol;
  old Socket.IO remote agents are not supported and all instances should be upgraded together.
- Runtime configuration (environment variables; the built server also accepts the matching
  `--port`, `--hostname`, `--dataDir`, `--stacksDir`, `--sslKey`, `--sslCert`,
  `--sslKeyPassphrase` and `--enableConsole` CLI flags):
  - `DOCKGE_PORT` / `DOCKGE_HOSTNAME` — listen port/host (mapped to Nitro's `PORT`/`HOST`;
    defaults `5001` and all interfaces). `PORT`, `HOST`, `NITRO_PORT` and `NITRO_HOST` are
    honoured too.
  - `DOCKGE_DATA_DIR` — SQLite data directory (default `./data`)
  - `DOCKGE_STACKS_DIR` — stacks directory (default `/opt/stacks`, `./stacks` on Windows)
  - `DOCKGE_ENABLE_CONSOLE=true` — enable the host console (also gated by the
    `consoleAllow` setting)
  - `DOCKGE_SSL_KEY` + `DOCKGE_SSL_CERT` — serve HTTPS/WSS;
    `DOCKGE_SSL_KEY_PASSPHRASE` decrypts an encrypted private key at startup
    (applied by the built server with `pnpm start`; the Vite dev/preview server stays HTTP
    unless TLS is configured in Vite)
  - `DOCKGE_IS_CONTAINER=1`, `DOCKGE_HIDE_LOG`, `UPTIME_KUMA_WS_ORIGIN_CHECK=bypass`,
    `TEST_CHECK_VERSION=1` — existing compatibility flags
- `pnpm reset-password` works directly against the SQLite database (no running Socket.IO
  server is needed): it resets the first user's password and the JWT secret and, when the
  server is reachable, disconnects existing browser sessions over `/ws`.

## Screenshots

Fresh screenshots of the Direction A console UI will be added here once the redesign is released. The [impila brand sheet](./docs/brand/impila/brand-sheet.png) is the current visual reference; legacy Dockge screenshots remain in the [upstream repository](https://github.com/louislam/dockge#screenshots).

<img src="./docs/brand/impila/brand-sheet.png" width="800" alt="impila brand sheet" />

## Motivations

- I have been using Portainer for some time, but for the stack management, I am sometimes not satisfied with it. For example, sometimes when I try to deploy a stack, the loading icon keeps spinning for a few minutes without progress. And sometimes error messages are not clear.
- Try to develop with ES Module + TypeScript

If you love this project, please consider giving it a ⭐.


## 🗣️ Community and Contribution

### Bug Report
Upstream Dockge tracker (until impila has its own): https://github.com/louislam/dockge/issues

### Ask for Help / Discussions
Upstream Dockge discussions: https://github.com/louislam/dockge/discussions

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
