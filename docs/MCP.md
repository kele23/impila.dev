# MCP server

impila exposes a [Model Context Protocol](https://modelcontextprotocol.io/) server over
**Streamable HTTP** at `/mcp`. MCP clients can list stacks, read and write files, control
services and run bounded commands using a scoped personal access token (PAT) or an OAuth 2.1
access token, on this instance or on paired mesh peers.

> Scope: local instance and paired mesh peers selected with the optional `node` argument.
> General settings have dedicated MCP tools (`settings_get`, `settings_update`); they are
> local-only and redact secrets. The server is stateless and returns JSON responses; only
> `POST` (and `OPTIONS`) are supported (`GET`/`DELETE` return `405`).

## Quick start

1. Start impila (see [README](../README.md)); use HTTPS in front of it when it is reachable
   from other machines. TLS is recommended because the token travels in the `Authorization`
   header, but the token itself is never accepted as a query parameter.
2. Open the account menu (top right) → **API tokens** → create a token: give it a label,
   choose a scope and an expiry (30/90/365 days or never; default 90 days).
3. Copy the token. It starts with `imp_` and is shown **only once**; impila stores only its
   SHA-256 hash and a short display prefix.
4. Point an MCP Streamable HTTP client at `https://<your-impila>:5001/mcp` with the header
   `Authorization: Bearer <token>`. Example for clients using the `mcpServers` JSON shape
   (Claude Code-style):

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

Clients that speak MCP over HTTP should use JSON responses (no SSE stream is kept open).
The server replies to `initialize` with `serverInfo.name: "impila"`.

OAuth-capable MCP clients can skip the static token: start the client's OAuth flow against
`https://<your-impila>:5001/mcp`; it discovers the metadata endpoints, registers dynamically
and opens the browser consent page where a signed-in impila user approves the requested scopes.

## Authentication and scopes

- Every `/mcp` request needs `Authorization: Bearer <pat-or-oauth-access-token>`; missing,
  invalid, revoked, expired or wrong-resource tokens get `401` with
  `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource"`.
- Enabling `IMPILA_DISABLE_AUTH` / auth-disabled mode does **not** bypass MCP
  authentication: a PAT is always required.
- Scopes are hierarchical and stored with their implied lower scopes:

| Scope   | Meaning                                                                                                                                         |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`  | List/inspect stacks, services, logs, stats and files; query operation status; read redacted general settings |
| `write` | Everything in `read`, plus stack deploy/save/start/stop/restart/update, stop an operation, service actions, and file create/write/rename/delete |
| `admin` | Everything in `write`, plus `docker compose down`, stack deletion, `stack_exec` and allowlisted general settings updates |

- Tokens are per user, listed only to their owner and revocable immediately; `last_used_at` is
  updated on successful authentication. The list API never returns a token value or hash.
  Personal access tokens are standalone credentials: they survive password changes and
  `resetAllSessions` until their own expiry or explicit revocation (OAuth tokens do not, see
  below).
- Tools the token's scopes do not allow are not listed in `tools/list` and are rejected if
  called directly.

## OAuth 2.1

OAuth 2.1 is implemented as a first-party authorization server for the MCP resource; it uses
the existing impila user accounts, passkeys/passwords, instance grants and tag permissions.

- **Discovery** - `GET /.well-known/oauth-protected-resource` (and
  `/.well-known/oauth-protected-resource/mcp`) returns the protected resource metadata for
  `<origin>/mcp`; `GET /.well-known/oauth-authorization-server` returns the authorization
  server metadata (authorization, token, registration and revocation endpoints, `code`
  response type, `authorization_code`/`refresh_token` grants, PKCE `S256` and the
  `read`/`write`/`admin` scopes).
- **Dynamic client registration** - `POST /oauth/register` implements RFC 7591. Redirect
  URIs must be `https://` or loopback `http://localhost`/`127.0.0.1`/`[::1]`; fragments
  and credentials are rejected. Clients register as public (`none`, PKCE required) or
  confidential (`client_secret_basic`/`client_secret_post`); secrets are stored hashed.
- **Authorization and consent** - `GET /oauth/authorize` validates the client, exact
  redirect URI, `response_type=code`, PKCE `S256`, scopes and the `resource` indicator,
  then redirects the browser to the SPA route `/oauth/consent`. If the user is not signed
  in, the normal impila login/setup screen is shown first. The consent page shows the client
  name, resource, redirect URI and requested scopes (with explicit warnings for `write` and
  `admin`) and calls the authenticated WS RPCs `getOAuthConsentRequest` and
  `decideOAuthConsent`; the server returns the final client redirect with `code` (or
  `error=access_denied`), `state` and `iss`. Authorization codes are hashed, single-use
  and expire after 5 minutes.
- **Tokens** - `POST /oauth/token` accepts `application/x-www-form-urlencoded` or JSON.
  `authorization_code` requires the PKCE `code_verifier` and matching `redirect_uri`;
  access tokens expire after 1 hour and refresh tokens after 30 days. Refresh tokens rotate on
  every use; presenting a rotated or revoked refresh token revokes the whole token family
  (theft/replay protection). Refresh requests may narrow scopes but never widen them. Access
  tokens are stored as hashed `api_token` rows with `kind='oauth'`, bound to
  `<origin>/mcp` as their resource and still enforce the token owner's live user, instance
  and tag grants. They do not appear in the personal API token list. OAuth authorization codes,
  access tokens and refresh tokens are also bound to the owner's `auth_version`: password or
  credential changes, user disable/reset and `resetAllSessions` invalidate existing OAuth
  access tokens, prevent pending codes from being exchanged, and make refresh attempts revoke
  the whole token family. OAuth grants created before this binding existed are rejected and
  must be re-authorized once.
- **Revocation** - `POST /oauth/revoke` (RFC 7009) revokes an access token or a refresh
  token's whole family for the authenticated client and returns `200` even for unknown
  tokens.
- **Security** - PKCE `S256` is mandatory, authorization codes and refresh tokens are
  single-use/rotating, redirect URIs are exact-match, resource indicators are restricted to
  the canonical `/mcp` URL, and registration/token/revocation endpoints are rate-limited per
  IP. OAuth tokens never bypass `IMPILA_DISABLE_AUTH`: consent always requires a real
  logged-in user. Set `IMPILA_PUBLIC_URL` (or `--publicUrl`) to the external origin behind
  a reverse proxy so metadata, redirects and token audiences are stable; otherwise the
  request origin is used.

## Tools

All tools return JSON text content. Failures use `isError: true` with
`{ "ok": false, "error": { "code", "message" }, ...details }`; successful results start with
`{ "ok": true, ... }`. Annotations mark read-only and destructive tools.

Every tool except `nodes_list` also accepts an optional `node` string: omit it (or pass the
local nodeId from `nodes_list`) to run on this instance, or pass a paired peer nodeId to run
the tool on that peer. See [Nodes and the peer mesh](#nodes-and-the-peer-mesh).

### Read scope

| Tool                          | Arguments                                            | Description                                                                                                                                                                                                                                                                          |
| ----------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `nodes_list`                  | —                                                    | List this node and paired peers visible to the token's user                                                                                                                                                                                                                          |
| `stacks_list`                 | —                                                    | List stacks and their status                                                                                                                                                                                                                                                         |
| `stack_get`                   | `stack`                                              | Get one stack (metadata, compose/env paths)                                                                                                                                                                                                                                          |
| `stack_services_status`       | `stack`                                              | Service/container status list for a stack                                                                                                                                                                                                                                            |
| `stack_logs`                  | `stack`, `tail?` (default 100, max 1000), `service?` | Bounded `docker compose logs --no-color` output (30 s timeout)                                                                                                                                                                                                                       |
| `stack_operation_status`      | `stack`                                              | Current/last operation state for the stack                                                                                                                                                                                                                                           |
| `docker_stats`                | —                                                    | Docker container stats                                                                                                                                                                                                                                                               |
| `files_list`                  | `stack`, `path?`                                     | List files inside a stack directory                                                                                                                                                                                                                                                  |
| `file_read`                   | `stack`, `path`                                      | Read a text file inside a stack directory                                                                                                                                                                                                                                            |
| `stack_snapshot_list`         | `stack`, `target?`                                   | List snapshots of the stack on the local node or on a paired node (`target`: `local` or peer nodeId, default `local`)                                                                                                                                                                |
| `stack_snapshot_runs`         | `stack`, `limit?` (1–100, default 20)                | Snapshot/backup run history for the stack, newest first (manual and scheduled runs with status, size and errors)                                                                                                                                                                     |
| `stack_snapshot_schedule_get` | `stack`                                              | Get the backup schedule of the stack, or `null` when none is configured                                                                                                                                                                                                              |
| `gateway_status` | `stack?` | With `stack`: managed gateway state for that stack (gateway stack presence/ports/version, compose services, routes with `role`, `participants`, target addresses and health, last errors; stack view access). Without `stack`: node-wide overview with settings, every stack/custom route with `role` and `participants`, `remoteRoutes` (announced peer routes with role, peer/eligible/conflict/joinable flags), `certificates` (ACME/static certificate inventory with hostnames, issuer, validity window, source, holder nodes and shared flag), `warnings` and `dataPlane` connection state (admin) |
| `settings_get` | `node?` (local only) | Get this node's general settings from an explicit readable allowlist (`checkBeta`, `checkUpdate`, `consoleAllow`, `consoleAudit`, `primaryHostname`, `trustProxy`) with secret-looking fields replaced by `[redacted]` as defense in depth. Unknown/future keys and `global.env` are never returned. Settings tools are local-only and rejected over the peer tunnel. |

### Write scope

| Tool                                                            | Arguments                                                                                                                                                                                                                              | Description                                                                                                                                                                                                                                                                                                                                          |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stack_save`                                                    | `stack`, `compose`, `env?`, `expectedMtimeMs?`, `envExpectedMtimeMs?`                                                                                                                                                                  | Create/overwrite `compose.yaml`/accepted compose file and optional `.env`; overwrites require the matching mtime unless the file is new                                                                                                                                                                                                              |
| `stack_deploy`                                                  | `stack`, `build?`                                                                                                                                                                                                                      | Deploy a saved stack                                                                                                                                                                                                                                                                                                                                 |
| `stack_start` / `stack_stop` / `stack_restart` / `stack_update` | `stack`                                                                                                                                                                                                                                | Stack lifecycle actions                                                                                                                                                                                                                                                                                                                              |
| `stack_operation_stop`                                          | `stack`                                                                                                                                                                                                                                | Interrupt the running stack operation                                                                                                                                                                                                                                                                                                                |
| `service_start` / `service_stop` / `service_restart`            | `stack`, `service`                                                                                                                                                                                                                     | Single-service actions                                                                                                                                                                                                                                                                                                                               |
| `file_write`                                                    | `stack`, `path`, `content`, `expectedMtimeMs`                                                                                                                                                                                          | Overwrite an existing text file; `expectedMtimeMs` (from `file_read`) is required. Use `file_create` for new files                                                                                                                                                                                                                                   |
| `file_create`                                                   | `stack`, `path`, `content?`                                                                                                                                                                                                            | Create a file (optionally with content)                                                                                                                                                                                                                                                                                                              |
| `file_rename`                                                   | `stack`, `from`, `to`                                                                                                                                                                                                                  | Move/rename within the stack                                                                                                                                                                                                                                                                                                                         |
| `file_delete`                                                   | `stack`, `path`                                                                                                                                                                                                                        | Delete a file or empty folder inside the stack                                                                                                                                                                                                                                                                                                       |
| `stack_snapshot_create`                                         | `stack`, `target?`                                                                                                                                                                                                                     | Create a snapshot of the stack directory and its named volumes on the selected backup store; the stack is stopped briefly while data is captured                                                                                                                                                                                                     |
| `stack_snapshot_schedule_set`                                   | `stack`, `frequency`, `atTime`, `timezone`, `target?`, `weekday?`, `enabled?`, `keepLast?`, `keepDaily?`, `keepWeekly?`, `keepMonthly?`                                                                                                | Create or replace the stack's backup schedule (`daily` or `weekly` at local `HH:MM` in an IANA timezone; retention keeps the last N plus daily/weekly/monthly buckets; the next run is computed automatically)                                                                                                                                       |
| `stack_snapshot_schedule_delete`                                | `stack`                                                                                                                                                                                                                                | Delete the stack's backup schedule (existing snapshots are untouched)                                                                                                                                                                                                                                                                                |
| `gateway_save_route` | `stack?`, `kind?`, `role?`, `id?`, `joinRouteId?`, `service?`, `name?`, `targetPort?`, `upstreams?`, `ingressMode?`, `hostnames?`, `listenPort?`, `healthPath?`, `healthIntervalMs?`, `healthTimeoutMs?`, `healthChecks?`, `algorithm?`, `tlsMode?`, `staticCertificate?`, `enabled?` | Create/update a publication. Stack service route: `stack` + `service` + `targetPort` (`role` defaults to `local`; stack manage access). Custom upstream: no `stack`; `name` + explicit `upstreams` as `host:port` (admin). Updates pass `id` and only changed fields; entry routes accept only `enabled`. Remote publication: create a hostname stack route with `role: backend` on the service node, then join it on the entry gateway with `joinRouteId` + `role: entry` + matching `stack`/`service`/`targetPort` (no local stack needed; entry mirrors backend hostnames/TLS/health/algorithm). Shared local hostname routes join with `joinRouteId` and no role (or `role: local`); all announcing peers must agree and local hostname conflicts are rejected. Hostname routes default to `acme`, port routes to `none`; `static` is local-only (not supported for backend/entry yet) and requires `staticCertificate`. Backend routes are internal-only (no public listener/TLS) and excluded from the Ops public ingress inventory; ACME port availability is checked on the entry gateway. The first route creates the managed `impila-gateway` stack; shared/entry routes require the custom Impila gateway image and cert-store capable peers; node-aware |
| `gateway_delete_route` | `id`, `stack?` | Delete a stack route (with `stack`, stack manage access) or a custom upstream (without `stack`, admin), releasing its hostnames or dedicated port. For a remote publication delete the entry route(s) and the backend route separately |

### Admin scope

| Tool                     | Arguments                                                                                           | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------ | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stack_down`             | `stack`                                                                                             | `docker compose down` (containers/networks removed)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `stack_delete`           | `stack`                                                                                             | `docker compose down` and delete the stack directory                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `stack_exec`             | `stack`, `service`, `command`, `timeoutMs?` (1–60000, default 30000)                                | Non-interactive `docker compose exec -T <service> sh -lc <command>` with bounded output/timeout                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `gateway_save_settings`  | `enabled?`, `image?`, `acmeDirectory?`, `acmeTrustedRootPem?`, `acmeDisableTlsAlpn?`, `dnsServers?`, `hstsEnabled?`, `trustedProxies?` | Update node-wide gateway settings: enable flag, image, custom ACME directory URL (https), trusted root PEM for that directory, TLS-ALPN disable for HTTP-01-only CAs, container DNS servers, HSTS toggle on HTTPS hostname routes, trusted reverse proxy IPs/CIDRs. Omitted fields keep their value; `null`/empty clears ACME fields. Gateway ports are allocated automatically and rejected here                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `stack_snapshot_restore` | `stack`, `snapshotId`, `targetStack`, `target?`, `start?`                                           | Restore a snapshot into a NEW stack (`targetStack`) without overwriting the original; requires create access for the source stack's tags and checksums every part                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `stack_snapshot_delete`  | `stack`, `snapshotId`, `target?`                                                                    | Delete one snapshot from the local or paired-node backup store                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `stack_move`             | `stack`, `target`, `source?`, `keepSource?`, `copyData?`, `portRemap?`                              | Move (or clone with `keepSource`) a stack between this node and a paired node; volume-preserving v2 when the target supports it, legacy file-only move otherwise. `source` defaults to `""` (this node). `portRemap` is an optional array (max 50) of `{ service, protocol?, hostPort, newHostPort }` applied to the target copy to resolve host-port conflicts: literal host ports are rewritten in the compose file (pre-rewritten on the source for legacy peers), and single-variable host ports (`${VAR}`, `${VAR:-default}`, `${VAR-default}`, `$VAR`) update or create the target stack `.env` after target-side lock validation using carried source-resolved values. Compound expressions, variables referenced anywhere else in the root compose document, process-env-locked variables (checked on the target) and shared variables not remapped to the same value are refused. A legacy variable remap needs a target that understands the extra import argument; an old peer that ignores it receives the original files and does not apply the remap. Admin scope because it can delete the source stack |
| `stack_move_preflight`   | `stack`, `source?`, `target`                                                                        | Read-only host-port and ingress preview for a move (same data as the UI preview): `{ ok, supported, conflicts, ingressConflicts, sourceWarnings, targetWarnings }`, with a suggested free port per conflict when computable. `ingressConflicts` lists duplicate compose and gateway route hostnames against the target as non-blocking warnings, with `stackName`/`nodeId` row and target identity (same-named stacks on different nodes conflict; Traefik/Caddy/gateway sources stay separate rows); both inventories are read fresh. Live-only source bindings are excluded while live-only target entries stay occupied. `supported: false` when a node lacks `port-inventory-v1`                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `node_drain`             | `target`, `dryRun?`, `keepSource?`, `stacks?`, `portRemaps?`                                        | Move local managed stacks sequentially to a paired node (admin-only); `dryRun` preflights and reports planned/failed stacks without moving (including per-stack `conflicts`, `warnings` and non-blocking `ingressConflicts` (compose and gateway route hostnames), with stacks planned earlier in the same dry-run treated as running on the target; per-stack remaps are validated and simulated, and a dry-run may report per-row applicability failures). `portRemaps` maps stack names to remap arrays (max 200 stacks, max 50 entries per stack, selected stacks only) and is parsed/validated up front before any action. A real run additionally validates source remap applicability for every selected stack with a remap before moving anything, then forwards remaps and stops at the first move failure. Live-only source bindings are excluded from checks and planned entries                                                                                                                                                                                                                                                                  |
| `ops_config_get`         | —                                                                                                   | Get the public ops config (channel secrets masked as `secretSet`/`botTokenSet`/`passwordSet`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `ops_config_set`         | `config` (object)                                                                                   | Replace the ops config: alert webhook, Telegram and email/SMTP channels plus thresholds/cooldown, per-stack update/heal policies, hygiene settings, container log rotation settings (`logRotation`), update/self-update timings, gateway placement thresholds and automatic placement settings (`placement.auto`, disabled by default) and auto-sleep settings. Validate fields server-side; omit a channel secret (`webhook.secret`, `telegram.botToken`, `email.password`) to keep the stored one or pass `""` to clear it; secrets are stored encrypted and never returned                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ops_log_rotation_status` | — | Read-only container log rotation compliance for local managed stacks: configured max-size/max-file, per-stack status (`compliant`, `pending`, `unsupported`, `skipped`, `error`), skipped services and per-container log driver/options |
| `ops_events_list`        | `limit?` (1–200, default 50), `kind?`                                                               | Recent alert events (kind, subject, message, status, attempts, error, timestamps)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ops_runs_list`          | `limit?` (1–200, default 50), `kind?`                                                               | Recent ops runs (update, heal, prune) with status and bounded detail                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `ops_inventory`          | —                                                                                                   | Local and paired-peer capacity/host inventory                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ops_ports`              | —                                                                                                   | Cluster-wide host-port inventory per node, returned as `{ ok: true, ports: [...] }` (status, entries with stack/service/protocol/host IP/range, running and optional `declared`/`observed` flags including live-only bindings, ingress arrays from Traefik/Caddy labels and managed gateway hostname routes (optional source `gateway` with route id/role/kind; backend routes excluded) with `nodeId`, warnings that may be node-level with `stackName: ""`); offline/unreachable peers may carry additive `stale: true`/`capturedAt`/`ageMs` last-known fields, and ingress conflict rows use single-label wildcard overlap. The browser RPC `getOpsPorts` returns the same data under `nodes`. Reads use the 5 s inventory cache                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `ops_run_task`           | `task` (`update-check`, `prune`, `log-rotation` or `placement-auto`)                                                                  | Run the update/heal policy tick, configured prune commands, container log rotation apply or one automatic gateway placement pass (when placement and `placement.auto` are enabled; each moved/refused/failed stack is a placement run) manually                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `ops_self_update_status` | —                                                                                                   | Self-update capability and state of this Impila container: support/reason, image reference, current and latest image IDs and versions, whether an update is available, in-flight flags, last check/error, the outcome of the last update attempt and the pre-update backup outcome (per-stack snapshot IDs, skipped/failed reason, retention)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ops_self_update_run`    | `action` (`check` or `apply`)                                                                       | Pull the Impila container image and compare it with the running image (`check`), or check, snapshot local stacks into the local backup store when `selfUpdate.preBackup` is on, and then recreate the Impila container with the new image (`apply`); the update is aborted and alerted when a required pre-update snapshot fails, the server restarts on a successful apply and restores the previous container when the new one fails to start                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `settings_update` | `settings` (object), `node?` (local only) | Update allowlisted general settings (admin scope): `checkBeta`, `checkUpdate`, `consoleAllow`, `consoleAudit`, `primaryHostname` and `trustProxy`. Omitted keys keep their value; protected settings (`disableAuth`, `globalENV`, auth/security/secret fields) and unknown keys are rejected. Uses the same persistence, `global.env` rule (not writable via MCP) and console kill-switch as the browser `setSettings` RPC. Local-only; rejected over the peer tunnel. |

### Settings tools

`settings_get` (read scope) and `settings_update` (admin scope) expose the local node's general
settings without the browser step-up flow; MCP scoped tokens are a documented exception to admin
step-up, so `settings_update` is restricted to an explicit allowlist and requires both the
`admin` token scope and an administrator role. Only the local node is supported: `node` may be
omitted or set to this node's id, any other node id returns `forbidden`, and neither tool is
relayed over the peer tunnel.

- `settings_get` returns `{ ok: true, settings }` with only the explicit readable-key allowlist
  (`checkBeta`, `checkUpdate`, `consoleAllow`, `consoleAudit`, `primaryHostname`, `trustProxy`).
  Unknown/future database keys, `disableAuth` and `global.env` are omitted, so future settings
  cannot reach read-scoped tokens. As defense in depth, secret-looking fields (secret, token,
  password, key, hash, certificate/PEM, credential and passkey names) are still replaced by
  `[redacted]` at every nesting level, and PEM/JWT/API-token/hash/credential-URL values are
  redacted. General settings must never be used to store secrets.
- `settings_update` accepts a `settings` object patch and returns `{ ok: true, changed, settings }`
  with the redacted settings. Writable keys and types: `checkBeta`, `checkUpdate`,
  `consoleAllow`, `consoleAudit` and `trustProxy` (booleans) and `primaryHostname` (string,
  empty to reset or a valid hostname/IP of at most 253 characters with labels of at most 63
  characters; schemes, ports and malformed labels are rejected). The same validation runs on
  the browser `setSettings` path. Protected keys such as `disableAuth`, `globalENV`,
  auth/security/session keys and secret-like names are rejected with `forbidden`; unknown
  keys and invalid values return `validation`. No key is written unless the whole patch
  validates.
- Both tools record `mcp_audit` rows with tool name, scope, ok/error code, duration and actor
  metadata plus a safe settings summary (`node`, changed/attempted setting names or the
  number of returned settings). Setting values, payloads and secrets are never stored; audit
  failures never break the tool response.

### Gateway placement tools

| Tool | Arguments | Description |
| --- | --- | --- |
| `gateway_placement_preview` | `stack` | Admin-scoped read-only dry run for opt-in placement of a marked local stack: guard with live health facts, Ops thresholds per candidate, peer scopes/capabilities/health, target stack/gateway route checks, host-port and ingress conflicts, deterministic pressure ranking, selected target, route impact and warnings. Same data as `previewGatewayPlacement`; never mutates state or records a run. |
| `gateway_placement_execute` | `stack` | Admin-scoped execute for opt-in placement: recomputes the preview plan, refuses when placement is disabled in Ops, the stack is unmarked/ineligible or no candidate is eligible, then moves the stack with the gateway-aware drain/move flow (route retract/drain, health gate, announcements, rollback on failure) and records an Ops `placement` run (`success`/`failed`/`refused`). Fails with `placement-refused`, `placement-failed` or `busy`; errors include structured refusal reasons. |

### Limits and safety

- Stack operations use a headless terminal sink and time out after 120 s; output is capped at
  256 KiB (ANSI stripped). A timeout kills the process group and returns a `timeout` error.
- Snapshot create/restore capture files and named Docker volumes using a short-lived helper
  container (the impila image by default, or `IMPILA_SNAPSHOT_HELPER_IMAGE`). Restoring
  creates a new stack and never overwrites existing stacks or volumes. Node-relayed snapshot
  create/restore calls use a 30-minute remote timeout; other node-relayed calls keep the
  existing 150 s timeout.
- Schedules run on the node that owns the stack: daily/weekly at a local time in the chosen
  IANA timezone, with retention (last N plus daily/weekly/monthly buckets, newest snapshot
  always kept) applied after each successful scheduled run. Run history is stored in SQLite
  on that node; the backup store remains the source of truth for snapshot contents. A
  schedule targeting a paired backup store requires the caller to have access to that node
  when it is saved.
- One stack operation at a time: concurrent operations on the same stack return a `busy`
  error. Log/exec commands use bounded `runCommand` timeouts and never leave keep-alive
  terminals attached.
- Move v2 requires both nodes to advertise it; peers without the capability keep the legacy
  file-only move. `stack_move` and `node_drain` act on the node serving the request (no
  `node` relay); node drain is admin-only and stops at the first failed stack.
- Host-port conflict checks require `port-inventory-v1` on the nodes involved; without it a
  move proceeds with the old behavior and `stack_move_preflight` reports `supported: false`.
  A capability-advertising node whose inventory cannot be read (timeout, peer error) fails
  closed: `stack_move_preflight` errors and `stack_move` stops before touching the source.
  Peer inventory calls use a 120 s timeout (the browser client waits 180 s). Active
  conflicts (a running target stack) block moves unless `portRemap` resolves them; declared
  conflicts with stopped stacks are warnings, and duplicate proxy hostnames reported as
  `ingressConflicts` (Traefik/Caddy labels, exact host match after normalization, rows keyed
  by node/stack/service/source/host) are non-blocking warnings. Live-only source bindings
  are excluded from conflict checks while live-only target entries remain occupied. Remap
  suggestions avoid the source stack's own bindings, target warnings are filtered to stacks
  the caller may view on the target and host paths are redacted.
- Host-port remaps apply to literal ports and to single-variable host port expressions
  (`${VAR}`, `${VAR:-default}`, `${VAR-default}`, `$VAR`): the target compose file is
  rewritten or the target stack `.env` is updated (an existing assignment line is edited in
  place preserving comments, ordering, `export`, quotes and inline comments; a missing one
  is appended). Compound expressions, a variable reused in another field of the same port
  mapping, a variable referenced anywhere else in the root compose document (unless every
  matched host-published binding using it is remapped to the same value), and variables
  locked in the target process environment (resolution precedence process env > stack .env
    > global.env) are refused. Source resolution uses only source-side environment: a local
    > source resolves with local process env + stack `.env` + local `global.env`; a peer source
    > uses only its root compose and root `.env` (the coordinator environment is never used).
    > Source-resolved values of touched variables are carried to the target in a bounded payload
    > (at most 200 valid names, string values up to 4096 characters, strict fields) so target
    > `global.env` divergence cannot break a preflight-accepted remap. A local target applies
    > with the coordinator process env before stopping; a legacy target applies on import and
    > rejects target process-env locks before writing/starting; a move-v2 target applies on
    > restore via the 5th `{ env }` argument and rejects target process-env locks before
    > validation/start. Legacy targets that advertise `port-remap-transfer-v1` apply the
    > remap target-side as described above; old legacy peers without it receive a source-side
    > pre-rewritten copy: literal remaps rewrite the compose file, and variable-driven remaps
    > write the new host port literally into the compose bindings while updating the `.env`
    > copy, so the remap applies even if the old peer's process environment sets the variable.
    > Shared `.env`/`global.env` parsing uses `server/services/dotenv.ts` for both
    > inventory and remap.
- `node_drain` parses/validates the whole `portRemaps` map up front (max 200 stacks, 50
  entries per stack, selected stacks only); a real run also validates source remap
  applicability for every selected stack with a remap before moving anything. A dry-run may
  report per-row applicability failures as failed rows; once moving, a real run stops at the
  first move failure. A move-v2 restarts a previously running source only when the target is
  definitively not started (failure after the stop before the restore call, or a
  `migrationRestore` failure reply with `started: false`). Timeouts/network errors,
  `started: true` replies (start attempted; failure or cleanup may have left the target
  running) and replies without `started` leave the source stopped and report that the target
  state is uncertain; originally stopped sources, failures before the stop, `keepSource`
  clones and failures after the target restore do not restart it.
- Live container discovery maps running containers to managed stacks using
  `com.docker.compose.project.working_dir` and/or the compose project name (resolved
  top-level `name` or the directory-derived default project name, falling back to the
  sanitized stack name only when no directory is known). If the `docker ps` call fails while
  a managed stack is running, the node inventory
  adds one node-level warning (`stackName: ""`); failures never fail the inventory.
- Inventory is cached in memory for 5 s (local and peer, single-flight dedupe); `fresh: true`
  bypasses and refreshes the cache, and failed/offline/unsupported peer statuses are not
  cached. `previewMoveStackPorts`, `stack_move` and `node_drain` dry-run read fresh;
  `ops_ports` uses cached reads. Every successful read also updates the sanitized SQLite
  `port_inventory_cache` last-known row (migration v17; bounded 1000 bindings/1000 ingress/
  200 warnings per node, 2 MiB, 256 nodes, 7-day TTL); `ops_ports`/`getOpsPorts` serve that
  row only for offline/unreachable peers, marked `stale: true` with `capturedAt`/`ageMs`,
  and never use it for conflict checks. `ops_ports` and `stack_move_preflight` are
  admin-only like the other ops tools.
- Settings tools are local-only and rejected over the peer tunnel. `settings_get` returns only
  the explicit readable-key allowlist, omits unknown/future keys and `global.env`, and redacts
  secret-looking fields as defense in depth; general settings must never hold secrets.
  `settings_update` is admin-scoped and accepts only the documented allowlist, rejecting
  `disableAuth`, `globalENV`, auth/security and secret-like keys. Both browser and MCP writes
  share the same persistence, `global.env` handling, console kill-switch and value validation
  (including strict `primaryHostname` labels), and settings calls are audited with key names
  only.
- Ops tools are admin-only. Alert channel secrets (webhook signing secret, Telegram bot token,
  email/SMTP password) are write-only: `ops_config_get` reports only `secretSet`,
  `botTokenSet` and `passwordSet`, `ops_config_set` accepts omitted secrets to keep them or an
  empty string to clear them, and secrets are stored encrypted at rest (0600 key file in the
  data directory). They are never returned in tool results, event history or errors; audit
  details pass through redaction. Alert webhook delivery uses a 10 s HTTP timeout and optional
  HMAC-SHA256 signature (`X-Impila-Signature`); Telegram/email channels receive each recorded
  alert as well, with per-channel results recorded in event history. Update tasks may pull
  images and take snapshots, prune tasks may remove unused images/build cache and (when
  enabled) Compose-labelled orphan volumes, and `log-rotation` tasks rewrite generated
  logging overrides and may recreate running stacks (brief downtime) to apply them, so
  check `ops_log_rotation_status` first; run them deliberately.
- Gateway placement tools are admin-only and act on the node serving the request (local
  source); `gateway_placement_preview` is read-only and `gateway_placement_execute`
  refuses disabled placement, unmarked/ineligible stacks, conflicting/over-threshold nodes
  and concurrent placement for the same stack, and records the decision/outcome as an Ops
  `placement` run without secrets. Automatic placement is opt-in under `placement.auto`
  (disabled by default), runs on each node's scheduler for its own local stacks/settings
  with per-stack cooldowns, per-pass move/evaluation/time bounds, fail-closed guards/locks
  and a destination-pressure improvement check; its runs (and refusal/failure
  alerts) carry `trigger: "automatic"`. Run one pass on demand with `ops_run_task` task
  `placement-auto`.
- Self-update tools are admin-only as well. `ops_self_update_run` with `apply` snapshots
  local managed stacks into the local backup store when `selfUpdate.preBackup` is on (skipped
  for zero stacks, disabled backups or an unconfigured store; a failed required snapshot
  aborts the update with a `self-update-pre-backup-failed` alert), then recreates the Impila
  container and restarts the server, keeping the previous container as a rollback until the
  new one stays running; it never applies anything when no update is available. Successful
  checks alert `self-update-available` once per target digest, and a failed helper result
  alerts `self-update-failed`; all three kinds go through the configured webhook.
- Files are confined to their stack directory with the same validation as the web UI
  (path traversal, symlink and size rules: read up to 256 KiB, write up to 768 KiB).
- `stack_save` validates `.env` before writing and requires `expectedMtimeMs` when
  overwriting an existing compose file; when both files exist, `.env` needs its own
  `envExpectedMtimeMs`. Content, sizes and both mtimes are pre-checked before anything is
  written, and a compose write is rolled back if the following `.env` write still fails.
  Failed new-stack saves remove the directory they created. Any overwrite of an existing
  file via `file_write` also requires the mtime returned by `file_read`.
- Use read-only tokens by default; grant `write`/`admin` only when needed. `admin` can run
  arbitrary commands inside containers and delete stacks — treat it like root.

## Nodes and the peer mesh

`nodes_list` returns the local node and each paired peer the token's user may access
(per-user instance grants; administrators see every peer). Entries contain `nodeId`, `name`,
`url`, `status` (`online`/`connecting`/`offline`), `version` and `isLocal`.

Pass `node: <nodeId>` to any other tool to execute it on that paired node through the
encrypted peer tunnel. Omitting `node` or passing the local nodeId keeps local behavior.
Before relaying, the calling node enforces the token scope, the user's instance grant for
that peer and the local stack-tag grants; the remote node enforces the scope granted to the
calling peer for the requested tool (`read`, `write` or `admin`, mapped from the tool's MCP
scope). `nodes_list` itself is not relayable. Stack lists and stack metadata returned from a
peer are filtered with the caller's grants and tagged from the caller's database; tags passed
to `stack_save` stay local. Remote work uses the same validation, mtime guards and operation
limits as local work, plus a 150 s outer relay timeout. Offline nodes return `unavailable`; a
denied peer scope returns `forbidden`. Settings tools stay local-only and are never accepted
over the tunnel.

## Transport, auth and rate limits

- `POST /mcp` is the only MCP method. `OPTIONS` returns `204` with `Allow: POST, OPTIONS`;
  `GET`/`DELETE` return `405`. The server is stateless (no session ID, no SSE stream).
- Requests with an `Origin` header must match the `Host` header (the existing
  `UPTIME_KUMA_WS_ORIGIN_CHECK`/dev bypass applies); requests without `Origin` (server-side
  MCP clients) are allowed. No CORS headers are sent for browser clients.
- Rate limits are process-local: 120 requests/minute per token and 20 authentication
  failures/minute per client IP; exceeded limits return `429` with `Retry-After`. Reverse
  proxies can add their own limits. OAuth registration, token and revocation endpoints have
  their own per-IP limits; exceeding registration/token limits returns `429`.
- Every executed tool call is written to the `mcp_audit` table (`token_id`, `user_id`, `tool`,
  `required_scope`, `ok`, `error_code`, `duration_ms`, `details`, `created_at`). Arguments,
  commands, setting values and secrets are not stored; settings calls store only a redacted
  summary of the target and affected key names (or returned key count). Audit failures never
  break a tool response.

## Operational notes

- No extra environment variables are required; the endpoint uses the existing
  `IMPILA_*` configuration (port/host/data/stacks/TLS). Set `IMPILA_PUBLIC_URL` when
  using a reverse proxy or a non-default external origin for OAuth metadata and tokens.
- The endpoint lives at `/mcp` (not under `/api`). When using a reverse proxy, forward
  `/mcp` with the `Authorization` header preserved and allow `POST`; also forward
  `/.well-known/oauth-*`, `/oauth/*` and `/oauth/consent` for OAuth clients.
- Tokens can be created/revoked from the account menu while logged in. There is no separate
  settings page or audit viewer yet; token metadata can be managed through the modal.
- Peer-node routing is described above and in [PEERING.md](./PEERING.md); settings tools stay
  local-only and are never relayed over the peer tunnel.

## Development

Relevant code: `server/mcp/` (handler, tools, operations, output, rate limit, errors,
`oauth-routes.ts`), `server/routes/mcp.ts`, `server/routes/oauth/`,
`server/routes/.well-known/`, `server/services/api-tokens.ts`,
`server/services/oauth.ts`, `server/services/mcp-audit.ts`, `server/ws/handlers/tokens.ts`,
`server/ws/handlers/oauth.ts`, `server/peer/manager.ts`, `server/services/general-settings.ts`,
`server/services/redaction.ts`, `server/db/migrations.ts` (v2, v6, v15),
the account `ApiTokensModal.vue` component and `src/app/pages/OAuthConsentPage.vue`. Run
`pnpm test` for token, OAuth route/service, consent RPC, tool, rate-limit and migration
specs; `pnpm run check-ts`, `pnpm run lint`, `pnpm run fmt:check` and `pnpm run build`
complete the checks.
