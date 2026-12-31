# Gateway two-node e2e harness

This directory contains the optional, self-contained end-to-end harness for the
managed gateway, peer data plane, replicated certificate store and ACME issuance.
It builds the Impila and gateway images from the repository, starts two Impila
nodes, pairs them, publishes one service across nodes and checks HTTPS traffic
through the managed gateway with a certificate issued by a local Pebble ACME
server.

## What it verifies

- Both nodes start from the current repository build (Impila image and custom
  gateway image including the `impila`, `impila_peer` and `impila_certstore`
  modules), with scripted initial setup and password login.
- Pairing through the normal invite API (`createPeerInvite` /
  `consumePeerInvite`) reaches `online` with `gateway-v1` and
  `gateway-data-v1` capabilities and an encrypted peer tunnel.
- A stack service on node A is published as a `backend` route and joined as an
  `entry` route on node B; node B's gateway serves it through the peer data
  plane.
- A second local hostname route on node B serves a service that runs on node B.
- Both hostnames get ACME certificates through Pebble over HTTP-01, using the
  custom ACME directory and trusted root PEM settings; the issued certificates
  are visible in the certificate inventory with a Pebble issuer and replicate to
  the paired node's certificate store.
- Client assertions: HTTPS requests through node B's gateway return the expected
  backend content (`node-a` through the entry route, `node-b` on the local
  route), the certificate chain verifies against the Pebble roots, HSTS is
  present, HTTP redirects to HTTPS with status 308, and node A does not expose
  the backend route publicly.
- Failure artifacts: on failure the script collects compose state, node and
  Docker-in-Docker logs, inner gateway logs and the rendered `caddy.json`
  under `<E2E_TMP>/logs`. Disposable run files (the image tar and the runtime
  Pebble TLS material, including the throwaway server key) live in a separate
  unique `run.*` subdirectory and are not uploaded.

## Architecture

The managed gateway stack is always named `impila-gateway`. Two Impila nodes on
one Docker daemon would therefore collide on the compose project name, container
name and network. The harness gives each node its own Docker-in-Docker daemon:

| Compose service | Purpose |
|---|---|
| `dind-a`, `dind-b` | Privileged Docker daemons, each with its own image store, networks and published ports. |
| `node-a`, `node-b` | Impila containers sharing the network namespace and Docker socket of their daemon, with separate data and stacks volumes. |
| `pebble` | Pebble ACME test server (ACME on 14000, management on 15000) using runtime-generated TLS certificates. |

The compose network is fixed to `10.213.0.0/24`: node A is `10.213.0.10`, node
B `10.213.0.11` and Pebble `10.213.0.20`. Inside each daemon the managed
gateway binds host ports 80/443 of its own network namespace; the node API is
published on 5001. Node B's gateway reaches Pebble at
`https://10.213.0.20:14000/dir` and resolves the test hostnames to
`10.213.0.11` through Pebble's `extra_hosts`; Pebble validates HTTP-01 by
connecting to node B's port 80. The orchestrator runs inside the node A
container (Node 24 is part of the Impila image), drives both nodes over their
WebSocket RPC and acts as the external HTTPS client.

Pebble's server certificate and CA, and the CA it generates for issued
certificates, are created or fetched at runtime. No certificate keys or secrets
are committed to the repository.

## Requirements

- Linux host with a working Docker daemon and Docker Compose v2.
- Privileged containers (Docker-in-Docker) and the ability to pull
  `docker:27.5.1-dind`, `ghcr.io/letsencrypt/pebble:2.10.3` and the base images
  used by the Impila and gateway Dockerfiles.
- `openssl` to generate the runtime Pebble TLS material.
- About 4 CPU cores, 6 GB RAM and 5 GB free disk. The images are saved once and
  loaded into both Docker-in-Docker daemons.

The compose network uses the fixed subnet `10.213.0.0/24`; change it in
`compose.yaml` and the addresses in `scripts/orchestrator.mjs` if it clashes
with an existing network on the host.

The harness is intended for Linux CI runners (GitHub Actions `ubuntu-latest`)
and Linux workstations. Docker Desktop networking and rootless Docker are out of
scope.

## Running

From the repository root:

```bash
./e2e/gateway/scripts/run.sh
```

The script builds `impila-e2e-node:local` from `docker/Dockerfile` and
`ghcr.io/kele23/impila-gateway:e2e` from `gateway/Dockerfile`, starts the
stack, runs the checks and cleans up containers, volumes and temporary files on
success. The gateway image must keep the
`ghcr.io/kele23/impila-gateway:<tag>` name because Impila only treats that
repository as the custom gateway image.

Environment variables:

| Variable | Default | Description |
|---|---|---|
| `E2E_NODE_IMAGE` | `impila-e2e-node:local` | Impila image tag used by both nodes and as the stack service image. |
| `E2E_GATEWAY_IMAGE` | `ghcr.io/kele23/impila-gateway:e2e` | Managed gateway image tag; must use the `ghcr.io/kele23/impila-gateway` repository. |
| `E2E_BUILD` | `1` | Set to `0` to skip building and use already loaded images (CI builds with BuildKit cache). |
| `E2E_TMP` | freshly created under `/tmp` | Base directory for logs and a unique `run.*` work subdirectory. When supplied it must be an absolute dedicated path (not `/`, `/tmp`, `$HOME`, the repository or the harness directory); the script never deletes it. Certs, the image tar and logs are written below it, and the `run.*` subdirectory is always removed on exit. |
| `E2E_KEEP` | `0` | Set to `1` to leave containers, volumes and the `run.*` directory in place. |
| `E2E_ADMIN_PASSWORD` | test-only value | Password for the throwaway admin account created in each fresh data volume. |

Run with `E2E_KEEP=1` to debug; inspect `<E2E_TMP>/logs`, then run
`docker compose -p impila-gateway-e2e -f e2e/gateway/compose.yaml down -v`.

## CI

`.github/workflows/gateway-e2e.yml` builds both images with BuildKit/GitHub
Actions cache and runs this harness on `ubuntu-latest`. It triggers on:

- `workflow_dispatch`;
- `push` tags `v*` and bare three-part version tags (`[0-9]*.[0-9]*.[0-9]*`),
  before releases;
- `pull_request` to `main` when the harness, the workflow, the gateway image or
  the gateway server code changes (`e2e/gateway/**`, `gateway/**`,
  `server/services/gateway*`, `server/services/cert-store*`,
  `common/gateway*`, `server/runtime.ts`, `server/runtime-singleton.ts`,
  `docker/**`, and the workflow file itself), so ordinary PRs do not run it.

The privileged Docker-in-Docker job is skipped for pull requests from forks;
same-repository pull requests, tag pushes and manual dispatch run it. The main
Node.js CI job also runs `scripts/startup-smoke.mjs` after the build, which
starts the built server with a temporary data directory and waits for
`/api/health`.

On failure the workflow prints and uploads only the logs directory
(`<E2E_TMP>/logs`) as an artifact.

## Coverage and remaining manual checks

The harness covers the multi-node public flow on Linux with Docker: two Impila
node containers, invite pairing, custom gateway image startup, backend/entry
publication, local publication, ACME HTTP-01 through a private ACME directory,
shared certificate store replication and external HTTPS/HTTP client checks.

It does not cover, and these remain manual:

- Rootless Docker and non-Linux hosts; real DNS and a public ACME CA.
- Symmetric shared local routes where two nodes serve the same hostname
  (`joinRouteId` with `role: local`), and port-mode routes.
- Certificate lock races, partitions, gateway crash/renewal behavior and peer
  offline failover (the Go certstore Pebble contract test covers part of the
  issuance path).
- Gateway drain/move, placement and automatic placement flows (covered by
  unit/integration tests and the manual runbook in `docs/GATEWAY.md`).
- Upgrades between Impila and gateway image versions.

See `docs/GATEWAY.md` for the full gateway behavior and verification checklist.
