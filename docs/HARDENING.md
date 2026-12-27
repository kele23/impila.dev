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
- **Passkeys (WebAuthn)**: registration/removal require current password or a short-lived
  step-up token; recovery codes are one-time; first-passkey enrollment disables password
  login and bumps auth_version. Challenge flows are now bound to the session user.
- **Legacy TOTP**: `twofa_secret`/`twofa_status` columns predate this fork and TOTP is not
  implemented. A stale `twofa_status=1` no longer locks password login (the previous code
  returned `tokenRequired` with no handler); passkeys are the supported second factor.
- **JWTs**: HS256 with an explicit algorithm allow-list, `exp` from
  `IMPILA_SESSION_TTL_HOURS` (default 168 hours / 7 days), `av` bound to the user's
  auth_version, active-user check on verification. Tokens live in localStorage by default
  (the **remember** option uses sessionStorage when unchecked); a stolen browser token is
  valid until it expires or is revoked by a credential change/session reset.
- **Disable-auth mode**: `disableAuth` auto-logs every new browser session as the first
  user. It is dangerous on an exposed instance; use it only on a trusted local network and
  keep the admin account active. Enabling it from the API requires the current password
  when auth is enabled.

## Findings and changes

| Finding | Severity | Status |
|---|---|---|
| JWT had no expiry and `jwt.verify` had no algorithm allow-list | High | **Fixed**: `IMPILA_SESSION_TTL_HOURS`/`--sessionTtlHours` (1–8760, default 168), `expiresIn` on issue, `algorithms: ["HS256"]` on verify, expired tokens rejected. |
| No way to invalidate every session or rotate the signing secret without the password-reset script | High | **Fixed**: `pnpm reset-sessions` (`scripts/reset-sessions.ts`), `resetAllSessions` admin RPC (current-password check unless disable-auth) rotates the secret live, bumps every auth_version, disconnects other sockets and returns a fresh token to the caller. CLI changes take effect on restart. |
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
| Admin RPCs (settings, user/access/token management, peer pairing) do not all require step-up; passkey-only admins cannot satisfy the current-password check that is required for some settings | Medium | **Open / documented risk**: no settings/security UI is shipped in this rewrite; the admin RPCs are session-gated and several require the current password. Treat admin sessions as root and protect the browser; add universal step-up in a follow-up. |
| Stolen browser JWT stays valid until expiry or session reset; logout is client-side only | Medium | **Mitigated**: bounded lifetime + `resetAllSessions`/credential changes; there is no per-session server denylist. |
| Socket blast radius: container has the Docker socket and host filesystem access | Informational | **Deployment control**: use the rootless profile, keep `no-new-privileges`, keep the host console off, bind to loopback/Tailscale or a TLS reverse proxy, and optionally front Docker with a socket-proxy that only exposes the Compose endpoints impila needs. |
| Audit log can be disabled by an admin or edited in the data directory | Informational | **Documented limitation**: accountability layer only; protect the data directory and ship audit logs elsewhere if required. |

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
   password/passkey material and the JWT secret. Restrict permissions and back it up
   privately. Anyone with read access can impersonate users and peers.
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
revocation (`server/services/session-security.spec.ts`), console kill-switch input denial
(`server/ws/handlers/terminals-console.spec.ts`), password login rate limiting and MCP IP
resolution behavior, plus the existing auth/passkey/MCP suites. The built server was also
checked with `curl -I` for the new security headers.

Written by an AI agent on behalf of @kele23
