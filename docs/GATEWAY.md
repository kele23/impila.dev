# Gateway: managed load balancing

Impila can balance HTTP(S)/WebSocket traffic across the running replicas of a
compose service. Balancing is opt-in per stack service: enabling it on `web` adds a
route to a per-node managed Caddy stack that Impila creates and reconciles.

v1 balances replicas on one node. Multi-node entry balancing, shared TLS
certificates and balancer-aware moves are planned follow-ups (see `plans/gateway.md`
and `plans/gateway-tls.md`).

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

## MCP automation

API tokens with the right scopes can manage balancing routes through the Impila MCP
endpoint (`/mcp` on the Impila port):

- `gateway_status` (`stack`): read the gateway state, services, routes and targets
  (needs `read` scope + stack view access).
- `gateway_save_route` (`stack`, plus route fields or `{ id, enabled }` for updates):
  create/update a route (needs `write` scope + stack manage access).
- `gateway_delete_route` (`stack`, `id`): delete a route (needs `write` scope + stack
  manage access).

All three accept the optional `node` argument to target a paired node when the token
has access to it. See `docs/MCP.md` for the argument reference.

## How it works

- **Managed gateway stack.** Impila creates a normal stack named `impila-gateway` in
  the stacks directory, marked with `.impila-managed.json` and `impila.managed=true` /
  `impila.kind=gateway` labels. It is visible in the stack list with a
  "Managed by Impila" badge. Its compose file, files and lifecycle operations are
  protected from user changes; the reconciler owns it.
- **Image.** v1 uses the official `caddy:2.11.9-alpine` image. A custom Impila
  gateway image with the data-plane module is planned for the multi-node phase.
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
- **Health.** Local routes use Caddy active health checks (`GET <healthPath>`, 2
  failures to mark a target down, 2 successes to bring it back, redirects followed)
  plus passive failure handling (30s window, 2 failures, 502/503/504). The route
  status view also probes each target from inside the gateway and shows Caddy
  request/failure counters.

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
- `acme`: Caddy obtains a certificate through ACME automatically. This requires the
  hostname to point at this node and the gateway to listen on host ports 80 and 443.
  Multiple entry nodes and shared certificate storage (B4) are a phase 2c feature.
- Port-mode routes accept only `none` and `external` in v1. `static` (bring your own
  certificate) is rejected until phase 2c.

## Limits in v1

- Balancing is local to one node. Replica discovery and health checks are local;
  remote entry routing over peer tunnels is not implemented yet.
- No autoscaling: balancing distributes traffic across existing replicas, it does
  not spawn or remove replicas.
- No sticky sessions or session affinity. Applications keeping sessions in memory
  need a shared session store or external affinity.
- The health status shown for each target is a gateway-side probe plus Caddy
  request/failure counters, not Caddy's internal active health state; the custom
  gateway module will expose the exact state in the multi-node phase.
- Gateway route hostnames are not yet included in the Ops ingress inventory (the
  gateway stack's published ports are part of the regular port inventory).
- Route hostnames/ports are checked against Traefik/Caddy labels and the local port
  inventory, not against arbitrary processes outside Impila's inventory.

## Gateway settings

The managed gateway uses the `gateway` setting (type `gateway`):

```json
{
  "enabled": true,
  "image": "caddy:2.11.9-alpine",
  "httpPort": 80,
  "httpsPort": 443,
  "portPool": [8000, 8001, 8002, 8003, 8004, 8005, 8006, 8007]
}
```

`httpPort`/`httpsPort`/`portPool` are allocated when the gateway stack is first
created and then kept. `enabled: false` turns the feature off: existing routes stay
stored but the gateway is left untouched; new saves are rejected. The v1 UI manages
routes, not these settings.

## Troubleshooting

- Open the **Balancing** tab: gateway running state, image, ports, per-route errors
  and per-target health are shown there. The tab refreshes every 10 seconds.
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

Written by an AI agent on behalf of @kele23
