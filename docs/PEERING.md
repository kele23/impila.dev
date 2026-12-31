# Peer mesh (master-master)

impila can pair independent impila instances ("nodes") and manage the stacks, files and
terminals of any paired node from one UI. The mesh covers: node identity, passwordless invite
pairing with a short confirmation code, LAN discovery, QR pairing, env/CLI auto-pair, an
application-layer encrypted persistent tunnel, per-peer scopes, revocation, browser RPC
routing, browser file and compose editing, MCP `node` routing and the Nodes UI.

## Model

- Every impila instance is a full node with its own Docker access, stacks, users and data
  directory. There is no central hub or coordinator.
- Pairing is pairwise and symmetric: two nodes trust each other directly, and each side
  stores what it grants the other (see [Scopes and permissions](#scopes-and-permissions)).
- Each node keeps its own browser login; pairing does not share accounts, sessions or API
  tokens.
- A single persistent encrypted WebSocket tunnel per peer carries calls in both directions,
  so master-master works even if only one of the two nodes can accept inbound connections.
- Peer calls are restricted to the stack, file, terminal and MCP events listed in the scopes
  table; settings and user management are not peer-callable.

## Node identity

On first startup (or first access) each node lazily creates a single-row identity in the
local SQLite database (`<IMPILA_DATA_DIR>/dockge.db`; default `./data`, container
`/app/data`). Migration v3 `peer-mesh` adds:

| Column | Description |
|---|---|
| `node_id` | Random UUID (`nodeId`); stable for the life of the data directory |
| `name` | Sanitized OS hostname by default (fallback `impila-node`, max 64 chars) |
| `url` | Optional `http://` or `https://` base URL (no credentials/query/fragment; trailing slashes stripped; path prefix preserved) |
| `ed_private_key`, `ed_public_key` | Ed25519 signing key pair, base64url without padding |
| `x_private_key`, `x_public_key` | X25519 encryption key pair, base64url without padding |
| `created_at`, `updated_at` | ISO timestamps |

Fingerprint: uppercase hex of the first 16 bytes of
`SHA-256("impila-node-fingerprint-v1|" + nodeId + "|" + edPublicKey + "|" + xPublicKey)`, shown
as eight groups of four hex characters joined by `-` (for example
`A1B2-C3D4-E5F6-0718-293A-4B5C-6D7E-8F90`).

- Private keys never leave the server: no browser RPC returns them and no key or secret is
  logged. Browsers only see `LocalNodeInfo` = `{ nodeId, name, url, fingerprint }`.
- Rename with the `updateLocalNode` RPC (1–64 chars) or the Nodes page. The URL is set from
  the `baseUrl` used when creating an invite or from `myUrl` when consuming one.
- Protect the data directory: it contains the private keys and pinned peer keys. Deleting or
  replacing the database creates a new `nodeId`/fingerprint; existing peers reject the new
  identity until it is re-paired. There is no key-rotation UI yet.
- Migration v3 also drops the legacy `agent` table (the old password-based remote agents).
  Agent rows are not migrated, so remote hosts must be re-paired.

## Pairing

Pairing establishes mutual trust with a single-use invite. No password, username or shared
account is transmitted or stored.

### 1. Create an invite (inviter)

On the Nodes page (`/nodes`) or through `createPeerInvite`:

- Choose the permissions granted to the node that consumes the invite (`read`/`write`/`admin`,
  default all; see [Scopes and permissions](#scopes-and-permissions)).
- Confirm the base URL. The Nodes page sends the current browser origin; the RPC accepts
  `baseUrl` and otherwise uses the node's saved URL. It must be an `http://` or `https://`
  base URL without credentials, query or fragment; trailing slashes are stripped. The base
  URL is saved as the local node URL.
- The node generates:
  - a pairing secret: 32 random bytes, base64url (43 characters) — 256 bits;
  - a pairing code: 10 random bytes, base32 `A-Z2-7`, formatted `XXXX-XXXX-XXXX-XXXX`
    (16 characters) — 80 bits;
  - an expiry: 10 minutes, single use.
- `peer_invite` stores only the SHA-256 hex of the secret, the SHA-256 hex of the normalized
  code (uppercase, every character outside `A-Z0-9` removed), the scopes JSON, `created_at`,
  `expires_at`, `used_at` and `used_by_node_id`. The secret and code are returned only once
  in the `createPeerInvite` reply and are never stored in plaintext.
- The reply also contains the pairing link `<baseUrl>/pair#<secret>`.
- Creating another invite does not cancel earlier unexpired invites; each one is single-use
  and expires after 10 minutes. Expired rows are pruned opportunistically on a later
  successful pairing.

### 2. Consume the invite (joiner)

On the other node's Nodes page, **Pair a node** accepts either:

- the pairing link (`http(s)://host[:port]/pair#<secret>`, also `?pair=<secret>` or
  `?code=<code>`), or
- a node URL plus the pairing code. The code field also accepts a raw pairing secret: the UI
  treats a compact credential of 32 or more characters as a secret and shorter input as a
  code.

The joiner:

1. Normalizes the node URL (`http`/`https`, trailing slashes stripped, path prefix preserved).
2. Builds an encrypted pairing request and `POST`s it to `<baseUrl>/api/peer/pair` (10 s HTTP
   timeout) as `{ v: 1, kind: "secret" | "code", credential, nonce, data }`:
   - `credential` is the raw secret, or the code as entered (the inviter normalizes it).
   - Request plaintext: `{ v: 1, nodeId, name, url, edPublicKey, xPublicKey, nonce, grantScopes }`.
   - Key: `HKDF-SHA256(ikm = UTF-8 canonical credential, salt = "impila-pair-v1",
     info = "impila-pair-key", length = 32)`; the canonical credential is the raw secret, or
     the normalized code.
   - Cipher: ChaCha20-Poly1305 with a random 12-byte nonce and AAD `impila-pair-request-v1`;
     `nonce` and `data` are base64url.
   - `url` is `myUrl` (the browser origin in the Nodes page) or the saved local URL;
     `grantScopes` defaults to all scopes.
3. On success, decrypts the response `{ v: 1, nonce, data }` with the same key and AAD
   `impila-pair-response-v1`. The response plaintext is
   `{ v: 1, nodeId, name, url, edPublicKey, xPublicKey, nonce, grantScopes }` from the inviter.
4. Computes the SAS, stores the peer row (public keys pinned from the response; peer URL from
   the response or the input URL), saves its own URL when `myUrl` was provided, and shows the
   SAS banner.

On the inviter, `POST /api/peer/pair`:

- Uses the first value of `X-Forwarded-For` as the client IP, or `local` when absent.
- Rejects bodies over 64 KiB (`413 payload_too_large`), non-JSON/bad shapes
  (`400 bad_request`) and non-POST methods (`405 method_not_allowed`).
- Looks up the invite by the hash of the credential and rejects missing, used or expired
  invites with `400 { "error": "invalid_invite" }`.
- Rate-limits invalid/used/expired or undecryptable invite attempts: 10 per minute per IP,
  in memory. Excess returns `429 { "error": "rate_limited" }` with `Retry-After: 60`. (Malformed
  JSON or shape is rejected with `400 bad_request` before the limiter.)
- Decrypts and validates the request, rejects a self node ID, derives the SAS, marks the
  invite used atomically (`used_at IS NULL`), stores the peer row with the invite scopes and
  returns the encrypted response.
- The `PeerManager` adds the peer, pushes `peerList` to logged-in browsers (filtered to each user's granted instances) and starts dialing.
- Other failures return `500 { "error": "pairing_failed" }` or `500 { "error": "internal_error" }`;
  secrets and payloads are never logged.

### What is stored

On each node, a `peer` row (migration v3) contains:

| Column | Meaning |
|---|---|
| `node_id` | Peer node ID (unique, pinned) |
| `name` | Display name (1–64 chars, editable) |
| `remote_name` | Last name advertised by the peer's `info` frame; a remote rename updates `name` only while it still equals `remote_name` (or is empty), so custom local labels are preserved |
| `url` | Peer base URL, used for dialing |
| `addresses` | JSON array of discovery candidates (advertised URL and source fallbacks); dialing uses `url` first, then these addresses |
| `ed_public_key`, `x_public_key` | Pinned public keys used by the handshake |
| `scopes` | JSON array of `read`/`write`/`admin` that **this local node grants that peer** |
| `remote_version` | Peer impila package version from its `info` frame (display only) |
| `pairing_sas` | Last pairing SAS code (shown in the UI) |
| `last_seen_at` | Last successful tunnel/info time |
| `created_at`, `updated_at` | ISO timestamps |

Logged-in browsers receive `PeerInfo` = `{ nodeId, name, url, addresses, status, version, scopes,
fingerprint, pairingSas, lastSeenAt, createdAt }` where `status` is `online` | `connecting` |
`offline`. No invite secret/code, private key or password is stored in the peer row or returned
after the invite reply.

Scope ownership: each side stores what **it** grants the other node. The inviter stores the
invite scopes for the joiner; the joiner stores `grantScopes` (default all) for the inviter.
`grantScopes` in the request is informational and never changes the inviter's grant. The Nodes
page does not send `grantScopes` when consuming, so the inviter is initially granted all scopes
on the joiner; narrow that with Edit/Permissions after pairing.

### SAS confirmation

Both nodes derive the same 8-character SAS from the first 5 bytes (base32) of
`SHA-256("impila-pair-sas-v1|" + inviter.nodeId|edPublicKey|xPublicKey|nonce + "|" + joiner.nodeId|edPublicKey|xPublicKey|nonce)`,
formatted `XXXX-XXXX`. The Nodes page shows **Verify this code matches the other node:** on both
nodes; compare it over a trusted channel (in person, a call, or another known-good channel).

The SAS does not gate pairing — both peers are stored during the exchange — so if the codes
differ, revoke the peer immediately and investigate. It is the main guard against an active
man-in-the-middle during pairing over plain HTTP; TLS is still recommended.

## LAN discovery, QR and auto-pair (phase 2)

- **Signed UDP beacon** (`server/peer/discovery.ts`): every node broadcasts a JSON announcement
  every 5 s (and answers probes) on UDP port `IMPILA_PEER_DISCOVERY_PORT` (default `5355`) to
  the multicast group `239.255.77.77`, limited broadcast and each interface's directed
  broadcast. The payload is public metadata: node ID, name, version, saved URL, HTTP port,
  Ed25519/X25519 public keys, fingerprint and timestamp, signed with the node's Ed25519 key.
  Receivers verify the signature, fingerprint, timestamp window and key shape before using it.
- **Unpaired nodes** appear in **Nodes → Nearby nodes** for administrators (`discoveredNodes`
  RPC and push event, see below), expire after 30 s without a beacon, and can be selected to
  prefill the pairing URL; the one-time code still comes from the other node.
- **Paired nodes**: a beacon is accepted only when the advertised keys match the pinned keys,
  then the discovered `url` and source `http://<ip>:<port>` candidates replace the peer's
  `addresses` JSON, the dial loop retries with them and `peerList` is pushed. The manual URL
  stays the first dial candidate.
- **QR**: the invite card renders the pairing link as an SVG QR code (client-side `uqr`).
  Scanning it opens `<base>/pair#secret`; the `/pair` route renders the Nodes page and prefills
  the pairing form once an administrator is signed in (no auto-submit).
- **Env/CLI auto-pair**: `IMPILA_PEER_INVITE` or `--peerInvite` accepts a pairing link (`/pair#secret`,
  `?pair=secret` or `?code=...`). After the node identity exists, startup consumes the invite once,
  adds the peer, and stores the credential hash in setting `peerAutoPairInviteHash` so restarts
  with the same env skip silently. Unreachable inviters retry with backoff (1 s doubling to 30 s,
  up to 12 attempts); invalid/expired/rate-limited invites log a warning and stop. The invite
  secret is never logged (runtime config logging redacts it). `IMPILA_PEER_URL` or `--peerUrl`
  supplies `myUrl` and the advertised discovery URL when the saved node URL is absent or wrong.
- **Discovery is opt-out**: `IMPILA_PEER_DISCOVERY=false` (or `--peerDiscovery false`) disables
  the UDP socket; manual links and auto-pair still work. On Docker bridge networks multicast
  and broadcast are usually isolated from the host: use host networking or an explicit link,
  or publish/forward UDP 5355 with a broadcast-capable path. Discovery never replaces pairing
  and never grants trust on its own.

## Application-layer encryption

Every frame between two paired nodes is encrypted and authenticated at the application layer,
regardless of whether the transport is plain `ws://`/`http://` or `wss://`/`https://`.
TLS/WSS remains recommended as defense-in-depth. The crypto uses `@noble/curves` (Ed25519,
X25519), `@noble/ciphers` (ChaCha20-Poly1305) and `node:crypto` (HKDF-SHA256, SHA-256, random
bytes).

### Handshake

1. Each side has a static Ed25519 signing key and a static X25519 encryption key, both pinned
   during pairing. The hello is plaintext JSON:
   `{ "t": "peer-hello", "v": 1, "nodeId": "...", "edPub": "...", "xPub": "...", "ephPub": "...", "nonce": "...", "sig": "..." }`.
2. The initiator generates a fresh ephemeral X25519 key pair and a 16-byte nonce, signs
   `impila-peer-hello-v1|initiator|<nodeId>|<edPub>|<xPub>|<ephPub>|<nonce>` with its static
   Ed25519 key and sends the hello.
3. The responder resolves `nodeId` to a pinned peer row, verifies `v === 1`, verifies that the
   hello's `edPub`/`xPub` equal the pinned keys and verifies the signature. It then sends its
   own hello signed with role `responder`.
4. Both verify the peer's signature with the pinned `edPublicKey` and reject self IDs, unknown
   peers, key mismatches, bad signatures/lengths and timeouts (10 s, close 1002
   `handshake-timeout`). Policy failures close with 1008 (`unknown-peer`, `self-peer`,
   `identity-mismatch`, `bad-signature`); protocol/format failures close with 1002.

The handshake is not encrypted: only public identity material, a nonce and signatures are
exchanged. No application frame crosses before the encrypted `ready` exchange.

### Key schedule

- Transcript:
  `impila-peer-tunnel-v1|1|<initiator nodeId|edPub|xPub|ephPub|nonce>|<responder nodeId|edPub|xPub|ephPub|nonce>`.
- Shared secret: 128 bytes = four X25519 DH outputs concatenated in the same order on both
  sides: `DH(ephI, ephR) || DH(xI, ephR) || DH(ephI, xR) || DH(xI, xR)`.
- `HKDF-SHA256(ikm = shared, salt = SHA-256(transcript), info = "impila-peer-tunnel-v1",
  length = 64)`: first 32 bytes are the initiator→responder key, the next 32 bytes the
  responder→initiator key.
- Each side then sends an encrypted `{ "t": "ready" }`; the tunnel becomes ready (and
  `onReady` fires once) after both `ready` frames. Other frames before that are protocol
  errors.

### Frames, anti-replay and limits

- Outer wire frame: `{ "t": "peer-enc", "seq": <non-negative integer>, "data": "<base64url>" }`,
  sent as JSON text.
- Inner plaintext: UTF-8 JSON of the RPC frame (`call`, `ack`, `event`, `agentEvent`, `info`,
  `revoke`, `ping`, `pong`, `rekey`, `rekey-reply`, `ready`).
- Nonce: 12 bytes = 4 zero bytes followed by the 8-byte big-endian `seq`.
- AAD: `impila-peer-frame-v1|<seq>`. Cipher: ChaCha20-Poly1305.
- `seq` starts at 0 per direction per key and must increment by exactly 1. Any gap, duplicate
  or stale sequence closes the tunnel with 1002 `replay` before decryption.
- Decoded `data` is capped at `PEER_MAX_FRAME_BYTES = 16 MiB` before decryption; larger frames
  close with 1009 `frame-too-large`. Raw JSON text is capped at 2× that plus 4096 bytes.
  Decryption or JSON failures close with 1002.
- Unknown frame types and unexpected frames close with 1002.

### Rekey

- The initiator starts a rekey after 1,000,000 application frames (default; the tunnel option can
  lower it for tests), or through the optional initiator-only `requestRekey()` hook.
- It generates a new ephemeral X25519 key pair, sends encrypted
  `{ "t": "rekey", "ephPub": "..." }` under the old keys, pauses application frames (queues
  up to 1024; further `sendFrame` calls return `false`) and waits for the responder's encrypted
  `{ "t": "rekey-reply", "ephPub": "..." }`.
- The responder switches after sending its reply; the initiator switches after receiving the
  reply. New shared secret = `DH(newEphI, newEphR) || oldKeyI2R || oldKeyR2I`; HKDF salt =
  `SHA-256(transcript + "|rekey|" + counter)`, info `impila-peer-rekey-v1`, 64 bytes, same key
  ordering. Both reset send/receive `seq` to 0. `onReady` is not called again. A rekey timeout
  (10 s, the handshake timeout) closes with 1002 `rekey-timeout`.

### Why it is mandatory

- Paired nodes may be reachable over plain HTTP/WS (LAN, container networks, proxies without
  TLS). Stack names, operation results, terminal input/output and events must stay confidential
  and tamper-evident even then.
- Pinned static keys authenticate the peer node; the ephemeral 4-DH exchange provides forward
  secrecy; sequence-checked AEAD frames block replay and tampering.
- TLS/WSS remains recommended: it protects pairing requests (the invite credential is in the
  POST body), node URLs and other metadata, frame sizes/timing, and the browser↔node `/ws`
  session. Application-layer encryption is not a substitute for HTTPS for browser access.

## Persistent tunnel

- Outbound: each paired peer is dialed at `ws(s)://<peer base>/ws/peer` (http→ws, https→wss; a
  trailing slash is stripped; a path prefix in the stored URL is preserved).
- Inbound: `/ws/peer` accepts the peer WebSocket and creates a responder tunnel. It never
  creates a browser session and does not apply the browser Origin check (server-to-server).
  Inbound peers are matched against pinned peers; unknown IDs are rejected.
- Reconnect: when a ready tunnel closes the manager waits 250 ms before trying again, then
  backs off exponentially on failures: 1 s, 2 s, 4 s, 8 s, 15 s, 30 s (capped), with 0–10%
  jitter. Status is `online` when a ready tunnel exists, `connecting` while dialing/attempting,
  `offline` otherwise.
- Duplicate tunnels: if both nodes dial each other and two tunnels become ready, the tunnel
  whose initiator has the lexicographically smaller `nodeId` wins; the other is closed with
  `1000 "replaced"`. When the same node initiated both, the newer inbound connection replaces
  the stale one. A non-preferred inbound reconnect is rejected during the handshake while the
  preferred outbound tunnel is ready, so the dialer backs off instead of spinning. Both
  directions then use the surviving tunnel.
- Ready exchange: when a tunnel becomes ready each side sends encrypted
  `{ "t": "info", "name": "...", "version": "<package version>", "url": "..." }`. The version is
  stored as `remote_version` and shown in the UI; `name` is stored as `remote_name` and updates
  the local label only while it still matches the previous remote name; `last_seen_at` is
  updated. `updateLocalNode` pushes a fresh `info` frame so renames propagate live. Protocol
 compatibility is enforced only by the hello `v: 1` check; the package version is informational.
  The frame also carries `capabilities` (for example `snapshot-store`, `move-v2`, `port-inventory-v1`, `port-remap-transfer-v1`), stored per
  peer (migration v8) and shown in the node UI; a peer without a capability is treated as not
  supporting it (legacy move falls back to compose files only).
- Ping: encrypted `{ "t": "ping", "id": <number> }` → `{ "t": "pong", "id": <same> }`;
  `pingPeer` measures round-trip latency with a 5 s timeout. Offline peers return
  `Node is offline`.
- Calls: `{ "t": "call", "id": <number>, "event": "<event>", "args": [...] }` is answered with
  exactly one `{ "t": "ack", "id": <same>, "args": [...] }`. There is no server-side timeout
  because stack operations can take minutes; pending calls fail with `Node disconnected` when
  the tunnel closes. Denied/unknown events are acked with an error object.
- Pushes: `agentEvent` and `event` frames received over a tunnel are forwarded to every
  logged-in browser session on the local node. Stack list pushes use `agentEvent` `stackList`
  with `endpoint` set to the sending node's `nodeId`, so the remote browser's stacks line up
  with the selected node.
- Terminal events: the peer session's `onTerminalWrite`/`onTerminalExit` become `agentEvent`
  `terminalWrite`/`terminalExit` frames; terminal handlers use the same session contract as
  browser sessions, with `endpoint` equal to the local node ID.

## Scopes and permissions

Peer scopes reuse `API_SCOPES = ["read", "write", "admin"]` and `hasScope` from
`server/services/api-tokens.ts`: `admin` implies `write`, which implies `read`. Stored scope
arrays are canonicalized to that order; an empty array is valid and grants nothing. Each peer
row stores the scopes **this node grants that peer**. Edit them per peer with `updatePeer` or
Nodes → Edit; they are checked when a call arrives, so changes apply to subsequent calls.

Allowed peer-invoked events (`server/peer/scopes.ts`, `PEER_EVENT_SCOPES`):

| Scope | Events |
|---|---|
| `read` | `getStack`, `getStackOperation`, `requestStackList`, `serviceStatusList`, `dockerStats`, `getDockerNetworkList`, `checkMainTerminal`, `listStackDir`, `readStackFile`, `listStackDataDir`, `readStackDataChunk`, `snapshotTargets`, `listStackSnapshots`, `getSnapshotSchedule`, `listSnapshotRuns`, `listSnapshotStatus` |
| `write` | `deployStack`, `saveStack`, `startStack`, `stopStack`, `restartStack`, `updateStack`, `startService`, `stopService`, `restartService`, `stopStackOperation`, `writeStackFile`, `createStackFile`, `renameStackFile`, `deleteStackFile`, `importStack`, `writeStackDataChunk`, `importStackFiles`, `startImportedStack`, `createStackSnapshot`, `setSnapshotSchedule`, `deleteSnapshotSchedule` |
| `admin` | `deleteStack`, `downStack`, `removeImportedStack`, `terminalInput`, `mainTerminal`, `interactiveTerminal`, `terminalJoin`, `leaveCombinedTerminal`, `terminalResize`, `restoreStackSnapshot`, `deleteStackSnapshot`, `migrationRestore`, `nodeInventory`, `nodePorts`, `getOpsConfig`, `setOpsConfig`, `listAlertEvents`, `listOpsRuns`, `testAlertChannel`, `runOpsTask`, `getSelfUpdateStatus`, `runSelfUpdate`, `snapshotStoreInfo`, `snapshotStoreBegin`, `snapshotStoreWriteChunk`, `snapshotStoreReadChunk`, `snapshotStoreReadManifest`, `snapshotStoreFinalize`, `snapshotStoreAbort`, `snapshotStoreList`, `snapshotStoreDelete` |

In addition, node-aware MCP tools are reachable through the `mcpCall` event. Its required
scope is the scope of the requested tool (`read`, `write` or `admin`, see
`server/mcp/tools.ts`); `nodes_list` is not relayable. The remote node runs the tool for the
calling peer without local user/tag checks; the calling node enforces its MCP token scope,
the user's instance and stack-tag grants, and keeps stack tags in its own database.

Snapshot backup stores (see [BACKUP.md](./BACKUP.md)) live on a node and are reached through
the `snapshotStore*` events. They are peer-only and require the `admin` scope because snapshot
contents include named-volume data; browser sessions never call them directly. A node that
owns a stack can target its own store or a paired node's store (`snapshotTargets` lists the
available targets). The `restoreStackSnapshot` agent event is granted to peers with `admin`
scope as well, because it creates a new stack directory and new volumes on the node that
owns the snapshot.
Snapshots in a store are namespaced by the owning node id (`<backupDir>/<nodeId>/<stack>/
<snapshotId>`), so a shared store never exposes one node's snapshots to another.
The `nodeInventory` admin-scope event returns the host inventory (hostname, platform, CPU,
memory, disk usage for the data/stacks/backup directories, stack counts and version) to paired
nodes, so a node granted `admin` can see this node's capacity and host paths. The `nodePorts`
admin-scope event (gated by the `port-inventory-v1` capability) returns the node's declared
and live-observed host-port bindings per stack and service, ingress hostnames from
Traefik/Caddy labels (tagged with the node id), the stack run state and warnings for
bindings that could not be resolved (a node-level warning uses an empty `stackName`); it
accepts an optional `{ fresh: true }` argument to bypass the 5 s inventory cache, and
phase-1 peers tolerate the additive optional fields. The admin Ops listing serves a
persisted last-known snapshot (SQLite migration v17, sanitized and bounded, 7-day TTL)
for an offline or unreachable peer marked `stale: true` with `capturedAt`/`ageMs`;
conflict-sensitive paths never use that cache and fail closed. See docs/PORTS.md.
Node-local Ops events
(`getOpsConfig`, `setOpsConfig`, `listAlertEvents`, `listOpsRuns`, `testAlertChannel`,
`runOpsTask`, `getSelfUpdateStatus`, `runSelfUpdate`) are admin-only agent events: once a
peer has the `admin` scope, an administrator can manage that node's alerts, update policies,
hygiene, activity and self-update from any paired node. The cluster-wide `getOpsInventory`
and `getOpsPorts` events stay local because they aggregate peers.

- Events in this table are accepted over the peer tunnel and dispatched to the stack, file
  and terminal handlers; `mcpCall` is the only additional relay and is checked per tool scope as
  described above. Any other event is rejected with
  `Event not allowed over peer tunnel: <event>`.
- A missing scope is rejected with `Peer lacks required scope: <scope>`.
- Denied events are logged with the event name and peer node ID, never the arguments.
- Default invite scopes are all three (`PEER_DEFAULT_SCOPES = ["read", "write", "admin"]`).
  The joiner initially grants the inviter all scopes unless `grantScopes` is supplied; narrow it
  after pairing.
- `admin` includes terminal input and destructive stack actions; grant it only to nodes you
  trust as much as the local UI. The scope model is shared with MCP token scopes, but peer
  scopes live on the peer row and are independent of API tokens.

## Revocation

- `revokePeer({ nodeId })` (Nodes → Revoke, with confirmation) calls
  `PeerManager.removePeer(nodeId, { notifyPeer: true })`.
- Locally this is immediate: if a ready tunnel exists, a best-effort encrypted
  `{ "t": "revoke" }` frame is sent; all tunnels to that peer close with `1000 "revoked"`; the
  peer row is deleted; dialing stops; pending calls fail with `Node disconnected`; terminal
  sinks for `peer:<nodeId>` are left; `peerList` is pushed to browsers.
- If the other node is online it receives `revoke`, removes this node locally (no echo),
  deletes its row and closes its tunnels.
- Revocation is authoritative only on the node that performs it. If the other node is offline
  or the frame is lost, it keeps its stale row and retries dialing; this node rejects those
  handshakes as `unknown-peer` (no pinned peer). Remove the stale peer on the other node
  manually. Re-pairing after revocation needs a new invite.

## Browser RPC contract

Browser clients connect to `/ws` (login required for every handler below). Frames use the
existing envelopes: `{ "t": "call", "id", "event", "args" }` → `{ "t": "ack", "id", "args" }`
and server pushes `{ "t": "event", "event", "args" }`. `peerList` is available to any
logged-in user and lists only the local node plus paired nodes granted to that user; all
other peer management handlers require an administrator.

Top-level handlers (`server/ws/handlers/peers.ts`):

| Handler | Arguments (`args[0]`) | Success reply |
|---|---|---|
| `peerList` | — | `{ ok: true, local: LocalNodeInfo, peers: PeerInfo[] }` (peers limited to the caller's grants) |
| `discoveredNodes` | — | `{ ok: true, discovered: DiscoveredNodeInfo[] }` (admin only; unpaired LAN nodes) |
| `createPeerInvite` | `{ baseUrl?: string, scopes?: ApiScope[] }` | `{ ok: true, invite: { id, url, secret, code, expiresAt } }` |
| `consumePeerInvite` | `{ url, kind: "secret" \| "code", credential, myUrl?, grantScopes? }` | `{ ok: true, peer: PeerInfo, sas, inviter: LocalNodeInfo }` |
| `updatePeer` | `{ nodeId, name?, scopes? }` | `{ ok: true, peer: PeerInfo }` |
| `revokePeer` | `{ nodeId }` | `{ ok: true }` |
| `pingPeer` | `{ nodeId }` | `{ ok: true, latencyMs }` |
| `updateLocalNode` | `{ name }` | `{ ok: true, local: LocalNodeInfo }` |

- `LocalNodeInfo` = `{ nodeId, name, url, fingerprint }`.
- `createPeerInvite` requires `baseUrl` when the local node has no saved URL; the Nodes page
  always sends the browser origin. The secret and code appear only in this reply.
- Pairing failures return `{ ok: false, msg }` with these stable messages:
  `Invalid or expired pairing code`, `Unable to reach the peer node`, `Too many pairing attempts. Try again later.`
  (inviter rate limit) and `Pairing failed`. Validation errors (for example a missing peer or an
  invalid name/scope) are failed acks.
- `updatePeer` validates that the peer exists, name 1–64 characters and scope names; `scopes`
  replaces the stored list (admin expands to write+read). `revokePeer` and `pingPeer` validate
  the peer exists. `pingPeer` requires the peer to be online and rejects after 5 s.
- Server push event: `peerList` with `{ ok: true, local, peers }`, debounced ~20 ms, sent on
  login, tunnel status change, pairing, update, revoke and `info` frames. It is also the reply
  to the `peerList` handler. Each push is filtered per session to the user's granted instances.
  `updateLocalNode` re-sends the `info` frame to connected peers so a rename propagates without reconnecting (custom local peer labels are never overwritten).
- Server push event: `discoveredNodes` with `{ ok: true, discovered: DiscoveredNodeInfo[] }`,
  sent only to administrator sessions when the unpaired LAN list changes (debounced ~100 ms); it
  is also the reply to the `discoveredNodes` handler. `DiscoveredNodeInfo` =
  `{ nodeId, name, version, url, addresses, fingerprint, lastSeenAt }`; `url` is the advertised
  URL or the datagram source fallback and `addresses` lists all candidates. Paired nodes are
  never included.
- Removed legacy RPCs/pushes: `agentList`, `agentStatus`, `addAgent`, `removeAgent`,
  `updateAgent`. The internal `callAgent`/`agentEvent` frame names and client helper names
  remain.

### Node routing (`callAgent`)

`{ "t": "callAgent", "id", "endpoint", "event", "args" }` routes as follows:

- `endpoint` empty or equal to the session's endpoint → run locally.
- `endpoint` equal to a paired peer's `nodeId` → `PeerManager.call(endpoint, event, args, ...)`,
  which allocates a tunnel call id and forwards `{ "t": "call", "id", "event", "args" }` over
  the encrypted tunnel. The peer's ack becomes the browser ack. If the tunnel is not ready the caller gets
  `{ ok: false, msg: "Node is offline" }`; if the tunnel closes while pending,
  `{ ok: false, msg: "Node disconnected" }`.
- `endpoint === ALL_ENDPOINTS` (`"##ALL_DOCKGE_ENDPOINTS##"`) → fire-and-forget broadcast to
  every ready peer; the local node is **not** included and no ack is sent. The app refreshes
  local and remote nodes individually.
- Any other value → `{ ok: false, msg: "Unknown node: <endpoint>" }`.

## HTTP and WebSocket endpoints

| Endpoint | Purpose |
|---|---|
| `POST /api/peer/pair` | Inbound pairing request from another node (AEAD envelope + invite credential). `OPTIONS` → 204 (`Allow: POST, OPTIONS`); other methods → 405 `method_not_allowed`. Body cap 64 KiB (413). 200 `{ v: 1, nonce, data }`; 400 `invalid_invite`/`bad_request`; 429 `rate_limited` + `Retry-After: 60`; 500 `pairing_failed`/`internal_error`; 503 `not_ready`. No browser login; the invite plus the encrypted envelope authenticate the request. |
| `WS /ws/peer` | Inbound peer tunnel (server-to-server). No browser session, no Origin check, closes 1011 when the runtime is not ready. |
| `WS /ws` | Browser RPC, including the peer handlers and `callAgent` routing above. |
| `POST /mcp` | MCP, local instance only (see [MCP.md](./MCP.md)). |

- Listen address/port: `IMPILA_PORT` (default `5001`) and `IMPILA_HOSTNAME` (default all
  interfaces; Nitro also honours `PORT`/`HOST`). The Docker image exposes port 5001.
- A peer base URL maps to `ws(s)://<base>/ws/peer` for the tunnel and `<base>/api/peer/pair`
  for pairing. The server's URL normalizer strips trailing slashes, credentials, query and
  fragment and preserves a path prefix; the browser pairing form follows the same rules (the
  pasted `<base>/pair#secret` link keeps a reverse-proxy path prefix).
- Reverse proxies must forward `/ws/peer` with WebSocket upgrade and forward
  `POST /api/peer/pair` (JSON body, no proxy auth required).

## Docker and networking

Pairing and tunnels need **reachable URLs**; discovery only supplies candidates:

- Publish the container port (for example `-p 5001:5001` or the compose `ports:` mapping) on a
  host/IP the other node can reach, and use that `http(s)://host:port` URL in the invite. The
  Nodes page uses the browser origin, so open impila through the address the other node should
  use.
- On a Docker bridge network, containers are reachable only through published ports on the
  host; container-internal hostnames are not resolved by other hosts. `host` networking is an
  option when you want the node to bind directly to the host interface; it still needs a
  reachable URL.
- LAN discovery is a signed UDP beacon on port 5355. Multicast/broadcast are often blocked on
  Docker bridge networks, so discovery usually needs host networking (`network_mode: host`), or
  an explicit pairing link/URL; `IMPILA_PEER_DISCOVERY=false` turns it off. Publishing
  `-p 5355:5355/udp` only helps when the Docker network forwards broadcast/multicast. A firewall
  must allow UDP 5355 between the nodes (and TCP 5001 for the tunnel/pairing).
- HTTPS/WSS: configure `IMPILA_SSL_KEY`/`IMPILA_SSL_CERT` or a TLS-terminating reverse proxy
  and pair with an `https://` URL. `https` base URLs dial `wss`; certificates must validate on
  the dialing node.

Example: two hosts on the same LAN, each with its own data volume and published port:

```bash
docker run -d --name impila-a -p 5001:5001 \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /opt/impila-a/data:/app/data \
  -v /opt/stacks:/opt/stacks \
  -e IMPILA_STACKS_DIR=/opt/stacks \
  ghcr.io/kele23/impila.dev:latest
# Repeat on node B (192.168.1.11) with its own /opt/impila-b/data and stacks directory.
```

Then:

1. Open `http://192.168.1.10:5001`, sign in and go to **Nodes** (`/nodes`).
2. Create an invite with the permissions you want to grant node B; copy the link or code or scan
   the QR code from node B. Node B can also select node A under **Nearby nodes** (same LAN, with
   discovery allowed through the firewall) and then enter node A's pairing code.
3. On node B, open **Nodes**, paste the link under **Pair a node** (or enter
   `http://192.168.1.10:5001` and the code) and click **Pair**. To skip the UI, start node B
   with `IMPILA_PEER_INVITE=<pairing link>` and `IMPILA_PEER_URL=http://192.168.1.11:5001`.
4. Compare the SAS banner on both nodes; if it matches, the nodes are paired. The tunnel comes
   up automatically and both peers show `online`.
5. Use the top-bar node selector on either node to switch the stacks/terminals view to the
   other node.

If an invite must point at an address different from the browser origin, call `createPeerInvite`
with an explicit `baseUrl`; the Nodes page itself always uses the browser origin.

## Security considerations and threat model

- **Invite credential**: 256-bit secret (or 80-bit code) generated with `randomBytes`; only
  SHA-256 hashes are stored and the plaintext is shown once. The secret is in the invite link
  fragment (`#secret`), and the joiner sends the credential (with the AEAD envelope) in the
  pairing POST body. Over plain HTTP a network attacker can observe the credential and pairing
  metadata; single-use, 10-minute expiry and the SAS mitigate abuse, but use HTTPS for pairing
  over untrusted networks. The fragment is not normally sent to the inviter's HTTP server by a
  browser, but the link is meant to be pasted into the other node's form.
- **SAS**: 40 bits (5 base32 bytes), displayed on both nodes. It detects a substituted key
  exchange; it does not gate pairing and must be compared out of band. A mismatch should be
  treated as an active attack: revoke both sides and re-pair.
- **Rate limits**: in-memory invalid-invite limiter in `PairingService` (10/min per IP; the
  pairing route uses the first `X-Forwarded-For` value or `local`). Per process only; restarting
  resets it, so keep a firewall/proxy rate limit as well.
- **Pinned identities**: the tunnel accepts only the pinned `nodeId`, Ed25519 and X25519 keys
  from pairing. Unknown peers, key mismatches, self IDs, bad signatures and replay/tamper
  frames close the tunnel. The handshake hello carries node IDs and public keys in plaintext, so
  a passive observer can see that two nodes are talking; frame sizes/timing and connection
  metadata are visible, but payloads are AEAD-protected.
- **Plaintext metadata**: handshake fields and the `POST /api/peer/pair` body structure are
  plaintext; `info` (name/version/url) and all RPC/event payloads are inside the encrypted
  tunnel. Browser-facing `/ws` sessions are separate: use HTTPS/WSS if browser traffic crosses
  untrusted networks.
- **LAN discovery metadata**: discovery beacons are plaintext, signed public metadata (node ID,
  name, version, URL, HTTP port, public keys, fingerprint, timestamp) broadcast on the LAN and
  visible to anyone on that network; unpaired nodes are listed only to administrators. Receivers
  verify the signature/fingerprint, paired address refresh requires keys matching the pinned peer
  keys, and beacons never create trust or complete pairing. A spoofed beacon can add dial
  candidates or show a fake nearby entry, but the tunnel handshake still pins the paired keys.
- **Identity compromise**: anyone with read access to `<IMPILA_DATA_DIR>/dockge.db` can
  impersonate the node. Protect the data volume; backups contain private keys. Losing the
  database creates a new identity; old peers reject it until re-paired.
- **Browser authority**: administrators manage nodes and pairings; `peerList` is readable by any
  logged-in user but is filtered to the local node and the paired nodes granted to that user.
  Regular users can use paired nodes only through their per-user instance and tag grants
  (Users page); inbound peer calls are still limited by the node-level scope this node grants
  that peer. Peer scopes do not replace user grants on the side where the user is logged in.
- **Tokens and MCP**: API tokens (`imp_…`, `api_token`) authenticate `/mcp`; pairing does not
  share or migrate them. Peer scopes reuse the `read`/`write`/`admin` vocabulary but are not
  API tokens and cannot be used against `/mcp`. MCP clients can target a peer with the `node`
  argument; the call travels over the encrypted tunnel as `mcpCall` and requires both the
  caller-side token/user grants and the peer scope granted on the remote node (see MCP.md).
- **Legacy agents**: the `agent` table (old URL/username/password rows) is dropped by migration
  v3; passwords are not migrated. Legacy remote agents and Socket.IO are no longer supported.

## Moving stacks between nodes

The browser can move a stack from one node to another (local or paired) with the top-level
WS RPC `moveStack` and the **Move stack…** action in the stack menu. The orchestrating node
performs the whole move:

1. Check that the user has `Manage` on the source stack and `Create` on the target for the
   source stack's tag set, that source and target are different, that the source has no
   running compose operation and that no stack with that name exists on the target. Remote
   endpoints must be online and grant this node the `admin` peer scope (needed for source
   cleanup).
2. Preflight the source stack before anything is stopped or changed. In the default
   text-only mode (`copyData` omitted or false) the source stack's text files are read with
   recursive `listStackDir`/`readStackFile` (at most 100 files and 4 MiB total; binary,
   larger and deeply nested stacks are rejected, and empty directories and symlinks are not
   preserved). In the opt-in data mode (`copyData: true`) the source tree is listed with
   `listStackDataDir` (`lstat` per entry), rejecting symlinks and special files and
   enforcing at most 5000 entries and 1 GiB total.
3. Check host ports. When the source and target nodes advertise `port-inventory-v1`, the
   source stack's declared host ports (live-only entries excluded) are compared with the
   target's entries (fetched with `nodePorts` fresh for a peer target; live-only target
   entries remain occupied). A conflict with a **running** target stack aborts the move
   before anything is stopped, unless every conflicting binding is resolved by a
   `portRemap` entry (`{ service, protocol?, hostPort, newHostPort }`); conflicts with
   declared-but-stopped stacks are reported as warnings and do not block. Remaps apply to
   literal host ports and single-variable host port expressions (`${VAR}`, `${VAR:-default}`,
   `${VAR-default}`, `$VAR`); compound expressions, variables referenced anywhere else in
   the root compose document (outside matched host-published bindings remapped to the same
   value), and variables locked in the target process environment are rejected. Preflight
   validates against the source root compose/`.env` using only source-side environment: a
   local source may also use local process env + `global.env`, while a peer source uses only
   its root compose/`.env` (a variable resolved only from the peer's process env or
   `global.env` is rejected because confined reads cannot see them). Source-resolved values
   of touched variables are carried to the target. The remap is applied to the target copy
   only: a local target applies with the coordinator process env before the source is stopped;
   a legacy peer target that advertises `port-remap-transfer-v1` receives original files
   plus an optional `{ portRemap, env }` import argument and applies/validates it (including
   target process-env locks) before writing/starting; an old legacy peer without that
   capability receives a source-side pre-rewritten copy (literal remap rewrites compose;
   variable-driven remap writes the new host port literally into compose and updates the
   `.env` copy, so it applies regardless of the target process environment, and no transfer
   argument is sent); a
   move-v2 target receives `portRemap` as the 4th argument and the carried `{ env }` as the
   5th argument of `migrationRestore`, resolves the source binding with the carried
   environment only (not target `global.env` or process env), rewrites compose/`.env`,
   validates the config, rejects target process-env locks and re-checks its running stacks
   before starting. Overlapping Traefik/Caddy ingress hosts against the target (exact or
   single-label wildcard, symmetric) are reported by the preview as non-blocking warnings
   (rows carry node/stack identity, so same-named stacks on different nodes conflict) and are
   not checked here. Peers without the capability keep the old behavior and no conflict
   check.
4. Stop the source stack.
5. Copy the stack to the target. In the default mode the file map is sent with the internal
   `importStack` peer event (or imported locally). In `copyData` mode the canonical
   compose and `.env` files are imported as text together with the empty directories and
   folder layout via `importStackFiles`, and every other file is streamed in 1 MiB base64
   chunks over the encrypted tunnel with `readStackDataChunk`/`writeStackDataChunk` (or
   written locally). The target creates the stack directory exclusively, validates canonical
   compose/.env content, imports the files and starts the stack with `docker compose up -d`
   (in `copyData` mode via `startImportedStack`). If import or start fails, the target
   stops any partial services and removes the imported directory; if streaming fails, the
   orchestrator calls `removeImportedStack` (admin scope) on the target. Legacy moves
   restart the source best-effort when the target copy/start fails after it was stopped
   (including failures returned by the target's import remap validation). For move-v2, a
   source stopped by the move is restarted only when the target is definitively not started:
   a failure before the restore call or a `migrationRestore` failure reply with
   `started: false`. Timeouts/network errors, `started: true` replies (a target start was
   attempted) and replies without `started` leave the source stopped and report that the
   target state is uncertain; originally stopped sources and failures after the target
   restore do not restart it.
6. Remove the source stack (`docker compose down --remove-orphans` plus recursive directory
   removal), move the stack's tag assignments from the source endpoint to the target endpoint
   in the primary database and refresh the stack lists.

**Gateway-aware moves.** When the local source stack has enabled gateway routes, the
coordinator applies the phase 3b gateway sequence around the steps above (see
`docs/GATEWAY.md`): the phase 3a movable guard is evaluated with live discovered replicas
and peer-announced alternative healthy targets, the source routes are retracted and
their config/announcements applied, and in-flight requests are drained with a bounded
wait before the move starts. The target must advertise the additive `gateway-move-v1`
capability and grant `read`, `write` and `admin` scopes. After the target stack starts, the
coordinator calls the peer `gatewayMoveRoute` event (write scope) with the source route
definition; the target creates it disabled, health-gates container and gateway targets
and only then enables it, which updates its route announcements. Entry nodes learn the
new backend/local participant through the existing announcement snapshot and drop the
source when it is retracted; no new announcement payload fields are required. Failures
before commit roll back the target route and stack, restart the source stack and restore
the source routes/announcements; a clone (`keepSource`) restores the source routes after
the target route is healthy. Old peers without `gateway-move-v1` keep working for
non-gateway moves and are refused with a clear error for gateway-aware moves. Remote-source
moves whose source peer reports enabled local/backend gateway routes are refused before
stopping anything because the coordinator cannot own their routes; disabled routes and
entry routes (which follow announcements) are ignored.

Named Docker volumes, images, networks, container state and absolute bind-mount host paths
are **not** moved: a stack that depends on host-local data must have matching paths and data
on the target. The default text-only mode does not preserve empty directories, symlinks,
permissions, mtime or ownership. The opt-in `copyData` mode copies every file and folder
inside the stack directory, including binary and large files and empty directories, but
rejects symlinks and special files and does not preserve permissions, ownership or mtime.
Both nodes must support the new data events (`listStackDataDir`, `readStackDataChunk`,
`writeStackDataChunk`, `importStackFiles`, `startImportedStack`,
`removeImportedStack`); upgrade both nodes together before enabling the local data copy.
If the source removal fails after the target is running, the RPC returns an error naming the
partially moved state (target running, source still present) instead of hiding it. A
process-local lock rejects concurrent moves of the same stack name.

## Limitations and roadmap

Current limitations:

- Manual pairing via link or URL + code, QR code, nearby LAN nodes and startup auto-pair are
  supported; there is no camera-based QR scanner and no automatic re-pair after a node loses its
  identity.
- Browser stacks, files, compose editing and terminals, plus MCP tools (`mcpCall`), reach
  peers over the tunnel with per-event or per-tool scope checks; settings and user management
  remain local-only.
- LAN discovery is a UDP broadcast/multicast beacon, not mDNS: it does not cross subnets or
  Docker bridges without a broadcast-capable network path.
- No key-rotation UI; local identity keys are generated once per data directory.
- The Nodes page sends `window.location.origin` as `myUrl` / `baseUrl`; reverse-proxied
  path-prefix deployments can paste a path-prefixed URL or link manually, but the automatic
  invite origin omits the prefix.
- Creating an invite does not revoke earlier unexpired invites; each one is single-use and
  expires after 10 minutes.
- Version exchange is informational; handshake compatibility is the `v: 1` protocol version
  only.

Roadmap:

- No further peer phases are planned. Settings and user management remain local-only, and
  node key rotation / automatic re-pair after identity loss are not implemented.

## Troubleshooting

- **"Invalid or expired pairing code"**: the invite is older than 10 minutes, was already used,
  or the credential does not match. Create a new invite on the inviter. Codes are
  case-insensitive and ignore separators/characters outside `A-Z0-9`.
- **"Unable to reach the peer node"**: the joiner could not `POST <url>/api/peer/pair` within
  10 s. Check the URL/port from the joiner host (for example `curl -i -X POST
  http://node-a:5001/api/peer/pair` should return `400 bad_request`, proving reachability),
  firewall rules, Docker published ports and HTTPS certificate validity. A wrong or
  path-prefixed URL can also cause this. Startup auto-pair retries unreachable inviters with
  backoff; check that the inviter is up and that `IMPILA_PEER_URL`/`--peerUrl` is reachable.
- **"Pairing failed"**: generic failure for a bad AEAD payload, an unexpected response, a
  rate-limited inviter or a server error. If you retried many times, wait a minute (10
  failures/min/IP); check inviter logs; regenerate the invite if it may have expired.
- **Node shows `connecting`/`offline`**: the dial loop/backoff is automatic (1, 2, 4, 8, 15, 30 s
  plus jitter). Check that the peer URL is reachable and at the right base path, the peer process
  is running, both nodes still list each other with matching node IDs/fingerprints, and a proxy
  is not blocking `/ws/peer`. Browser calls return `Node is offline`; ping reports `Node is
  offline` or `Ping timed out`. Handshake/frame failures close the tunnel with reasons such as
  `unknown-peer`, `identity-mismatch`, `bad-signature`, `handshake-timeout`, `replay`,
  `decrypt-failed` and `frame-too-large` (close codes 1002/1008/1009); the peer node logs the
  disconnect and rejects from unknown peers.
- **Peer was revoked but still appears on the other node**: the `revoke` frame is best effort;
  when the peer is offline it is not delivered. The revoked node rejects handshakes as
  `unknown-peer`, so it stays offline. Delete the stale peer on the other node and re-pair if
  needed.
- **Proxy/firewall/WS**: reverse proxies must allow WebSocket upgrade on `/ws/peer`, forward
  `POST /api/peer/pair`, and keep the public origin consistent with the URL used in invites.
  Proxy buffering or idle timeouts can drop the tunnel; reconnect handles transient drops.
- **Re-paired but cannot connect after restoring a data directory**: a new identity means a new
  `nodeId` and keys; peers still pin the old keys. Remove and re-pair on both sides.
- **Invite URL points at the wrong host**: the Nodes page uses the browser origin; open the
  inviter UI through the address the joiner can reach, or call `createPeerInvite` with an
  explicit `baseUrl` (the API saves it as the local node URL).
- **Discovery does not find a node**: confirm both nodes run with discovery enabled
  (`IMPILA_PEER_DISCOVERY` not `false`), UDP `IMPILA_PEER_DISCOVERY_PORT` (default 5355) is
  allowed through host firewalls, and the nodes are on the same broadcast/multicast domain.
  Docker bridge networks usually block this; use host networking or pair with a link. Beacons
  are sent every 5 s and stale entries disappear after 30 s.
- **Auto-pair fails at startup**: logs report `invite is invalid or expired`, `rate limited` or a
  redacted failure; the invite is single-use and expires after 10 minutes, so create a fresh one.
  A consumed invite is remembered in setting `peerAutoPairInviteHash`; restarting with the same
  `IMPILA_PEER_INVITE` skips silently. Check logs for secrets: the invite link is redacted.
- **Remote compose/file editor fails**: check that the peer row grants at least `read` for
  listing/opening files and `write` for saving, creating, renaming or deleting, that the
  signed-in user has the peer instance grant and a `Manage` tag grant for that stack, and
  that the peer is online. The peer still enforces the same stack-scoped path, symlink and
  size limits as local edits.

## Development

Relevant code: `server/peer/` (`crypto.ts`, `discovery.ts`, `tunnel.ts`, `manager.ts`, `scopes.ts`,
`session.ts`), `server/services/node-identity.ts`, `server/services/peers.ts`,
`server/services/pairing.ts`, `server/services/pairing-link.ts`, `server/ws/handlers/files.ts`, `server/routes/api/peer/pair.ts`,
`server/routes/ws/peer.ws.ts`, `server/ws/handlers/peers.ts` and migration v3 in
`server/db/migrations.ts`; browser side `src/app/pages/NodesPage.vue`,
`src/app/stores/nodes.ts`, `src/app/lib/peers.ts`, `src/app/components/editor/` and
`StackComposeTab.vue`, the TopBar node selector and `NodePanel.vue`. Specs:
`server/peer/*.spec.ts`, `server/services/*.spec.ts`, `server/ws/ws.spec.ts`,
`server/ws/handlers/peers.spec.ts`, `server/routes/api/peer/pair.spec.ts` and
`src/app/lib/peers.spec.ts`.
