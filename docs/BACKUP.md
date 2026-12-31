# Stack snapshots, backups, migration and ops

Status: phases A, B, C and D are implemented behind this document.

Phase A status (2026-12-27): implemented on `feat/backup-snapshots` — snapshot core,
local and peer backup stores, manual create/list/restore/delete through the stack UI, agent
RPCs and MCP tools (`stack_snapshot_*`).

Phase B status (2026-12-27): implemented on `feat/backup-schedules` — per-stack daily/weekly
schedules in an IANA timezone, retention (last N plus daily/weekly/monthly buckets), SQLite
run history, live `snapshotJob` progress events, stack backup status badges, schedule and run
history UI in the backup modal, agent RPCs and MCP tools (`stack_snapshot_schedule_*`,
`stack_snapshot_runs`).

Phase C status (2026-12-27): implemented on `feat/backup-migration` — peer capability
negotiation (`capabilities` in the info frame, SQLite migration v8), volume-preserving
`moveStack` v2 for local source to a capable paired target (staged snapshot in the target's
store, target-side restore with checksum verification, `keepSource` clone, progress events,
staged-snapshot cleanup), peer-only `migrationRestore` event, admin-only local node drain with
dry-run preflight, MoveStackModal clone/progress support and a node-drain dialog. Phase D
is implemented as described below.

Phase D status (2026-12-27): implemented on `feat/backup-ops` — ops settings and generic
webhook alerts (with history, cooldown dedupe and retries), per-stack update/heal policies
(notify or pull+recreate with a pre-update local snapshot and in-place rollback), opt-in
resource hygiene (dangling image/build-cache/orphan-volume prune), a local + peer capacity
inventory, an admin `/ops` UI, admin WS events and MCP tools, and SQLite migration v9 for
alert/ops-run history.
Alert delivery channels (Telegram and email/SMTP, with encrypted channel secrets) were added
on `feat/ops-alert-channels` with SQLite migration v16.

## Why

impila manages Docker Compose stacks on one or more paired nodes. Two things are missing for
running it as a small hosting setup (and for using it at home without losing data):

1. **Data protection**: named Docker volumes hold the real data (databases, uploads), and
   nothing on the backend enumerates, snapshots, restores or ships them today.
2. **Safe relocation**: `moveStack` copies only files inside the stack directory (max 1 GiB,
   5000 entries) and never moves named volumes; migrations therefore lose the data.

The same primitive solves both: a **stack snapshot** of the stack directory plus its named
volumes, streamed to a **backup store** on the local node or on a paired node (zero external
cost by default, no third-party cloud required). Migration v2 reuses the same snapshot pipeline
over the peer tunnel.

## Goals

- One primitive: capture the data set of a stack (directory + named volumes) as a verified,
  self-describing snapshot; restore it as a new stack; stream it to a backup store.
- Safe defaults: stack stopped during capture, backups stay on your own nodes, restore never
  overwrites a live stack, full path/name validation, checksums, cleanup on failure.
- Works today on a single node (local store) and across paired nodes (peer store).
- Serve the operator first; leave clean hooks for scheduling, retention, migration and ops.

## Non-goals (phase A)

- No VMs, no Kubernetes, no S3/object-storage backend yet (store interface allows adding it).
- No continuous backup, no point-in-time recovery, no application-specific hooks.
- No encryption at rest yet (transport between nodes is already encrypted by the peer tunnel;
  snapshots on a node's disk are as protected as the node's data directory).
- No automatic scheduling or retention yet (phase B).
- No live/hot snapshots yet; capture requires stopping the stack (crash-consistency is not
  offered as a silent default, a future `live` option must be explicit and documented).

## Core concepts

### Stack data set

For a stack `<stacksDir>/<name>`:

- every regular file and directory inside the stack directory (same restrictions as the
  existing data copy: symlinks and special files are rejected, not followed);
- every **named volume** declared in the resolved Compose configuration of that stack, except
  `external: true` volumes (shared, not owned by the stack; reported as a warning in the
  manifest);
- bind mounts outside the stack directory and anonymous volumes are not captured; read-only
  bind mounts (for example `/lib/modules`) and tmpfs mounts are skipped without a warning,
  and bind mounts inside the stack directory are captured with the directory without a
  snapshot warning.

Compose is the source of truth for volumes: the backend runs `docker compose config --format
json` in the stack directory (with the same env-file ordering as other compose commands) and
reads the resolved project name and the declared volumes, resolving each volume's Docker name
(explicit `name` or `<project>_<key>`). A declared volume that does not exist yet on the node
is skipped with a warning; nothing is created during snapshot.

### Snapshot

A snapshot is a directory in a backup store, identified by `<stackName>/<snapshotId>`, where
`snapshotId` is `YYYYMMDD-HHMMSS-<4 random base32 chars>`:

```
<backupRoot>/<stackName>/<snapshotId>/
  manifest.json                 written last, atomic; presence of a valid manifest = complete
  stack/...                     copy of the stack directory (files only, no symlinks)
  volumes/<volumeKey>.tar.gz    one gzip-compressed tar per declared named volume
```

`manifest.json` fields (format 1):

- `format`, `snapshotId`, `stackName`, `createdAt` (ISO), `nodeId`, `impilaVersion`;
- `consistency`: `stopped`;
- `compose`: `{ projectName, volumes: [{ key, name, external }] }`;
- `parts`: list of `{ path, kind: "stack-file" | "volume", volumeKey?, size, sha256 }`;
- `warnings`: list of human-readable strings (excluded external volumes, skipped missing
  volumes, excluded bind mounts).

All `path` values are store-relative, POSIX-style and validated against traversal; `size` and
`sha256` cover the stored bytes (compressed for volumes, raw for stack files) and are verified
while streaming on restore.

Capturing a volume uses a short-lived helper container on the node's Docker engine: the same
impila image that is running (fallback/override via `IMPILA_SNAPSHOT_HELPER_IMAGE`), with
`--network none`, no host mounts except the single volume mounted read-only at `/data`, and
`tar -C /data -czf - .`; the process streams the archive from the helper's stdout into the
store while hashing and gzip is handled by tar. Restore pipes the stream back into a fresh
helper container `tar -C /data -xzf -`. The host filesystem path of Docker volumes is never
needed, so this works for rootful and rootless Docker and when impila itself runs in a
container. Helper failures surface as clear errors; the helper image is resolved from the
local self-container inspect and can be configured when impila runs outside Docker.

The helper container runs with `--cap-drop ALL` plus `DAC_OVERRIDE` and `DAC_READ_SEARCH`
on capture (so root inside the helper can read files owned by service UIDs, e.g. postgres
data), and gets a unique `--name`; on timeout or failure the CLI is killed and the container
is removed with `docker rm -f` so it cannot linger or hold a volume.

Stack files are copied byte for byte: permissions, ownership and mtime are not preserved and
empty directories are not kept (same restrictions as the existing stack-move data mode).
Volume archives keep their tar metadata (owner, mode, mtime) because extraction runs as root
inside the helper container.

### Backup store

A store is a directory on a node, default `<dataDir>/backups`, overridable with
`IMPILA_BACKUP_DIR`. In phase A:

- **local store**: the node that owns the stack writes directly to its own directory;
- **peer store**: the node that owns the stack streams the same snapshot to a paired node's
  store over the encrypted peer tunnel, using chunked RPCs (same base64 chunk pattern and
  frame limits as stack data: 1 MiB chunks, well below the 16 MiB frame cap).

Peer store events live in `PEER_EVENT_SCOPES` and require the **admin** peer scope (snapshot
contents include volume data, which is more sensitive than stack text files). They are
peer-only and never exposed to browser sessions: a browser only calls its orchestrating node,
which talks to the store peer on its behalf.

Snapshots are namespaced by the owning node: `<root>/<nodeId>/<stackName>/<snapshotId>`.
Peer store handlers derive the owner from the calling peer session, and `manifest.nodeId`
must equal that owner on finalize, read and list; a node can only list, restore or delete its
own snapshots even when several nodes share one store. Browser and MCP requests that target a
paired store also require the caller to have instance access to that node.

Store operations are safe by construction: stack names use `STACK_NAME_RE`, snapshot ids a
strict regex, part paths are validated and confined to the snapshot root (same safe-path
strategy as FileService), `begin` creates exclusively (EEXIST is an error), chunks must be
sequential per part, `finalize` validates the manifest and size/hash claims of the uploaded
parts before writing `manifest.json`, and `abort`/failure removes only the in-progress
snapshot directory (if a manifest already exists, `abort` is a no-op and `finalize` is
idempotent for the same manifest, so a lost acknowledgement cannot destroy a completed
backup). Store info reports total/free bytes (`statfs`) so the orchestrator can fail fast
before stopping the stack. Store directories are created 0700 and part files/manifest 0600.

In phase A the fail-fast threshold is 64 MiB of free space; the store additionally refuses a
chunk write when free space drops below 16 MiB (`SNAPSHOT_STORE_MIN_FREE_BYTES`), and the
orchestrator aborts the partial snapshot and restarts the stack.

### Backup and restore flows

Create snapshot (on the node that owns the stack):

1. Authorize: user needs manage access to the stack; target store peer (if any) must be
   online and grant this node the admin peer scope. Reject if the stack has a running compose
   operation or another snapshot/move/restore for the same stack is active (one shared
   in-process per-stack lock registry used by snapshots and stack moves).
2. Resolve the data set (compose config, volumes, stack directory) and warn about exclusions.
3. Check the store exists, is writable and has enough free space.
4. Record whether any service was running (`docker compose ps --format json`); stop the
   stack when it was running (`docker compose stop`).
5. `begin` the snapshot on the store; upload stack files, then volume archives, hashing and
   enforcing sequential chunks; verify total bytes against the store limits.
6. Write the manifest (atomic finalize).
7. Best-effort restart the stack if it was running before; always release the lock.
8. On any failure: abort the snapshot on the store, restart the source stack best-effort, and
   return an error that names what was left behind. No manifest is ever left for a partial
   snapshot.

Restore snapshot as a new stack (same node and store as the snapshot, or the selected store):

1. Authorize: manage on the source stack (or admin); target stack name must pass stack name
   validation, must not exist (on the node), and must not collide with a reserved name.
2. Read and validate the manifest (format, safe paths, expected parts), verify each part's
   size and sha256 while streaming.
3. Create the target stack directory exclusively and write stack files (no symlinks); on
   failure remove it.
4. Resolve the target project's volume names from its compose config; create each target
   volume with Docker Compose-compatible labels (`com.docker.compose.project`,
   `com.docker.compose.volume`) if it does not exist, then extract the volume archive into it;
   pre-existing target volumes are never overwritten (restore fails instead). Target volume
   names are validated against Docker's volume-name rules, and a manifest volume part that
   maps to an `external: true` target volume is rejected.
5. Copy stack tags from the source stack when it still exists in the local database; refresh
   stack lists. The new stack is left stopped unless the caller asked to start it (optional
   `start` flag). The new stack is left stopped unless `start` is true; if starting fails, the
   restored data is kept and the error says the stack was restored but did not start.
   Restores executed through the browser on a paired node and through the MCP relay copy the
   source tags into the originating node's ACL database for the restored stack.
6. On failure: remove created volumes, stop/remove partial services, remove the target
   directory; never touch the source stack.

Delete snapshot: remove one snapshot directory from the local or peer store (admin scope on
the store peer); the source stack is untouched.

### API surface

Browser actions are agent-scoped WS RPCs (routed to the node that owns the stack through the
existing `callAgent` path, with `AGENT_RULES` and per-stack manage grants):

| Event | Arguments | Result |
|---|---|---|
| `snapshotTargets` | `{ stackName }` | `{ ok, targets: [{ id: "local" | nodeId, label, online }] }` |
| `createStackSnapshot` | `{ stackName, target? }` | `{ ok, snapshot: SnapshotSummary }` |
| `listStackSnapshots` | `{ stackName, target? }` | `{ ok, snapshots: SnapshotSummary[] }` |
| `restoreStackSnapshot` | `{ stackName, snapshotId, targetStackName, target?, start? }` | `{ ok, stackName: targetStackName }` |
| `deleteStackSnapshot` | `{ stackName, snapshotId, target? }` | `{ ok }` |

`target` is `"local"` (default) or a paired node id. MCP tools mirror the same operations
with existing scope and stack-access conventions (`stack_snapshot_list` read,
`stack_snapshot_create` write, `stack_snapshot_restore` and `stack_snapshot_delete` admin or
the same scopes as existing stack create/delete tools), node-aware so they can target a
paired node with the `node` parameter. Long-running calls use the client timeout pattern of
stack moves.

 (Implemented: `stack_snapshot_list` read, `stack_snapshot_create` write,
`stack_snapshot_restore` admin, `stack_snapshot_delete` admin; all node-aware. Browser
handlers and MCP tools use the same service; MCP results include `ok: true` for peer relay.
Node-relayed snapshot create and restore use a 30-minute remote timeout; other MCP relay
 calls keep the existing 150 s timeout. See the phase B section for schedules, run history
 and live `snapshotJob` job/progress events.)

```
createStackSnapshot -> snapshotEngine -> SnapshotStore (local fs | peer RPC)
snapshotEngine: compose config (project/volumes) + stack dir walk + docker helper tar
peer RPC (admin scope): storeInfo | storeBegin | storeWriteChunk | storeReadChunk |
                        storeFinalize | storeAbort | storeList | storeDelete
```

### Scheduling and retention (phase B)

Implemented on `feat/backup-schedules` as specified below. Implementation details:

- **Data model** (SQLite migration v7): `snapshot_schedule` holds one schedule per stack
  (`stack_name` unique, target store, frequency `daily`/`weekly`, `at_time` `HH:MM`, optional
  `weekday` 0=Sunday..6=Saturday, IANA `timezone`, enabled flag, retention counts, `next_run_at`,
  timestamps); `snapshot_run` holds one row per create attempt (trigger `manual`/`schedule`,
  target, snapshot id, status `running`/`success`/`failed`, timings, size, warnings, error,
  retention counters). Rows live on the node that owns the stack; the backup store remains
  the source of truth for snapshot contents.
- **Scheduler**: `SnapshotScheduler` runs a 30 s unref tick and one catch-up tick at startup.
  Overdue enabled schedules are claimed by advancing `next_run_at` before the run (a restart
  cannot double-run; several missed intervals still run once), then executed as a scheduled
  snapshot with the shared per-stack locks. Next-run computation uses `Intl` timezone parts:
  a local time that does not exist on a DST spring-forward day is skipped to the next valid
  day, and an ambiguous fall-back time runs at the earlier instant. Failed runs are recorded
  and logged without stopping the scheduler.
- **Retention** runs after a successful scheduled snapshot: it keeps the newest snapshot
  overall, the just-created snapshot, the last N snapshots, and the newest snapshot of each
  of the last N local days, weeks (Monday start) and months in the schedule timezone; the
  rest are deleted through the store API oldest-first, at most 50 per run. List/delete errors
  keep snapshots and are recorded on the run (`retentionError`). Manual snapshots do not
  trigger retention.
- **Run history** records manual creates as well (stack UI, agent RPC, MCP). A schedule with
  no run yet reports a neutral "no backups" status.
- **Job/progress events**: the owning node emits `snapshotJob` agent events
  (`{ ok: true, job: SnapshotJobEvent }`, phases `starting`, `stopping`, `capturing`,
  `uploading`, `finalizing`, `restarting`, `retention`, `done`, `failed`) only to logged-in
  sessions whose user can view the stack. The backup modal subscribes while open and refreshes
  run history and status on terminal events; status badges also refresh from these events.
  Events are only pushed by the node the browser session is connected to: manual or scheduled
  runs owned by a paired node (including runs the browser triggered there) are not relayed to
  other nodes and appear in the run history and status when those are refreshed/opened.
- **WS agent events**: `getSnapshotSchedule(stackName)` (view), `setSnapshotSchedule(stackName,
  input)` (manage), `deleteSnapshotSchedule(stackName)` (manage), `listSnapshotRuns(stackName,
  limit?)` (view), `listSnapshotStatus()` (view, filtered to visible stacks).
- **MCP tools**: `stack_snapshot_schedule_get` (read), `stack_snapshot_schedule_set` (write),
  `stack_snapshot_schedule_delete` (write), `stack_snapshot_runs` (read); node-aware.
- **Peer scopes**: the five new agent events are allowed over the tunnel with `read`
  (get/list runs/list status) and `write` (set/delete) so browser requests addressed to the
  stack's node keep working; target peers configured in a schedule also require the caller's
  instance access at save time.
- **Cleanup**: deleting a stack (or moving it off the node) removes its schedule and run rows.

- Per-stack or global schedule (cron-like daily/weekly at a local time) executed by the node
  that owns the stack; each run creates a new snapshot on the configured target store and
  records a run row for status and alerting.
- Retention policy (keep last N + daily/weekly/monthly buckets) applied after a successful
  run; deletion goes through the same store API (with safety never to delete the last
  successful snapshot).
- UI: last backup status/size/age per stack, failures surfaced; alerts (phase Ops) on failed
  runs and on "no successful backup in X days".
- Runs and schedules persist in SQLite (new migration) keyed by stack name; the store remains
  the source of truth for snapshot contents and metadata.

### Migration v2 (phase C)

Implemented on `feat/backup-migration`. Details and scope decisions:

- **Capabilities**: the encrypted `info` frame now advertises `capabilities: ["snapshot-store",
  "move-v2"]`; peers store the received list (migration v8, `peer.capabilities`) and expose it
  to the UI. A target without `move-v2` falls back to the legacy move (compose files only).
- **Move v2**: used when the source is the local node and the target is a paired node that
  advertises `move-v2`; a move whose source is a paired node keeps the legacy path for
  compatibility (volumes are not moved). The source captures the stack (directory + declared
  named volumes) into the target's local backup store under the source node's namespace using
  the existing snapshot pipeline and shared stack locks; the target then restores that staged
  snapshot as the same stack name with volumes resolved for the target project, checksum
  verification and optional start, through the peer-only `migrationRestore` event (admin peer
  scope, owner derived from the calling peer session). Stack files and volume data are now
  moved; the legacy 1 GiB / 5000-entry limits and `copyData` text mode do not apply to v2.
  `migrationRestore` takes an optional 4th argument `portRemap` and, when a remap needs
  variable values, an optional 5th `{ env }` argument with source-resolved values (see
  docs/PORTS.md): the target resolves the source binding with the carried environment only
  (not target `global.env` or process env), rewrites the restored compose file and, for
  variable-driven host ports, updates or creates the stack `.env` before validating and
  starting it; target process-environment-locked variables are rejected. Failure replies
  include `started`: `false` when the target stack was not started, `true` when a start was
  attempted and the target stack may be running.
- **keepSource / clone** (`keepSource: true`): the target stack is created and started while
  the source stack and its tags are left in place; the staged snapshot is still removed
  afterwards. `keepSource` is rejected for legacy-only targets instead of silently dropping
  volumes.
- **Failure and cleanup**: a failed capture leaves the source as it was (the snapshot engine
  restarts plain snapshots if the stack was running; move-v2 keeps a stopped source stopped
  after capture and applies its own restart policy). A failed target restore removes the
  target stack/volumes (for v2 restores, including a failed start) and leaves the source
  intact. If the source was running and the move had stopped it, the move attempts to restart
  it only when the target is definitively not started: a failure after the stop but before
  the restore call, or a `migrationRestore` failure reply with `started: false`. The
  restart result (restarted or failed) is appended to the error. Timeouts/network errors,
  `started: true` replies (start attempted; cleanup after a failed start may also have
  failed) and replies without `started` leave the source stopped and report that the target
  state is uncertain, so the target should be checked before retrying. Originally stopped
  sources, failures before the source stop, `keepSource` clones and failures after the
  target restore succeeds are not restarted. A failed source deletion after a successful
  target restore reports that the stack is running on the target while the source remains.
  The target removes the staged snapshot after the restore attempt (success or failure) so a
  timed-out request cannot race cleanup; the source removes it only when the capture
  succeeded but the restore request was never sent.
- **Progress**: a v2 move emits `moveProgress` agent events
  (`{ ok: true, endpoint: "", progress: { stackName, phase, message? } }`, phases `preflight`, `stopping`,
  `capturing`, `uploading`, `finalizing`, `restoring`, `starting-target`, `deleting-source`,
  `done`, `failed`) only to sessions whose user can view the stack. The move modal shows the
  phase while a v2 move runs.
- **Node drain**: top-level `drainNode` WS event (admin only) and `node_drain` MCP tool (admin)
  run on the local node: candidates are the local managed stacks the user can manage (or an
  explicit `stackNames` list, with per-stack access failures reported). Dry-run performs
  preflight (target online/admin/capability, target stack collisions, create access) and
  reports planned/failed stacks without changing anything (including per-stack port
  conflicts, warnings and non-blocking ingress host warnings); optional per-stack
  `portRemaps` are parsed/validated up front, validated/simulated in the dry-run and
  forwarded on the real run; a real drain additionally validates source applicability for
  every selected stack with a remap before moving anything, then moves stacks sequentially
  and stops at the first move failure. Live-only source bindings are excluded from checks
  and planned entries while live-only target entries stay occupied. The Nodes page offers an
  admin-only drain dialog for the local node; draining a paired node starts from that node's
  UI.
- **MCP / UI**: new tools `stack_move` (admin, because it can remove the source stack) and
  `node_drain` (admin); MoveStackModal shows
  the clone option only for v2-capable targets and warns when volumes will stay behind.
- **Compatibility**: peers without capabilities keep the old move protocol; the snapshot
  format and existing peer-store events are unchanged.

- Reuse the snapshot pipeline for `moveStack`: capture the stack data set (directory + named
  volumes), stream it to the target node through the peer tunnel, restore as the stack there
  with volume names resolved for the target project, verify checksums, then remove the source.
- Remove the 1 GiB / 5000-entry limits of the old length-limited protocol by streaming parts
  with sequential chunk RPCs (same framing limits); add real progress, resumable retry for
  failed transfers where safe, preflight of target free space and capacity, a `keepSource`
  (clone) option and explicit rollback/cleanup semantics.
- Node drain: move all stacks off a node sequentially, reporting per-stack results and
  stopping at the first failure (or continuing in a dry-run report).
- Old text-only move stays for compatibility until both nodes support v2; peer capability is
  detected from the peer version/info handshake.

### Ops (phase D)

Implemented on `feat/backup-ops`. Details and scope decisions:

- **Configuration**: one ops config persisted in the `setting` table (key `ops`), validated
  server-side and exposed only to admins; channel secrets are never returned (only
  `secretSet`/`botTokenSet`/`passwordSet`), an omitted secret keeps the stored one and an empty
  string clears it, and setting values are no longer written to debug logs. Webhook config
  lives in the `ops` setting; Telegram and email/SMTP channel configuration lives in the
  `ops_alert_channel` table. All alert-channel secrets (webhook signing secret, Telegram bot
  token, SMTP password) are encrypted at rest in that table with AES-256-GCM using a random
  32-byte key stored in `<dataDir>/ops-alert-channels.key` (mode 0600, same pattern as the
  gateway certificate store key). The key file is created atomically on first use, overly broad
  permissions are tightened to 0600, and a missing key file while encrypted rows exist fails
  closed (the key is never regenerated and must be restored from backup). Corrupt ciphertext is
  treated as an unset secret with a warning and never logged. Legacy plaintext webhook secrets
  from earlier databases are migrated into the encrypted table on first config read and
  scrubbed from the setting row. Back up the database and `ops-alert-channels.key` together;
  losing the key makes stored secrets unrecoverable (clear and re-enter them). To rotate the
  key: clear all channel secrets via Ops/MCP (`secret: ""`, `botToken: ""`, `password: ""`),
  stop Impila, remove the key file, restart and re-enter the secrets. Defaults: alerts
  disabled, stale-backup threshold 48 h, store free-space threshold 1024 MiB, host disk 90 %,
  node-offline and container checks on, alert cooldown 360 min; hygiene off (image/build-cache
  prune flags on, orphan volumes off, prune when dataDir free space <= 15 %, every 24 h);
  log rotation off (10m max-size, 3 max-file); update checks every 360 min, start
  verification delay 10 s, heal cooldown 30 min; gateway placement off (thresholds
  CPU 0.85, memory 85 %, disk free 15 %, 50 stacks, 25 running stacks) and automatic
  placement off (interval 15 min, per-stack cooldown 60 min, max 1 move per pass);
  auto-sleep off (60 min continuous idle, integer 5-10080 min). Telegram
  defaults disabled with no token/chat; email defaults disabled with port 587, STARTTLS, 15 s
  timeout and TLS certificate verification on.
- **Alerts**: generic webhook delivery (JSON POST with `X-Impila-Event` and optional HMAC-SHA256
  `X-Impila-Signature`, 10 s timeout, HTTP/HTTPS URL required, redirects refused; private and
  loopback/LAN destinations are intentionally allowed because the URL is admin-configured on a
  self-hosted node). Event kinds: `backup-failed`
  (from failed snapshot runs), `backup-stale`, `store-low-space`, `host-disk`, `container-down`,
  `node-offline`, `update-available`, `update-check-failed`, `update-failed`,
  `update-rolled-back`, `heal-failed`, `prune-failed`, `self-update-available`,
  `self-update-pre-backup-failed`, `self-update-failed`, `log-rotation-failed`,
  `auto-sleep-failed`. Events are persisted in `alert_event`
  and deduplicated per key with a minimum repeat window of 60 minutes (the configured cooldown
  is never shorter for identical conditions; alerts for unique per-run keys such as
  `backup-failed` are not suppressed); failed deliveries are retried up to 3 attempts on later
  evaluations (per channel; already-sent channels are not re-sent), after which a persistent
  condition may emit a fresh event once 60 minutes have passed; with no channel enabled events
  are recorded as `skipped`. Payloads contain stack/
  service identifiers, counts/bytes and truncated error text (<= 500 chars), never absolute
  host paths; the `node` field is `{ nodeId, name }`. Receivers should verify the HMAC over the
  exact body and reject stale `timestamp` values. Self-update alerts keep payloads to the
  image reference, image IDs, versions and bounded error text; `self-update-available` is
  deduplicated per target image ID (version/digest) under the normal cooldown window, while
  `self-update-pre-backup-failed` and `self-update-failed` use unique per-attempt keys so
  each failed update attempt is reported once and repeated status polls do not re-alert.
  Enabled channels (webhook, Telegram, email/SMTP) all receive each recorded alert; the webhook
  remains fully compatible and independent of the other channels.
- **Alert channels**: Telegram and email/SMTP are configured from the Ops Alerts UI or
  `ops_config_get`/`ops_config_set` (MCP) with secrets masked and encrypted at rest as described
  above. Each alert event records per-channel delivery state in `deliveries` (status, attempts,
  error, sentAt) plus the aggregate status; a channel failure never blocks other channels or
  alert recording. A failed channel is retried alone up to 3 attempts; a channel disabled after
  a failure is marked skipped. Errors are bounded and secrets are redacted from event rows, UI,
  logs and test results. Telegram uses the Bot API `sendMessage` endpoint with a 10 s timeout,
  plain text (no parse mode), message splitting at line boundaries up to 4096 characters and 5
  parts (surrogate pairs intact), an optional message thread/topic id and classified errors
  (401/403, 429 with `retry_after`, other non-2xx); the bot token is never logged and is
  redacted from errors. Email uses a minimal built-in SMTP client (no extra dependency):
  STARTTLS by default, implicit TLS (`tls`) or explicit `none` for trusted local relays,
  certificate verification on unless the admin disables `tlsVerify`, AUTH PLAIN or LOGIN only
  when the server advertises AUTH and a username is configured, an overall session deadline
  plus inactivity timeout (`timeoutSeconds` 1-60 s, default 15) and response size/line caps,
  at most 20 recipients, a 16 KiB body cap, an RFC 2047 encoded subject and a base64 body with
  validated bare addresses (no CR/LF or display names) so headers cannot be injected.
  `testAlertChannel` (step-up protected admin RPC, optional `{ channel }`) sends a test
  notification to one or all configured channels, returns per-channel results and creates no
  alert row.
- **Update and heal policies**: per-stack policies (`off`, `notify`, `update`, plus `preBackup`,
  `rollback`, `heal`) live in the ops config. A policy tick pulls images (image IDs are compared
  before/after; `notify` reports an available update, `update` acts only on running stacks),
  then restores the previous image tags whenever the update is not kept (notify mode, abort,
  failed deploy or rollback) so the local tags do not diverge from the running state and a
  later tick still detects the update. For `update` it takes a pre-update snapshot into the
  local store when `preBackup` or `rollback` is set, recreates with `up -d --remove-orphans`,
  verifies services after the configured delay, and restores the pre-update snapshot in place
  (previous images retagged first, then checksum-verified files and volume contents) when
  verification fails and `rollback` is on; the rollback itself is verified before the run is
  recorded as `rolled-back`. The pre-update snapshot is deleted after a successful update or a
  successful rollback to bound disk use, and kept (with its id in the run detail) when the
  rollback fails.
  `heal` recreates a running stack with unhealthy/exited/dead containers, subject to the heal
  cooldown. Attempts are recorded in `ops_run` (`updated`, `available`, `failed`,
  `rolled-back`, `rollback-failed`, `healed`, ...); stacks with an active operation or stack
  lock are skipped, and a failed rollback is reported separately. In-place rollback verifies
  every snapshot part (size and sha256) before stopping the stack or touching files/volumes; a
  failure after mutation attempts to restart the stack and says whether that restart succeeded;
  a failed start after rollback keeps the restored data. Concurrent browser stack actions are
  not serialised by the ops stack lock: the policy checks for a running operation before acting,
  but a browser action racing it can make the operation fail (it is then recorded/rolled back).
- **Self-update pre-update backups**: before the Impila container is replaced by the
  self-update helper, `selfUpdate.preBackup` (default on) snapshots every local managed stack
  into the local backup store through the existing snapshot pipeline: the stack directory
  including its compose file and `.env`, plus declared named volumes, captured with stopped
  consistency and checksum-verified parts. These are ordinary local snapshots visible in each
  stack's snapshot list and restorable through the existing restore flows. Pre-update backups
  are skipped (and the update proceeds) when there are no local stacks, when
  `selfUpdate.preBackup` is disabled, or when the local backup store (`backupDir`) is not
  configured; any failure while creating a required snapshot aborts the update with a clear
  error, records a failed `self-update` ops run and sends a `self-update-pre-backup-failed`
  alert. The last three pre-update snapshot generations per stack are retained (tracked in the
  data directory) and older pre-update snapshots are pruned on the next successful run, while a
  stack's scheduled retention may also prune them. The snapshots cover local stack data/config
  only: Impila's own compose project and data directory (SQLite database, ops settings) are not
  snapshotted, and neither are the stacks root `global.env`, unmanaged Compose projects or the
  managed gateway stack. The backup store must live on a persistent bind mount or volume that
  survives container replacement; otherwise pre-update snapshots are lost with the old
  container.
- **Hygiene**: opt-in `docker image prune -f`, `docker builder prune -f` and (opt-in)
  `docker volume prune -f --filter label=com.docker.compose.project` is NOT used: volume
  cleanup lists Compose-labelled volumes, inspects each volume's project label and removes only
  volumes whose project does not match any existing local stack (and skips volume removal if
  the stack list cannot be read). Automatic runs happen
  only when hygiene is enabled, the dataDir free percentage is at or below the threshold and
  the interval has elapsed; a manual run (`ops_run_task` with `prune`) executes the configured
  prune flags regardless of the threshold and records an `ops_run`. Disk quotas are not
  automated here.
- **Container log rotation**: opt-in `logRotation` config (`enabled` false by default,
  `maxSize` a Docker size from 1m to 100g, default 10m; `maxFiles` an integer from 1 to 50,
  default 3). Rotation relies on Docker's `json-file`/`local` log driver options
  `max-size`/`max-file`, which are fixed when a container is created; there is no Docker API
  to change them on an existing container. Impila therefore generates a hidden
  `.impila-log-rotation.yaml` Compose override in each local managed stack directory and
  passes it to Compose with `-f <main> [-f <matching user override>] -f .impila-log-rotation.yaml`
  only while rotation is enabled and no `COMPOSE_FILE` is set in the shell, stack `.env` or
  stacks `global.env` (preserving project directory/name, env files and the user's own
  `compose.override.yaml`/`docker-compose.override.yml`; base-file detection follows
  Compose's `compose.yaml` > `compose.yml` > `docker-compose.yaml` > `docker-compose.yml`
  precedence). Stacks with `COMPOSE_FILE` are skipped and reported as unsupported rather
  than silently changing their compose file selection. User compose files are never
  rewritten and stay vanilla Dockge compatible; stacks without rotation keep the exact
  previous argv. Every service gets `logging.options.max-size`/`max-file` and, when no
  driver is set, `logging.driver: json-file`; a service that explicitly selects another
  driver (for example `syslog` or `none`) is skipped and reported as unsupported. Services
  added by an existing user override are included; YAML anchors/merge keys are resolved;
  unparseable main or override YAML removes any stale generated file and is reported
  (never breaking stack management). The generated file and its atomic-write temp files
  are hidden and reserved in the stack file APIs (normalized for `./`, backslashes, parent
  segments and case on case-insensitive filesystems), excluded from snapshots and stack
  moves, refreshed from the current config on config changes, by the 5-minute scheduler
  sync and before any Compose command if the compose services changed, and removed when
  rotation is disabled. Temp files left by an interrupted write are cleaned on the next
  write/remove/sync. Restored and imported stacks regenerate the override synchronously
  (respecting the current enabled setting) before they are started, so a move or restore
  does not wait for the next sync tick. Because log limits only apply at
  container creation, an explicit manual apply (`ops_run_task` task `log-rotation`, Ops
  Hygiene tab "Apply now") inspects `HostConfig.LogConfig` of each managed stack's
  containers and recreates only running stacks with non-compliant supported containers via
  `docker compose up -d --remove-orphans` under the stack lock (skipping stacks with an
  active operation or lock); stopped stacks are prepared for their next start. No
  background tick ever restarts containers. Each apply records one structured `ops_run` of
  kind `log-rotation` (per-stack actions/errors) and alerts `log-rotation-failed` when any
  stack fails; `getOpsLogRotationStatus`/`ops_log_rotation_status` report per-stack
  compliance (compliant, pending recreate, unsupported driver, error; when disabled,
  stacks are listed as skipped) without writing, deleting or recreating anything, and the
  apply command uses the current config rather than settings embedded in an old override.
- **Auto-sleep of idle stacks**: opt-in `autoSleep` config (`enabled` false by default,
  `idleMinutes` an integer from 5 to 10080, default 60) plus a per-stack `autoSleep` flag in
  `StackOpsPolicy` (default false). The flag is evaluated even when the stack policy mode is
  `off`, so auto-sleep is independent of update/heal. The Ops scheduler samples every 5 min
  with its own in-flight guard. A stack is eligible only when it is local, managed by Impila
  (managed stacks such as the gateway are skipped), not already stopped (at least one running
  container from `docker compose ps`), and has no active compose operation or terminal in the
  stack directory, no stack lock (update/heal, snapshot, move, drain, placement or
  log-rotation apply) and, for stacks with enabled gateway routes, a complete gateway traffic
  snapshot. A container is active at 1 % CPU or more, or when its `docker stats` network I/O
  (rx+tx) grows by at least 1 MiB since the previous sample; a routed stack is also active
  when gateway in-flight requests or downstream streams are non-zero, or when its upstream
  request counters grow. Any active sample, ineligible condition or unavailable signal resets
  the continuous idle window. The first sample only establishes baselines; a sample gap over
  10 min restarts the window; idle state is in memory, so an Impila restart restarts every
  window. Missing or malformed `docker stats`, missing containers, failed target discovery,
  unavailable in-flight counts/data-plane status or request counters all fail closed and
  reset the window (a broken signal never triggers sleep). After the full window has elapsed
  continuously, the stack is stopped through the existing compose `stop` under the stack
  lock (and the placement lock namespace); an operation or terminal that starts before the
  stop skips the action, and a start/deploy/restart that races the stop (compose terminal
  collision) is skipped without a failed run or alert. One `ops_run` of kind `auto-sleep` is recorded per sleep action
  (status success or failed, bounded details); a failed stop records an `auto-sleep-failed`
  alert deduplicated per stack under the normal alert cooldown and re-arms the full idle
  window so repeated ticks do not spam runs or alerts. Sleeping only stops the stack: it
  stays stopped until started or deployed manually (there is no wake-on-request proxy or
  scheduled wake), update/heal policies skip stopped stacks (notify mode may still report
  available updates), and enabled gateway routes keep pointing at the stopped backend and
  return errors until the stack is started again. Already stopped stacks and previously
  slept stacks are never stopped or recorded again; disabling the global gate clears the
  in-memory windows immediately on config save and on every scheduler sample while disabled.
- **Inventory**: a `nodeInventory` peer event (admin peer scope) returns hostname, platform, CPU,
  load, memory, disk usage for the data/stacks/backup directories, stack counts and version;
  the admin ops inventory merges the local node with paired peers and marks offline or
  unreachable peers. Gateway placement (phases 3c/3d, see docs/GATEWAY.md) adds opt-in
  placement thresholds in the `placement` section of the Ops config (`enabled: false` by
  default), read-only preview and execute APIs, Ops `placement` audit runs, the Ops
  Placement tab (settings, preview/execute, history), the stack Ops placement card, and
  `placement-refused`/`placement-failed` and `gateway-move-refused`/`gateway-move-failed`
  webhook alerts. Automatic placement is an opt-in policy in the same section
  (`placement.auto`: `enabled` false by default, `intervalMinutes` 5-1440 default 15,
  `cooldownMinutes` 5-10080 default 60, `maxMovesPerRun` 1-10 default 1). It runs on
  each node's own scheduler tick for its own local stacks and settings, triggers only
  when that node's local Ops inventory exceeds the placement thresholds, evaluates only
  marked/managed local stacks with a valid plan, and moves at most `maxMovesPerRun`
  stacks per pass to a peer whose weighted pressure stays strictly below the source
  before and after adding the incoming stack (prevents ping-pong). It fails closed on
  missing/malformed inventory, missing live guard facts, missing peer scopes/
  capabilities/inventory, held stack or placement locks, active compose operations or
  terminals, cooldowns and invalid settings; plans are recomputed and re-checked under
  the placement lock right before the existing gateway-aware move. Per-stack cooldowns
  reset on Impila restart, on disable and on placement config changes. Outcomes use the
  existing `placement` runs with `trigger: "automatic"` in the bounded detail, and
  refusals/failures also raise the existing placement alerts with the trigger in
  the payload (successful moves record the run only); passes with nothing to do
  record/alert nothing. It is exposed in
  `runOpsTask` task `placement-auto`, `ops_run_task`, and the Ops Placement tab
  (settings, run-now, last automatic run). Node bootstrap remains the existing
  documented setup path.
- **Scheduling and API**: an `OpsScheduler` ticks every 60 s (alerts evaluated every 5 min,
  policies and hygiene at their configured intervals, auto-sleep every 5 min (a disabled
  gate only clears tracked idle state) and automatic placement at its configured interval
  (disabled gates only clear tracked cooldown state); the first tick after startup runs each
  due subsystem once, then the interval applies; alerts/policy/hygiene/log-rotation-override
  sync/auto-sleep/auto-placement have independent in-flight guards so a long update run never
  blocks alerts or hygiene; manual runs are available). Admin-only WS events: `getOpsConfig`, `setOpsConfig`,
  `getOpsLogRotationStatus`, `listAlertEvents`, `listOpsRuns`, `testAlertChannel`,
  `runOpsTask`, `getOpsInventory`; admin MCP tools: `ops_config_get`, `ops_config_set`,
  `ops_log_rotation_status`, `ops_events_list`, `ops_runs_list`, `ops_inventory`,
  `ops_run_task` (tasks `update-check`, `prune`, `log-rotation`, `placement-auto`). Gateway placement adds admin WS events
  `previewGatewayPlacement`/`executeGatewayPlacement` and admin MCP tools
  `gateway_placement_preview`/`gateway_placement_execute` (records `placement` runs in
  `ops_run`; preview writes nothing). The admin `/ops` page exposes alerts, policies, hygiene,
  auto-sleep, placement, inventory and activity. SQLite migration v9 adds `alert_event` and `ops_run`;
  migration v16 adds `ops_alert_channel` (encrypted channel config/secrets) and
  `alert_event.deliveries` (per-channel delivery state).
- **Authz**: all ops WS events and MCP tools are admin-only (dispatcher and `requireAdmin`);
  `nodeInventory` is an admin-scope peer event.

- Alerts (generic webhook first, then Telegram/email): failed backup, stale backup, store free
  space below threshold, host disk usage, unhealthy/exited containers, node offline, placement
  refusals/failures and gateway-aware move refusals/failures.
- Auto-heal and update policies per stack: notify only vs pull+recreate with a pre-update
  snapshot and rollback on failed start.
- Resource hygiene: prune dangling images/build cache/orphan volumes with thresholds, opt-in
  container log rotation with an explicit apply/recreate step, disk quotas/alerts.
- Auto-sleep of idle stacks: opt-in global gate and per-stack policy, activity sampled from
  container stats and gateway traffic, stop only (manual wake, no wake proxy).
- Automatic placement: opt-in per-node policy over the placement thresholds, scheduler
  driven with per-stack cooldown and per-pass bounds, fail-closed guards/locks, automatic
  trigger in audit/alerts and manual run-now.
- Node bootstrap in one command and capacity inventory/placement for moves and restores; add
  nodes only above a utilisation threshold (cost control).
- Future selling hooks: metering and quotas build on the same node inventory and resource
  labels; not part of this design.

## Security and limits

- Authz: browser actions require manage on the stack (and create/manage as applicable for
  restores); peer store events require the admin peer scope; MCP tools reuse token scopes and
  stack access checks. All store paths and snapshot ids are validated server-side.
- Untrusted restore input: manifest paths must be relative POSIX paths without `..`, empty or
  absolute components; part hashes are verified before extraction; stack files are written
  through the same symlink-safe confinement used by FileService; volume extraction happens
  only inside a fresh, network-disabled helper container with the target volume mounted.
- Resource limits: streaming chunks keep memory bounded (1 MiB chunks, helper stdout piped);
  free-space preflight (64 MiB) and a per-chunk minimum-free guard (16 MiB) are enforced (there
  is no total snapshot size cap yet); helper processes have a timeout and are killed and
  removed on abort.
- Snapshot contents are plain files on the store node: treat the backup directory like the
  data directory (host access = data access); encryption at rest is a later addition to the
  store format (manifest versioning allows it).
- Compatibility: peer store events require both nodes to understand them; snapshot format is
  versioned and a node refuses to restore a newer format rather than guessing.
- Outbound webhook delivery follows no redirects and has a 10 s timeout; the URL is configured
  only by admins and may target LAN/loopback services. Payloads are minimised (identifiers,
  counts and truncated error text; no absolute host paths). Ops config validation is strict and
  unknown fields are rejected; `secretSet` is accepted read-only so a fetched public config can
  be sent back unchanged.
- Outbound Telegram delivery uses HTTPS to the Bot API only with a bounded message and timeout;
  email/SMTP connects only to the admin-configured host/port, verifies TLS certificates by
  default (STARTTLS default), bounds recipients/body/timeout and validates/encodes headers to
  prevent injection. Secrets are stored only in `ops_alert_channel` (AES-256-GCM) and never
  returned by config/event/test APIs or written to logs; the key lives in
  `<dataDir>/ops-alert-channels.key` (0600) and must be backed up with the database.

## Phasing

1. **Phase A (implemented here)**: snapshot core, local and peer store, manual create/list/
   restore/delete through agent RPCs, MCP tools and a minimal stack UI; tests.
2. **Phase B (implemented)**: schedules, retention, run history, progress/job events.
   Backup failure/staleness alert delivery is wired in phase D.
3. **Phase C (implemented)**: migration v2 (volumes, streaming, verify, clone, node drain).
4. **Phase D (implemented)**: ops automation (alerts, update policy with backup, prune,
   inventory, container log rotation, auto-sleep of idle stacks, opt-in automatic gateway
   placement).

Each phase is a separate stacked feature branch/PR; phase A does not change the existing
stack-move protocol or database schema (the local store path is configuration; snapshot
metadata lives in the store manifest). Phase B adds SQLite migration v7 for schedules and
runs; phase C adds migration v8 for peer capabilities.
Phase D adds migration v9 for alert and ops-run history; ops configuration lives in the
settings table. Alert channels add migration v16 (`ops_alert_channel` with encrypted secrets
and per-channel delivery state) and the key file `<dataDir>/ops-alert-channels.key`.

## Phase A known limitations

- Stack file permissions/ownership/mtime and empty directories are not preserved; volumes
  are preserved through tar.
- Captures are stop-the-stack only (no live/hot mode) and uploads are not resumable.
- No encryption at rest.
- Named volumes declared `external: true` are intentionally skipped and reported as warnings.
- Browser UI and agent RPCs are limited to the node that owns the stack: a user must address
  that node (the UI does this through the selected endpoint).
- Migration v2 only applies to moves whose source is the local node and whose target advertises
  `move-v2`; moving from a paired source to the local node still uses the legacy file-only
  protocol. Node drain starts on the local node; draining a paired node must be requested from
 that node's UI. Named volumes declared `external: true` are skipped in v2 captures.
- Phase D limitations: alert delivery is notification-only (no ack/escalation or attachments);
  disk quotas are not automated; automatic placement is opt-in, local-source only, uses
  in-memory cooldowns and moves only marked stacks that pass the gateway placement guard
  (live two-node acceptance was not run on the development host, which has no Docker/Go).
  Auto-sleep
  is stop-only with manual wake: sleeping gateway-routed stacks return errors until started,
  idle tracking is in memory and restarts with Impila, and missing/failed container or
  gateway signals fail closed (never sleep). The activity thresholds (1 % CPU and 1 MiB
  network I/O per sample window) can miss sub-threshold busy stacks: a stack whose containers
  stay below both thresholds looks idle and may be slept. Container
  log rotation only applies after an explicit apply or the next
  container creation and skips services with an explicit non-json-file/local log driver;
  Compose `include:` service lists are not inspected for the override. Update detection pulls images, which downloads
  changed layers even in notify mode; update policy ticks start after one configured interval
  and can be triggered manually.
