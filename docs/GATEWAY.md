# Gateway: managed load balancing

Impila publishes HTTP(S)/WebSocket services through a per-node managed Caddy
stack. A publication (route) maps an ingress to a service backend and has a role on
each node:

- **local** (default): a stack service on this node, exposed here. Impila discovers
  the running replicas, health-checks them and reloads Caddy without restarting.
- **backend**: a stack service on this node kept internal for paired entry gateways.
  It never owns a public listener or TLS automation; it only serves peer traffic.
- **entry**: exposes a remote service through this gateway by joining a backend
  route announced by the owner node. It needs no local stack; hostnames, TLS, health
  and algorithm mirror the backend route (backend edits propagate), while the entry's
  enabled flag stays local.

Custom upstreams (formerly endpoint routes) remain for targets that are not stack
services (external devices, the management UI itself): explicit `host:port`
upstreams, admin-only.

The custom Impila gateway image ships the multi-node data-plane module (peer
credentials, QUIC/WebSocket data connections, the Caddy `impila_peer` transport,
the `impila_certstore` Caddy storage module and `/impila/status`). It supports
route announcements, joining a hostname route announced by a paired node,
symmetric entry across every node that joined the same route id with the same
hostname set, the replicated shared certificate store (B4), BYO static
certificates and gateway-aware drain/move (see "Gateway-aware drain and move"
below), opt-in placement with preview/execute and Ops audit/rollback, and
optional automatic rebalancing (see "Opt-in placement" and "Automatic placement"
below).

## Publishing a service

1. Open the admin **Gateway** page (`/gateway`) and choose **Publish service**.
2. Pick the node hosting the service, then the stack, service and target port
   (prefilled from detected container ports).
3. Pick the **entry gateway** and the ingress:
    - **Hostname**: one or more explicit hostnames served by the shared listeners.
      DNS is not managed by Impila; point the names at the entry gateway.
    - **Port**: a dedicated host port from the entry gateway's port pool. Dedicated
      ports stay local to the service node in this phase.
4. Set TLS (managed ACME for hostnames, or external/none), algorithm and health
   checks under **Advanced options**.
5. Save. For a service on the same node Impila creates a local route. For a remote
   service it creates an internal backend route on the service node, waits for its
   announcement, then creates the entry route on the chosen gateway. No compose or
   host-port change is required.
6. The stack's **Published** tab is a read-only summary of what is published (address,
   state, TLS, entry -> backend, targets and health). All management happens on the
   Gateway page, which lists every publication as a logical flow and can edit,
   enable/disable or delete it.

Each stack service has at most one route. Disabling a route keeps it in place (it
still reserves its hostnames or port) and removes it from the running gateway;
deleting it releases the hostnames/port. Routes are removed automatically when the
stack directory is deleted, except entry routes, which mirror a remote backend; the
Gateway page removes the whole publication (entry routes and backend route together).
Managed stacks such as `impila-gateway` stay read-only in the stack page.

## Gateway page and custom upstreams

The admin Gateway page (`/gateway`) aggregates every paired node's gateway state:
running state, HTTP/HTTPS ports, route count and data-plane connections per node;
all publications (stack, entry/backend and custom) merged by route id; the shared
certificate inventory; and the settings of the node selected in the page header.
Every route can be edited, enabled/disabled or deleted from this page; stack routes
are no longer edited from the stack page.

A **custom upstream** proxies to one or more explicit upstreams, given as `host:port`
(IPv6 as `[addr]:port`) — for example `192.168.68.129:80` for a device on the LAN.
It is node-wide (not tied to a local stack), supports multiple upstreams with
`least_conn`/`round_robin`, the same ingress modes (hostnames or dedicated port),
TLS modes and health-check settings as service routes. Custom upstreams are kept
when local stacks are removed; delete them explicitly or via the API/MCP. They are
created on the node selected in the page header and are admin-only.

## Multi-node shared hostname routes

Only hostname routes can be shared between paired nodes in this phase; port routes
stay local-only. Every enabled local stack route is announced over the existing
encrypted peer tunnel (`gatewayAnnounceRoutes`, peer `read` scope) as an ephemeral
snapshot carrying the route id, ingress hostnames, TLS/health/algorithm settings and
the current discovered target count (`healthyTargets`). Snapshots are replaced
atomically per peer and cleared when the tunnel closes. A peer only participates
when it advertises `gateway-v1` and `gateway-data-v1` and has a valid, unexpired
gateway descriptor signed by its node identity; older or misconfigured peers are
listed in the overview `warnings` and excluded.

A local hostname route with id `R` becomes a shared entry when at least one
eligible online peer announces the same id and the same hostname set. The public
handler then uses `weighted_round_robin` over one upstream per participating node:
the local node dials its internal loopback listener with weight = local healthy
target count, and each peer is dialed through the `impila_peer` transport with
weight = its announced healthy target count. All participating peers are listed in
the `apps.impila` route ACL. Routes that are not shared keep byte-identical v1
rendering; a route with zero local targets and no peer participants renders a
static 503, as does a shared route when every participant weight is zero.

- **Image requirement.** Shared routes require the custom Impila gateway image
  (`ghcr.io/kele23/impila-gateway`); switching the image to upstream Caddy is
  rejected while a shared route exists, and reconcile reports a clear error if a
  peer announcement activates a shared route under the wrong image.
- **Joining.** `saveRoute` / `gateway_save_route` accept an optional
  `joinRouteId` and `role` for a stack route. With the default `role: "local"` the
  route joins a shared local hostname route announced by peers running the same
  stack/service: the id and hostname/TLS/health/algorithm settings are adopted from
  the matching announcement (all eligible online announcements for that id must
  agree), while the request supplies local `stack`, `service`, `targetPort` and
  `enabled`. With `role: "entry"` the route joins a `role: "backend"` announcement
  by id and exposes that remote service on this gateway; no local stack is
  required, the local stack must not exist, and `stack`/`service`/`targetPort` must
  match the announcement. Entry routes mirror backend settings on reconcile and
  accept only `enabled` updates. Roles are immutable after creation. Endpoint
  routes, port routes, missing announcements, own existing route ids, hostname
  clashes and malformed roles are rejected. Cross-node ingress conflicts (different
  route ids using the same hostname set, or the same route id with different
  ingress) are reported as warnings; routes are never merged automatically.
- **Role compatibility.** Local routes pair only with peer local routes, backend
  routes only with entry routes, and entry routes only with backend routes, so a
  backend route and its entry gateways never form a symmetric local entry. The
  public listener and TLS automation exist only on local/entry routes; backend
  routes are excluded from public Caddy servers and ACME policies. ACME
  availability is checked on the entry gateway that terminates TLS, not on the
  backend node.
- **Lifecycle.** Route save/delete/disable, stack removal and replica scale changes
  re-announce the local snapshot after a successful reconcile. A peer disconnect
  clears that peer's announcements and re-derives entries; reconnect re-announces
  and restores participation. The overview exposes per-route `participants`
  (`nodeId`, `name`, `isLocal`, `role`, `online`, `capability`, `healthyTargets`,
  `weight`, `hasLocalRow`), `remoteRoutes` (announced routes with peer,
  `eligible`, `conflict`, `conflictReason`, `hasLocalRow`, `joinable`),
  `warnings` and `dataPlane`; the stack gateway status includes route
  `participants`.

## MCP automation

API tokens with the right scopes can manage publications through the Impila MCP
endpoint (`/mcp` on the Impila port):

- `gateway_status` (`stack`): read the gateway state, services, routes (including
  `role`), participants and targets (needs `read` scope + stack view access).
- `gateway_status` (no `stack`): node-wide overview with settings and all routes
  including route `role`, `participants`, `remoteRoutes` (including backend/entry
  announcements), `warnings` and `dataPlane` (needs `read` scope + admin role).
- `gateway_save_route`: create/update a publication. Stack service route: `stack` +
  `service` + `targetPort` (`role` defaults to `local`). Custom upstream: `name` +
  `upstreams`. Updates: `id` + changed fields (entry routes accept only `enabled`).
  Remote publication: on the service node create a hostname route with
  `role: "backend"`; on the entry gateway call again with `joinRouteId` +
  `role: "entry"` + matching `stack`/`service`/`targetPort`. Shared local hostname
  routes join with `joinRouteId` and no role (or `role: "local"`). Needs `write`
  scope (stack manage for stack routes; admin for custom upstreams and entry
  routes on stacks without a local copy).
- `gateway_delete_route` (`id`, optional `stack`): delete a route (stack manage
  access with `stack`; admin for custom upstreams). Delete entry routes and the
  backend route separately to remove a remote publication.
- `gateway_save_settings`: update enabled/image/ACME/DNS/HSTS/trusted-proxy settings (needs `admin`
  scope and admin role).

All gateway tools accept the optional `node` argument to target a paired node when
the token has access to it. See `docs/MCP.md` for the argument reference.

## How it works

- **Managed gateway stack.** Impila creates a normal stack named `impila-gateway` in
  the stacks directory, marked with `.impila-managed.json` and `impila.managed=true` /
  `impila.kind=gateway` labels. It is visible in the stack list with a
  "Managed by Impila" badge. Its compose file, files and lifecycle operations are
  protected from user changes; the reconciler owns it.
- **Image.** The default image is the custom Impila gateway image
  `ghcr.io/kele23/impila-gateway:<impila-version>` for release builds, pinned to the
  Impila release (Caddy 2.11.9 built with the `impila` app, the `impila_peer`
  transport and the data-plane module); local/unreleased and nightly builds default
  to `:latest`. The upstream `caddy:2.11.9-alpine` image remains valid for local-only
  routes; shared/entry routes require the Impila gateway image. The image can be
  changed in the gateway settings; the pin is per node. See
  [Gateway image pin and compatibility](#gateway-image-pin-and-compatibility).
- **Discovery.** Impila lists running containers of the route's compose service
  using the compose working-directory and service labels, picks the network shared
  by the replicas and updates the upstream list. It ignores stopped/one-shot
  containers.
- **Networks.** The gateway container is attached to the stack networks used by its
  routes and detached from networks no longer needed. The gateway is not exposed on
  those networks for anything other than the configured routes.
- **Config and reload.** The generated configuration is Caddy JSON
  (`caddy/caddy.json` in the gateway stack). Impila validates it before applying
  (via `caddy validate` inside the running gateway, or in a named/labelled one-off
  container for a non-running or newly selected image). A missing image is pulled
  first; pull failures and validation runner/timeout failures are reported separately
  from Caddy rejecting the configuration, and the one-off container is force-removed
  even after a timeout. The previous file is restored on rejection or unavailable
  target. Reload uses the admin API inside
  the container; the admin API is bound to localhost and is never published.
- **Events.** A `docker events` stream watches compose containers. Container
  start/stop/restart/scale events trigger a debounced reconcile; a periodic resync
  (60s) covers missed events and a reconnect triggers an immediate reconcile.
- **Health.** Routes use Caddy active health checks (`GET <healthPath>`, 2
  failures to mark a target down, 2 successes to bring it back, redirects followed)
  plus passive failure handling (30s window, 2 failures, 502/503/504). The route
  status view also probes each target from inside the gateway and shows Caddy
  request/failure counters. Set `healthChecks: false` on a route whose upstream has
  no anonymous path returning 2xx (for example an app that answers 401 on `/`), so
  Caddy does not mark a working upstream unhealthy; such routes rely on normal
  request failures and are reported with target health `unknown`.
- **Data plane.** With the custom image Impila writes an `impila` Caddy app into
  `caddy.json` when at least one route is shared with peers. The app carries the
  node id, a node-identity-signed gateway
  credential (Ed25519/X25519 public keys, nodeId, validity window; keys stay in the
  node identity row and the read-only config), the peer descriptors exchanged in the
  peer tunnel info frame (`gateway-data-v1` / `gateway-data-ws-v1` capabilities),
  the local loopback route listeners and the peer ACL per route. Peers connect over
  QUIC (`impila-data/1`, mutual TLS with credential-bearing Ed25519 certificates)
  on `dataUdpPort` and fall back to TLS-over-WebSocket + smux on `/peer-data` over
  `dataWsPort` when UDP is blocked. Caddy's admin API additionally exposes
  `GET /impila/status` on localhost inside the container (connection mode/state,
  active streams per peer and route); Impila polls it through `docker compose exec`
  and shows the parsed state as `dataPlane` in the gateway status/overview.
  Streams open with a route id only; the target rejects unknown routes and peers not
  listed for the route. No user traffic travels over the control peer tunnel.

### Gateway image pin and compatibility

- **Default pin.** Release images built from a git tag inject the Impila release
  version at build time (`IMPILA_RELEASE_VERSION` Docker build arg, for example
  `1.6.0`) and default the gateway image to the matching tag
  `ghcr.io/kele23/impila-gateway:1.6.0`. Local, unreleased and nightly builds have no
  baked release version and keep `:latest`, so fresh installs never point at a tag
  that has not been published. The image is stored in the `gateway` setting as
  `image`; `imageMode` is `default` while it follows the release pin and `custom` for
  an explicit override.
- **Overrides and older images.** Explicit images (another release tag, `:main`,
  `:latest`, a digest, or `caddy:2.11.9-alpine` for local-only routes) are kept.
  Settings saved by older Impila versions with the legacy floating default
  `ghcr.io/kele23/impila-gateway:latest` are treated as the default and migrate to
  the release pin when one is configured; save `:latest` explicitly if you want to
  keep following it. Older gateway images that do not expose `/impila/status` remain
  usable for local-only routes.
- **Handshake.** Impila emits `schema_version` in the `apps.impila` Caddy app
  (currently `1`); the Go module rejects any other schema during provision,
  including `caddy validate`. The admin endpoint `GET /impila/status` reports the
  module's `schema_version` and module `version` (minimum `0.1.0` for this schema).
  Impila checks both at startup and at the start of reconcile (before writing or
  reloading config), and while polling status. Malformed/non-integer schema values
  are reported as incompatibilities rather than treated as a missing status. On a
  mismatch Impila refuses to apply configuration, does not report a compatible data
  plane, and shows an actionable error naming the expected gateway image.
- **Upgrade path.** Upgrade Impila first. If you overrode the gateway image, update
  it in Gateway → Settings → Image to the tag shown in the error (the default
  follows the release automatically). Saving validates the target image in a
  named one-off container before replacing the running gateway, so an older running
  module does not block the upgrade and pull errors are reported accurately. If the
  new image passes validation but the replaced gateway then reports an incompatible
  module, Impila rolls back the settings, compose/config and running container to
  the previous image and reports the compatibility error. Keep `:latest` only if you
  deliberately want a floating nightly.
- **Rollback limits.** Rollback also restores the previous ACME root file and static
  certificate files, and removes a newly created compose file/marker when there was
  no prior gateway stack. It is best-effort: external network attachments made by
  Impila are not replayed on the restored container, and a failure while restoring
  is logged while the original compatibility error is still returned. The
  background reconciler will reattach networks on the next successful apply.

## Ports and conflicts

- The gateway prefers host ports 80 (HTTP) and 443 (HTTPS). If either is already
  used by another stack or process, Impila picks a free port from 8000-8999.
- A pool of 8 free dedicated ports from that range is published with the gateway
  stack so port-mode routes can be added or removed by reloading Caddy only. The
  pool is allocated once and stored in the `gateway` setting; v1 does not expand it
  automatically (remove a port route to free a slot). Port routes are announced for
  display only and are never joined or used as shared entry upstreams.
- Saving a route checks hostname collisions with other gateway routes and with
  hostnames already declared through Traefik/Caddy labels, and checks port
  collisions against the local port inventory. Gateway route hostnames are explicit
  (wildcards are rejected); uniqueness uses the same single-label wildcard overlap as
  ingress warnings, so a route `foo.example.com` collides with a compose label
  `*.example.com` but not with `example.com` or `a.b.example.com`.
- Public hostname routes (role `local`/`entry`, plus hostname custom upstreams)
  appear in the Ops ingress inventory with source `gateway`, route id and role/kind
  context, and participate in ingress conflict warnings and move/drain previews.
  Backend routes are internal and stay out of the public ingress inventory; disabled
  routes keep their reserved hostnames as stopped/declared entries. A hostname
  declared both by compose labels and by a gateway route of the same stack shows one
  row per source and never conflicts with itself; overlaps across stacks or nodes
  (including exact subdomains against a single-label `*.example.com` label, or identical
  wildcard labels) are reported like compose ingress.

## TLS

TLS is configured per route:

- `none`: plain HTTP on the shared listener (or the dedicated port).
- `external`: TLS is terminated by an existing proxy/load balancer that forwards
  plain HTTP to Impila; use this when 80/443 are already owned by that proxy.
- `acme` (default for hostname routes): Caddy obtains and renews certificates through
  ACME using Caddy's automatic HTTPS on the HTTPS listener. HTTP-01 needs the gateway
  to listen on host port 80; TLS-ALPN-01 needs host port 443 and TLS-ALPN enabled
  (`acmeDisableTlsAlpn: true` turns it off for HTTP-01-only CAs). Impila emits only
  the challenge types whose listener port is bound, so a gateway listening on 8080
  and 443 can still issue with TLS-ALPN-01, and one listening on 80 and 8443 can
  still issue with HTTP-01; at least one of those two combinations is required for
  an ACME route. With the custom Impila gateway image, the ACME certificate store is
  the replicated shared store below, so certmagic's distributed solver issues one
  certificate per hostname set for the whole mesh: any entry node that the hostname
  resolves to and that is reachable on the active challenge port can issue, and
  every entry node serves the certificate from the shared store. By default Caddy
  uses the public ACME directory; set `acmeDirectory` and
  `acmeTrustedRootPem` (and optionally disable TLS-ALPN) to use a private CA such as
  step-ca. The trusted root PEM is written to `caddy/acme-root.pem` in the gateway
  stack and mounted read-only into the container. Each hostname must resolve to the
  entry nodes and the challenge port (80 for HTTP-01, 443 for TLS-ALPN-01) must
  reach the gateway containers.
- `static` (hostname routes only): bring your own certificate. Pass
  `staticCertificate: { certificatePem, privateKeyPem }` when saving the route (WS,
  MCP `gateway_save_route` or `saveGatewayRoute`). Impila validates that both PEMs
  parse, the private key matches the certificate, the certificate is not expired and
  it covers every route hostname (SAN DNS names or CN; a single-label wildcard such
  as `*.example.com` matches one label). The certificate and key are stored in the
  replicated certificate store under `impila_static/<routeId>/cert.pem` and
  `key.pem`, and `tlsCertRef` is set to the route id. When rendering, Impila writes
  `<stack>/caddy/static/<routeId>.crt` and `.key` with mode `0600` and adds
  `apps.tls.certificates.load_files` entries for
  `/etc/caddy/static/<routeId>.crt` / `.key`; Caddy then skips automatic ACME for
  those subjects. Removing a static route or switching its TLS mode deletes the
  stored certificate and prunes the rendered files. Static is rejected for port-mode
  routes. Updating an existing static route without a new `staticCertificate` keeps
  the stored certificate and revalidates it against the current hostnames.
- **HSTS.** With `hstsEnabled: true` (the default) every HTTPS hostname route (`acme`
  or `static`) sends `Strict-Transport-Security: max-age=31536000` before proxying.
  `includeSubDomains` and `preload` are deliberately not sent: they would require
  every subdomain to stay HTTPS and are hard to undo. Plain HTTP hostname routes
  (`none`/`external`), the ACME HTTP-to-HTTPS redirect and dedicated port routes
  never send HSTS. Browsers cache the policy for `max-age`, so disabling
  `hstsEnabled` stops new responses from adding the header but does not clear an
  entry already cached by a browser until it expires.
- Port-mode routes accept only `none` and `external`. Existing stored rows keep
  their stored TLS mode; only new/updated routes without an explicit `tlsMode` use
  the defaults above (hostname to `acme`, port to `none`).

## Shared certificate store (B4)

- **Replicated store.** The node SQLite database (migration v12) holds `cert_store`
  (`key`, `value`, `version`, `writer`, `updated_at`, `tombstone`) and
  `cert_lock` (`name`, `owner`, `expires_at`, `updated_at`). Every store bumps
  the key's monotonic version (writer nodeId breaks ties) and every delete writes a
  tombstone; directory deletes also tombstone descendants and hide older entries.
  Tombstones are pruned after 24h.
- **Membership and replication.** Paired peers take part when they are online and
  advertise `gateway-certstore-v1` in the peer tunnel info frame. Certificate-store
  peer events (`gatewayCertStorePut`, `gatewayCertStoreGet`, `gatewayCertStoreList`,
  `gatewayCertStoreSync`, `gatewayCertLock`) require the peer `admin` scope.
  `Store` pushes to reachable members and waits bounded acks (1.5s default);
  `Load`/`Exists`/`List`/`Stat` read through to reachable members on a local miss
  (bounded ~1s) and persist merged newer entries. Anti-entropy digests run when a
  peer tunnel becomes ready and every 60s, exchanging newer records and lock rows so
  partitions converge on reconnect. Values are never logged (keys only).
- **Locks.** Lease locks are owned by the local node id (one gateway per node) with
  `lock_ttl_ms` (60s default). `acquire`, `renew` (heartbeat; `lease` is an alias) and
  `release` replicate to reachable members; expired locks can be taken over and
  renewing an expired or lost lease fails. Expired locks are cleaned up locally.
  There is no quorum/fencing: during a partition two nodes can briefly hold the same
  lock and issue duplicate certificates (rare); lock rows converge by
  `updatedAt`/expiry/owner after heal.
- **Shared routes and capability gating.** Shared ACME/static hostname routes require
  every participant peer to advertise `gateway-certstore-v1`. Peers lacking it are
  excluded from the shared entry (the route still works locally) and the overview
  `warnings` includes `peer-missing-certstore-capability`; joining an ACME/static
  announcement from such a peer is rejected.
- **Internal gateway API.** The gateway talks to
  `POST http://host.docker.internal:<impila httpPort>/api/internal/gateway/certstore`
  (Impila default port 5001) with `Authorization: Bearer <token>`. The token is a
  random 32-byte base64url secret stored in `node_identity.gateway_internal_token`,
  generated lazily and stable across restarts; it is written only to the gateway
  `caddy.json` and never exposed to browsers or logs. Compose adds
  `extra_hosts: ["host.docker.internal:host-gateway"]` for the Impila gateway image
  (containers on Linux need it to reach the host). Requests and responses are JSON
  with base64url values (`store`, `load`, `delete`, `exists`, `list`, `stat`, `lock`,
  `renew`, `lease`, `unlock`); errors are HTTP 4xx/5xx with
  `{"ok":false,"error":"..."}` (400 malformed, 401 unauthorized, 403 forbidden, 404
  missing, 409 `locked`/`lost`). No browser session is required; only the bearer
  token authenticates the caller. A missing or wrong token returns 401.
- **ACL.** Keys under `acme/...` (ACME account/challenge material) are allowed;
  `certificates/<issuer>/<domain>/...` only when `<domain>` is an enabled hostname of
  a gateway route on this node (including joined/shared routes);
  `impila_static/<routeId>/...` only for existing route ids. Absolute paths,
  backslashes, empty, `.` or `..` segments, and other prefixes are rejected. List
  prefixes are limited to `acme`/`certificates` and returned keys are filtered by the
  same ACL. Lock names are validated (no traversal) but are not secret.
- **Caddy storage module.** When the image is the Impila gateway image and TLS needs
  the store (any hostname `acme`/`static` route, or an emitted Impila data-plane
  app), `caddy.json` gets the global storage config
  `{"module":"impila_certstore","api_url":"http://host.docker.internal:<httpPort>/api/internal/gateway/certstore","token":"...","cache_dir":"/data/certmagic","request_timeout_ms":10000,"lock_ttl_ms":60000}`
  and sets `apps.tls.disable_storage_clean = true` (plus the harmless
  `apps.tls.disable_storage_check = true`). `disable_storage_clean` is required:
  Caddy 2.11.9 does not propagate `disable_storage_check` to per-automation-policy
  certmagic configs and storage maintenance would write `last_clean.json` outside
  the ACL; the Go module also handles the self-check key (`rw_test_*`),
  `last_clean.json` and `instance.uuid` locally, while the ACL keeps rejecting
  `rw_test_*`. With the upstream
  `caddy:2.11.9-alpine` image no storage config or `host-gateway` entry is emitted.
  The Go module caches reads under `/data/certmagic` so cached certificates keep
  serving while Impila is down; stores and locks fail during the outage and catch up
  on restart.
- **Certificate inventory.** The gateway overview includes
  `certificates: [{hostnames, issuer, notBefore, notAfter, source: "acme"|"static", holders: [nodeId...], shared}]`
  computed from `certificates/*/*.crt` and `impila_static/*/cert.pem` entries in the
  store (parsed with Node's X509; corrupt entries are skipped). `holders` lists the
  local node plus online store members; `shared` is true when more than one node
  holds a copy. Overview `warnings` add `certificate-expiring` (expires within 7
  days) and `certificate-expired`.
- **Encryption at rest.** `cert_store.value` is encrypted with AES-256-GCM (12-byte
  random nonce per write, 16-byte auth tag; versioned binary envelope `IMPILACS` +
  version `1` + nonce + ciphertext + tag, AAD bound to the record key). The 32-byte
  key lives outside SQLite at `<dataDir>/gateway-certstore.key`, mode `0600`,
  created atomically on first use (owner-only; never logged). Values are decrypted
  on read and for the overview inventory; peers and the internal gateway API keep
  exchanging plaintext values inside the existing encrypted peer tunnel / bearer
  API, and each node encrypts locally with its own key before persisting. Tombstones
  remain empty/unencrypted; versions, writers, locks, ACLs and pruning semantics are
  unchanged. Legacy plaintext rows are re-encrypted on startup and lazily on first
  read with their version/writer/updated_at preserved. Corrupt or undecryptable
  rows are skipped with a value-free warning so reads and the overview do not crash.
  If the key file is missing while encrypted rows exist, Impila does **not** generate
  a replacement: non-gateway startup continues, certificate-store operations fail
  closed with a clear error (internal API `503 store_unavailable`), and the key file
  must be restored from backup. If no encrypted rows exist, the key is created on
  first use.
- **Backups and recovery.** Any backup of the Impila data directory (or SQLite
  database) must include `<dataDir>/gateway-certstore.key` alongside `dockge.db`; a
  database backup without the key cannot decrypt `cert_store` values. Protect the
  key file as a secret and restore it at the same path. Losing the key means losing
  the stored ACME/static keys, so re-provision or reissue affected certificates.
- **Security and limitations.** Leaf private keys necessarily exist on every member
  gateway; revoking a peer does not retract keys already replicated; reissue affected
  certificates after a security incident. The key file sits on the same host and
  filesystem as the SQLite database: host root or anyone who can read the data
  directory can read both the database and the key, so `0600` only isolates other
  OS users and at-rest protection ends once the host/key is compromised. Gateway
  containers still receive leaf private keys (rendered into `caddy.json` / static
  cert mounts) as before. The bearer token is only as protected as the read-only
  `caddy.json` mount and the data directory permissions. `rw_test_*` keys stay
  forbidden. DNS-01 provider modules are not included (HTTP-01 / TLS-ALPN or static
  certificates only), and DNS records are not managed by Impila. HSTS is emitted by
  default on HTTPS hostname routes and `trusted_proxies` is emitted only when
  `trustedProxies` is non-empty (see Gateway settings and TLS).

## Placement and movable marker

Phase 3 placement is opt-in per stack. A stack or service declares itself
movable/stateless in its compose file, so the marker travels with the stack files and
stays compatible with vanilla Docker Compose/Dockge (unknown top-level `x-` extension
fields and labels are ignored by both). Markers are read from the raw compose file and
from the resolved `docker compose config --format json` form; labels are accepted as a
map or list in both. Parsing never rewrites or removes compose content.

```yaml
x-impila:
  movable: true              # stack default for every service
services:
  web:
    image: nginx
    labels:
      impila.movable: "true" # per-service override (canonical form is a quoted string)
  db:
    image: postgres
    labels:
      impila.movable: "false" # explicit opt-out
```

- **Stack default:** top-level `x-impila.movable`. A missing `x-impila`, a mapping
  without `movable`, or `x-impila` set to null means no default; unknown keys under
  `x-impila` are ignored. A non-mapping `x-impila` is reported as invalid.
- **Service override:** compose label `impila.movable` (map or list syntax,
  `impila.movable=true`). It overrides the stack default in both directions;
  `"false"` opts the service out.
- **Allowed values:** `true` and `false`, as YAML booleans or literal strings
  (trimmed, case-insensitive). Any other value, including an empty value, is invalid:
  it is reported as an issue, never treated as movable, never falls back to the stack
  default, and blocks the stack even if a service has a valid override. Invalid
  service labels block that service; an invalid stack default blocks the whole stack.
- **Raw vs resolved compose:** labels are plain strings in the resolved config; the
  top-level `x-impila` mapping is preserved. YAML anchors and merge keys
  (`<<: *alias`) are resolved for both forms, and direct declarations produce the
  same marker and guard result. Raw compose containing `extends` or `include` (or a
  merge construct that cannot be resolved) fails closed with `compose-unresolved`;
  pass the resolved `docker compose config --format json` output for those stacks.
  Variable substitution in volume sources also follows the resolved config.

### Placement semantics

Placement moves a whole stack (the unit used by drain/move). A stack is eligible only
when **every** service is effectively marked movable and every service passes all
guards. A stack-level marker applies to all services; a service label can opt one out.
A stack with only some services labeled is not eligible (the unmarked services are
reported). A marker on some services does not imply the whole stack is movable.

The pure guard lives in `common/gateway-placement.ts` and the compose parser in
`server/services/gateway-placement.ts` (`analyzeGatewayPlacementCompose`,
`parseGatewayPlacementMarker`, `evaluateGatewayPlacement`). `evaluateGatewayPlacement`
takes `{ compose, health }` where `health` must supply live facts for every marked
service: `replicas` (running replicas) and `alternativeHealthyTargets` (healthy
targets that remain serving while the moved stack's targets are withdrawn). Both are
required: a missing entry reports `missing-health`, and missing, non-finite,
negative or non-integer fields report `invalid-health`. The guard never falls back
to compose `deploy.replicas` (kept in the analysis as informational desired state
only). Zero values fall through to the threshold checks (`sole-replica`,
`no-alternative-healthy-target`). Phase 3b/3c pass live replica/target facts
through this input; the guard module does not need to change.

### Guards and reasons

Each reason has a stable `code`, optional `service`, a human-readable English
`message` and structured `details`:

| Code | Blocks when |
| --- | --- |
| `compose-unparseable` | The compose file/config is invalid YAML, has a non-mapping `services`, or contains a broken YAML merge key. |
| `compose-unresolved` | Compose uses `extends`, `include` or an unresolved merge construct; pass the resolved compose config. |
| `no-services` | The compose file declares no services. |
| `not-marked` | A service is not marked movable and has no stack default. |
| `marker-disabled` | A service is explicitly marked `false`. |
| `invalid-marker` | A marker value or `x-impila` extension has an invalid shape/value. |
| `stateful-volume` | A marked service declares a stateful mount: named volume, bind mount, anonymous volume, `volumes_from`, or an unknown/unresolved mount type. Read-only bind mounts block too. |
| `missing-health` | A marked service has no live `replicas`/`alternativeHealthyTargets` entry. |
| `invalid-health` | Live health facts are present but missing a field or not non-negative finite integers (including `NaN`, `Infinity`, negatives and fractions). |
| `sole-replica` | A marked service has fewer than 2 live replicas. |
| `no-alternative-healthy-target` | No healthy target remains available for the marked service while the stack is moved (live `alternativeHealthyTargets < 1`). |

Only `tmpfs` mounts are allowed for movable services (service `tmpfs:` key or long
syntax `type: tmpfs`): they are in-memory and ephemeral, so they do not travel with the
stack and do not carry state. Anonymous volumes are blocked conservatively even though
Docker recreates them per container, because data written there is lost when the
stack moves. Top-level named volumes that no service mounts do not block.

### Limits in phase 3a

- Phase 3a defines the marker, parser and pure guard. Phase 3b enforces the guard for
  gateway-aware drain/move with live facts (see the next section); phase 3c adds
  opt-in placement with preview/execute, Ops thresholds, audit and rollback (see
  "Opt-in placement" below). Phase 3d adds the admin UI/Ops surfacing for
  eligibility, preview/execute, audit history and alerts (see "UI, Ops surface and
  alerts (phase 3d)" below).
- Gating is stack-wide: a single-replica init or helper service blocks placement of
  the whole stack even when the published service is marked and scaled.
- The marker is an operator assertion that the service/stack is stateless; Impila only
  checks declared compose volume syntax, live replica counts and supplied health
  facts. State kept outside compose volumes (external databases, host paths not
  declared, application config files in the image, etc.) is not detected, and compose
  `devices`, `configs` and `secrets` are not inspected.
- Live `replicas` and `alternativeHealthyTargets` are required for every marked
  service; missing or invalid values fail closed (`missing-health`/`invalid-health`)
  and compose `deploy.replicas` is informational only.
- Raw compose is rejected with `compose-unresolved` when it uses `extends`, `include`
  or an unresolved merge construct; resolve it with `docker compose config --format
  json` before checking eligibility. Raw YAML anchors and valid merge keys are
  supported; variable substitution uses resolved values.

## Gateway-aware drain and move (phase 3b)

A drain or move of a stack is **gateway-aware** when the coordinator node owns at least
one enabled stack route for that stack (role `local` or `backend`). Disabled routes
and routes for other stacks do not make a move gateway-aware. Enabled entry routes on
the coordinator node mirror a remote backend and follow announcements, so they are
ignored on local-source checks just like on remote-source checks. A stack with no enabled
gateway route on the source node keeps the existing manual move/drain behavior and is
not subject to the movable-marker guard. Entry routes on other nodes are not owned by
the moved stack; they follow the backend announcements automatically.

Gateway-aware moves are only supported from the node that owns the routes (the local
source of `moveStack` / `drainNode`). A move whose source is a peer is refused before
anything is stopped when that peer reports enabled local/backend gateway routes for the
stack (the coordinator cannot retract or health-gate routes it does not own); disabled
routes and enabled entry routes mirroring a remote backend follow announcements and are
ignored. The target node must advertise `gateway-move-v1`, grant this node `read`,
`write` and `admin` peer scopes, have the Impila gateway enabled, and have no existing
stack route for that stack name (including an entry route mirroring the publication);
all of this is checked before retraction.

### Guard with live facts

The phase 3a guard is the gate. It receives the actual source compose file and live
facts collected for every service in the stack, never compose `deploy.replicas` or
desired state:

- `replicas`: running target containers discovered live for the service on the source
  node.
- `alternativeHealthyTargets`: healthy targets announced by eligible online peers for
  the same route id and compatible ingress (peer `local` announcements for a local route;
  peer `backend` announcements for a backend route). Services without an enabled route,
  port routes, endpoint routes, local-only routes and peers without a valid descriptor
  contribute 0, so they fail the `no-alternative-healthy-target` guard. A marked,
  non-routed helper service therefore also blocks the stack.

A service or stack that is unmarked, explicitly immovable, has a marker issue or a
stateful mount, has fewer than two live replicas, has no alternative healthy target, or
whose live facts cannot be collected is refused before any route is retracted or the
source is stopped (`missing-health` / `invalid-health` / `compose-unresolved` fail
closed). The refusal names the stable reason codes and per-service messages. There is no
override or exception flow in 3b.

### Sequence

1. **Guard and preflight**: evaluate the movable guard with the live facts above and
   inspect the target gateway status. Nothing on the source is changed if any check
   fails.
2. **Retract and drain**: persist the stack's enabled stack routes disabled, apply the
   gateway config once and update the local route announcement snapshot so peers drop
   this node's weight (shared entry and backend routes) and local listeners stop sending
   new requests to the stack. Then wait for in-flight work to finish. The Impila gateway
   image counts active HTTP requests per route through the `impila_inflight` handler on
   shared/entry/backend route configs and exposes them at `GET /impila/inflight` on the
   Caddy admin API. The `/impila/inflight` response is the required drain signal; the
   data-plane `/impila/status` active streams per route are only added when that
   response is present and never substitute for it (a zero-stream data-plane payload
   cannot confirm HTTP requests drained). The wait requires every affected route to stay
   at zero requests and zero streams for a 500 ms quiet period, polling every 250 ms, with
   a 30 s timeout. If the in-flight response is unavailable, disappears or fails during
   the wait (for example an older gateway image, a failed admin call, or the signal
   switching to null mid-wait) or the timeout expires, the move is **aborted**: the
   source routes are re-enabled, config and announcements are restored, and the error
   reports the remaining request/stream counts. It never proceeds without confirming the
   drain.
3. **Move**: run the existing move-v2 or legacy move flow (preflight, snapshot/import,
   target start, source removal/clone semantics). The source routes stay retracted while
   the stack is in transit.
4. **Destination health gate and re-enable**: the target deploys each moved route in an
   idempotent, disabled-first step (`gatewayMoveRoute` peer event, write scope) with the
   same route id, role, stack/service, ingress, TLS, algorithm and health settings
   (static TLS material is carried when present). Before enabling it, the target
   discovers live running containers for the service and requires at least one target
   where every target has container health not `unhealthy` and its HTTP probe to the
   route `healthPath` returns healthy. Peer-supplied gate timeout and poll values are
   clamped (timeout 10 ms..30 s, poll 1 ms..5 s) and one hard overall deadline bounds
   discovery, all sequential target probes and sleeps, so a stuck multi-target service
   cannot extend the gate or pin the gateway queue past 30 s. Only after it passes is the
   route enabled, which applies the destination config and announces it so entry
   gateways pick up the new backend/local participant. If the gate fails or enabling
   fails, the route is removed again and an actionable error is returned.
5. **Commit and cleanup**: a normal move deletes the source stack and then removes its
   retracted route rows; a clone (`keepSource`) keeps the source stack and re-enables
   its routes so both nodes announce the same route. Source cleanup mirrors route
   deletion: it clears the probe cache and prunes local static certificate files on the
   source gateway; the replicated `impila_static/<routeId>` certificate-store entry is
   kept when the destination route uses the same route id (deleting it would remove the
   moved route's certificate everywhere), and is deleted on ordinary route cleanup. No
   retracted route rows linger after a successful move. Before the destination route is committed (for example the
   health gate fails or a move step fails after the target started), rollback removes the
   destination route, removes the target stack, restarts the source stack and restores
   the source routes/announcements. Rollback failures are reported alongside the original
   error. Once the destination route is committed, a later source-cleanup failure is
   surfaced without taking the destination route down.

Operations are serialized through the gateway queue and the existing per-stack move
lock; re-running a refused or rolled-back move is safe. Structured logs use the
`gateway-move` category for guard/retract/drain/health-gate/rollback outcomes, and
`gateway` for route config/announcement changes.

### Limits in phase 3b

- Only local-source moves/drains are gateway-aware; remote-source moves with enabled
  local/backend gateway routes are refused (disabled and entry routes are ignored).
  Moving stacks between two peers requires running the move from one of the endpoints
  that owns the routes.
- Entry routes update through announcements on peers; the entry row itself stays on the
  entry node and is not copied. Moving a stack onto a node that already has an entry
  route for it is refused as a target route conflict.
- The guard is stack-wide: every service must be movable and every marked service needs
  at least two live replicas and an alternative healthy gateway target. A single-node
  cluster with no other node announcing the same route cannot pass the guard.
- In-flight tracking counts requests routed through the generated Caddy handlers; it
  does not see requests that bypass the gateway (direct container access), and streaming
  or WebSocket connections count as active until closed, so long-lived connections can
  hit the bounded drain timeout and abort the move (the safe default).
- The admin `/impila/inflight` endpoint and the `impila_inflight` handler require the
  matching Impila gateway image; with an older image the required drain signal is
  unavailable and gateway-aware moves fail closed. A signal that disappears mid-wait
  also aborts the move.
- Drain dry-run and the Move preview do not evaluate the gateway guard; phase 3d adds a
  gateway-aware note in the Move and Drain dialogs and surfaces server refusal/rollback
  results there. A real drain stops at the first gateway-aware refusal just like other
  per-stack failures.
- A coordinator crash or restart between route retraction and rollback/cleanup leaves the
  affected source routes persisted as disabled (retracted) until an operator re-enables
  them; the move lock is process-local and does not survive a restart.

## Opt-in placement (phase 3c)

Placement chooses a destination node for a local stack and, on execute, moves it with
the phase 3b gateway-aware flow. It is opt-in in two layers: the stack must carry the
phase 3a movable marker on every service (unmarked or guard-ineligible stacks are
refused), and global placement in Ops must be explicitly enabled. Placement refuses
(fails closed) when disabled, when settings are invalid, when any required live fact is
missing, or when no paired peer satisfies the policy.

### Placement settings and thresholds

Placement thresholds are stored in the admin Ops configuration under `placement`
(the same `getOpsConfig`/`setOpsConfig` admin WS events and `ops_config_get`/
`ops_config_set` MCP tools, with the same strict validation; no UI in 3c). Defaults:

| Field | Default | Metric from Ops inventory | Admission rule |
| --- | --- | --- | --- |
| `enabled` | `false` | — | placement executes only when explicitly `true` |
| `maxCpuLoadPerCore` | `0.85` | 1-minute load average / CPU count (`load1 / cpus`) | value <= limit |
| `maxMemoryUsedPercent` | `85` | `(totalMemBytes - freeMemBytes) / totalMemBytes * 100` | value <= limit |
| `minDiskFreePercent` | `15` | minimum free percent across all inventory disks | value >= limit |
| `maxStacks` | `50` | compose stacks on the node, counting the incoming stack | `stacks + 1 <= limit` |
| `maxRunningStacks` | `25` | running stacks (gateway target hosts), counting the incoming stack conservatively | `runningStacks + 1 <= limit` |

`maxCpuLoadPerCore` must be greater than 0 and at most 100; memory and disk
percentages are 0-100; `maxStacks` is an integer 1-1000000; `maxRunningStacks` is an
integer 0-1000000 (0 refuses every placement because the incoming stack is counted).
Stored corrupt values fall back to these defaults (placement disabled); runtime
settings that fail validation are refused with `invalid-settings`.

The same `placement` section carries the opt-in automatic placement policy under
`placement.auto` (disabled by default; inert unless `placement.enabled` is also
true): `enabled` (boolean, default `false`), `intervalMinutes` (integer
5-1440, default 15), `cooldownMinutes` (integer 5-10080, default 60) and
`maxMovesPerRun` (integer 1-10, default 1). Section and field validation is the
same strict WS/MCP validation as the thresholds; corrupt stored values fall back
to the defaults field by field.

### Candidate selection

The source is always the local node and is excluded from candidates. For every paired
peer the engine reads: Ops capacity inventory (local and peers, from the same
`nodeInventory` admin-scope peer event as `ops_inventory`), fresh
`port-inventory-v1` snapshots (port bindings and ingress hostnames), peer scopes and
advertised capabilities, target stack existence (`getStack`), and, when the source
stack has enabled local/backend gateway routes, target gateway status (`getGatewayStatus`).
Candidate exclusions are structured and cumulative, including: source node; offline or
unreachable peer; missing or incomplete inventory facts (old peers included; fail closed);
missing `admin` peer scope; missing `move-v2`, or missing `gateway-v1`/`gateway-move-v1`
when routes move; unsupported or unreachable port inventory; target stack already exists
or cannot be verified; target gateway disabled, unreachable or already holding a route for
the stack; missing create permission; any failed threshold; any host-port conflict
(running or stopped target entries); any ingress hostname conflict.

The stack guard is the phase 3a guard evaluated with live facts: replica counts are
discovered from running containers and `alternativeHealthyTargets` from eligible peer
announcements for the stack's enabled local/backend routes. Missing live facts fail closed
as `missing-health`. A stack with no enabled local/backend route has no alternative healthy
gateway target (0) and is therefore refused until it is published with another healthy
target.

Eligible destinations are ranked by deterministic weighted pressure (lower is better):
`0.35 * (load1 / cpus) + 0.30 * (memoryUsedPercent / 100) + 0.15 * (diskUsedPercent / 100)
+ 0.10 * (stacks / maxStacks) + 0.10 * (runningStacks / maxRunningStacks)`, rounded to 6
decimals; ties are broken by lexicographically smaller `nodeId`. The top candidate is
selected; all candidates remain in the preview with rank, score, threshold facts,
conflicts and reasons.

### Preview, execute, audit and rollback

Admin-only WS events `previewGatewayPlacement` and `executeGatewayPlacement` accept
`{ stackName }`; admin-scoped MCP tools `gateway_placement_preview` and
`gateway_placement_execute` accept `{ stack }`. All act on the local node as source.

- **Preview** is read-only: it returns the full plan (effective settings, guard result,
  per-candidate exclusion reasons and threshold facts, port/ingress conflicts, deterministic
  ranking, selected target, route/publication impact and warnings). It does not move stacks,
  retract or change routes, write settings, or record an Ops run. Reading fresh port inventory
  may refresh the shared 5 s in-memory port-inventory cache; that is not a durable write.
- **Execute** recomputes the plan, refuses when placement is disabled, the guard fails, a
  preflight fails or no candidate is eligible, and otherwise calls the phase 3b
  gateway-aware `moveStack` for the selected target. That flow retracts and drains the
  source routes, moves the stack through move-v2, runs the destination route health gate,
  applies/announces routes and rolls back the destination route/target stack and restores
  the source routes on failure. The placement error surfaces the move error and a rollback
  summary (`restored`, `rollback-failed`, `uncertain` or `reported-in-error`).
  Concurrent placement executions for the same stack are rejected with a busy error before
  any work; the move itself keeps the existing per-stack move lock.
- **Audit**: every execute outcome (including refusals) records an Ops activity run with
  kind `placement`, the stack name and status `success`, `failed` or `refused`. The
  bounded JSON detail contains decision inputs/outputs: source/target, effective placement
  settings, guard result and reasons, candidate summaries with reasons/threshold facts,
  route impact, warnings and (for failures) the error and rollback summary. Webhook secrets
  and other secrets are never included. Structured logs use the `gateway-placement`
  category; the 3b move keeps `gateway-move` and `gateway`.

### Limits in phase 3c

- Local-source placement only; remote-source placement and moving routes between arbitrary
  peers remain out of scope. Phase 3d adds the admin UI/Ops surfacing and alerts
  described in the next section; optional automatic placement is described under
  "Automatic placement".
- Placement is stricter than manual drain/move: any port conflict (even with a stopped
  target stack) or ingress conflict excludes a candidate, and port remaps are not part of
  placement (use manual drain/move with `portRemap`).
- Old peers without `nodeInventory`, `move-v2`, `port-inventory-v1` or gateway
  capabilities are tolerated (no crash) but excluded fail-closed with explicit reasons.
- Placement facts are not reserved: capacity can change between preview/execute or between
  plan and move; the 3b move re-checks target stack, ports, guard and gateway state. A
  coordinator crash during the delegated move keeps the 3b caveats above.
- Only phase 3b rollback is used; there is no separate placement rollback history beyond
  the recorded Ops run and the move error/rollback summary.

## UI, Ops surface and alerts (phase 3d)

Phase 3d exposes the phase 3a-3c placement features without changing their safety
rules. The web app and Ops settings stay admin-only, and the UI calls the existing
admin WS events (`getOpsConfig`, `setOpsConfig`, `previewGatewayPlacement`,
`executeGatewayPlacement`) and Ops run listing; the MCP tools are unchanged.

### Ops Placement tab

- The admin **Ops** page adds a **Placement** tab scoped to the selected machine.
  It loads the node-local `placement` config through `getOpsConfig` and saves only
  the `placement` section through `setOpsConfig`, so other config sections round-trip
  unchanged. Fields: enable toggle (default off), max CPU load per core, max memory
  used percent, min disk free percent, max stacks and max running stacks. The client
  validates the same bounds as the server and shows per-field errors; server
  validation remains authoritative. The same panel includes the **Automatic
  rebalancing** controls (enable toggle, interval, cooldown, max moves per pass, a
  manual "Run automatic pass now" action and the last automatic run status from
  history) with notes explaining the trigger, opt-in marker, safety checks and move
  impact. A limits-and-safety note explains that placement moves whole stacks, is
  stricter than manual move/drain, that automatic rebalancing is a separate opt-in
  setting that stays off by default, and that live facts can change between preview
  and execute.
- **Preview/execute**: pick a local stack from the node's stack list, call
  `previewGatewayPlacement`, then `executeGatewayPlacement` after a confirmation
  dialog. The panel renders the full plan: readiness status, refusal reasons, guard
  result (stack marker, per-service marker and eligibility, guard reasons, live
  replicas and alternative healthy targets), route impact (gateway-aware flag,
  retracted/announced flags, per-route role/ingress/moved), warnings, and every
  candidate with eligible candidates first by rank and excluded candidates
  alphabetically, each with exclusion reasons, threshold facts (value/limit/pass-fail),
  port/ingress conflict counts and warnings. Execute is enabled only for an executable
  plan; concurrent executions surface the server `busy` error. Success shows the
  destination, rank/score, move mode and audit run id; failures show the server error,
  the server-provided rollback summary (falling back to error-message classification for
  older servers: `restored`, `rollback-failed`, `uncertain` or `reported-in-error`) and
  the audit run id. Refusals and busy errors show their own title and never show a
  rollback because no move ran.
  Preview, execute and placement history run from this node as the source: when a
  paired machine is selected the panel says to switch to **This node**, while that
  machine's placement settings remain editable.
- **Stack Ops tab**: local stacks get a **Gateway placement** card in the stack
  workspace Ops tab. It runs one preview on open/refresh (no polling) to show
  movable-marker and guard eligibility plus placement actions, links to the Ops
  Placement tab with the stack preselected, and refreshes the stack activity list
  after an execution.
- **History**: the Placement tab lists recent Ops runs with kind `placement`
  (`listOpsRuns` with `kind: "placement"`) showing status, stack, time, duration,
  parsed outcome/target/error/rollback/refusal codes and a collapsible raw audit
  detail. The Ops Activity tab and the stack Ops recent activity list label
  `placement` runs and the `refused` status. Preview stays read-only and records no
  run.
- **Move and drain dialogs**: the Move and Drain modals show a gateway-aware note
  when a destination is selected. Existing manual flows still work: stacks without
  enabled local/backend gateway routes keep the normal move/drain behavior, and
  guard/health-gate/drain refusal reasons returned by the server appear as the dialog
  error or per-stack drain reason with the phase 3b source restoration/rollback.

### Placement and gateway-move alerts

- Four webhook alert kinds are recorded through the existing Ops alert pipeline
  (`alert_event`, signing, cooldown, retry) and rendered in the Ops Alerts events table
  with dedicated labels: `placement-refused`, `placement-failed`,
  `gateway-move-refused` and `gateway-move-failed`.
- Placement records an alert for a refused execute (refusal reason codes plus audit
  run id) and for a failed execute (target, error, rollback summary and audit run id).
  Gateway-aware moves and drains record `gateway-move-refused` for
  preflight/guard/drain refusals and `gateway-move-failed` for execution failures,
  including the error and rollback summary. Placement suppresses the nested
  gateway-move alert because it records its own placement alert.
- Dedupe keys are `placement-refused:<stack>`, `placement-failed:<stack>`,
  `gateway-move-refused:<stack>` and `gateway-move-failed:<stack>`. Repeated
  outcomes for the same stack and kind are suppressed by the existing minimum
  60-minute window (or the configured cooldown when longer). Payloads never include
  webhook secrets and delivery follows the configured alert channels (webhook, Telegram,
  email); see docs/BACKUP.md for channel secrets and limits.

### Limits in phase 3d

- Placement preview/execute and placement history are local-source only. A paired
  machine's placement settings (including automatic placement) can be edited from
  Ops, but executing from it requires being on the source node because the placement
  WS events are top-level admin events. Automatic placement runs independently on
  each node against its own local stacks and Ops settings.
- The UI does not poll for placement results and does not auto-refresh plans; re-run
  preview after settings or live facts change. Execute always recomputes the plan
  server-side.
- Alerts use the configured webhook only; there is no per-kind enable/disable switch
  beyond the existing webhook toggle and thresholds.
- Rollback summaries shown in the UI and alerts are derived from the move error text
  with the same classification as the server; there is still no separate placement
  rollback history.
- Two-node live acceptance is documented below and was not executed on the
  development host used for phase 3d (no Docker daemon or Go toolchain).

## Automatic placement

Automatic placement/rebalancing is an opt-in extension of phase 3c/3d. It is
disabled by default and only acts while both `placement.enabled` and
`placement.auto.enabled` are true. Each node runs its own pass for its own local
stacks and its own node-local Ops settings; paired nodes' settings are never read
or applied by this node's pass, and a pass only ever uses the local node as the
source.

### Trigger

The scheduler evaluates automatic placement every `placement.auto.intervalMinutes`
(default 15; first due tick runs at startup) in an independent tick with its own
in-flight guard. Sampling happens only while both gates are enabled; while
disabled the tick only clears the in-memory cooldown state. A pass first reads the
local node's Ops inventory and evaluates the same admission thresholds as manual
placement using the conservative incoming-stack projection:

- CPU: `load1 / cpus > maxCpuLoadPerCore`
- memory: `memoryUsedPercent > maxMemoryUsedPercent`
- disk: `diskFreePercent < minDiskFreePercent`
- stacks: `stacks + 1 > maxStacks`
- running stacks: `runningStacks + 1 > maxRunningStacks`

Automatic placement triggers only when at least one of those checks fails on the
local node. A node under every threshold never evaluates or moves anything, and a
remote peer being over threshold does not trigger a pass on this node. Missing or
malformed local inventory facts (or an unavailable inventory read) fail closed.

### Stack eligibility and destination choice

Only local managed stacks whose every service carries the movable marker (the
phase 3a opt-in) are considered; the same guard with live health/replica facts,
destination thresholds, peer scopes/capabilities, target stack and gateway route
checks, port/ingress conflicts and permission checks as manual placement apply.
Automatic placement has no browser session: destination create-permission checks
are skipped because an admin explicitly enabled the policy, while every capacity,
capability, scope, target and gateway fact still fails closed.

For each candidate stack the engine recomputes the same plan as preview and uses
the same deterministic candidate ranking (it does not reimplement scoring). A
destination is accepted only when it clearly improves headroom: the selected
candidate's pre-move weighted pressure must be strictly lower than the source's,
and its pressure after adding the incoming stack (conservatively +1 stack and +1
running stack) must still be strictly lower than the source's pre-move pressure.
This prevents moving onto a node that would become at least as pressured as the
source and avoids ping-pong between peers.

### Safety, locks and cooldown

A pass fails closed on missing/stale inventory facts, missing live guard facts,
missing peer capabilities/scopes/inventory, old peers without compatible
capabilities, and stacks with an active operation: a held stack lock (update/heal,
snapshot, move, drain, log-rotation apply or auto-sleep), the per-stack placement
lock, an active compose operation or an active terminal on the stack directory.
Stacks are checked before planning and again right before execution. Each move
recomputes the plan under the placement lock and re-runs the threshold trigger,
the fresh `placement.auto` check (enabled and unchanged interval/cooldown/
`maxMovesPerRun`; disabling or reconfiguring automatic placement mid-pass fails
closed) and the destination-improvement check immediately before calling the
gateway-aware move.

Per-stack cooldowns (`cooldownMinutes`, default 60) suppress repeated automatic
moves of the same stack, and each pass performs at most `maxMovesPerRun` placement
executions (default 1, max 10), evaluates at most 10 executable placement plans
(non-executable stacks do not consume the budget; the next pass rotates its
starting stack after the last stack planned so later candidates are not starved)
and stops after a 60-second wall-clock budget checked between stack evaluations
(a single plan waiting on peers can exceed the budget). Cooldown state is in memory and is cleared on Impila
restart, whenever placement or automatic placement is disabled, and whenever the
stored placement config changes. Manual placement/execute stays available and
shares the same per-stack placement lock, audit, rollback and alert paths, so a
manual move cannot race an automatic one.

### Execution, audit, alerts and API/UI

Automatic execution delegates to the same phase 3c/3b internals as manual execute:
the plan is recomputed, the per-stack placement lock is held, the gateway-aware
move handles route retraction/drain, destination health gate, announcements and
rollback, and every outcome is recorded as an Ops `placement` run. Refusals and
failures additionally raise deduplicated alerts; a successful move records the
run only (no alert). The bounded JSON audit detail marks `trigger: "automatic"`
(manual runs use `trigger: "manual"`); failure/refusal alerts use the existing
`placement-failed`/`placement-refused` kinds, per-stack dedupe keys and
cooldown window, now carrying `trigger` in the payload. A pass that finds no
threshold pressure, no eligible stack, no safe destination or a mid-pass
disable/reconfiguration records no move and no alert; guard-ineligible stacks are
skipped without reporting a refusal.

Admins can run one pass on demand with the existing step-up-protected
`runOpsTask` WS event / MCP `ops_run_task` task `placement-auto`
(`run: null`; each stack outcome is recorded as a placement run). Configuration
round-trips through `getOpsConfig`/`setOpsConfig` and
`ops_config_get`/`ops_config_set` under `placement.auto`. The Ops Placement
tab exposes the automatic controls, a "Run automatic pass now" action on the local
machine, the last automatic run status from placement history and an
"Automatic" badge on automatic history rows.

### Limits

- Automatic placement is local-source only and per node. It cannot drive another
  node's scheduler and does not migrate configuration between nodes.
- Inventory has no historical cache: "stale" facts are detected as missing,
  malformed, offline/unreachable peers or unavailable live facts, all of which
  fail closed.
- Automatic moves are still stricter than manual drain/move (no port remaps,
  conflicts exclude a candidate) and depend on the same live facts; a crash during
  the delegated move keeps the phase 3b caveats and rollback summary.
- Cooldown state is in memory only; after a restart the first pass may move a
  stack again if it is still over threshold and a safe destination exists.
- Live two-node automatic placement was not exercised on the development host
  (no Docker daemon or Go toolchain); coverage is by fake-based Vitest suites and
  the manual acceptance checklist below.

## Limits in v1

- Stack routes balance local replicas; entry routes publish a remote service
  through a paired node's internal backend route; custom upstreams proxy to explicit
  addresses over the network. Shared local hostname routes can be joined across
  paired nodes and served symmetrically by every participating node. Port routes
  stay local-only, and remote (entry) publications require hostname ingress. Static
  TLS is not supported for backend/entry routes yet. Hostname routes share the
  replicated certificate store and support static certificates; see the TLS
  sections above.
- No autoscaling: balancing distributes traffic across existing replicas, it does
  not spawn or remove replicas.
- No sticky sessions or session affinity. Applications keeping sessions in memory
  need a shared session store or external affinity.
- The health status shown for each target is a gateway-side probe plus Caddy
  request/failure counters, not Caddy's internal active health state. The custom
  module's `/impila/status` currently reports data-plane connections and active
  streams, and `/impila/inflight` reports active HTTP requests per route; per-upstream
  Caddy health state is shown as before.
- Ops auto-sleep stops idle stacks without retracting their gateway routes. A sleeping
  gateway-routed stack keeps its route rows and target upstreams, so requests reach the
  gateway but fail until the stack is started again (there is no wake-on-request proxy).
  Auto-sleep skips routed stacks with active in-flight requests, active streams or growing
  upstream request counters, and fails closed when the in-flight, data-plane or counter
  signal is unavailable.
- Route hostnames/ports are checked against Traefik/Caddy labels and the local port
  inventory. The inventory includes listening sockets of host processes that no
  managed stack owns (scanned through a short-lived `--network host` container with
  the running Impila image, with a local `/proc/net` fallback): they appear under
  **Host listeners** in Ops → Ports with a `host` badge and are avoided by the
  gateway port allocator and conflict checks.

## Gateway settings

The managed gateway uses the `gateway` setting (type `gateway`):

```json
{
    "enabled": true,
    "image": "ghcr.io/kele23/impila-gateway:1.6.0",
    "imageMode": "default",
    "httpPort": 80,
    "httpsPort": 443,
    "portPool": [8000, 8001, 8002, 8003, 8004, 8005, 8006, 8007],
    "dataUdpPort": 8008,
    "dataWsPort": 8009,
    "acmeDirectory": null,
    "acmeTrustedRootPem": null,
    "acmeDisableTlsAlpn": false,
    "dnsServers": [],
    "hstsEnabled": true,
    "trustedProxies": []
}
```

`httpPort`/`httpsPort`/`portPool`/`dataUdpPort`/`dataWsPort` are allocated when the
gateway stack is first created and then kept; they are read-only in the UI and
rejected by the settings API. The data ports are published as UDP/TCP so paired
gateways can reach the QUIC and WebSocket listeners; the advertised host of a peer is
its Impila URL hostname.
`image` defaults to the gateway image pinned by the Impila release build (or
`:latest` when no release version is baked in); setting an explicit image stores it
as a custom override (`imageMode: "custom"`) and keeps it across upgrades. A legacy
stored `ghcr.io/kele23/impila-gateway:latest` without `imageMode` is migrated to the
release pin on read when one is configured; save `:latest` explicitly to keep
following the floating tag. See
[Gateway image pin and compatibility](#gateway-image-pin-and-compatibility).
`enabled: false` turns the feature off: existing routes stay stored but the gateway is
left untouched; new saves are rejected. Settings are edited from the Gateway page or
`gateway_save_settings`. `dnsServers` are added to the gateway container (needed when
the ACME directory or an upstream uses a name resolved by a local DNS server). The
ACME trusted root PEM is public certificate material; the ACME account private key
stays in the gateway's data directory.

`hstsEnabled` (default `true`) controls the `Strict-Transport-Security` header on
HTTPS hostname routes described in the TLS section. `trustedProxies` accepts up to
32 IPv4/IPv6 addresses or CIDR ranges, validated and deduplicated; invalid entries
are rejected by the settings API. When non-empty it is emitted as Caddy's
server-level `trusted_proxies` (`http.ip_sources.static`) on every HTTP server, so
Caddy trusts forwarded headers only from those ranges; when empty the option is
omitted and Caddy ignores client-supplied `X-Forwarded-*` headers, using the direct
connection address. Only list proxies that really sit in front of the gateway:
trusting a range lets clients in it spoof `X-Forwarded-For`, `X-Forwarded-Proto` and
`X-Forwarded-Host` as seen by upstream applications. `client_ip_headers` is left at
Caddy's default (`X-Forwarded-For`).

## Troubleshooting

- Open the admin **Gateway** page for the cluster view (gateway nodes,
  publications as entry -> route -> backend flows, certificates, settings and
  per-target health). The stack's **Published** tab is a read-only summary.
- Inspect the `impila-gateway` stack logs from the stack page or with
  `docker compose -p impila-gateway logs gateway` on the host.
- If saving a route returns a Caddy validation error, the previous configuration is
  kept and the new one was not applied; fix the reported route/health/TLS issue.
  Failures to pull a gateway image or to run the validation container are reported
  as such, not as Caddy rejections.
- If startup or reconcile reports a gateway module schema or version mismatch, the
  running gateway image does not match this Impila release. Set Gateway → Settings →
  Image to the release tag named in the error (or upgrade Impila), then save; Impila
  validates the target image before replacing the running container and rolls back
  to the previous image if the replacement reports an incompatible module. The
  compatibility rules are described in
  [Gateway image pin and compatibility](#gateway-image-pin-and-compatibility).
- Removing the gateway entirely: delete all publications, then stop and remove
  the `impila-gateway` stack from the host (the UI refuses to delete a managed
  stack). With no routes and no managed marker, Impila does not recreate it.

## Verification checklist (host with Docker)

1. Create a stack with a service scaled to 3 replicas and a known container port.
2. Publish the service from the **Gateway** page with a hostname or a port route;
   verify requests reach the service, the Gateway publication shows 3 targets and
   the stack **Published** tab (read-only) shows the same publication.
3. Stop one replica: after two failed health checks its target is marked down and
   requests keep succeeding through the remaining replicas.
4. Scale up/down: target counts and health update without editing the gateway.
5. Disable the route: the gateway stops serving it and detaches the stack network.
6. Delete the route and the stack: the route disappears and the gateway config is
   empty. Confirm the gateway stack refuses delete/stop/rename/move via the UI/API.
7. Add a custom upstream with an explicit upstream (for example another host on
   the LAN), enable it and confirm traffic reaches that upstream; verify health
   checks can be disabled for apps that require authentication.
8. Pair two nodes running the custom gateway image. Publish a service hosted on
   node A through node B: the Gateway page creates a backend route on A and an entry
   route on B with no compose or host-port change. Confirm B serves the hostname
   while A's backend route has no public listener, edit the publication on A and
   see hostnames/TLS/health mirror on B, and confirm the Gateway flows show entry
   and backend nodes. Stopping A marks the publication as backend-only/unavailable
   on B; deleting the publication removes both routes.
9. Create a local hostname route on two nodes running the same stack and join it
   via `joinRouteId` (or the shared announced routes card). Confirm both hostnames
   serve replicas from both nodes, the overview lists participants/weights and no
   warnings, and stopping one node removes it from the other's entry while
   remaining traffic keeps working. Confirm port routes stay local-only.

## Automated two-node e2e harness

`e2e/gateway/` is a self-contained Docker Compose harness for the multi-node
gateway flow. It builds the Impila and gateway images from the repository, runs
two Impila nodes with separate Docker daemons (Docker-in-Docker, because the
managed gateway stack name is fixed), Pebble as the ACME server, and a Node 24
orchestrator that drives setup, pairing, publications and client checks. See
`e2e/gateway/README.md` for requirements, environment variables and coverage.

From the repository root:

```bash
./e2e/gateway/scripts/run.sh
```

It verifies scripted setup/login, invite pairing with gateway capabilities,
backend/entry publication across nodes, a local hostname route, ACME HTTP-01
issuance through Pebble, certificate inventory and replication, HTTPS content
and HSTS through the entry gateway, the HTTP 308 redirect, and that the backend
node does not expose the route publicly. Failure logs are collected under the
work directory.

`.github/workflows/gateway-e2e.yml` runs the harness on `workflow_dispatch`,
release tag pushes (`v*` and bare semver) and pull requests touching the harness,
gateway image, gateway server code, runtime startup files or Dockerfile; fork
pull requests skip the privileged job. The main Node.js CI job also runs a
startup smoke test against the built server after the build. Remaining manual checks:
rootless Docker, real DNS and a public ACME CA, symmetric shared local routes
and port routes, certificate lock/partition/failover tests, and drain/move and
placement flows on live nodes.

## Phase 3 two-node manual acceptance runbook

Two live nodes are required (A = source node with the stack, B = destination):
both run the same Impila release with the matching managed gateway image, Docker
is available on both, the nodes are paired with read/write/admin scopes, and the
gateway is enabled on both. The development host used for phase 3d has no Docker
daemon and no Go toolchain, so this runbook is **pending**; the automated evidence
is listed at the end.

### Preparation

1. On A create stack `web-demo` with a stateless service scaled to two replicas and
   marked movable:

   ```yaml
   x-impila:
     movable: true
   services:
     web:
       image: nginx
       deploy:
         replicas: 2
   ```

2. Publish a hostname route for `web-demo`/`web` on A. On B run a healthy copy of
   the same stack and join/share the same local route (or otherwise ensure B
   announces healthy alternative targets for the source route). Confirm requests to
   the hostname succeed and both gateways list healthy targets.
3. Confirm the negative marker cases on A before any move: remove `x-impila` to see
   `not-marked`; add `impila.movable: "false"` to see `marker-disabled`; add a bind
   mount to see `stateful-volume`; set a service to one replica to see
   `sole-replica`. Restore the valid marker and two replicas afterward.

### Settings and preview

4. Open **Ops -> Placement** on A. Confirm placement is disabled by default, invalid
   values (CPU 0 or >100, memory >100, stacks 0, non-integers) show field errors and
   block save, and a valid save persists through `setOpsConfig`. Confirm other Ops
   sections are unchanged.
5. Keep placement disabled: preview a marked stack and confirm readiness reports
   placement disabled and execute is unavailable.
6. Enable placement on A. Preview `web-demo`: check the guard result, per-service
   marker, live replicas (2) and alternative healthy targets (>=1), route impact and
   ranked candidates with threshold facts. Confirm preview records no Ops run and
   changes no stack, route or setting.
7. Tighten one threshold (for example max CPU load per core below B's load) and
   re-preview: B must be excluded with the matching `threshold-*` reason and failed
   threshold fact. Also verify a port/ingress conflict on B excludes B. Restore
   usable thresholds.

### Execute and audit

8. Execute placement for `web-demo` from A after the confirmation dialog. Confirm the
   stack is moved to B, the source routes are retracted/drained and the destination
   routes are health-gated and enabled, and hostname traffic keeps succeeding.
9. Confirm a `placement` Ops run with status `success` appears in the Placement
   history and Ops Activity (kind and status labels) and in the stack Ops activity,
   with target, move mode and audit run id; the raw detail is valid JSON and contains
   no secrets.
10. From the stack Ops tab on A, open the placement card for a local stack: confirm
    eligibility appears without polling and the link opens Ops Placement with the
    stack preselected.

### Refusals, alerts and rollback

11. Configure an Ops webhook, execute placement on an unmarked stack: the run is
    `refused`, the UI shows refusal reasons, and a `placement-refused` alert is
    recorded (also check repeat suppression inside 60 minutes and the Alerts table
    label).
12. Move a stack with an enabled local/backend gateway route using the normal Move
    or Drain dialog: confirm the gateway-aware note is shown, the move succeeds for a
    marked eligible stack, and an unmarked/guard-failing stack fails with the guard
    reason. Drain must stop at that first failure and restore source routes.
13. Force a destination health-gate failure (for example make the target service
    unhealthy on B). Confirm rollback of the target route/stack and restoration of the
    source stack/routes, the error + rollback summary in the dialog/UI, a
    `placement-failed` (or `gateway-move-failed` for a manual move) alert, and a
    failed/rollback audit run. Where possible also force a rollback failure and check
    the `rollback-failed` summary.
14. Start two simultaneous `executeGatewayPlacement` WS calls for the same stack (for
    example via a scripted pair of connections) and confirm the second returns the
    `busy` error before any work and no duplicate work or alerts occur. A sequential UI
    rerun does not exercise `busy` because the UI disables concurrent clicks.

### Automatic placement

15. Leave automatic placement disabled (default) and confirm the scheduler never
    samples or moves anything and that toggling it off clears cooldowns. Enable
    placement and automatic placement on A, set `maxMovesPerRun` to 1, and confirm
    settings round-trip through the Ops Placement tab and `ops_config_get`/
    `ops_config_set`; check invalid intervals/cooldowns/max moves show field errors.
16. With A under every threshold, confirm ticking the scheduler or running
    `ops_run_task` task `placement-auto` (or "Run automatic pass now") moves nothing
    and records no run/alert. Put A over one threshold (for example lower the CPU or
    stack limit), keep a marked stack eligible and a better-ranked peer available:
    confirm at most `maxMovesPerRun` stacks move, the run detail has
    `trigger: "automatic"`, history shows the Automatic badge, and a second pass
    inside `cooldownMinutes` skips the same stack. Confirm a destination whose
    pressure would not stay below A's is refused, and that a held stack/placement
    lock, active compose operation, unmarked stack, missing live health facts or old/
    unscoped peer fails closed with no move.
17. Force an automatic move failure (for example destination health gate) and
    confirm rollback, a `placement-failed` alert with `trigger: "automatic"`,
    bounded audit detail without secrets and the cooldown applied. Confirm that
    manual execute still works and cannot race an automatic move for the same stack.

### Automated verification in this PR (no live nodes)

- `pnpm test` (new client placement form/normalization/summary/rollback/i18n specs;
  server alert, placement-run, automatic placement service/scheduler/config specs
  and gateway-aware move specs), `pnpm lint`, `pnpm check-ts`, `pnpm fmt:check`
  and `pnpm build` were run in the worktree.
- **Not verified here (pending two live nodes):** real Docker Compose moves, route
  retraction and in-flight drain through the Go gateway, destination health-gate
  rollback with live containers, webhook delivery to a real endpoint, automatic
  placement across live nodes (fakes only on this host, no Docker/Go), and
  end-to-end traffic continuity across nodes.

### Pass checklist

- [ ] Marker/guard reasons match the table above for negative fixtures.
- [ ] Placement settings validate, persist and stay off by default.
- [ ] Preview is read-only; execute requires enabling, confirmation and an eligible
      candidate; success is audited and surfaced in history/activity.
- [ ] Gateway-aware move/drain refusals and failures surface reasons, restore source
      state on failure and record the expected alert kind.
- [ ] No traffic loss during a successful placement or gateway-aware move.
- [ ] Alerts dedupe per stack/kind within the suppression window and contain no
      secrets.
- [ ] Automatic placement stays off by default, triggers only when the local node is
      over threshold, respects cooldown/per-pass limits and locks, skips destinations
      that do not improve headroom, and audits/rolls back/refuses with automatic
      trigger details.
