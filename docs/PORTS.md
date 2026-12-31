# Host port inventory and conflict-aware moves

## Why

Stacks are file-based and each node binds host ports independently. Moving a stack
between paired nodes (or draining a node) copies the compose file as-is: if the target
already publishes one of those host ports, the move fails after the source has been
stopped or, worse, leaves two stacks that cannot run together. Ports can also be bound
by running containers that diverge from the declared compose configuration, and proxy
labels can route the same hostname to stacks on different nodes. There is also no single
place that answers which host port belongs to which stack on which node.

## Goals

- Compute a per-node inventory of host-published ports declared by each managed stack's
  compose configuration, host ports observed on its running containers, and proxy
  hostnames declared through Traefik/Caddy labels, including the stack run state.
- Show the cluster port map to admins (Ops page) and through MCP.
- Detect conflicts before a move or a drain touches anything; block only port conflicts
  with a **running** target stack (the port is actually bound) and report
  declared-but-stopped port conflicts as warnings. Overlapping ingress hostnames (exact
  or single-label wildcard) are non-blocking warnings.
- Remap the host side of conflicting bindings during a move and from the drain flow,
  including single-variable host port expressions through the stack `.env`, without
  touching the source stack and without requiring any new state on disk.
- Keep the stack format vanilla Dockge compatible: no sidecar files, no database state.

## Non-goals

- No port allocation across nodes at compose-save time, no scheduler placement.
- No NAT/firewall or proxy configuration management. Ingress awareness reads
  Traefik/Caddy labels and managed gateway route hostnames only; it never edits
  labels, routes or proxy settings. Proxy configuration management (editing proxy
  routes/labels/TLS rather than reporting them) remains a separate, larger design
  gap that needs its own design document rather than a port-inventory follow-up.
- No remap of compound or multi-variable host port expressions, and no remap of a variable
  referenced elsewhere in the root compose document outside matched host-published
  bindings remapped to the same new value.
- No persistent inventory as a source of truth. Conflict-sensitive paths always read
  fresh inventories (or fail closed); a bounded SQLite last-known cache only serves
  clearly marked stale data in read-only Ops UI/MCP listings for offline/unreachable
  nodes.
- Live discovery is one bounded `docker ps` snapshot of running managed compose
  containers; ports bound by processes outside impila or compose are not visible.
- A source stack that was already stopped before a move-v2 is not started.

## Core concepts

### Binding and entry

A **binding** is one host-published port range declared by one service:

```ts
// common/ports.ts
export type PortProtocol = "tcp" | "udp" | "sctp";

export interface PortBinding {
    service: string;
    protocol: PortProtocol;
    /** null / "" / "0.0.0.0" / "::" means every interface. */
    hostIp: string | null;
    hostStart: number;
    hostEnd: number;
    /** Published host side as text: "8080" or "8080-8085". */
    hostPort: string;
    containerStart?: number;
    containerEnd?: number;
}

export interface PortInventoryEntry extends PortBinding {
    stackName: string;
    /** True when the stack is running on the node that owns the entry. */
    running: boolean;
    /** False when observed on a running container but not declared in compose. */
    declared?: boolean;
    /** True when a running container currently binds this host port. */
    observed?: boolean;
}

export interface PortInventoryWarning {
    /** Empty for a node-level warning (for example live discovery failed). */
    stackName: string;
    message: string;
}

export interface PortConflict {
    service: string;
    protocol: PortProtocol;
    hostPort: string;
    hostIp: string | null;
    conflicts: Array<{
        stackName: string;
        service: string;
        hostPort: string;
        hostIp: string | null;
        running: boolean;
    }>;
    /** Free host port (same range length) suggested on the target, when computable. */
    suggestedPort?: string;
}

export interface PortRemapEntry {
    service: string;
    /** Defaults to "tcp". */
    protocol?: PortProtocol;
    /** Current published host side, exactly as reported by the preflight. */
    hostPort: string;
    /** New published host side: "9090" or "9090-9095". */
    newHostPort: string;
}

/** Per-stack remap map accepted by drainNode and the drain UI. */
export type PortRemapMap = Record<string, PortRemapEntry[]>;
```

`expose` and container-only `ports` entries (no host side) are not bindings and never
conflict. Long syntax (`target`/`published`/`protocol`/`host_ip`) and short syntax
(`[host_ip:]host_start[-host_end]:container_start[-container_end][/protocol]`, including
IPv6 brackets) produce the same binding shape. A **range** is kept as one binding
(`hostStart`..`hostEnd`) instead of expanding every port.

### Ingress

Proxy ingress hostnames are derived from compose labels. Traefik
`traefik.http.routers.<name>.rule` values contribute every `Host(...)` matcher argument
(double, single or backtick quotes); Caddy `caddy` and `caddy_<digits>` labels contribute
a comma-separated host list (schemes and paths are stripped). Managed gateway routes with
hostname ingress are added alongside them from the node's stored gateway routes, with
source `gateway` and their route id, role and kind.

```ts
export interface PortIngressEntry {
    stackName: string;
    service: string;
    /** Lower-case hostname without a trailing dot. */
    host: string;
    source: "traefik" | "caddy" | "gateway";
    running: boolean;
    /** Node that owns the stack (distinguishes same-named stacks on different nodes). */
    nodeId?: string;
    /** Gateway route id, role and kind, present when source is "gateway". */
    gatewayRouteId?: string;
    gatewayRouteRole?: "local" | "entry" | "backend";
    gatewayRouteKind?: "stack" | "endpoint";
}

/** Ingress hostname declared by the source stack that another stack also routes. */
export interface IngressConflict {
    stackName: string;
    nodeId?: string;
    service: string;
    host: string;
    source: "traefik" | "caddy" | "gateway";
    conflicts: Array<{
        stackName: string;
        service: string;
        host: string;
        running: boolean;
        nodeId?: string;
    }>;
}
```

Host matching uses normalized hostnames (trim, lower-case, one trailing dot removed)
and single-label wildcard semantics that mirror the proxy matchers: `*.example.com`
matches exactly one subdomain label (`foo.example.com`) and neither the apex
(`example.com`) nor deeper names (`foo.bar.example.com`); two wildcards overlap only when
their bases are equal (`*.example.com` and `*.sub.example.com` do not overlap). This is
how Caddy host matchers and Traefik v3.7+ `Host()` behave; ingress validation accepts
only the single `*.` prefix (bare `*` and `**` are rejected as invalid hostnames), and
gateway route hostnames reject wildcards entirely. Overlap is symmetric in conflict
detection (`foo.example.com` conflicts with `*.example.com` from either side) while each
row keeps its own declared host; malformed wildcard spellings from old peers are compared
literally and never expanded. Ingress entries carry the owning node id in snapshots and
Ops data; conflict rows carry it in previews and drains. Rows are consolidated per
`(nodeId, stackName, service, source, host)`: a same-named stack on another node counts as
a separate stack, and Traefik/Caddy sources stay separate rows. Matching compares only the
normalized hostname (a Traefik entry can conflict with a Caddy entry for the same
overlapping host), while rows keep their own source/stack/node identity and target rows
carry the target node/stack/service identity and the occupied declaration's host (so a
wildcard target reports `*.example.com` and an exact target reports `foo.example.com`).
Ingress conflicts are reported as warnings and are never blocking.

Gateway route rows follow the same matching and conflict rules. Public hostname routes are
included for roles `local` and `entry`, including disabled routes (reserved hostnames with
`running: false`), and custom upstreams (kind `endpoint`, no owning stack) are grouped under
the synthetic stack name `(gateway)` with their endpoint name as the service. Backend routes
are internal (no public listener) and are excluded from the public ingress inventory so
they never produce false public conflicts; the shared conflict helpers also ignore any
backend-tagged entry defensively. When the same hostname is declared by both compose labels
and a gateway route of the same stack, both rows are kept (one per `source`) and conflict
detection does not report the stack against itself; duplicates across distinct stacks or
nodes still produce warning rows, and a gateway entry can conflict with a compose entry or
another gateway entry. Gateway fields are additive and optional, so older peers that do not
know them keep working (their inventories simply omit gateway rows, and old nodes drop
gateway rows they cannot parse).

### Conflict rule

Two bindings conflict when:

1. they use the same protocol (`tcp` default), and
2. their host ranges overlap (`max(startA, startB) <= min(endA, endB)`), and
3. their host IPs can be bound together: a wildcard (`null`, `""`, `0.0.0.0`, `::` in
   any IPv6 spelling) conflicts with any IP; two specific IPs conflict only when equal
   (brackets stripped, IPv6 canonicalized through URL parsing so expanded and compressed
   spellings match).

Conflicts are only computed **across stacks**; a binding never conflicts with another
binding of the same stack (compose already validates that). A conflict is **active** when
the conflicting target stack has `running: true`; otherwise it is a **declared** conflict.

For ingress, a conflict exists when two distinct stacks (a same-named stack on another
node counts as distinct) declare overlapping normalized hostnames under the wildcard
overlap rule above. Rows keep their node/stack/service/source identity and their own
host; live and declared entries are both considered.

### Blocking rule

- Active port conflicts block a move/drain unless every conflicting source binding is
  resolved by a `portRemap` entry.
- Declared port conflicts with stopped target stacks are reported (UI warnings, preflight
  result and drain dry-run) but do not block.
- Live-only entries (`declared: false`) are observed rather than declared: source live-only
  bindings are excluded from conflict checks, remap requirements and planned drain entries,
  while live-only target entries remain occupied for conflict checks.
- Ingress conflicts are non-blocking warnings in `previewMoveStackPorts` and drain dry-run
  rows (and the matching UI); rows carry `stackName`/`nodeId` identity, they never block
  and are not re-checked by `moveStack`.
- A remap is valid only for a `(service, protocol, hostPort)` binding that exists in the
  source stack, with a valid new host port/range of the same length. A remap entry applies
  to **every** binding of that service with that protocol and published host port on the
  same node (any host IP), and rewrite and validation use the same matching rule so a
  second binding on another IP cannot be left behind. After the remap the new binding must
  not be active on the target and must not duplicate another binding of the same stack;
  otherwise the move fails before the source is touched. Suggested ports avoid the target
  entries, the source stack's other bindings and the other suggestions of the same
  preflight.
- Remaps are validated against the actual root compose file (and root `.env` for
  variable-driven host ports; rewrite check, output discarded) before a move-v2 snapshot
  is taken or the source is stopped, so a binding the rewrite cannot edit (inherited,
  included, compound-variable or locked-variable) is rejected up front rather than after
  the source is down.
- Drain validates the whole `portRemaps` map up front and, on a real run, validates source
  remap applicability for every selected stack with a remap before moving anything. The
  dry-run also validates each stack's remap against its root compose/`.env` and target
  entries (including planned remapped stacks), applies the remapped bindings to the
  simulated target and reports conflicts after the remap.

## Inventory resolution

`server/services/port-inventory.ts` derives the local inventory on demand:

1. For every managed stack on the node, resolve the compose configuration with
   `docker compose config --format json` (same helper and env files as snapshots) and read
   `services[*].ports` (already resolved to long syntax). This handles variables, anchors,
   `extends`, profiles and ranges authoritatively.
2. If the resolved configuration cannot be read (Docker unavailable, invalid compose), fall
   back to parsing the root compose file with `yaml.parseDocument` after expanding
   variables from `process.env`, `global.env` and the stack `.env` (same precedence as
   compose: the process environment wins over the stack `.env`, which overrides
   `global.env`). Parse short and long syntax directly. The inventory fallback and the remap
   code share `server/services/dotenv.ts`, so quoted values, trailing comments, tabs,
   `export` prefixes, escapes and CRLF resolve identically.
3. A binding whose host side still contains an unresolved variable, or an unparsable entry,
   is skipped and produces a `PortInventoryWarning` for that stack. The stack is still
   listed; the warning is shown in the Ops Ports view, preflight results and dry-run. A
   node-level warning uses an empty `stackName` (see live discovery below).
4. `running` comes from the stack status the stack service already resolves for the stack
   list (`RUNNING`).
5. **Live discovery**: one bounded `docker ps --format '{{json .}}'` call (5 s timeout,
   8 MiB output cap, at most 2000 containers parsed) observes bound host ports of running
   managed compose containers. A container needs `com.docker.compose.service` and at least
   one of `com.docker.compose.project` or `com.docker.compose.project.working_dir`. It is
   mapped to a managed stack by working-directory path (resolved and realpath variants)
   first, then by compose project name: the resolved compose top-level `name`, or the
   Docker default project name derived from the stack directory when the resolved config is
   unavailable (sanitized stack name only when no directory is known). IPv4/IPv6 wildcard
   duplicates of the same publish
   collapse; malformed lines are skipped. A declared entry gets `observed: true` when a
   live observation matches it (same stack/service, same protocol and overlapping host
   binding). Live-only bindings are appended with `declared: false`, `observed: true`,
   `running: true`, still inside the 1000-entry node cap (truncation produces a warning).
   If the `docker ps` call fails (unavailable, spawn error, timeout or non-zero exit) while
   any managed stack is running, the node inventory adds one node-level warning
   (`stackName: ""`, `Live container port discovery failed; only declared ports are shown.`);
   failures never fail the inventory.
6. **Ingress**: Traefik/Caddy labels are read from the resolved configuration, with a
   static YAML fallback (variable-expanded) when the resolved configuration cannot be read.
   Hostnames are normalized, validated (at most 253 characters, DNS labels, optional leading
   `*.`) and deduped per stack/service/host/source, with the owning node id attached.
   This node's stored gateway routes are then appended for hostname ingress: roles `local`
   and `entry` are public (disabled routes keep `running: false`), endpoint/custom-upstream
   routes use the synthetic `(gateway)` stack with the endpoint name as service, and backend
   routes are skipped. Gateway rows carry the route id/role/kind and are deduped per
   route/stack/service/host; the shared ingress rows are capped at 1000 entries per node
   (truncation warning; a gateway truncation is a node-level warning). Compose bounds:
   2048 services and 4096 labels per service.
7. **Caching and persistent last-known fallback**: local and peer inventories are kept in
   an in-memory TTL cache (5 s per runtime). Concurrent default reads share one
   computation (single-flight); `fresh: true` bypasses the cache, refreshes it and wins
   over older in-flight reads. Failed, offline and unsupported peer statuses are never
   cached in memory; a cached peer result is only stored for `online`. Ops listing reads
   use the cache, while conflict-sensitive paths (`previewMoveStackPorts`, `moveStack`,
   `drainNode` dry-run, snapshot restore port checks, gateway route save/placement) request
   fresh inventories.

   Every successful local or online peer computation is also upserted into the SQLite
   `port_inventory_cache` table (migration 17) keyed by node id: local uses the node
   identity id, peers use their paired `peer.node_id`, together with the display name,
   capture timestamp and sanitized entries/warnings/ingress JSON. Payloads pass the same
   sanitizers as peer inventories (bounded 1000 bindings, 1000 ingress, 200 warnings per
   node; no secrets, host paths redacted in warnings, `hostListener` and gateway
   route/role/kind preserved) and a snapshot larger than 2 MiB serialized is skipped.
   Rows are pruned to a 7-day TTL and at most 256 nodes on every write; expired or corrupt
   rows are deleted lazily when read. An offline or unreachable peer listed in
   `getOpsPorts`/`ops_ports` is served its last-known row with `stale: true`, `capturedAt`
   and `ageMs`; unsupported peers, missing/expired/corrupt rows and every
   conflict-sensitive path never use the persisted row. A fresh online read or local
   recomputation always overwrites the stored row; a failed/offline read never overwrites
   it. Persisted data is a read-only fallback for Ops UI/MCP listings, never an input to
   conflict authorization or move/drain/placement decisions. Every cache miss recomputes
   the inventory (bounded by the stack count and one compose process per stack; failure of
   one stack never fails the node inventory).

## API surface

### Browser WS RPC

| Event | Auth | Arguments | Result |
|---|---|---|---|
| `getOpsPorts` | admin only (top-level ops) | none | `{ ok, nodes: OpsPortsNode[] }` |
| `previewMoveStackPorts` | same authz as `moveStack` (self-service top-level event) | `{ stackName, source, target }` | `{ ok, supported, conflicts, ingressConflicts, sourceWarnings, targetWarnings }` |
| `moveStack` | existing | adds optional `portRemap: PortRemapEntry[]` | existing result |
| `drainNode` | existing (admin) | adds optional `portRemaps: PortRemapMap` (`stacks`/`stackNames` as before) | dry-run stack rows gain `conflicts?`, `warnings?`, `ingressConflicts?` |

`source` / `target` are `""` for the local node or a paired node id, as in `moveStack`.

```ts
export interface OpsPortsNode {
    nodeId: string;
    name: string;
    status: "local" | "online" | "offline" | "unreachable" | "unsupported";
    entries: PortInventoryEntry[];
    warnings: PortInventoryWarning[];
    ingress: PortIngressEntry[];
    /** Additive, present only on stale offline/unreachable rows served from the SQLite cache. */
    stale?: boolean;
    capturedAt?: string;
    ageMs?: number;
}

export interface MoveStackPortsPreview {
    supported: boolean;
    conflicts: PortConflict[];
    ingressConflicts?: IngressConflict[];
    sourceWarnings: PortInventoryWarning[];
    targetWarnings: PortInventoryWarning[];
}
```

`getOpsPorts` returns the local node plus every paired peer. A peer that does not
advertise the `port-inventory-v1` capability is reported as `unsupported` with empty
entries/ingress; offline/unreachable peers keep their status and serve their persisted
last-known snapshot (when present and within the 7-day TTL) marked `stale: true` with
`capturedAt` and `ageMs`, or empty arrays when no valid snapshot exists. Reads use the
5 s in-memory cache. Frontend normalization tolerates missing `ingress` arrays, missing
`declared`/`observed` flags and missing stale fields from older peers; stale fields are
additive and old clients simply ignore them. Ingress entries carry `nodeId`, and
warnings may be node-level (`stackName: ""`). The Ops Ports UI keys ingress rows by
`nodeId + stackName + service + source + host` (no self or merged rows), names the other
node for cross-node overlaps (showing the overlapping declared host when it differs),
renders node-level warnings bare and shows a `Last known <age>` badge plus note for stale
nodes; the stack Ops tab shows the same stale note and keeps rendering last-known entries
for an offline/unreachable node.

`previewMoveStackPorts` returns `supported: false` (and empty conflict arrays) when the
source or target node does not advertise `port-inventory-v1`, or when a capable peer is
offline (an offline move/drain target is rejected by the existing preflight before ports
matter). The move then proceeds with the pre-existing behavior and no conflict check. A
node that **advertises** the capability but whose inventory cannot be read (timeout, peer
error, inventory failure) is an error: the preview fails, and a move fails before stopping
anything instead of skipping the check (fail closed). Both nodes are read fresh. The
browser/WS client timeout for `getOpsPorts` and `previewMoveStackPorts` is 180 s, above the
120 s peer inventory timeout. It validates the same permissions as `moveStack` (manage on
the source stack, create on the target with the stack's tags) and does not stop or change
anything. Target warnings are filtered to stacks the caller may view on the target and
sanitized so no host paths leak. `ingressConflicts` lists overlapping host declarations against
the target's ingress entries (exact or single-label wildcard overlap, symmetric): rows
carry `stackName`/`nodeId` and targets carry the target `nodeId` and the occupied
declaration's host, so a same-named stack on a different node conflicts and Traefik/Caddy
sources stay in separate rows. It is advisory and never blocks. Live-only source bindings are excluded from the port conflict check; live-only
target entries remain occupied.

Gateway placement (phases 3c/3d, see docs/GATEWAY.md) uses the same fresh source/target
port inventory and `port-inventory-v1` capability check. Unlike manual move previews it
fails closed when a candidate lacks the capability or its inventory is unreachable, and it
excludes any candidate with a host-port conflict (running or stopped target entries) or an
ingress conflict; placement has no port remap, so use manual drain/move with `portRemap`
for that case. The Ops Placement tab renders the same port/ingress conflict counts and
reasons per candidate alongside the threshold facts.

### Peer events

| Event | Scope | Capability | Arguments | Result |
|---|---|---|---|---|
| `nodePorts` | admin (peer-only handler) | `port-inventory-v1` | optional `[{ fresh: true }]` | `{ ok, ports: PortInventorySnapshot }` |

The peer inventory call uses a timeout large enough for a bounded node inventory (120 s)
instead of the old 15 s, so a slow target does not become spuriously unreachable.

`PortInventorySnapshot = { nodeId, entries, warnings, ingress }`. The handler accepts an
optional `{ fresh: true }` argument to bypass the local cache (any other value is ignored),
and the calling node sends it for fresh reads; older peers simply ignore the extra argument.
Ingress entries in the snapshot carry `nodeId`, and warnings may be node-level (empty
`stackName`). Gateway ingress rows add optional `source: "gateway"`, `gatewayRouteId`,
`gatewayRouteRole` and `gatewayRouteKind`; peers that do not know them keep working
(older peers drop rows they cannot parse, and missing fields are tolerated everywhere).
Peer reads are cached in memory for 5 s with single-flight dedupe and fresh bypass; a
successful online read also refreshes the caller's persisted last-known row keyed by the
peer node id. The capability is advertised in the tunnel info frame via
`PEER_CAPABILITIES` (`PEER_CAPABILITY_PORT_INVENTORY`) and checked on the calling node
before `nodePorts` is used. Peers without it keep working: moves skip the check and
`getOpsPorts` labels them `unsupported`. `port-inventory-v1` is unchanged: phase-2 fields
are additive and optional, so phase-1 peers and callers remain compatible. A separate
capability `port-remap-transfer-v1` marks peers that understand the optional legacy import
remap transfer; old peers without it receive a source-side pre-rewritten copy instead (see
Move flow).

### MCP tools

Every new capability is mirrored in the MCP server:

| Tool | Scope | Purpose |
|---|---|---|
| `ops_ports` | admin | Cluster-wide port inventory, same data as `getOpsPorts`; the payload key is `ports` (the browser RPC uses `nodes`) and each node carries `ingress` arrays (with `nodeId`) from Traefik/Caddy labels and managed gateway hostname routes (optional `source: "gateway"` with route id/role/kind; backend routes excluded), entries with optional `declared`/`observed` flags and optional additive `stale`/`capturedAt`/`ageMs` on last-known rows for offline/unreachable peers. Warnings may be node-level (`stackName: ""`). |
| `stack_move_preflight` | admin | Conflict preview and suggested ports for `(stack, source, target)`; same payload as `previewMoveStackPorts`, including non-blocking `ingressConflicts` with stack/node identity for compose and gateway route hostnames. |
| `stack_move` | admin | New optional `portRemap` argument (`[{ service, protocol?, hostPort, newHostPort }]`, max 50); literal and single-variable host ports are supported (variable-driven remaps update the target stack `.env` after target-side validation with source-resolved values on capable targets, or are pre-rewritten literally for old legacy peers). |
| `node_drain` | admin | Adds optional `portRemaps` (`{ stackName: [{ service, protocol?, hostPort, newHostPort }] }`, max 200 stacks and 50 entries per stack, selected stacks only). The whole map is parsed/validated up front; a real run also validates source applicability for every selected stack with a remap before moving anything. Dry-run rows carry `conflicts`, `warnings` and non-blocking `ingressConflicts` (compose and gateway route hostnames). |

## Move flow

1. `moveStack` validates input (including the strict `portRemap` shape), permissions,
   source stack and empty target as today.
2. When the target supports port inventory, the source stack's bindings are taken from its
   local/peer inventory (read fresh) and compared with the target's fresh entries.
   Unresolved active conflicts fail the move **before** the source is stopped, with a
   message naming the source binding and the conflicting running target stack. Ingress
   conflicts are not evaluated by `moveStack`; they are shown by the preview/UI as warnings.
   Live-only source bindings (`declared: false`) are excluded from this check and from
   remap requirements; live-only target entries remain occupied.
3. Remap applicability is verified before any snapshot or stop, using only source-side
   environment: a local source resolves with local `process.env` + stack `.env` + local
   `global.env`; a peer source resolves with ONLY its root compose file and root `.env`.
   Confined peer reads cannot see the peer node's `global.env` or process environment, so a
   host port variable resolved only from either is reported unresolved and rejected in this
   preflight (the coordinator's process env and `global.env` are never used for a peer
   source). The source-resolved values of the variables touched by the remap are carried to
   the target so target `global.env` divergence cannot change how the source binding
   resolved. The target node owns the process-environment lock check.
4. Remap application differs by transport, but the rewrite is the same function
   (`applyPortRemap` / `applyPortRemapToFiles` in `server/services/port-remap.ts`):
   - **Local target**: the orchestrator applies the rewrite to the collected files with the
     carried source values and checks the coordinator process environment for locked
     variables before stopping the source.
   - **Legacy peer target**: a literal-only remap is pre-rewritten on the source before
     sending the files, so peers that ignore the extra argument keep working. When the
     remap updates a variable and the target advertises `port-remap-transfer-v1`, the
     orchestrator sends the original files plus a remap transfer `{ portRemap, env }` as
     an optional extra argument of `importStack` / `importStackFiles`; the target applies
     the compose/`.env` rewrite with the carried source values and rejects target
     process-env-locked variables before writing or starting anything. When a variable-
     driven remap targets an old legacy peer that does not advertise that capability (so
     it ignores the extra argument), the orchestrator pre-applies the rewrite to the
     collected source copy with `literalHostPorts`: the new host port is written literally
     into the matched compose bindings and the stack `.env` copy is also updated, so the
     remap applies even if the target process environment sets the variable; no transfer
     argument is sent. Source stack files are never modified (the rewrite only touches the
     in-memory collected copy), the rewritten compose/`.env` copy is carried consistently
     through both the text-only and `copyData` import paths, and import failure still
     restarts the source. Capable peers keep target-side rewrite and lock validation.
   - **move-v2 peer target**: the orchestrator passes `portRemap` as the 4th argument of
     `migrationRestore` (`[stackName, snapshotId, start, portRemap, { env }]`, with the 5th
     carried-environment argument present when variables were resolved). The target resolves
     the source bindings with the carried environment only (not target `global.env` or
     process env), applies the rewrite to the restored compose file and (when needed)
     `.env` before validating the compose configuration and starting it, rejects target
     process-env-locked variables, and re-checks conflicts against its own running stacks as
     a race guard (including a remap that now collides).
5. Remap is refused with an explicit error when the target (or a peer source) does not
   advertise the capability (same pattern as `keepSource` without move-v2).
6. Gateway-aware moves: when the local source stack has enabled gateway routes, the
   move first runs the phase 3a movable guard with live replica/alternative-target facts
   (see `docs/GATEWAY.md`), retracts the routes and waits for in-flight requests to
   drain with bounded timeout, then reuses the same move-v2/legacy flow. After the target
   restores the stack, the target creates the moved route disabled, health-gates its
   container and gateway targets, and enables it so announcements update; on failure the
   target route and stack are rolled back, the source stack is restarted and the source
   routes are restored. Stacks without enabled gateway routes keep the steps above
   unchanged, including port remap behavior; a move from a remote source that reports
   enabled local/backend gateway routes is refused before anything is stopped (disabled
   and entry routes are ignored).

### Remap rewrite

`server/services/port-remap.ts` uses `yaml.parseDocument` on the compose text, edits only
the matching host side of the matching service's `ports` entry, and serializes the document
back (comments and unrelated formatting are preserved). It accepts both syntaxes and ranges;
the new range must have the same number of ports as the old one (`8080` -> `9090`,
`8080-8082` -> `9090-9092`), ports must be 1..65535, duplicates in the remap list are
rejected. A remap applies to every matching binding of that service/protocol/hostPort
(regardless of host IP). After rewriting, the document is parsed again and the projected
environment is resolved to verify that every new binding exists and no old binding was left
behind; entry order and multiple remap entries are not chained.

Variable-driven host ports support single-variable expressions in short or long syntax:
`${VAR}`, `${VAR:-default}`, `${VAR-default}` and `$VAR`. The remap updates (or creates)
the stack's root `.env`: an existing assignment line is edited in place preserving comments,
ordering, `export` prefix, quotes and inline comments; a missing variable is appended.
The following are refused with an explicit error:

- compound or unsupported expressions, or a variable reused in another field of the same
  port mapping;
- a variable referenced anywhere else in the root compose document (another host-published
  binding, the container side of a mapping, environment, command, labels or another
  service), unless every matched host-published binding using it is remapped to the same
  new value. Mixed literal and variable bindings of the same `(service, protocol, hostPort)`
  are still rewritten together;
- a variable locked in the process environment of the node that will run the target stack
  (the coordinator for a local target, the target node for remote legacy/move-v2 targets;
  resolution precedence is process env > stack `.env` > `global.env`). The source
  preflight intentionally does not enforce source-node locks because the target owns the
  lock check.

Environment resolution uses source-side values only: a local source resolves with local
process env + stack `.env` + local `global.env`; a peer source resolves with only its root
compose and root `.env` (no coordinator environment leak). The values of the variables
touched by the remap are carried to the target (`env` in the legacy import transfer or the
5th `migrationRestore` argument, `{ env }`) so target `global.env` divergence cannot break
a preflight-accepted variable remap. The carried payload is bounded and validated (at most
200 valid variable names, string values up to 4096 characters, strict object fields);
malformed payloads are rejected before any file is written or stack is changed. Inventory
and remap both parse `.env`/`global.env` through `server/services/dotenv.ts`, so quoted
values, trailing comments, tabs, `export`, escapes and CRLF resolve consistently.

The whole remap is validated before any file is imported or written: nothing is written on
failure, the source stack is never modified, and a failed target restore cleans up the
target stack. Source preflight, local target apply, legacy target import and move-v2 target
restore all re-parse and verify the rewritten result; target process-env-locked variables
are rejected. Legacy targets that advertise `port-remap-transfer-v1` validate and apply
variable-driven remaps target-side as before (including target process-env locks). Old
legacy peers that ignore the extra import argument receive a source-side pre-rewritten
copy: literal remaps rewrite the compose file, and variable-driven remaps are written as
literal host ports in the compose file plus updated `.env` values (`literalHostPorts`), so
the remap applies without target-side validation and cannot be shadowed by the target
process environment. Old peers cannot enforce their own process-env lock rule, but the
literal binding makes that lock irrelevant for the remapped port; all other safety checks
(variables shared by other bindings, document-wide references, re-parse verification,
same-range validation) still run on the orchestrator before anything is sent.

### Source restart policy (move-v2)

A move-v2 keeps a previously running source stopped until the target restore succeeds. The
source is restarted only when the target is definitively not started:

- a failure after the source stopped but before the target restore call (for example a
  capture failure after the stop), or
- a `migrationRestore` failure reply with `started: false`.

In both cases the orchestrator attempts to start the source again and appends either
`. The source stack was restarted.` or `. Restarting the source stack also failed: <error>`
to the error.

The target restore failure reply reports `started`: `false` means the target stack was not
started; `true` means a start was attempted (the target stack may be running, including a
failure whose cleanup after a failed start also failed). The source is **left stopped** when
the target state is uncertain: a `migrationRestore` timeout or network/socket error, a
failure reply with `started: true`, or a failure reply without a `started` field (for
example an older peer). The error then appends `. The source stack was left stopped and the
target state is uncertain; check the target before retrying.` and no restart is attempted.

The source is also **not** restarted when it was already stopped before the move, when the
failure happened before the source was stopped (preflight, validation, capability checks or
snapshot setup before the stop), for `keepSource` clones (the snapshot flow restarts the
source immediately and the source stays in place), or when the failure happens after the
target restore succeeded (for example a source deletion failure, when the stack is already
running on the target). Legacy local/peer moves keep their existing rollback behavior: the
source is restarted best-effort when the target copy/start fails after the source stopped
(including a target-side remap validation failure).

## Drain flow

`drainNode` keeps its existing preflight and adds port/ingress detection:

- The whole `portRemaps` map is parsed and validated before any drain action (dry-run or
  real): it must be an object, at most 200 stacks, every key must be one of the selected
  stacks (by default the local managed stacks the user can manage), and each value is parsed
  with `parsePortRemapInput` (max 50 entries, strict fields). Malformed maps reject the
  request. A real run additionally validates source remap applicability (source root
  compose/`.env`, source-side environment) for every selected stack with a remap before
  moving anything; an inapplicable remap rejects the whole request before the first stack is
  touched.
- Dry-run fetches the target inventory fresh once (a target without the capability ->
  `supported: false`, no conflict checks; a capability target that cannot return its
  inventory fails closed per stack). The local inventory is read fresh. Each stack's
  declared bindings (live-only `declared: false` entries excluded) are checked against the
  target's current entries plus the effective (possibly remapped) entries of stacks planned
  earlier in the same dry-run, treated as `running: true` (after a move they run on the
  target). Live-only target entries remain occupied. Ingress conflicts are computed against
  the target ingress plus planned ingress and are never blocking; rows carry stack/node
  identity.
- In dry-run, a stack with an inapplicable remap is reported as `status: "failed"` with a
  reason (validate against the source root compose/`.env` and against the target's occupied
  entries, then simulate the remapped bindings). Remapped bindings and planned ingress feed
  later stacks' conflict checks; conflicts are computed after the remap. A stack with an
  unresolved active conflict after remap is reported as `status: "failed"` with its
  `conflicts`; a stack with only declared conflicts stays `planned` and carries
  `conflicts`. Rows also carry optional `warnings` and `ingressConflicts`.
- A real run moves stacks one at a time after the up-front map/applicability validation and
  forwards each stack's remap as `portRemap` to `moveStack`, which re-validates conflicts
  and applicability before stopping the source. The real run stops at the first move
  failure (including a blocking conflict) as before.
- Stacks with enabled gateway routes on the drained node go through the gateway-aware
  sequence in `moveStack` (guard, retract, in-flight drain wait, move, destination
  health gate, re-enable/rollback). A drain aborts the affected stack and stops the run
  with the guard/drain/health-gate error when it is ineligible or cannot confirm the
  drain; stacks without gateway routes are unaffected. Dry-run still reports the port
  plan and does not evaluate the gateway guard; phase 3d adds the gateway-aware note to
  the Move and Drain dialogs and passes server refusal/rollback reasons through to the
  dialog error and drain result rows.
- UI: the drain dialog renders per-stack conflicts (stack, service, port, running/stopped),
  warnings and ingress hostnames; each conflict row has a remap input (required for active
  conflicts, optional for stopped ones) with a suggested-port button, validation (required,
  1..65535/range, same length, changed, no duplicate target on the same stack) and stale
  dry-run gating. Planned remaps from the latest dry-run can be edited or removed; editing,
  removing or changing conflict inputs marks the dry-run stale and blocks confirm until the
  check is re-run. The remap registry is pruned to stacks in the latest dry-run and cleared
  on target change or modal close/reopen. The Move modal shows non-blocking ingress host
  warnings. The Move and Drain dialogs show a gateway-aware note when a remote target is
  selected. The Ops Ports tab shows live/observed badges, ingress hosts, duplicate-host
  warnings keyed per node/stack/service/source/host, node-level warnings bare, and the Nodes
  page Ports action links to `/ops?tab=ports&node=<id>`.

## Security and limits

- `nodePorts` exposes host port bindings, ingress hostnames and stack names: admin peer
  scope only, and the capability gate. `getOpsPorts` and the new MCP tools are admin scope.
  The peer `nodePorts` handler ignores non-peer sessions and only honors `{ fresh: true }`.
- `previewMoveStackPorts` mirrors `moveStack` authorization (source manage + target create
  with the source tags) and is listed in `SELF_SERVICE_TOP_EVENTS`; it is read-only.
- Inventory input is untrusted: port strings, service names and ranges are parsed with
  bounded loops (no expansion of ranges into arrays), a maximum of 1000 bindings and 1000
  ingress entries per node, 2048 services and 4096 labels per service for ingress, and a
  maximum of 50 remap entries per move (50 per stack and 200 stacks for a drain map).
  Malformed entries are skipped with a warning rather than failing the node. Compose
  commands run with the existing per-stack timeout and no shell interpolation.
- Live discovery runs a single `docker ps` command with a 5 s timeout, 8 MiB output cap
  and at most 2000 parsed containers; it only reads running containers with a service label
  and project/working-dir labels, mapping them to managed stacks by working directory
  (resolved/realpath variants) and compose project name (resolved top-level `name` or the
  directory-derived default). If the call fails while a managed stack is running, one
  node-level warning (`stackName: ""`) is added; failures never fail the inventory.
- Ingress label parsing is bounded and validates hostnames (max 253 characters, DNS labels,
  optional leading `*.`) before storing them. It is read-only label awareness, not proxy
  configuration management. Overlap detection uses the single-label wildcard rule above
  (symmetric across exact/wildcard and wildcard/wildcard; malformed wildcard spellings are
  compared literally). Entries carry the owning node id; rows are consolidated per
  node/stack/service/source/host, so same-named stacks on different nodes conflict and
  Traefik/Caddy sources stay in separate rows.
- Remap writes only validated host ports: literal bindings are rewritten in the compose
  document; single-variable bindings update/create the stack `.env` (preserving comments,
  ordering, `export`, quotes and inline comments, appending if absent). It never renames
  services and refuses compound expressions, reused variables, variables referenced anywhere
  else in the root compose document (except matched host-published bindings remapped to the
  same value), and variables locked in the target process environment. Source preflight uses
  only source-side env (peer sources: root compose + `.env`; peer process env and
  `global.env` are not readable, so variables resolved only from them are rejected) and
  carries touched source-resolved values to the target in a bounded payload (at most 200
  valid variables, values up to 4096 characters, strict object fields). Local targets
  validate/apply with the coordinator process env before stopping; legacy targets apply on
  import before writing/starting; move-v2 targets apply on restore before validation/start
  and reject target process-env-locked variables. Source preflight, local apply, legacy
  import and restore all re-parse and verify the rewritten result. Legacy remaps are
  pre-rewritten on the source for old peers that ignore the import transfer argument:
  literal remaps rewrite the compose copy, and variable-driven remaps write the new host
  port literally into the compose copy and update the `.env` copy so the remap applies even
  if the old peer's process environment sets the variable. Capable peers
  (`port-remap-transfer-v1`) keep target-side application and process-env lock validation.
- Drain validates the whole `portRemaps` map up front and, for a real run, validates source
  applicability for every selected stack with a remap before moving anything; malformed or
  inapplicable input therefore rejects the drain before any stack is touched. Live-only
  source bindings are excluded from checks, remap requirements and planned entries;
  live-only target entries remain occupied and inventory warnings stay.
- The in-memory inventory cache is per runtime process with a 5 s TTL and single-flight
  dedupe; `fresh: true` bypasses and refreshes it; failed, offline and unsupported peer
  statuses are not cached. The persistent `port_inventory_cache` table is a bounded,
  sanitized last-known fallback (1000 bindings, 1000 ingress and 200 warnings per node,
  2 MiB serialized per node, 256 nodes, 7-day TTL, pruned on write and lazily on read) keyed
  by node id with capture time and display name; it stores no secrets or filesystem paths
  (warnings are redacted through the existing sanitizer). It is served only to admin Ops
  UI/MCP listings for offline or unreachable peers with `stale: true`, `capturedAt` and
  `ageMs`; conflict-sensitive paths (`previewMoveStackPorts`, `moveStack`, `drainNode`,
  placement, gateway route checks, snapshot restore) never read it and fail closed on
  offline/unreachable/unreadable capable peers.
- The block-on-running rule is intentionally conservative: it protects against a move that
  would fail at `docker compose up`. Live discovery improves visibility of running managed
  containers but cannot see ports bound by processes outside impila and does not replace
  compose's own bind check.

## Phasing

1. **Phase 1 (implemented on `feat/port-inventory`, `bdbad4f`)**: inventory service,
   `nodePorts` peer event + capability, `getOpsPorts` + Ops Ports tab,
   `previewMoveStackPorts` + conflict section in Move stack, blocking on active conflicts,
   optional `portRemap` for local/legacy/v2 targets, drain dry-run conflicts, MCP tools
   (`ops_ports`, `stack_move_preflight`, `stack_move` `portRemap`, `node_drain` conflicts),
   tests and docs.
2. **Phase 2 (implemented on `feat/port-inventory-p2`, stacked on `feat/port-inventory`)**:
   per-stack drain remap (`portRemaps`, parsed/validated up front, dry-run
   validation/simulation, drain UI remap flow); variable-driven port remap via the stack
   `.env` (single-variable expressions, document-wide shared-variable rule, shared dotenv
   parser, source-side resolution, carried source values, target-side lock validation,
   legacy import transfer with literal pre-rewrite for old peers); conditional move-v2 source
   restart policy (restart only when the target is definitively not started; timeouts,
   `started: true`/ambiguous replies leave the source stopped with an uncertain-target
   error); live container port discovery (`docker ps`, mapped by compose
   project/working_dir, node-level failure warning, live-only entries excluded from source
   checks); Traefik/Caddy ingress host awareness with node identity, non-blocking duplicate
   warnings and UI/Nodes-page navigation; 5 s in-memory inventory cache with `fresh` reads
   and optional `nodePorts` fresh argument; MCP/API payload additions while keeping
   `port-inventory-v1` unchanged; tests and docs.
3. **Follow-ups (implemented in `feat/ports-followups`)**: single-label wildcard ingress
   overlap detection across previews, drain, gateway route save and Ops UI (symmetric exact/
   wildcard and wildcard/wildcard, backend routes excluded, self-conflicts ignored);
   SQLite last-known inventory cache (migration 17) with stale `capturedAt`/`ageMs` flags,
   sanitization, TTL/pruning bounds and Ops UI/Stack Ops stale display, while all
   conflict-sensitive paths stay fresh/fail-closed; variable-driven legacy remap
   compatibility for old peers through source-side literal pre-rewrite (`literalHostPorts`)
   and a new `port-remap-transfer-v1` capability for capable targets; tests and docs.
4. **Remaining follow-ups**: automatic port allocation (gateway automatic placement thresholds are implemented on feat/auto-placement; phase 3c adds
   opt-in placement with conflict-aware candidate exclusion) and live discovery of ports
   bound by processes outside impila/compose. **Proxy configuration management** (editing
   proxy routes/labels/TLS rather than reporting them) is intentionally **not** part of
   port-inventory follow-ups: it is a separate, larger design gap (proxy abstraction,
   mutating Traefik/Caddy/gateway configuration safely, rollback and ownership) and needs
   its own design document before any implementation.

## Testing

- Unit: port binding parser (short/long/IPv6/ranges/udp/sctp), conflict overlap and IP
  wildcard rules, suggestions, YAML rewrite preserving comments with short/long/range
  entries and rejecting invalid ranges; variable-driven remap (`${VAR}`, `${VAR:-default}`,
  `${VAR-default}`, `$VAR` in short/long syntax, `.env` updates preserving comments/order/
  `export`/quotes and appending when absent), rejection of compound expressions,
  document-wide variable references, process-env-locked variables and shared variables,
  mixed literal+variable bindings and environment precedence; shared dotenv parser (quoted
  values with trailing comments, tabs, `export`, escapes, CRLF) and bounded carried
  environment/transfer payloads; live `docker ps` parsing (labels including working_dir,
  IPv4/IPv6 wildcard dedupe, bounds, failures); Traefik/Caddy ingress parsing,
  normalization, validation and dedupe; ingress conflict matching with node/stack/source
  identity; single-label wildcard overlap matrix (apex, subdomain, nested wildcard,
  wildcard vs wildcard, normalization, malformed wildcard literal fallback, symmetric
  conflicts, self-conflict exclusion, disabled routes, backend routes); `literalHostPorts`
  variable rewrite and lock bypass; remap input limits (50 per move, 200 stacks per drain).
- Service: local inventory with mocked compose config and static fallback; live observed/
  declared merging, compose project/working_dir mapping and node-level discovery warning;
  the 1000-entry cap; ingress arrays with node ids; TTL cache expiry, `fresh` bypass,
  single-flight, peer cache/fresh argument and non-caching of failed/offline/unsupported
  statuses; persistent cache upsert across a reopened database (local and peer), stale
  `stale`/`capturedAt`/`ageMs` Ops rows for offline/unreachable peers, fresh-read
  precedence, stale never used by conflict paths (preview fails closed on offline
  supported=false and on unreachable error), expiry/corrupt-row deletion, pruning/bounds,
  sanitized payloads (no extra fields/secrets or host paths) and migration v17/repository
  idempotency; `moveStack` blocks active conflicts before stopping the source, accepts remap
  for v2 and legacy paths, excludes live-only source bindings while keeping live-only target
  entries occupied, passes the 4th `migrationRestore` argument and 5th carried env, uses
  only source-side env for peer sources, validates variable remaps against source
  compose/`.env` before stopping, applies target-side `.env` rewrites on local/legacy/
  peer-source targets (rejecting target process-env locks before writing), pre-rewrites
  variable-driven remaps literally for old legacy peers (mixed literal+variable, no
  transfer argument, `.env` update, failure rollback restarting the source) and cleans up;
  move-v2 source restart policy (restart success, failed restart, timeout/`started: true`/
  ambiguous cases leaving the source stopped, and the cases that must not restart);
  `drainNode` dry-run reports conflicts and ingress warnings, applies per-stack remaps,
  validates applicability and simulates planned remapped stacks/ingress; real-run
  pre-validates the map and source applicability before moving and forwards remaps; invalid
  `portRemaps` maps rejected before any action; `nodePorts` capability/auth/fresh handling;
  `getOpsPorts` fan-out with unsupported/offline peers and phase-1 peer payloads; snapshot
  restore applying compose + `.env` remaps with carried env before validation/start.
- MCP: `ops_ports` payload fields (including additive stale fields), `stack_move_preflight`
  (including `ingressConflicts`), `stack_move` remap argument forwarding and `node_drain`
  `portRemaps`/conflict/ingress payloads and schema validation; peer scope/dispatch tables
  updated.
- Gateway: route save hostname uniqueness against exact and wildcard compose labels
  (single-label semantics, apex/deeper names allowed, wildcard route hostnames rejected).
- Frontend lib: payload/normalization/timeout tests for `previewMoveStackPorts`, `getOpsPorts`
  (declared/observed flags, ingress arrays with node ids, cross-node duplicate-host identity,
  wildcard overlap rows, no self rows, stale `capturedAt`/`ageMs` normalization and age
  helper, old-peer tolerance), `moveStack` remap payload, drain conflicts/warnings/ingress
  conflicts and per-stack `portRemaps`, node-level warning formatting and drain remap
  validation; UI state is exercised through those helpers (no DOM test harness in this
  repository).
