# Gateway: managed load balancing

Impila can balance HTTP(S)/WebSocket traffic across the running replicas of a
compose service, and proxy to explicit HTTP(S) endpoints (for example services
hosted on another paired node). Balancing is opt-in per stack service or endpoint:
enabling a route adds it to a per-node managed Caddy stack that Impila creates and
reconciles.

v1 balances replicas on one node. The custom Impila gateway image ships the
multi-node data-plane module (phase 2a: peer credentials, QUIC/WebSocket data
connections, the Caddy `impila_peer` transport and `/impila/status`); symmetric
multi-node entry, shared TLS certificates and balancer-aware moves are the next
phases (see `plans/gateway.md` and `plans/gateway-tls.md`).

## Enabling balancing

1. Open the stack detail page and select the **Balancing** tab.
2. Pick a service and choose **Balance**.
3. Choose the ingress mode:
    - **Hostname**: one or more explicit hostnames (comma-separated) served by the
      shared listeners. The DNS records pointing at this node are shown in the UI
      and are not managed by Impila.
    - **Port**: a dedicated host port from the managed gateway port pool. No DNS is
      required.
4. Set the service target port (prefilled from the compose `ports`/`expose`
   declarations), the health check path, interval/timeout, algorithm and TLS mode.
5. Save. Impila discovers the running replicas, generates the Caddy configuration,
   validates it and reloads the gateway without restarting it.

Each stack service has at most one route. Disabling a route keeps it in place (it
still reserves its hostnames or port) and removes it from the running gateway;
deleting it releases the hostnames/port. Routes are removed automatically when the
stack directory is deleted.

## Endpoint routes and the Gateway page

Administrators get a **Gateway** entry in the user menu (`/gateway`) showing the
gateway stack state, all endpoint routes with targets/health, and the gateway
settings. Stack-service routes remain managed from each stack's **Balancing** tab.

An endpoint route proxies to one or more explicit upstreams, given as `host:port`
(IPv6 as `[addr]:port`) — for example `192.168.68.121:6324` for a service hosted on a
paired node. It is node-wide (not tied to a local stack), supports multiple
upstreams with `least_conn`/`round_robin`, the same ingress modes (hostnames or
dedicated port), TLS modes and health-check settings as stack routes. Endpoint routes
are kept when local stacks are removed; delete them explicitly or via the API/MCP.
They are admin-only and can be created, edited, enabled/disabled or deleted from the
Gateway page.

## MCP automation

API tokens with the right scopes can manage balancing routes through the Impila MCP
endpoint (`/mcp` on the Impila port):

- `gateway_status` (`stack`): read the gateway state, services, routes and targets
  (needs `read` scope + stack view access).
- `gateway_status` (no `stack`): node-wide overview with settings and all routes
  (needs `read` scope + admin role).
- `gateway_save_route` (`stack` + route fields, or `name` + `upstreams` for an
  endpoint route, or `{ id, enabled }` for updates): create/update a route (stack
  manage access for stack routes; admin for endpoint routes; needs `write` scope).
- `gateway_delete_route` (`id`, optional `stack`): delete a route (stack manage
  access with `stack`; admin for endpoint routes).
- `gateway_save_settings`: update enabled/image/ACME/DNS settings (needs `admin`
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
  `ghcr.io/kele23/impila-gateway:latest` (Caddy 2.11.9 built with the `impila`
  app, the `impila_peer` transport and the data-plane module). The upstream
  `caddy:2.11.9-alpine` image remains valid for local-only routes; shared/entry
  routes require the Impila gateway image. The image can be changed in the gateway
  settings; the pin is per node.
- **Discovery.** Impila lists running containers of the route's compose service
  using the compose working-directory and service labels, picks the network shared
  by the replicas and updates the upstream list. It ignores stopped/one-shot
  containers.
- **Networks.** The gateway container is attached to the stack networks used by its
  routes and detached from networks no longer needed. The gateway is not exposed on
  those networks for anything other than the configured routes.
- **Config and reload.** The generated configuration is Caddy JSON
  (`caddy/caddy.json` in the gateway stack). Impila validates it before applying
  (via `caddy validate` inside the running gateway or a one-off container) and
  restores the previous file if Caddy rejects it. Reload uses the admin API inside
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
- **Data plane (phase 2a).** With the custom image Impila writes an `impila` Caddy
  app into `caddy.json` when a route is shared with peers (phase 2b activates the
  actual entry routes). The app carries the node id, a node-identity-signed gateway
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

## Ports and conflicts

- The gateway prefers host ports 80 (HTTP) and 443 (HTTPS). If either is already
  used by another stack or process, Impila picks a free port from 8000-8999.
- A pool of 8 free dedicated ports from that range is published with the gateway
  stack so port-mode routes can be added or removed by reloading Caddy only. The
  pool is allocated once and stored in the `gateway` setting; v1 does not expand it
  automatically (remove a port route to free a slot).
- Saving a route checks hostname collisions with other gateway routes and with
  hostnames already declared through Traefik/Caddy labels, and checks port
  collisions against the local port inventory.

## TLS

TLS is per route (v1, single node):

- `none`: plain HTTP on the shared listener (or the dedicated port).
- `external`: TLS is terminated by an existing proxy/load balancer that forwards
  plain HTTP to Impila; use this when 80/443 are already owned by that proxy.
- `acme`: Caddy obtains and renews certificates through ACME (HTTP-01 by default;
  TLS-ALPN-01 unless disabled) using Caddy's automatic HTTPS on the HTTPS listener.
  This requires the hostname to resolve to this node and the gateway to listen on
  host ports 80 and 443. By default Caddy uses the public ACME directory; set
  `acmeDirectory` and `acmeTrustedRootPem` (and optionally disable TLS-ALPN) to use a
  private CA such as step-ca. The trusted root PEM is written to
  `caddy/acme-root.pem` in the gateway stack and mounted read-only into the
  container. Multiple entry nodes and shared certificate storage (B4) are phase
  2b/2c features.
- Port-mode routes accept only `none` and `external` in v1. `static` (bring your own
  certificate) is rejected until phase 2c.

## Limits in v1

- The gateway runs on one node. Stack routes balance local replicas; endpoint routes
  proxy to explicit addresses (including endpoints hosted on paired mesh nodes)
  over the network. The data-plane module and credentials are in place, but route
  announcements, joining a shared route and symmetric entry are phase 2b; shared
  certificate storage is phase 2c.
- No autoscaling: balancing distributes traffic across existing replicas, it does
  not spawn or remove replicas.
- No sticky sessions or session affinity. Applications keeping sessions in memory
  need a shared session store or external affinity.
- The health status shown for each target is a gateway-side probe plus Caddy
  request/failure counters, not Caddy's internal active health state. The custom
  module's `/impila/status` currently reports data-plane connections and active
  streams; per-upstream Caddy health state is shown as before.
- Gateway route hostnames are not yet included in the Ops ingress inventory (the
  gateway stack's published ports are part of the regular port inventory).
- Route hostnames/ports are checked against Traefik/Caddy labels and the local port
  inventory, not against arbitrary processes outside Impila's inventory.

## Gateway settings

The managed gateway uses the `gateway` setting (type `gateway`):

```json
{
    "enabled": true,
    "image": "ghcr.io/kele23/impila-gateway:latest",
    "httpPort": 80,
    "httpsPort": 443,
    "portPool": [8000, 8001, 8002, 8003, 8004, 8005, 8006, 8007],
    "dataUdpPort": 8008,
    "dataWsPort": 8009,
    "acmeDirectory": null,
    "acmeTrustedRootPem": null,
    "acmeDisableTlsAlpn": false,
    "dnsServers": []
}
```

`httpPort`/`httpsPort`/`portPool`/`dataUdpPort`/`dataWsPort` are allocated when the
gateway stack is first created and then kept; they are read-only in the UI and
rejected by the settings API. The data ports are published as UDP/TCP so paired
gateways can reach the QUIC and WebSocket listeners; the advertised host of a peer is
its Impila URL hostname.
`enabled: false` turns the feature off: existing routes stay stored but the gateway is
left untouched; new saves are rejected. Settings are edited from the Gateway page or
`gateway_save_settings`. `dnsServers` are added to the gateway container (needed when
the ACME directory or an upstream uses a name resolved by a local DNS server). The
ACME trusted root PEM is public certificate material; the ACME account private key
stays in the gateway's data directory.

## Troubleshooting

- Open the **Balancing** tab for stack routes, or the admin **Gateway** page for
  node-wide state, endpoint routes, settings and per-target health.
- Inspect the `impila-gateway` stack logs from the stack page or with
  `docker compose -p impila-gateway logs gateway` on the host.
- If saving a route returns a Caddy validation error, the previous configuration is
  kept and the new one was not applied; fix the reported route/health/TLS issue.
- Removing the gateway entirely: delete all balancing routes, then stop and remove
  the `impila-gateway` stack from the host (the UI refuses to delete a managed
  stack). With no routes and no managed marker, Impila does not recreate it.

## Verification checklist (host with Docker)

1. Create a stack with a service scaled to 3 replicas and a known container port.
2. Enable balancing with a hostname or a port route; verify requests reach the
   service through the gateway and the Balancing tab lists 3 targets.
3. Stop one replica: after two failed health checks its target is marked down and
   requests keep succeeding through the remaining replicas.
4. Scale up/down: target counts and health update without editing the gateway.
5. Disable the route: the gateway stops serving it and detaches the stack network.
6. Delete the route and the stack: the route disappears and the gateway config is
   empty. Confirm the gateway stack refuses delete/stop/rename/move via the UI/API.
7. Create an endpoint route with an explicit upstream (for example another host on
   the LAN), enable it and confirm traffic reaches that upstream; verify health
   checks can be disabled for apps that require authentication.

Written by an AI agent on behalf of @kele23
