# Security hardening and deployment guide

This document records the auth/2FA/console review and the hardening changes shipped after the
initial feature work. Read it together with [SECURITY.md](./SECURITY.md) (vulnerability
reporting) and [README.md](../README.md) (deployment and HTTPS).

## Threat model

Logging into impila is effectively control of the host: the container mounts the Docker socket
and can expose a host console, so the UI is equivalent to root on the machine. The real
defense is keeping the UI unreachable by untrusted parties (bind to loopback/Tailscale, or put
it behind a TLS reverse proxy) and keeping the data directory private. Audit logs and the
console kill-switch improve accountability and containment; they are not a trust boundary
inside a root-with-socket container.

## Authentication inventory (as reviewed)

- **Passwords**: bcrypt (cost 10), password strength check on setup/change/reset, password
  login can be disabled per user when a passkey is enrolled. Failed password logins are now
  limited per IP+username (10 failures / 5 minutes) and per IP (50 / 5 minutes); successful
  logins do not consume the budget. Public passkey/recovery/invite attempts use a separate
  per-IP bucket (20/minute).
- **Passkeys (WebAuthn)**: registration/removal require current password or a session-bound
  step-up grant; recovery codes are one-time; first-passkey enrollment disables password
  login and bumps auth_version. Challenge flows are now bound to the session user.
- **Admin step-up**: high-risk browser RPCs require a fresh re-authentication grant. Admins
  with passkeys (including passkey-only accounts) confirm with a WebAuthn assertion; accounts
  with no passkeys fall back to the current password. Grants are session/user/auth_version
  bound, expire after 5 minutes and are reusable across actions in that window. See
  [Admin step-up re-authentication](#admin-step-up-re-authentication).
- **Legacy TOTP**: `twofa_secret`/`twofa_status` columns predate impila and TOTP is not
  implemented. A stale `twofa_status=1` no longer locks password login (the previous code
  returned `tokenRequired` with no handler); passkeys are the supported second factor.
- **JWTs**: HS256 with an explicit algorithm allow-list, `exp` from
  `IMPILA_SESSION_TTL_HOURS` (default 168 hours / 7 days), `av` bound to the user's
  auth_version, active-user check on verification, and a unique `sid` checked against the
  server-side `auth_session` table. Tokens live in localStorage by default (the **remember**
  option uses sessionStorage when unchecked). Each login creates a persistent SQLite session
  row (user, auth_version, created/last-seen/expiry, revocation) so a stolen browser token can
  be revoked immediately by logout, per-session admin/user revocation, `resetAllSessions`,
  credential changes, password changes, or disabling a user. Role changes do not revoke
  sessions: authorization reads the role live from the database. Tokens signed before this
  change have no `sid` and are rejected, so users sign in once after upgrading. Session rows
  are pruned on write/startup (expired rows are deleted immediately; revoked rows are kept for
  up to 7 days unless dropped earlier by the per-user cap below), so revocations survive
  restarts without unbounded growth. Each user is capped at 200 sessions: on the 201st login
  the oldest rows are deleted, including active ones, silently signing that oldest device out
  (the next request from it is rejected and the client falls back to login).
- **Disable-auth mode**: `disableAuth` auto-logs every new browser session as the first
  user. It is dangerous on an exposed instance; use it only on a trusted local network and
  keep the admin account active. Enabling it from the API requires admin step-up when auth
  is enabled; while disable-auth is active there is no login boundary, so step-up is skipped
  (documented exception).

## Findings and changes

| Finding | Severity | Status |
|---|---|---|
| JWT had no expiry and `jwt.verify` had no algorithm allow-list | High | **Fixed**: `IMPILA_SESSION_TTL_HOURS`/`--sessionTtlHours` (1–8760, default 168), `expiresIn` on issue, `algorithms: ["HS256"]` on verify, expired tokens rejected. |
| No way to invalidate every session or rotate the signing secret without the password-reset script | High | **Fixed**: `pnpm reset-sessions` (`scripts/reset-sessions.ts`), `resetAllSessions` admin RPC (admin step-up grant, except disable-auth) rotates the secret live, bumps every auth_version, clears step-up grants, disconnects other sockets and returns a fresh token to the caller. CLI changes take effect on restart. |
| Password change left the current session with an already-invalidated token | Medium | **Fixed**: `changePassword` returns a fresh JWT and user; other sockets are disconnected. |
| Console kill-switch was enforced only when opening the console; an already-open console kept accepting input | High | **Fixed**: `terminalInput` re-checks `consoleAllow` for the main console and refuses input when disabled; toggling `consoleAllow=false` kills the open console PTY. Container `exec` remains governed by stack Manage authorization plus the env master switch. |
| Console audit log handler relied only on login (defense in depth) | Medium | **Fixed**: handler now calls `requireAdmin`; the RPC was already admin-gated by dispatch. Audit attribution on the shared console is best-effort and remains a documented limitation. |
| Legacy TOTP flag could lock users out of password login | Medium | **Fixed**: the stale flag is ignored with a warning; TOTP is documented as unsupported. |
| Redeeming an invite did not drop existing sockets of that user | Low | **Fixed**: sockets are disconnected after redemption. |
| MCP rate-limit IP trusted `X-Forwarded-For` even without `trustProxy` | Medium | **Fixed**: the MCP handler uses the direct request IP unless the `trustProxy` setting is enabled. |
| Passkey finish calls did not verify that the challenge belonged to the session user | Medium | **Fixed**: finish handlers pass the session user id and the challenge must match. |
| No browser security headers | Medium | **Fixed**: Nitro middleware sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, `Cross-Origin-Opener-Policy: same-origin` and `CSP frame-ancestors 'none'`. |
| `reset-password` did not enforce password strength and still said Dockge | Low | **Fixed**: strong-password check applied, title updated; it continues to rotate the JWT secret, clear passkeys/recovery codes and bump auth_version (restart the server afterwards). |
| `global.env` could be deleted by a settings save that omitted the field | Low | **Fixed**: the file is only touched when the request actually includes `globalENV`. |
| Admin RPCs (settings, user/access/token management, peer pairing) did not all require step-up; passkey-only admins could not satisfy the current-password check required for some settings | Medium | **Fixed**: universal admin step-up enforced by the WS dispatcher for a catalog of mutating/high-risk RPCs (settings, session reset, user/access/token management, peer pairing, gateway settings/routes, Ops config/policies/self-update/placement, snapshot and destructive stack operations). Admins with passkeys confirm with a WebAuthn assertion, including passkey-only admins; password-only admins keep a current-password fallback so the sole admin cannot be locked out. Grants are short-lived (5 min), session/user/auth_version bound, hashed at rest, bounded, rate-limited and audited; `setSettings`/`resetAllSessions` no longer use the old current-password argument. Details and exceptions below. |
| Stolen browser JWT stays valid until expiry or session reset; logout is client-side only | Medium | **Fixed**: browser JWTs carry a unique `sid` persisted in the `auth_session` table (SQLite, restart-safe). Server `logout` revokes the current session, disconnects its socket(s) and clears their step-up grants; `listSessions` / `revokeSession` let users revoke their own sessions and admins revoke any user's sessions (cross-user requires admin step-up). Token verification and every WS frame reject revoked/expired sessions immediately and affected sockets are closed. Legacy `sid`-less tokens are rejected so users re-login once on upgrade. See [Session revocation and token lifetimes](#session-revocation-and-token-lifetimes). |
| Admin/write-scoped OAuth/MCP access or refresh tokens survived `resetAllSessions` and credential changes | Medium | **Fixed**: OAuth authorization codes, access tokens and refresh tokens are bound to the owner's `auth_version` (new columns). `resetAllSessions`, password/credential changes and user disable invalidate them immediately; refresh attempts reject and revoke the whole token family. OAuth grants created before this change lack the binding and are rejected once (re-authorize). PATs intentionally remain standalone credentials until expiry/revocation; see [Session revocation and token lifetimes](#session-revocation-and-token-lifetimes). |
| Socket blast radius: container has the Docker socket and host filesystem access | Informational | **Deployment control**: use the rootless profile, keep `no-new-privileges`, keep the host console off, bind to loopback/Tailscale or a TLS reverse proxy, and optionally front Docker with a socket-proxy that only exposes the Compose endpoints impila needs. |
| Audit log can be disabled by an admin or edited in the data directory | Informational | **Documented limitation**: accountability layer only; protect the data directory and ship audit logs elsewhere if required. |

## Admin step-up re-authentication

High-risk browser RPCs require a fresh re-authentication step ("step-up") in addition to the
normal admin or per-stack authorization. Authorization still runs first, so a valid step-up
grant never elevates a non-admin account or grants access to a stack it cannot already use.

### How admins re-authenticate

- **Passkey accounts (including passkey-only admins)**: the browser obtains a WebAuthn
  assertion with `startPasskeyStepUp` / `finishPasskeyStepUp` and receives a grant bound to
  the current browser socket. Any account with at least one registered passkey must confirm
  with a passkey; the password login flag does not matter, so accounts with password login
  disabled can satisfy step-up.
- **Password-only accounts (no passkey)**: `completePasswordStepUp` verifies the current
  password and issues the same kind of grant. This avoids locking out the only admin on an
  instance that has not enrolled a passkey yet. Once a passkey is enrolled the account
  switches to passkey step-up.
- **No usable factor**: if an account has neither a passkey nor password login enabled,
  step-up cannot be completed; the error lists an empty method set and the admin should enroll
  a passkey or reset credentials.

### Grant properties and lifecycle

- 256-bit random base64url tokens stored only as SHA-256 digests; logs never contain the
  token, password or passkey assertion.
- Bound to the issuing socket session id, user id and the user's current `auth_version`, so a
  grant cannot be reused from another tab/socket or another user, and password/credential
  changes or session resets invalidate it immediately.
- TTL is 5 minutes. A grant is reusable for multiple protected RPCs inside the window, so
  nested or repeated admin actions do not prompt each time; expired grants are rejected and
  cleared.
- Storage is bounded (5000 entries) with expired entries pruned on issue/verify; grants are
  revoked when the socket closes, when `resetAllSessions` runs, or when a user is reset.
- One-time passkey-management tokens keep their old single-use semantics and are consumed
  after one registration/removal operation.
- Revocation: grants are revoked when a user's role changes (including promotion to admin),
  active state changes, credentials reset, password changes, or an invite is redeemed.
- Rate limits: 30 step-up RPC attempts per IP per minute; failed password step-up is limited
  to 10 attempts per account+IP per 5 minutes. Passkey challenges remain one-time (5 minute
  TTL) and bound to the user; the WebAuthn assertion is verified against the registered
  credential.
- Audit: issuance, successful use (event, user, method) and failures are logged under the
  `stepup` module with IP/username where relevant, without secrets.

### Structured error and client flow

A protected RPC without a valid grant returns:

```json
{
  "ok": false,
  "code": "STEP_UP_REQUIRED",
  "stepUpRequired": true,
  "stepUpMethods": ["passkey"],
  "msg": "stepUp.required",
  "msgi18n": true
}
```

Browser calls may carry an optional top-level frame field `stepUpGrant: "<token>"` (additive;
existing positional arguments are unchanged). The client ack layer intercepts
`stepUpRequired`, opens the step-up modal (passkey button or password prompt matching
`stepUpMethods`), caches the grant until shortly before expiry, retries the original call once
and reuses the cache for later actions. A server-rejected cached grant is invalidated and
prompted once more; cancel/failure returns a localized error without retrying. Client request
timeouts pause while the step-up modal is open and give the retried call a fresh budget, so a
slow passkey/password confirmation does not surface a premature timeout. Browser callers that
do not use the interceptor still receive the structured error.

### RPCs that require step-up

Enforced centrally in `server/ws/dispatch.ts` for both top-level and agent-scoped browser
RPCs using the catalog in `server/ws/step-up.ts`:

- Settings and session security: `setSettings`, `resetAllSessions` (the old current-password
  arguments are no longer needed; legacy callers receive `STEP_UP_REQUIRED`).
- Users and access: `createUser`, `setUserRole`, `setUserActive`, `resetUserCredentials`,
  `createTag`, `deleteTag`, `setStackTags`, `setUserAccess`.
- API tokens: `createApiToken`, `revokeApiToken`.
- Sessions: `revokeSession` is self-service for the caller's own sessions; revoking another
  user's session additionally requires admin authorization and a fresh step-up grant in the
  handler (the same frame `stepUpGrant`). It is not in the static catalog because self-revoke
  must stay available without re-authentication. `logout` and the read-only `listSessions`
  need no step-up.
- Peer pairing: `createPeerInvite`, `consumePeerInvite`, `updatePeer`, `revokePeer`,
  `updateLocalNode`.
- Gateway: `saveGatewayRoute`, `deleteGatewayRoute`, `gatewayMoveRoute`,
  `saveGatewayEndpointRoute`, `deleteGatewayEndpointRoute`, `saveGatewaySettings`.
- Ops: `setOpsConfig`, `testAlertChannel`, `runOpsTask`, `runSelfUpdate`,
  `executeGatewayPlacement`.
- Stack releases and writes: `deployStack`, `saveStack`, `updateStack`, `deleteStack`,
  `downStack`, `moveStack`, `drainNode`, plus stack file mutations `writeStackFile`,
  `createStackFile`, `renameStackFile`, `deleteStackFile`. Admins bypass per-stack ACLs,
  so step-up is what stops a stolen admin session from deploying or editing arbitrary stacks.
- Interactive sessions: opening the host console (`mainTerminal`) and new container shells
  (`interactiveTerminal`) require step-up. Established terminal streams (`terminalInput`,
  `terminalResize`, `terminalJoin`, `leaveCombinedTerminal`) remain session/ACL-gated
  because per-keystroke re-authentication is not practical; they are authorized by the
  registered terminal/stack context, and the main console keeps its kill-switch and audit log.
- Snapshots: `createStackSnapshot`, `restoreStackSnapshot`, `deleteStackSnapshot`,
  `setSnapshotSchedule`, `deleteSnapshotSchedule`.
- OAuth consent for **write- or admin-scoped** grants: `decideOAuthConsent` with
  `approve: true` and a `write` or `admin` scope requires step-up in the handler (using the
  same frame `stepUpGrant`), so a stolen admin session cannot register an OAuth client and
  mint a write/admin-scoped MCP token that executes step-up-protected tools without
  re-authentication. Read-only consent and denial remain session-gated.

### Ops alert channel secrets

Telegram and email/SMTP channel configuration lives in the SQLite `ops_alert_channel` table
(migration v16). All alert-channel secrets (webhook signing secret, Telegram bot token, SMTP
password) are encrypted at rest with AES-256-GCM under a random 32-byte key stored in
`<dataDir>/ops-alert-channels.key` (mode 0600, created atomically; the key-file helper is shared
with the gateway certificate store). A missing key file while encrypted rows exist fails closed
and is never regenerated; corrupt ciphertext is treated as an unset secret after a warning and
its contents are never logged. Legacy plaintext webhook secrets are migrated from the `ops`
setting into the encrypted table on first config read and scrubbed from the setting row. Back
up the database and key file together; rotation requires clearing all channel secrets, stopping
Impila, removing the key file, restarting and re-entering the secrets. Secrets are never returned
by config get/set (only `secretSet`/`botTokenSet`/`passwordSet`), alert event deliveries/errors,
test-channel results, MCP responses/audit (audit details pass through redaction) or logs.
Outbound delivery is limited and defensive: Telegram uses the Bot API over HTTPS with a 10 s
timeout, bounded/split plain-text messages, classified 401/403/429-retry-after errors and bot
token redaction; the built-in SMTP client defaults to STARTTLS with certificate verification
(`tlsVerify: false` is an explicit documented opt-out), supports implicit TLS and an explicit
plaintext mode intended only for trusted local relays, enforces timeout/recipient/body limits
and validates/encodes addresses, subject and body to prevent header/SMTP injection. Admin
step-up continues to cover `setOpsConfig` and `testAlertChannel` (which now accepts an optional
channel selector and returns per-channel results).

### Read-only and explicitly exempt RPCs

Read-only admin RPCs remain session-gated without step-up: settings/audit reads, user and
access lists, `listApiTokens`, `listSessions`, peer/node lists and `pingPeer`, gateway and ops status/overview/
inventory/port reads, snapshot lists/schedules/status targets, and previews
(`previewGatewayPlacement`, `previewMoveStackPorts`). Self-service RPCs keep their own
checks: login/passkey/recovery flows, invite redemption, `changePassword`, passkey
registration/removal, read-only OAuth consent/denial, `getCurrentUser`/`getMyAccess`,
non-destructive stack lifecycle operations (`startStack`, `stopStack`, `restartStack`,
`startService`/`stopService`/`restartService`, `stopStackOperation`), `logout`, revoking
the caller's own session, stack/file reads, and terminal input/join/resize on streams opened
after step-up.

Documented exceptions:

- **Peer-tunnel events** are authenticated by the paired-peer tunnel rather than a browser
  session and are not dispatched through the browser step-up path. `server/peer/manager.ts`
  serves both peer-only handlers (`gatewayCertStore*`, `gatewayCertLock`, `snapshotStore*`,
  `stackData*`, `stackImport*`, `migrationRestore`, `gatewayAnnounceRoutes`, node
  inventory/ports) and relayed agent handlers (`stackHandlers` such as `deleteStack`,
  `snapshotHandlers`, `gatewayHandlers`, `fileHandlers`, `terminalHandlers`,
  `nodeOpsHandlers`) directly to a `PeerSession` without step-up. Browser-origin calls are
  enforced at the originating node before forwarding (including `deployStack`, `saveStack`,
  `updateStack`, snapshot ops, gateway and Ops events), so the target node trusts the paired
  peer's admin scope; directly compromising or pairing a peer remains outside browser step-up.
  Peer capabilities/scopes still constrain these events.
- **MCP scoped tokens** authenticate with API token scopes and do not use browser sessions;
  they are governed by the MCP token/scope checks and audit trail, not admin step-up.
- **Disable-auth mode** has no login boundary to re-authenticate against; step-up is skipped
  while `disableAuth` is active (enabling it from an authenticated mode still requires
  step-up). This mode remains documented as dangerous on exposed instances.
- **Password step-up is not available once a passkey is enrolled**, and sensitive passkey
  management also rejects the current password once the account has a passkey. That is
  intentional so a compromised password cannot satisfy step-up or enroll/remove passkeys for a
  passkey-protected admin; recovery codes and existing passkey assertions remain the recovery
  paths, so the sole admin is not locked out.
- **Established terminal streams** are not re-authenticated after opening (see the interactive
  sessions note above); treat an open console/terminal as root-equivalent for the lifetime of
  the stream.

Remaining limits: a stolen personal access token (PAT) is still a standalone credential that
survives password changes and `resetAllSessions` until its own expiry/revocation; this is
intentional for unattended automation, so revoke unused PATs from **API tokens** (or reset the
owner's credentials and issue new ones). Established terminal streams remain root-equivalent
for their lifetime as noted above. Disable-auth auto-login sockets have no `auth_session`
row and therefore stay authenticated until they disconnect even if `disableAuth` is turned
off later (pre-existing behavior; disabling auth has no login boundary to re-check). Ping
frames bypass the per-frame session check (they only return a pong and cannot invoke RPCs).

## Session revocation and token lifetimes

Browser authentication is now two-part: the signed JWT carries a unique random `sid`, and the
server keeps the corresponding row in `auth_session` (user, auth_version, created/last-seen/expiry
timestamps and revocation metadata). The JWT signature, expiry, active-user check and
`auth_version` binding still apply, and the session row must exist, belong to that user, match
the current `auth_version` and be unrevoked/unexpired. Tokens signed before this change have no
`sid` and are therefore rejected rather than treated as an indefinite bypass; upgrading signs
every browser session out once.

- **Logout**: the client calls the session-authenticated `logout` RPC best-effort before dropping
  local state. The server revokes the current session, replies, closes every socket using that
  session and clears their step-up grants. Logout needs no step-up because it only removes access.
- **Per-session list/revoke**: `listSessions` returns safe metadata only (session id, user,
  created/last-seen/expiry, revocation, current-device flag; no tokens or hashes). Users can list
  and revoke their own sessions; admins can pass `all` or another `userId` and must satisfy admin
  step-up to revoke another user's session. Revoking closes all affected sockets and invalidates
  their step-up grants immediately; WS frame dispatch also re-checks the session on every RPC.
- **Credential and admin actions**: `changePassword`, passkey enrollment/removal, recovery-code
  login, invite redemption, credential resets, disabling a user and `resetAllSessions` revoke the
  affected `auth_session` rows. `resetAllSessions` also rotates the JWT secret and bumps every
  `auth_version`, keeps the caller signed in with a fresh session token, and disconnects every
  other socket.
- **OAuth/MCP tokens**: OAuth authorization codes, access tokens and refresh tokens record the
  owner's `auth_version` at consent/issue time. A password/credential change,
  `resetAllSessions`, or any other `auth_version` bump makes existing OAuth access tokens
  unusable and makes refresh attempts fail after revoking the whole token family. Codes issued
  before the bump cannot be exchanged. OAuth grants created before this hardening release have no
  binding and are rejected, so the user re-authorizes the MCP client once.
- **PATs**: personal access tokens are intentionally standalone (their `auth_version` stays
  unset): they survive password changes and `resetAllSessions` until their own expiry or explicit
  revocation. This preserves existing automation semantics; revoke them from **API tokens** if a
  token may have leaked, and prefer short expiries for admin/write-scoped PATs.
- **Bounded cleanup**: session creation/revocation prunes expired rows immediately and keeps
  revoked rows for at most 7 days. Each user is capped at 200 sessions: on the 201st login the
  oldest rows are deleted, including active ones, silently signing that oldest device out
  (its next token/frame check fails and returns it to the login screen). Revoked rows may
  therefore be dropped earlier than 7 days when a user exceeds the cap. The store is SQLite,
  so sessions and revocations survive server restarts; `pnpm reset-sessions` and
  `pnpm reset-password` also mark stored sessions revoked (reset-password marks the reset
  user's sessions).
- **Port inventory last-known cache**: the `port_inventory_cache` table (migration 17) stores
  only sanitized host-port/ingress inventory (stack/service names, bindings, hostnames and
  host-path-redacted warnings) with a capture timestamp, never secrets or filesystem paths.
  It is bounded to 1000 bindings, 1000 ingress entries and 200 warnings per node, 2 MiB
  serialized per node, 256 nodes and a 7-day TTL. It is served only to admin read-only
  Ops/MCP listings for offline/unreachable peers marked `stale`, and never used to
  authorize port/ingress conflicts; the data directory still reveals host ports and
  hostnames, so protect it as above.

## Hardened deployment checklist

1. **Do not expose the raw port publicly.** Bind only to loopback or a private network, for
   example in compose:

   ```yaml
   ports:
     - "127.0.0.1:5001:5001"
   ```

   Reach it through Tailscale, WireGuard or a TLS reverse proxy that forwards WebSocket
   upgrades (`/ws`, `/ws/peer`) and preserves the `Origin`/`Host` pair. Set
   `IMPILA_WEBAUTHN_ORIGINS`/`IMPILA_WEBAUTHN_RP_ID` when using passkeys behind a proxy, and
   `IMPILA_PUBLIC_URL` when using MCP OAuth.
2. **Use the rootless profile** (`compose.rootless.yaml`) and keep
   `security_opt: ["no-new-privileges:true"]`. The host console (`IMPILA_ENABLE_CONSOLE`)
   is off by default; leave it off unless you accept a root shell through the web UI.
3. **Protect the data directory**: it contains the SQLite database, the node identity keys,
   password/passkey material, the JWT secret, the gateway certificate-store key
   (`gateway-certstore.key`) and the alert-channel key (`ops-alert-channels.key`). Restrict
   permissions and back it up privately, keeping the encrypted-secret key files with the
   database so encrypted rows remain recoverable. Anyone with read access can impersonate
   users and peers.
4. **Set a sensible session lifetime** with `IMPILA_SESSION_TTL_HOURS` (for example 24–168
   hours). Enroll a passkey and keep recovery codes offline. After losing a device or
   suspecting a leak, run `pnpm reset-sessions` (then restart) or call the
   `resetAllSessions` admin RPC; change the password/reset credentials for affected users.
5. **Optional Docker socket proxy**: if you want to reduce the blast radius of a compromised
   impila container, put a filtering proxy (for example tecnativa/docker-socket-proxy) in
   front of the socket with only the endpoints needed for Compose stack operations
   (containers, images, networks, volumes, exec) and point impila at the proxy socket. This
   is not enabled by default because the web console/exec and stack file mounts still need
   broad access.
6. **Keep HTTPS** for any traffic that leaves loopback; MCP tokens, JWTs and passkey
   ceremonies must not cross untrusted networks in clear text.

## Verification

Security-focused tests cover JWT expiry/algorithm handling, secret rotation and auth-version
revocation (`server/services/session-security.spec.ts`), per-session JWT issuance, sid-less
token rejection, revocation/list authorization, step-up invalidation, pruning/restart persistence
and the reset/password-change flows
(`server/services/auth-sessions.spec.ts`, `server/ws/handlers/sessions.spec.ts`,
`server/ws/handlers/auth-settings.spec.ts`), revoked
sockets being rejected per frame (`server/ws/session-denylist.spec.ts`), OAuth
auth_version binding on resets (`server/services/oauth.spec.ts`), console kill-switch input denial
(`server/ws/handlers/terminals-console.spec.ts`), password login rate limiting and MCP IP
resolution behavior, plus the existing auth/passkey/MCP suites. Admin step-up is covered by
`server/services/step-up.spec.ts` (grant lifecycle/binding/expiry/replay/limits/audit),
`server/ws/handlers/step-up.spec.ts` (password and passkey RPCs, rate limits),
`server/ws/step-up-enforcement.spec.ts` (catalog enforcement across top-level and agent
paths, read-only RPCs, non-admin refusal), `server/ws/handlers/oauth.spec.ts` (write/admin
consent step-up), `server/services/users.spec.ts` (grant revocation on role/active/credential
changes), `server/services/passkeys.spec.ts` (passkey-only sensitive authorization) and
client tests (`src/app/lib/sessions.spec.ts`, `src/app/lib/step-up.spec.ts`, `src/app/lib/socket.spec.ts`,
`src/app/lib/step-up-timeout.spec.ts`, `src/app/lib/editor-api.spec.ts`,
`src/app/lib/oauth.spec.ts` for timeouts that pause during step-up). The built server was
also checked with `curl -I` for the new security headers.
