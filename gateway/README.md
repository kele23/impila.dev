# Impila gateway

Custom Caddy build for Impila gateway phase 2a. It adds:

| Module ID | Kind | Purpose |
| --- | --- | --- |
| `impila` | Caddy app (`apps.impila`) | Owns the peer data plane configuration. |
| `admin.api.impila` | Admin router | Serves `GET /impila/status` on the Caddy admin API (default `localhost:2019`). |
| `http.reverse_proxy.transport.impila_peer` | Reverse proxy transport | Opens peer data streams and routes to local routes. |

The module is `impila.local/gateway` (Go 1.26+). The binary is built from
`cmd/caddy`, which is stock Caddy 2.11.9 plus the modules in this tree.

## Build and test

```sh
cd gateway
go build -o /tmp/caddy ./cmd/caddy
go test ./...
go vet ./...
gofmt -l .
```

Dependency versions are pinned to the Caddy v2.11.9 set (quic-go v0.63.0,
smux v1.5.64, gorilla/websocket v1.5.3) in `go.mod`.

Container image (build context is the repository root):

```sh
docker build -f gateway/Dockerfile -t impila-gateway .
```

The runtime image is Alpine with `ca-certificates` and `curl`, the binary at
`/usr/bin/caddy`, `XDG_DATA_HOME=/data`, `XDG_CONFIG_HOME=/config`, no
`ENTRYPOINT`, and `CMD ["caddy","run","--config","/etc/caddy/caddy.json"]`.

## Caddy configuration

`apps.impila` is strict JSON (unknown fields are rejected by Caddy). All
fields are required except `peers`, `routes` and `limits`.

```json
{
  "schema_version": 1,
  "node_id": "<self node uuid>",
  "credential": {
    "version": 1,
    "nodeId": "<self node uuid>",
    "gatewayEdPublicKey": "<b64url 32 bytes>",
    "gatewayXPublicKey": "<b64url 32 bytes>",
    "notBefore": "2026-12-29T22:00:00.000Z",
    "expiresAt": "2026-12-30T22:00:00.000Z",
    "signature": "<b64url 64 bytes>"
  },
  "keys": {
    "ed_private_key": "<b64url 32-byte seed or 64-byte expanded key>",
    "x_private_key": "<b64url 32 bytes>"
  },
  "data": {
    "udp_listen": ":8443",
    "ws_listen": ":8444"
  },
  "peers": [
    {
      "node_id": "<peer node uuid>",
      "identity_ed_public_key": "<b64url 32 bytes>",
      "credential": { "<peer credential JSON>" },
      "udp_host": "192.168.68.121",
      "udp_port": 8443,
      "ws_url": "ws://192.168.68.121:8444/peer-data"
    }
  ],
  "routes": [
    {
      "id": "<route uuid>",
      "listen": "127.0.0.1:21000",
      "peers": ["<peer node uuid>"]
    }
  ],
  "limits": {
    "max_streams_per_peer": 256,
    "max_streams_per_route": 128,
    "connection_idle_ms": 120000,
    "handshake_timeout_ms": 3000
  }
}
```

* `credential` is signed by the node identity Ed25519 key over
  `impila-gateway-credential-v1|nodeId|gatewayEdPublicKey|gatewayXPublicKey|notBefore|expiresAt`
  (UTC ISO-8601 with milliseconds, 5 minute leeway on both ends). The gateway
  validates its own credential shape/key match and the time window; peer
  credentials are fully signature-verified during the TLS handshake.
* `keys.ed_private_key` must match `credential.gatewayEdPublicKey`. Both the
  32-byte Ed25519 seed emitted by Impila's `@noble/curves` keys and Go's
  64-byte expanded private key are accepted.
  `keys.x_private_key` is validated (32 bytes) and reserved for later phases.
* `routes[].listen` must be a loopback address. It is the internal HTTP
  listener served by the local route (the gateway does not bind it).
  `routes[].peers` is the ACL of peer node ids allowed to open streams; ids
  that are not in `peers[]` are harmless (they can never authenticate).
* `peers[]` entries are required to be valid (identity key, credential,
  `ws_url` path `/peer-data`); `peers[].node_id` cannot equal `node_id`.
* Missing `limits` or zero limit fields fall back to the defaults shown above;
  negative values are rejected.

Reverse proxy usage:

```json
{
  "handler": "reverse_proxy",
  "upstreams": [{ "dial": "impila/local:0" }],
  "transport": { "protocol": "impila_peer", "route": "<route uuid>" }
}
```

Dial tokens are `impila/local:<replica>` (shared HTTP transport to the
route's local listener, connections reused) and `impila/<peerNodeId>:<replica>`
(one data stream per request). The transport always reads the upstream from
`reverseproxy.GetDialInfo`, never from `req.URL.Host`; the Host header from
the original request is preserved. Streaming bodies, chunked encoding and
`101 Switching Protocols` upgrades are supported without whole-body buffering.

## Status endpoint

`GET http://localhost:2019/impila/status` (inside the container) returns
`503` with `{"error": "...", "ready": false}` until the app is started, then:

```json
{
  "schema_version": 1,
  "version": "0.1.0",
  "node_id": "<self node uuid>",
  "ready": true,
  "peers": [
    {
      "node_id": "<peer node uuid>",
      "mode": "quic",
      "state": "connected",
      "active_streams": 0,
      "last_error": null
    }
  ],
  "routes": [{ "id": "<route uuid>", "active_streams": 0 }],
  "active_streams": 0
}
```

`mode` is `"quic"`, `"ws"` or `null`; it is remembered after an idle close.
`state` is `idle`, `connecting`, `connected` or `error`.
`active_streams` counts both local and peer streams per peer/route; the
top-level value is the sum over peers. `routes` only lists local routes.

## Data plane

* **QUIC** (`data.udp_listen`): ALPN `impila-data/1`, TLS 1.3 mutual
  authentication with self-signed Ed25519 certificates (`CN = nodeId`). The
  full credential JSON is embedded in X.509 extension
  `1.3.6.1.4.1.57507.1.1`. `VerifyPeerCertificate` checks the signature with
  the configured peer identity key, that the certificate key equals
  `credential.gatewayEdPublicKey`, the node id and the time window (chain
  verification is replaced, so `InsecureSkipVerify` is set and
  `ClientAuth=RequireAnyClientCert`). QUIC keepalive is enabled.
* **WebSocket fallback** (`data.ws_listen`, path `/peer-data`): WebSocket
  binary messages carry a TLS 1.3 connection with the same certificates and
  verification, then an smux session (`smux.Client` for the dialer,
  `smux.Server` for the acceptor) with keepalive.
* **Streams**: each stream starts with
  `"IMPD" | version=1 | uint16 big-endian routeId length | routeId UTF-8`
  followed by raw HTTP/1.1 bytes. The acceptor reads the header (bounded to
  1024 bytes), checks the route exists and the peer is in `routes[].peers`,
  checks stream limits, dials the local loopback listener and pipes in both
  directions with 32 KiB buffers, half-close propagation, idle read/write
  deadlines and abort on error. Unknown routes/non-participants get an HTTP
  `404`/`403` response on the stream (or `503` when the peer limit is hit,
  `429` when the route limit is hit).
* **Connections**: both sides dial on demand. QUIC is tried first with a 2 s
  timeout, then WebSocket; the successful mode is remembered. While connected
  over WebSocket and idle, QUIC is retried every 60 s. Duplicate connections
  keep the one dialled by the lexicographically smaller node id (for two
  connections from the same dialer, QUIC wins over WebSocket). Idle connections
  close after `connection_idle_ms`; the next request reconnects. Reloads keep
  the manager as a process-wide singleton: routes/peers/limits are updated in
  place, listeners are rebound only when `data.udp_listen`/`data.ws_listen`
  changes, and `app.Stop` does not close the singleton. Changing
  `data.udp_listen` closes existing QUIC connections cleanly so peers reconnect
  on the new address.

## Security notes

* Peer authentication is credential-based, not CA-based; certificates are
  self-signed and chain verification is deliberately replaced. A peer can only
  connect if its credential is signed by the node identity key configured for
  that node id and is within the validity window.
* Private keys only exist in the gateway configuration (and the node identity
  key never leaves Impila). Do not log or expose the config; it is mounted
  read-only at `/etc/caddy/caddy.json`.
* Local route listeners must be loopback addresses; streams are only accepted
  from configured peers listed in the route ACL and respect per-peer and
  per-route concurrent stream limits.
* Header/route ids are bounded, dials use handshake timeouts, bodies are
  streamed with bounded buffers, and idle I/O is bounded by
  `connection_idle_ms`. Note that this same value is also the per-read/write
  idle timeout on streams, so long-idle upgraded (101) tunnels are closed after
  `connection_idle_ms` of inactivity (the default is 2 minutes; raise the limit
  if longer idle tunnels are needed).
* The container currently runs as root (like the upstream Caddy image) so the
  bind-mounted `/data` and `/config` directories work regardless of host
  ownership. Harden with a read-only root filesystem or a non-root user if your
  deployment owns those directories.

## Phase 2a scope

The `caddy.storage.impila_certstore` storage module is not part of this phase;
its future module id is reserved and the module layout keeps room for it.

Written by an AI agent on behalf of @kele23
