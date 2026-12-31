# impila

A self-hosted Docker Compose stack manager for home labs and small teams.

[impila.dev](https://impila.dev)

## Why impila

At home I run a few small computers and servers on local machines. For a long time I looked for a system that would let me manage Docker at home the way I wanted. [Dockge](https://github.com/louislam/dockge) helped me for a while, but it wasn't enough: its interface and some of its workflows felt dated, and it had no built-in answer for multiple machines, users or agents. So I built impila: I kept the file-based approach I liked and added a modern UI, real multi-user support, a native peer mesh, a managed HTTPS gateway and the tooling I was missing.

## What it supports

### Multiple instances from one place

impila can pair independent instances ("nodes") with each other and manage the stacks and terminals of every granted node from a single UI.

- **Master-master peer mesh** - pair nodes from the **Nodes** page with a one-time link or code. Invites expire after 10 minutes, are single-use and never transmit or store a password or a shared account.
- **LAN discovery, QR and auto-pair** - nodes advertise themselves on the LAN with a signed UDP beacon (default port 5355) and can be paired from a QR code, from the nearby-nodes list or automatically at startup with `IMPILA_PEER_INVITE`.
- **Verified pairing** - both nodes derive the same short SAS code, which you compare over a trusted channel before trusting the link (for example in person, over a call or over another known-good channel).
- **Per-node permissions** - every peer is granted only the `read`, `write` or `admin` scopes you choose, and you can change or revoke them at any time. User access is also scoped per instance.
- **Encrypted tunnel** - every frame exchanged between paired nodes is authenticated and encrypted at the application layer (Ed25519, X25519, ChaCha20-Poly1305), even over plain `ws://`/`http://`. Use TLS/WSS as an additional layer of defense.
- **Move stacks between nodes** - from a stack's actions menu, stop the stack on one node, move it to another paired node and remove the source. By default only text files are copied (binary or larger files block the move); enable **Copy local stack data** to stream all files and folders under the stack directory (up to 1 GiB and 5000 entries), including binary and large files for relative bind mounts such as `./data`. When both nodes support migration v2 (current impila), the move instead snapshots the stack directory and its named Docker volumes, restores them on the target and removes the source; the source can be kept as a clone. Older peers fall back to the text-only/file-copy path above. Images, networks and absolute bind mounts are not moved; remote endpoints need the `admin` peer scope.
- **Node identity** - each node has a stable ID and fingerprint backed by keys stored only in its data directory. Deleting or replacing that directory creates a new identity, and existing peers will reject it until it is paired again.

See [docs/PEERING.md](./docs/PEERING.md) for the full protocol and operations guide. The mesh covers node pairing, LAN discovery, QR pairing, auto-pair, stacks, files, compose editing and terminals, and MCP clients can route node-aware tools to paired peers with the optional `node` argument; MCP settings tools stay local-only and redact secrets.

### Managed gateway (HTTPS and load balancing)

impila includes a per-node gateway stack managed by impila and powered by Caddy: publish Compose services and custom upstreams by hostname or dedicated port without editing compose files or adding host-port mappings.

- **Publish services** - the admin **Gateway** page (`/gateway`) lists every publication as a logical flow. Pick a stack service and target port, then a hostname or a dedicated port from the port pool; impila discovers the running replicas, updates the upstream list and reloads Caddy without restarting containers. Custom upstreams proxy explicit `host:port` targets such as devices on the LAN.
- **HTTPS** - hostname routes get managed ACME certificates (HTTP-01 or TLS-ALPN) or static certificates; HSTS is on by default and `trustedProxies` is opt-in. DNS records are not managed and DNS-01 is not supported. The shared certificate store replicates across paired gateways.
- **Across paired nodes** - publish a service running on one node through another node's gateway (entry/backend routes); shared hostname routes join every participating node over the encrypted peer data plane (QUIC with a WebSocket fallback) and balance traffic with weighted round robin. Port routes stay local-only.
- **Gateway-aware moves and placement** - stacks marked movable in compose (`x-impila.movable` or the `impila.movable` label on every service, with stateless mounts, at least two live replicas and an alternative healthy target) are moved or drained through a gateway-aware flow that retracts and drains source routes, health-gates destination routes and rolls back on failure. Opt-in placement in **Ops -> Placement** previews ranked destination nodes using Ops capacity thresholds (disabled by default), executes the move after confirmation, records placement audit runs and alerts on refusals/failures; the stack Ops tab shows marker/guard eligibility and placement actions. Automatic rebalancing is a separate opt-in policy in the same tab (disabled by default): triggered when the local node exceeds its thresholds, it moves at most the configured number of marked stacks per pass to a destination whose pressure clearly improves, with per-stack cooldowns, lock/operation checks, plan recomputation before each move, automatic-trigger audit/alerts and a run-now action.
- **Health and balancing** - active health checks plus passive failure handling, weighted round robin or least connections, and optional health checks off for apps that answer 401 on `/`. No sticky sessions or autoscaling.
- **Automation and limits** - routes and settings are available through `gateway_*` MCP tools and API tokens with the right scopes. HTTP(S)/WebSocket traffic only. See [docs/GATEWAY.md](./docs/GATEWAY.md) for roles, TLS, settings and the verification checklist; the two-node flow (pairing, backend/entry publication, Pebble ACME and HTTPS checks) is exercised in CI by the harness in [e2e/gateway/](./e2e/gateway/README.md).

### MCP server

impila ships a [Model Context Protocol](https://modelcontextprotocol.io/) server over Streamable HTTP at `/mcp`, so MCP clients can inspect and operate stacks with a scoped personal access token.

- **OAuth 2.1** - OAuth-capable MCP clients can discover the authorization server, register dynamically, sign in with an impila account on the consent page and use short-lived access tokens with rotating refresh tokens; personal access tokens remain supported.
- **Scoped tokens** - tokens start with `imp_`, are shown only once, stored as SHA-256 hashes and expire after 30, 90 or 365 days (or never). Scopes are hierarchical: `read`, `write`, `admin`.
- **55 stack, file, container, node, gateway, ops and settings tools** - list this node and paired peers, inspect stacks, services, logs and stats; read and write files; deploy, save, start, stop, restart and update stacks; and run bounded commands. `admin` is required for destructive actions such as `docker compose down`, stack deletion, `stack_exec` and allowlisted settings updates; `settings_get` returns redacted settings.
- **Safe by default** - MCP always requires a token, even when normal authentication is disabled, and tokens inherit the owner's instance and tag grants. Per-token rate limits apply and calls are recorded in the `mcp_audit` table.
- **Local and paired nodes** - tools run on the local instance by default. `nodes_list` lists paired peers available to the token's user, and any node-aware tool accepts `node` to run on that peer through the encrypted tunnel; token scopes, instance/tag grants and per-peer scopes are enforced.

### Security for small teams

- **Accounts, roles and invites** - admins create users, one-time invite links, tags and per-user permissions. There is no shared admin password.
- **Passkeys (WebAuthn)** - sign in with a passkey, with recovery codes and a CLI password reset (`pnpm reset-password`) as fallbacks. Enrolling the first passkey disables password login until an admin resets the credentials.
- **Fine-grained authorization** - a regular user sees only stacks on assigned instances whose tags have a **View** grant; operations, file edits and terminals require **Manage**; creating a stack requires **Create** on every chosen tag. API tokens and MCP tools inherit these grants, and token scopes can only narrow them.
- **Hardened deployment** - the rootless Docker profile is recommended, the container runs with `no-new-privileges`, the host console is off by default and HTTPS/WSS is supported natively.
- **Session and deployment hardening** - login JWTs expire after `IMPILA_SESSION_TTL_HOURS` (default 7 days), carry a server-side session id (`auth_session` in SQLite), and are revoked immediately by logout, per-session revocation from the account **Sessions** dialog, password changes, user disable/credential reset, and `pnpm reset-sessions` (or the `resetAllSessions` admin RPC, which also rotates the signing secret). Admins can list and revoke sessions for any user; revoking another user's session requires step-up. OAuth/MCP tokens are tied to the user's auth_version and cannot survive these resets; personal API tokens remain standalone until revoked or expired. Upgrading from an older version signs browser sessions out once because legacy tokens lack a session id. Browser security headers are sent on every response; see [docs/HARDENING.md](./docs/HARDENING.md) for the threat model, audit findings and the loopback/Tailscale/reverse-proxy recipe.
- **HTTPS and passkey origins** - serve TLS directly or put impila behind a reverse proxy and configure the allowed WebAuthn origins/RP ID explicitly.

### Day-to-day stack management

- Create, edit, start, stop, restart, update and delete stacks from the UI.
- Interactive Monaco editor for `compose.yaml` with schema completion, diagnostics and formatting.
- The admin **Console** page (Administration → Console) opens the privileged host console with reconnect, clear/search/copy controls, responsive layout and explicit admin-only, loading, offline, disabled (env/settings) and step-up states. It is the only place where Dockge-aware Tab completion is active (`TerminalConsole mode="console"`): pressing Tab shows stacks, the current stack's services, compose subcommands and flags in an inline accessible popup — Tab/Enter or click accepts, Up/Down wraps, Shift+Tab cycles back, Esc closes — and any fallback, error, empty, timeout or shared-console case forwards Tab to native shell completion (`bash-completion`, `docker` and the `dc` alias). Container, combined and log terminals always send Tab natively with no completion RPC or tracking.
- Completion limits: the tracker follows bash/readline input sent by this client, so history recall (Up/Down), native completion, Shift+Tab, unknown control sequences, unclosed quotes/backslash/heredocs/operators, full-screen programs (alternate screen) and joins with prior terminal content disable the popup until a fresh prompt (Enter outside a continuation; use Ctrl+C after native completion or history recall inside a multi-line continuation). Compound multi-line constructs (`if ...; then`, `for/while/until/select ...; do`, `case ... in`, `{`, `[[`) are not detected by the continuation scanner, so avoid completion inside them; ANSI-C `$'...'` escapes are handled. The host console also requires the shell's own process group in the foreground (Linux `/proc/<pid>/stat`; other platforms fall back to native Tab), which can still allow completion while a shell builtin reads stdin (`read`, `select`) or after `exec`; foreground programs like `python` or `cat` keep native completion. A shared console with more than one connected client falls back at query time, and any terminal output cancels an open popup; replacement applies only while the tracked line/cursor match the query.
- Convert `docker run ...` commands into a `compose.yaml`.
- File-based layout: impila does not hide your compose files, they stay on your disk under the stacks directory and work with plain `docker compose` commands too.
- Scan the stacks folder to adopt existing stacks; progress for pull/up/down and terminal output are streamed in real time.

### Backups and snapshots

- Snapshot a stack's compose files and named Docker volumes with a manifest and per-part checksums; the stack is stopped briefly while data is captured.
- Back up to the local node or to a paired node over the encrypted peer tunnel (no third-party cloud required); list, delete and restore snapshots from the stack menu.
- Schedule daily or weekly backups per stack in your timezone with retention (last N plus daily/weekly/monthly buckets), run history and live progress; backup status is shown on the stack list and stack page.
- Restore always creates a new stack (never overwrites the original) and verifies every part while extracting.
- Move stacks between nodes with their named volumes (when both nodes support migration v2), optionally keeping the source as a clone, or drain the local node stack by stack. Host-port conflicts on the target are checked first: moves that would collide with a running stack are blocked until the published port is remapped (literal ports in compose or single-variable host ports through the target stack `.env`, validated on the target with source-resolved values), and drain can apply per-stack remaps from its dry-run. Duplicate Traefik/Caddy hostnames are reported as non-blocking warnings, and a failed move-v2 restarts a source it stopped only when the target definitively did not start (if the target state is uncertain the source is left stopped and the error says so). Stacks with enabled gateway routes use the gateway-aware flow (movable marker and guard, route retraction/drain, destination health gate and rollback); see [docs/GATEWAY.md](./docs/GATEWAY.md).
- Ops page: choose the local or a paired machine to inspect its capacity, host-port map with live-observed container ports, ingress hostnames and duplicate-host warnings, and to manage alerts through webhook, Telegram and email/SMTP channels (backup failures/staleness, disk/store space, unhealthy containers, offline nodes, available Impila self-updates, pre-update backup and self-update failures, placement/gateway-move refusals and failures, log rotation failures, auto-sleep failures) with channel configuration, per-channel test buttons and saved history, the update policy overview, opt-in prune hygiene, opt-in container log rotation (generated Compose logging override for managed stacks, compliance status and an explicit apply that recreates only non-compliant running stacks), opt-in auto-sleep of idle stacks (disabled by default global idle gate plus per-stack policy opt-in, stop-only with manual wake and fail-closed activity/stat checks), and opt-in gateway placement (threshold settings, stack preview with guard/candidate facts, execute after confirmation and placement history) with automatic rebalancing controls (enable, interval, cooldown, max moves per pass, run-now, last run status and automatic history badge; off by default, local-node only, fail-closed and per-stack cooldown). Alert channel secrets are encrypted at rest using a 0600 key file in the data directory (back it up with the database). Stack-scoped update policies (including auto-sleep opt-in), published ports, gateway placement eligibility/actions and ops activity live in the stack workspace's Ops tab; local-only settings are clearly gated when a peer is selected.
- Self-update for the Impila container from the Ops page: check the container's own image for a newer build on its schedule (off by default), optionally apply it automatically, or update on demand. Impila launches a short-lived helper container that pulls the image and recreates the Impila container with its environment, ports, mounts, networks and labels unchanged, restoring the previous container if the new one fails to start; the outcome is shown after the restart.

## Compare impila

impila is one option among several. This table lists only verified facts; "Not asserted here" means the point is outside the scope of this comparison, not that the feature is absent. See [impila.dev/compare](https://impila.dev/compare/) for the detailed comparison and each project's own documentation for current details.

| | impila | Dockge | Portainer CE |
| --- | --- | --- | --- |
| Focus | Self-hosted Docker Compose stack manager for home labs and small teams | Self-hosted Docker Compose stack manager | Broad Docker and Kubernetes management (environments, stacks) |
| License | MIT | MIT | zlib |
| Multiple hosts | Native peer mesh with an encrypted tunnel, per-node read/write/admin scopes, SAS pairing and stack moves | Multiple agents (since 1.4.0) | Environments and agents |
| Users and roles | Accounts, roles, tags and per-user instance/tag grants | No multi-user roles | Basic CE users; paid Business Edition adds roles |
| Passkeys (WebAuthn) | Built in | Not built in | Not asserted here |
| AI / MCP access | Built-in MCP server at `/mcp` (Streamable HTTP, OAuth 2.1 or personal access tokens, scoped, node-aware, 55 tools) | No built-in MCP server | Separate MCP server using an API key |
| HTTPS gateway | Managed Caddy gateway with automatic HTTPS and cross-node routes | Not built in | Not asserted here |
| Stacks | `compose.yaml` files on disk (default `/opt/stacks`), web editor, terminal, scan existing stacks | Compose stacks managed from the web UI | Stacks from the UI or Git |
| Single containers, networks and other Docker objects | Out of scope; impila is Compose-first and can run alongside Portainer | Compose scope | Covered by Portainer's broader Docker/Kubernetes management |

Dockge is a separate MIT-licensed project. Portainer Community Edition is free and zlib-licensed, with a paid Business Edition that adds roles.

- [Home lab guides](https://impila.dev/guides/) — DNS with Caddy, MCP access, multiple hosts, rootless Docker and backups
- [Compare impila with Dockge and Portainer](https://impila.dev/compare/)
- [impila FAQ](https://impila.dev/faq/)
- [llms.txt for AI assistants](https://impila.dev/llms.txt) and [llms-full.txt](https://impila.dev/llms-full.txt)
- [Try the live demo](https://impila.dev/demo/)

## Screenshots

**Dashboard** - host health, stack status and node summary.

![impila dashboard](./docs/screenshots/dashboard.png)

**Stack workspace** - services, live terminal, the compose editor and per-stack ops (update policy, auto-sleep opt-in, published ports, activity).

![impila stack services](./docs/screenshots/stack-services.png)

![impila compose editor](./docs/screenshots/stack-editor.png)

**Nodes** - pair instances and manage them from the same UI.

![impila nodes](./docs/screenshots/nodes.png)

## Quick start

Requirements:
- [Docker](https://docs.docker.com/engine/install/) 20+ or Podman (with `podman-docker`)
- OS: major Linux distributions able to run Docker/Podman (Ubuntu, Debian Bullseye or newer, Raspbian, CentOS, Fedora, ArchLinux). Docker Desktop on Windows/macOS works for the web UI, but impila needs access to the Docker socket.
- Architecture: `amd64`, `arm64`
- Browser with WebSocket and WebAuthn support for passkeys

### Rootless Docker (recommended)

Rootless Docker keeps the daemon, impila and its stacks under your unprivileged user account. The dashboard reports the detected daemon mode and warns when Docker is running as root.

The repository includes a bootstrap script and a dedicated compose profile. Rootless Docker must be installed for the unprivileged user who will own impila; the script never calls `sudo` and prints the exact root commands when packages are missing.

Requirements: Linux with cgroup v2, enabled unprivileged user namespaces, an `/etc/subuid` and `/etc/subgid` range for your user, `newuidmap`/`newgidmap` (the `uidmap` package; `shadow-utils` on Fedora/RHEL), the Docker CLI and a systemd user session. Docker Desktop and Podman are not supported by this profile.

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

Open http://localhost:5001 and create the admin account on the first run. The script is idempotent: it checks the host prerequisites, installs or reuses rootless Docker, enables linger, verifies that the daemon reports `rootless`, runs `hello-world` and confirms that a container process runs under an unprivileged host UID. It writes `.env.rootless` with the socket path and user-owned `data` and `stacks` directories (override with `--data-dir`, `--stacks-dir` and `--env-file`). Use `--dry-run` to preview, `--skip-smoke` to skip container/network checks (for example offline) and `--upstream` to install the static rootless binaries from https://get.docker.com/rootless when no distro package is available. Run `./scripts/setup-rootless.sh --help` for all options.

**Why `user: "0:0"` in the rootless profile?** Rootless Docker maps container UID 0 to your unprivileged host user, so your socket, data and stack files appear root-owned inside the container. Keeping namespace root lets impila use the user-owned socket and write stack files while the processes on the host remain your normal account, never host root. `compose.rootless.yaml` mounts only the rootless socket, keeps the console off, sets `no-new-privileges` and does not set `PUID`/`PGID` (chown would move files to a subordinate UID). Never mount `/var/run/docker.sock` in this profile.

Rootless limits: publishing ports below 1024 requires extra configuration (publish higher ports); if container networking or port publishing fails, install `slirp4netns` or `pasta`. Linger must stay enabled for the daemon to start at boot without an active login. Passkeys still require a secure context (HTTPS or localhost).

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

### Build from source with Docker

```bash
git clone https://github.com/kele23/impila.dev.git
cd impila.dev

# Build the image from docker/Dockerfile and start it
docker compose -f compose.build.yaml up -d --build
```

Published images support `linux/amd64` and `linux/arm64`.

## Configuration

### Compose example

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
      # - PUID=1000
      # - PGID=1000
      # - IMPILA_ENABLE_CONSOLE=true
```

Rules to keep in mind:

- **Stacks directory** - the host path and container path must be identical (for example `/opt/stacks:/opt/stacks`) and `IMPILA_STACKS_DIR` must match. Never map different paths (for example `/docker:/my-stacks`).
- **Data** - `./data:/app/data` stores the SQLite database, settings and the node identity keys. Back it up and keep it private: it contains the private keys used by the peer mesh.
- **Compatibility** - the database file is still named `dockge.db` and stack files may keep the legacy `x-dockge` key, so existing stacks and tooling keep working. Environment variables use the `IMPILA_` prefix.
- **Private registries** - mount `/root/.docker/:/root/.docker` to reuse Docker credentials.
- **Exposure** - prefer publishing the port on loopback (`127.0.0.1:5001:5001`) and reaching impila via Tailscale or a TLS reverse proxy; do not expose the raw port to untrusted networks. See [docs/HARDENING.md](./docs/HARDENING.md).

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `IMPILA_PORT` | `5001` | HTTP listen port |
| `IMPILA_HOSTNAME` | all interfaces | HTTP listen host |
| `IMPILA_DATA_DIR` | `./data` (`/app/data` in the container) | SQLite data directory |
| `IMPILA_STACKS_DIR` | `/opt/stacks` (`./stacks` on Windows) | Stacks directory |
| `IMPILA_BACKUP_DIR` | `<dataDir>/backups` | Directory of the local snapshot/backup store |
| `IMPILA_SNAPSHOT_HELPER_IMAGE` | image of the running impila container | Helper image used for volume tar capture/restore (must contain `tar`) |
| `IMPILA_ENABLE_CONSOLE` | off | Enable the web host console (a root shell inside the container with the Docker socket; use with care) |
| `IMPILA_SSL_KEY` + `IMPILA_SSL_CERT` | off | Serve HTTPS/WSS |
| `IMPILA_SSL_KEY_PASSPHRASE` | - | Decrypt an encrypted TLS private key at startup |
| `IMPILA_SESSION_TTL_HOURS` | `168` (7 days) | Login session lifetime in hours (1–8760); expired sessions must sign in again |
| `IMPILA_WEBAUTHN_ORIGINS` | same origin | Comma-separated allowed origins for passkeys behind a reverse proxy |
| `IMPILA_WEBAUTHN_RP_ID` | request hostname | WebAuthn relying-party ID (for example `example.com`) |
| `IMPILA_WEBAUTHN_RP_NAME` | `impila` | WebAuthn relying-party display name |
| `IMPILA_PUBLIC_URL` | request origin | Canonical public origin for MCP OAuth metadata, redirects and token audience (set this behind a reverse proxy, for example `https://impila.example.com`) |
| `IMPILA_PEER_DISCOVERY` | on | Signed UDP LAN discovery for nearby nodes (`false` disables it) |
| `IMPILA_PEER_DISCOVERY_PORT` | `5355` | UDP port used to announce and listen for discovery beacons |
| `IMPILA_PEER_INVITE` | - | Pairing link consumed at startup (single-use, remembered after success) |
| `IMPILA_PEER_URL` | saved node URL | Reachable base URL advertised to peers and sent when consuming the startup invite |
| `PUID` / `PGID` | - | Owner of stack files created by impila in rootful setups; leave unset in rootless mode |

The built server also accepts matching CLI flags: `--port`, `--hostname`, `--dataDir`, `--stacksDir`, `--sslKey`, `--sslCert`, `--sslKeyPassphrase`, `--enableConsole`, `--peerDiscovery`, `--peerDiscoveryPort`, `--peerInvite`, `--peerUrl`, `--publicUrl` and `--sessionTtlHours`.

Compatibility flags still recognized: `IMPILA_IS_CONTAINER=1`, `IMPILA_HIDE_LOG`, `UPTIME_KUMA_WS_ORIGIN_CHECK=bypass`, `TEST_CHECK_VERSION=1`.

### HTTPS example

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
      - ./certs:/certs:ro
    environment:
      - IMPILA_STACKS_DIR=/opt/stacks
      - IMPILA_SSL_KEY=/certs/key.pem
      - IMPILA_SSL_CERT=/certs/cert.pem
      # - IMPILA_SSL_KEY_PASSPHRASE=change-me
```

### Passkeys behind a reverse proxy

Passkeys require a secure context (HTTPS or localhost). By default the RP ID is the request hostname and only the same origin is accepted.

```yaml
environment:
  - IMPILA_WEBAUTHN_ORIGINS=https://impila.example.com
  - IMPILA_WEBAUTHN_RP_ID=example.com
  - IMPILA_WEBAUTHN_RP_NAME=impila
```

After the first passkey is enrolled, password login is disabled until an admin resets the credentials. Recovery codes and the CLI `pnpm reset-password` are the fallbacks.

### MCP client example

Create a personal access token from the account menu (**API tokens**), then point a Streamable HTTP MCP client at `/mcp`:

```json
{
  "mcpServers": {
    "impila": {
      "type": "http",
      "url": "https://impila.example.com/mcp",
      "headers": {
        "Authorization": "Bearer imp_..."
      }
    }
  }
}
```

The token travels in the `Authorization` header and is never accepted as a query parameter; use HTTPS whenever impila is reachable from other machines. See [docs/MCP.md](./docs/MCP.md) for all tools, scopes and limits.

OAuth-capable clients can omit the static token and use the standard discovery flow instead: `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server` advertise the endpoints, registration is at `/oauth/register`, the browser opens `/oauth/authorize` (which redirects to the `/oauth/consent` page after sign-in), and tokens/revocation live at `/oauth/token` and `/oauth/revoke`. Set `IMPILA_PUBLIC_URL` to the external origin when impila sits behind a reverse proxy.

### Pairing nodes

1. On one node open the **Nodes** page and create an invite, choosing the permissions granted to the joining node and confirming its base URL.
2. On the other node scan the invite QR code (it opens `/pair` and prefills the form), use a nearby discovered node, or use **Pair a node** with the pairing link or the node URL and pairing code (valid for 10 minutes, single use).
3. Compare the SAS code shown on both nodes over a trusted channel, then adjust permissions or revoke the peer from the **Nodes** page whenever needed.

To pair a node at startup, set `IMPILA_PEER_INVITE` (or `--peerInvite`) to the pairing link; the node consumes it once and remembers it. Set `IMPILA_PEER_URL` (or `--peerUrl`) when the node's reachable URL is not already saved.

LAN discovery sends signed UDP beacons on port 5355 every 5 seconds; unpaired nodes appear under **Nearby nodes** for administrators and paired nodes refresh their dial addresses automatically. On a Docker bridge network multicast/broadcast is usually isolated: use host networking, publish UDP 5355 with a working L2 path, or disable discovery (`IMPILA_PEER_DISCOVERY=false`) and pair with a link. Discovery metadata is public (node ID, name, version, URL, keys and fingerprint); pairing still requires a one-time invite.

See [docs/PEERING.md](./docs/PEERING.md) for details on identity, scopes and revocation.

## How to update

```bash
cd /opt/impila
docker compose pull && docker compose up -d
```

### Automatic self-update (Docker image)

When Impila runs from its published image with the Docker socket mounted (the provided
Compose files already do this), administrators can enable self-update in **Ops →
Self-update**:

- **Automatic checks** pulls the container's own image (for example
  `ghcr.io/kele23/impila.dev:latest`) on the configured interval and compares its image ID
  with the running one. **Apply updates automatically** recreates the container as soon as a
  newer image is found; leave it off to only see the update notice in the Ops page.
- **Check for updates** and **Update now** run the same flow manually. The update is
  admin-only and uses the same access controls as the other Ops actions.
- The update runs in a detached helper container launched from the current Impila image, so
  it survives the restart of Impila. The helper renames and stops the old container, creates
  and starts the replacement with the inspected configuration (image replaced, container
  hostname/MAC refreshed, Docker Compose labels kept in sync), verifies it stays running and
  only then removes the old container. If creation or startup fails, the old container is
  restored and restarted, and the failure is recorded for the Ops page. The previous image
  stays on disk so you can roll back by pinning it in your Compose file.
- **Back up local stacks before updating** (on by default) snapshots every local managed stack
  into the local backup store before the helper starts, using the existing snapshot format
  (stack directory including compose and `.env`, plus declared named volumes). A failed
  required snapshot aborts the update with a clear error and a pre-update backup failure alert;
  backups are skipped when disabled, when there are no local stacks, or when no local backup
  store is configured. The last three pre-update snapshot generations per stack are retained;
  restore them from the stack's snapshots like any other backup. Impila's own compose project
  and data directory, `global.env`, unmanaged projects and the managed gateway stack are not
  included, and the backup store must be on a persistent mount that survives container
  replacement.
- Alerts (webhook, Telegram or email/SMTP, configured in **Ops → Alerts**) report an available Impila update once per
  target image digest per cooldown window, a failed pre-update backup and a failed Impila
  update (the payload notes when the previous container was restored); update attempts and pre-update backups are
  also recorded in Ops activity.

Requirements and limits: Impila must run in a Docker container whose image is a tagged
reference pulled from a registry (not a digest-pinned image, bare image ID or local build
without a registry digest), the container must include the
`/app/scripts/self-update-helper.mjs` helper (all published images do), the Docker socket
must be bind-mounted, and the container must not use `AutoRemove`. Mounting the data
directory lets the helper report the update outcome after the restart; without it the Ops
page still shows the new running state but not the last result (and pre-update backup state
lives in the data directory). Self-update is unavailable
when running from source. Images are pulled with the Docker daemon's registry credentials,
so mounting `~/.docker` works for private registries. The first upgrade to a version that
includes this feature still has to be done manually.

For a source build: `git pull && docker compose -f compose.build.yaml up -d --build`.

For a rootless install (with `DOCKER_HOST` set as shown above):

```bash
docker compose --env-file .env.rootless -f compose.rootless.yaml pull
docker compose --env-file .env.rootless -f compose.rootless.yaml up -d
```

## Users, roles and tags

Admins manage accounts, one-time invite links, tags and per-user permissions from the **Users** page. Only admins create tags or change a stack's tags. A regular user only sees stacks on assigned instances whose tags have a **View** grant; stack operations, file edits and terminals require **Manage**, and creating a stack requires every chosen tag to have **Create**. The same grants scope personal API tokens and MCP tools, and MCP token scopes can only narrow access. Grant **View** if a user should inspect a stack without operating it.

## Development

Project layout (the app is a single package at the repository root; the public website lives in `site/`):

- `src/` - Vue 3 client (`src/app/` is the active app)
- `server/` - Nitro v3 backend (`server/routes/` HTTP + WebSocket routes for `/ws`, `/ws/peer`, `/api/peer/pair` and `/mcp`; `server/plugins/` startup/close hooks; `server/services/` auth/settings/stacks/files/terminals/peers; `server/peer/` node crypto, encrypted peer tunnel and manager; `server/db/` node:sqlite schema + migrations; `server/ws/` WebSocket RPC dispatch)
- `common/` - shared code and tests
- `public/` - static assets (favicons, manifest, `robots.txt`)
- `scripts/` - build, release and maintenance helpers (including `setup-rootless.sh`, `reset-password.ts` and the Go healthcheck)
- `e2e/gateway/` - optional two-node Docker Compose harness for the managed gateway (Impila nodes, Pebble ACME, client checks); see [e2e/gateway/README.md](./e2e/gateway/README.md)
- `docs/` - design, planning and contribution documents
- `site/` - public impila.dev website and Cloudflare Worker demo (see `site/README.md`)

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

The Docker image is self-contained in `docker/Dockerfile` (multi-stage: Node 24 base with the Docker CLI and console tooling, a Go healthcheck binary, the `pnpm install` + `pnpm build` stage, and a release stage that copies `.output/` and starts `node .output/server/index.mjs` with `HOST=0.0.0.0` and `PORT=5001`). Build it with `docker build -f docker/Dockerfile -t ghcr.io/kele23/impila.dev:latest .` (or `pnpm run build:image-local`), then run `docker compose up -d`; or build and run from source with `docker compose -f compose.build.yaml up -d --build`. Images for `linux/amd64` and `linux/arm64` are published to `ghcr.io/kele23/impila.dev` by `.github/workflows/docker.yml` on `main`, `v*` tags and bare semver tags.

The managed gateway image in `gateway/Dockerfile` (Caddy 2.11.9 plus the Impila modules) is published to `ghcr.io/kele23/impila-gateway` by `.github/workflows/gateway-image.yml` on `main` and `v*`/bare semver release tags. Release builds of the Impila image receive the git tag version through the `IMPILA_RELEASE_VERSION` build arg and pin the default gateway image to the matching tag; unreleased builds fall back to `:latest`. Impila checks the gateway module's config schema/version handshake at startup and reconcile; see [docs/GATEWAY.md](./docs/GATEWAY.md) for overrides and the upgrade path, and [docs/CONTRIBUTING.md](./docs/CONTRIBUTING.md) for Docker-based Go module commands. The optional multi-node e2e harness in `e2e/gateway/` runs in `.github/workflows/gateway-e2e.yml` on release tags, manual dispatch and gateway/harness pull requests.

Backend notes:

- The database uses Node 24's built-in `node:sqlite` (no native sqlite dependency). The database file is `<IMPILA_DATA_DIR>/dockge.db` and schema migrations in `server/db/migrations.ts` run automatically on startup, ordered by `PRAGMA user_version`.
- Realtime traffic uses a native WebSocket RPC endpoint at `/ws` (`server/routes/ws.ws.ts`, envelope and dispatch in `server/ws/`). Paired nodes connect through `/ws/peer` and pair through `POST /api/peer/pair`; every peer frame is application-layer encrypted and nodes must run the compatible peer protocol (v1). Legacy password-based agents and Socket.IO are removed; upgrade all nodes together. See [docs/PEERING.md](./docs/PEERING.md).
- MCP: a stateless Streamable HTTP server at `/mcp` with hashed personal access tokens (`read`/`write`/`admin` scopes, managed from the account menu), 55 stack/file/container/node/gateway/ops/settings tools, per-token rate limits and an `mcp_audit` table. Any node-aware tool accepts an optional `node` nodeId to run on a paired peer through the encrypted tunnel; `nodes_list` lists this node and the peers available to the token's user. See [docs/MCP.md](./docs/MCP.md).
- `pnpm reset-password` works directly against the SQLite database (no running impila server is needed): it resets the first user's password and the JWT secret and, when the server is reachable, disconnects existing browser sessions over `/ws`.

## Community and contributing

- Issues: https://github.com/kele23/impila.dev/issues
- Discussions: https://github.com/kele23/impila.dev/discussions
- Translation guide: [src/lang/README.md](./src/lang/README.md)
- Pull requests: read [docs/CONTRIBUTING.md](./docs/CONTRIBUTING.md) first.

If this project is useful to you, please consider giving it a star.

## FAQ

#### What does "impila" mean?

"impila" is the Italian imperative of *impilare*, "to stack", and it is always written in lowercase.

#### Can I manage a single container without `compose.yaml`?

The main objective of impila is to use Docker `compose.yaml` for everything. If you want to manage a single container, use Portainer or the Docker CLI.

#### Can I manage existing stacks?

Yes. Move the compose file into the stacks directory and scan the folder:

1. Stop your stack.
2. Move your compose file into `/opt/stacks/<stackName>/compose.yaml`.
3. In impila, click **Scan Stacks Folder** in the top-right corner's dropdown menu.
4. Your stack now appears in the list.

#### Is impila a Portainer replacement?

Yes or no. Portainer provides many Docker features, while impila focuses on Docker Compose with a better user interface and user experience. If you manage containers with Compose only, the answer may be yes. If you need to manage networks, single containers or other Docker objects, the answer may be no.

#### Can I install both impila and Portainer?

Yes, you can.

#### Can I manage more than one machine?

Yes. Pair independent impila instances ("nodes") from the **Nodes** page and manage their stacks and terminals from one UI. Each peer receives only the `read`, `write` or `admin` scopes you grant, every peer frame is authenticated and encrypted at the application layer, and you compare a short SAS code on both nodes before trusting the link. You can also move stacks between paired nodes, including named Docker volumes when both nodes support migration v2. See [docs/PEERING.md](./docs/PEERING.md) for the protocol and operations guide.

#### Does impila have an AI/MCP interface?

Yes. impila includes a [Model Context Protocol](https://modelcontextprotocol.io/) server over Streamable HTTP at `/mcp`. MCP clients can authenticate with OAuth 2.1 or a scoped personal access token and use 55 stack, file, container, node, gateway, ops and settings tools; node-aware tools accept a `node` argument to run on a paired peer, while settings tools stay local-only. Token scopes (`read`, `write`, `admin`) can only narrow the owner's permissions. See [docs/MCP.md](./docs/MCP.md) for client setup, tools and limits.

#### Does impila include a reverse proxy with automatic HTTPS?

Yes. The built-in managed gateway publishes Compose services through a per-node Caddy stack managed from the **Gateway** page, without editing compose files or adding host-port mappings. Hostname routes get managed ACME certificates (HTTP-01 or TLS-ALPN) or static certificates; HSTS is on by default. DNS records are managed by you and DNS-01 is not supported. Paired nodes can expose remote services through entry/backend routes and share hostname routes across gateways. Port routes stay local, and there is no sticky-session or autoscaling support. See [docs/GATEWAY.md](./docs/GATEWAY.md).

#### Does impila support multiple users and passkeys?

Yes. Admins manage accounts, one-time invite links, tags and per-user permissions. Users can sign in with passkeys (WebAuthn); enrolling the first passkey disables password login until an admin resets the credentials, with recovery codes and `pnpm reset-password` as fallbacks. Passkeys require a secure context (HTTPS or localhost). See [docs/HARDENING.md](./docs/HARDENING.md) for the security model and reverse-proxy setup.

#### Should I run impila rootless?

The rootless Docker profile is recommended. It keeps the daemon, impila and its stacks under your unprivileged user account; the repository includes [compose.rootless.yaml](./compose.rootless.yaml) and [scripts/setup-rootless.sh](./scripts/setup-rootless.sh). Rootless requires Linux with cgroup v2, unprivileged user namespaces, `/etc/subuid` and `/etc/subgid` ranges, `newuidmap`/`newgidmap` and a systemd user session; Docker Desktop and Podman are not supported by this profile. Already running rootful? [docs/ROOTLESS-MIGRATION.md](./docs/ROOTLESS-MIGRATION.md) walks through adding a rootless node, pairing the nodes and moving stacks one at a time.

#### Does impila back up my stacks?

Yes. You can snapshot a stack's compose files and named Docker volumes with a manifest and per-part checksums, store the snapshot locally or on a paired node, schedule daily or weekly backups with retention, and restore it as a new stack. The stack is stopped briefly while data is captured. See [docs/BACKUP.md](./docs/BACKUP.md) for the snapshot format, scheduling and restore behavior.

#### What do I need to run impila?

- [Docker](https://docs.docker.com/engine/install/) 20+ or Podman (with `podman-docker`)
- A major Linux distribution able to run Docker or Podman (`amd64` or `arm64`); Docker Desktop on Windows/macOS works for the web UI, but impila needs access to the Docker socket
- A browser with WebSocket and WebAuthn support
- Default port `5001`; compose files live in `/opt/stacks` unless you change `IMPILA_STACKS_DIR`

See [Quick start](#quick-start) for install steps.

For the full FAQ and a detailed comparison, see [impila.dev/faq](https://impila.dev/faq/) and [impila.dev/compare](https://impila.dev/compare/).

## Background

impila is built on top of [Compose V2](https://docs.docker.com/compose/migrate/); `compose.yaml` is also known as `docker-compose.yml`.

## Credits

impila is inspired by [Dockge](https://github.com/louislam/dockge) by [Louis Lam](https://github.com/louislam), released under the MIT license (see [LICENSE](./LICENSE)). Thank you, Louis, and the entire Dockge community: Dockge showed that managing Compose stacks can be simple and pleasant, and its file-based approach was the starting point for impila.
