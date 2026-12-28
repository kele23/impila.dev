# Host port inventory and conflict-aware moves

## Why

Stacks are file-based and each node binds host ports independently. Moving a stack
between paired nodes (or draining a node) copies the compose file as-is: if the target
already publishes one of those host ports, the move fails after the source has been
stopped or, worse, leaves two stacks that cannot run together. There is also no single
place that answers "which host port belongs to which stack on which node?".

## Goals

- Compute a per-node inventory of host-published ports from each managed stack's compose
  configuration, including the stack run state.
- Show the cluster port map to admins (Ops page) and through MCP.
- Detect conflicts before a move or a drain touches anything; block only conflicts with a
  **running** target stack (the port is actually bound) and report declared-but-stopped
  conflicts as warnings.
- Optionally remap the host side of conflicting bindings during a move, without touching
  the source stack and without requiring any new state on disk.
- Keep the stack format vanilla Dockge compatible: no sidecar files, no database state.

## Non-goals (phase 1)

- No port allocation across nodes at compose-save time, no scheduler placement.
- No container-level live port discovery beyond the declared compose configuration, no
  NAT/firewall or ingress/proxy management.
- No remap of ports supplied through compose variables (`${VAR}`); those bindings are
  reported and must be edited manually.
- No remap from the drain UI (drain reports conflicts; move resolves them one stack at a time).
- No SQLite migration: the inventory is derived on demand.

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
}

export interface PortInventoryWarning {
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
```

`expose` and container-only `ports` entries (no host side) are not bindings and never
conflict. Long syntax (`target`/`published`/`protocol`/`host_ip`) and short syntax
(`[host_ip:]host_start[-host_end]:container_start[-container_end][/protocol]`, including
IPv6 brackets) produce the same binding shape. A **range** is kept as one binding
(`hostStart`..`hostEnd`) instead of expanding every port.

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

### Blocking rule

- Active conflicts block a move/drain unless every conflicting source binding is resolved
  by a `portRemap` entry.
- Declared conflicts with stopped target stacks are reported (UI warnings, preflight result
  and drain dry-run) but do not block.
- A remap is valid only for a `(service, protocol, hostPort)` binding that exists in the
  source stack, with a valid new host port/range of the same length. A remap entry applies
  to **every** binding of that service with that protocol and published host port on the
  same node (any host IP), and rewrite and validation use the same matching rule so a
  second binding on another IP cannot be left behind. After the remap the new binding must
  not be active on the target and must not duplicate another binding of the same stack;
  otherwise the move fails before the source is touched. Suggested ports avoid the target
  entries, the source stack's other bindings and the other suggestions of the same
  preflight. Remaps are validated against the actual root compose file (rewrite check,
  output discarded) before a move-v2 snapshot is taken or the source is stopped, so a
  variable-driven or inherited port binding is rejected up front rather than after the
  source is down.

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
   `global.env`). Parse short and long syntax directly.
3. A binding whose host side still contains an unresolved variable, or an unparsable entry,
   is skipped and produces a `PortInventoryWarning` for that stack. The stack is still
   listed; the warning is shown in the Ops Ports view, preflight results and dry-run.
4. `running` comes from the stack status the stack service already resolves for the stack
   list (`RUNNING`).

No inventory is cached or stored in SQLite. Every request recomputes it (bounded by the
stack count and one compose process per stack; failure of one stack never fails the node
inventory).

## API surface

### Browser WS RPC

| Event | Auth | Arguments | Result |
|---|---|---|---|
| `getOpsPorts` | admin only (top-level ops) | none | `{ ok, nodes: OpsPortsNode[] }` |
| `previewMoveStackPorts` | same authz as `moveStack` (self-service top-level event) | `{ stackName, source, target }` | `{ ok, supported, conflicts, sourceWarnings, targetWarnings }` |
| `moveStack` | existing | adds optional `portRemap: PortRemapEntry[]` | existing result |
| `drainNode` | existing (admin) | unchanged | dry-run stack rows gain `conflicts?: PortConflict[]` and `warnings?: PortInventoryWarning[]` |

`source` / `target` are `""` for the local node or a paired node id, as in `moveStack`.

```ts
export interface OpsPortsNode {
    nodeId: string;
    name: string;
    status: "local" | "online" | "offline" | "unreachable" | "unsupported";
    entries: PortInventoryEntry[];
    warnings: PortInventoryWarning[];
}
```

`getOpsPorts` returns the local node plus every paired peer. A peer that does not
advertise the `port-inventory-v1` capability is reported as `unsupported` with empty
entries; offline/unreachable peers keep their status and empty entries.

`previewMoveStackPorts` returns `supported: false` (and `conflicts: []`) when the source or
target node does not advertise `port-inventory-v1`, or when a capable peer is offline (an
offline move/drain target is rejected by the existing preflight before ports matter). The
move then proceeds with the pre-existing behavior and no conflict check. A node that
**advertises** the capability but whose inventory cannot be read (timeout, peer error,
inventory failure) is an error: the preview fails, and a move fails before stopping
anything instead of skipping the check (fail closed). The browser/WS client timeout for
`getOpsPorts` and `previewMoveStackPorts` is 180 s, above the 120 s peer inventory timeout. It validates the same permissions as `moveStack` (manage on the
source stack, create on the target with the stack's tags) and does not stop or change
anything. Target warnings are filtered to stacks the caller may view on the target and
sanitized so no host paths leak; the inventory is computed on demand (one compose-config
read per managed stack, bounded concurrency), so each preview/drain check costs a node
inventory scan.

### Peer events

| Event | Scope | Capability | Arguments | Result |
|---|---|---|---|---|
| `nodePorts` | admin (peer-only handler) | `port-inventory-v1` | none | `{ ok, ports: PortInventorySnapshot }` |

The peer inventory call uses a timeout large enough for a bounded node inventory (120 s)
instead of the old 15 s, so a slow target does not become spuriously unreachable.

`PortInventorySnapshot = { nodeId, entries, warnings }`. The capability is advertised in the
tunnel info frame via `PEER_CAPABILITIES` (`PEER_CAPABILITY_PORT_INVENTORY`) and checked on
the calling node before `nodePorts` is used. Peers without it keep working: moves skip the
check and `getOpsPorts` labels them `unsupported`.

### MCP tools

Every new capability is mirrored in the MCP server:

| Tool | Scope | Purpose |
|---|---|---|
| `ops_ports` | admin | Cluster-wide port inventory, same data as `getOpsPorts`; the payload key is `ports` (the browser RPC uses `nodes`). |
| `stack_move_preflight` | admin | Conflict preview and suggested ports for `(stack, source, target)`; same payload as `previewMoveStackPorts`. |
| `stack_move` | admin | New optional `portRemap` argument (`[{ service, protocol?, hostPort, newHostPort }]`). |
| `node_drain` | admin | Unchanged arguments; a `dryRun` result now carries per-stack `conflicts`. |

## Move flow

1. `moveStack` validates input (including the strict `portRemap` shape), permissions,
   source stack and empty target as today.
2. When the target supports port inventory, the source stack's bindings are taken from its
   local/peer inventory and compared with the target's entries. Unresolved active conflicts
   fail the move **before** the source is stopped, with a message naming the source binding
   and the conflicting running target stack.
3. Remap application differs by transport, but the rewrite is the same function
   (`applyPortRemapToCompose` in `server/services/port-remap.ts`):
   - **Local target or legacy peer target**: the orchestrator rewrites the compose file in
     the collected text file map before importing/starting it there. No new peer argument.
   - **move-v2 peer target**: the orchestrator passes `portRemap` as the 4th argument of
     `migrationRestore` (`[stackName, snapshotId, start, portRemap]`). The target rewrites
     the restored compose file before validating and starting it, and re-checks conflicts
     against its own running stacks as a race guard (including a remap that now collides).
4. Remap is refused with an explicit error when the target does not advertise the
   capability (same pattern as `keepSource` without move-v2).

### Remap rewrite

`server/services/port-remap.ts` uses `yaml.parseDocument` on the compose text, edits only
the matching host side of the matching service's `ports` entry, and serializes the document
back (comments and unrelated formatting are preserved). It accepts both syntaxes and ranges;
the new range must have the same number of ports as the old one (`8080` -> `9090`,
`8080-8082` -> `9090-9092`), ports must be 1..65535, duplicates in the remap list are
rejected, and a binding whose raw entry is variable-driven (`${PORT}:80`) is rejected with
a message asking to edit the compose file. Nothing is written on failure; the whole remap
is validated against the source bindings before any file is imported or rewritten.

## Drain flow

`drainNode` dry-run keeps its existing preflight and adds port detection:

- The target inventory is fetched once (or once per preflight when the capability is
  absent -> `supported: false`, no conflicts). Each stack's conflicts are computed against
  the target's current entries plus the entries of stacks that were already `planned`
  earlier in the same dry-run, treated as `running: true` (after a move they run on the
  target). This surfaces conflicts between drained stacks that lived on different ports'
  nodes.
- A stack with an unresolved active conflict is reported as `status: "failed"` with a
  reason and its `conflicts`; a stack with only declared conflicts stays `planned` and
  carries `conflicts`. Rows also carry optional `warnings` (inventory warnings for that
  stack). The real run keeps moving stacks one at a time and fails at the first blocking
  conflict through `moveStack`, stopping the drain as before.
- The drain UI renders the per-stack conflicts (stack, service, port, running/stopped) and
  warnings; per-stack remap in drain is a follow-up (move stacks individually from the
  stack menu).

## Security and limits

- `nodePorts` exposes host port bindings and stack names: admin peer scope only, and the
  capability gate. `getOpsPorts` and both new MCP tools are admin scope.
- `previewMoveStackPorts` mirrors `moveStack` authorization (source manage + target create
  with the source tags) and is listed in `SELF_SERVICE_TOP_EVENTS`; it is read-only.
- Inventory input is untrusted: port strings, service names and ranges are parsed with
  bounded loops (no expansion of ranges into arrays), a maximum number of bindings per
  node (1000) and of remap entries per move (50), and malformed entries are skipped with a
  warning rather than failing the node. Compose commands run with the existing per-stack
  timeout and no shell interpolation.
- Remap writes only validated numeric ports into the compose document; it never renames
  services, never touches `.env`, and refuses variable-driven entries. File writes go
  through the existing confined import/restore paths.
- The block-on-running rule is intentionally conservative: it protects against a move that
  would fail at `docker compose up`. It cannot see ports bound by processes outside
  impila and does not replace compose's own bind check.

## Phasing

1. **Phase 1 (implemented here)**: inventory service, `nodePorts` peer event + capability,
   `getOpsPorts` + Ops Ports tab, `previewMoveStackPorts` + conflict section in Move stack,
   blocking on active conflicts, optional `portRemap` for local/legacy/v2 targets, drain
   dry-run conflicts, MCP tools (`ops_ports`, `stack_move_preflight`, `stack_move`
   `portRemap`, `node_drain` conflicts), tests and docs.
2. **Follow-ups**: per-stack remap in the drain UI/input; remapping variable-driven ports
   (write the variable into `.env` or refuse as now; a mixed literal + variable binding of
   the same service/port is conservatively rejected at apply time, and target-environment
   divergence during a move-v2 restore can still fail after the source was stopped, which
   would need a source restart policy); per-node port map linked from the Nodes page; live
   container port discovery to catch ports bound outside impila; ingress and proxy
   awareness (Traefik/Caddy labels) on top of the same inventory; caching of on-demand
   inventory scans.

## Testing

- Unit: port binding parser (short/long/IPv6/ranges/udp/sctp), conflict overlap and IP
  wildcard rules, suggestions, YAML rewrite preserving comments with short/long/range
  entries and rejecting variables and invalid ranges, remap validation.
- Service: local inventory with mocked compose config and static fallback; `moveStack`
  blocks active conflicts before stopping the source, accepts remap for v2 and legacy paths
  and passes the 4th `migrationRestore` argument; `drainNode` dry-run reports conflicts and
  simulates planned stacks; `nodePorts` handler capability/auth checks; `getOpsPorts`
  fan-out with unsupported/offline peers.
- MCP: `ops_ports`, `stack_move_preflight`, `stack_move` remap argument forwarding and
  `node_drain` conflict payloads; peer scope/dispatch tables updated.
- Frontend lib: payload/normalization/timeout tests for `previewMoveStackPorts`, `getOpsPorts`,
  `moveStack` remap payload and drain conflicts; UI state is exercised through those helpers
  (no DOM test harness in this repository).
