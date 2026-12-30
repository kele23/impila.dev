# Security Policy

## Reporting a Vulnerability

1. Please report security issues to https://github.com/kele23/impila.dev/security/advisories/new.
1. Please also create an empty security issue to alert the maintainer, as GitHub Advisories do not always send a notification: https://github.com/kele23/impila.dev/issues/new?template=security.md

Do not use the public issue tracker or discuss it in public as it will cause more damage.

For the threat model, hardening changes and the deployment checklist, see
[HARDENING.md](./HARDENING.md).

## Admin step-up re-authentication

High-risk admin and privileged browser RPCs (settings, session reset, user/access/token
management, peer pairing, gateway settings/routes, Ops actions, snapshot and destructive
stack operations) require a fresh re-authentication grant in addition to normal authorization.
Admins with passkeys confirm with a WebAuthn assertion, including accounts with password login
disabled; password-only admins use a current-password fallback until they enroll a passkey.
Grants are bound to the browser session, user and auth version, expire after 5 minutes, are
stored hashed, rate-limited and audited, and are reused across actions until expiry. Read-only
RPCs, peer-tunnel events, MCP scoped tokens and disable-auth mode are explicit exceptions.
Approving a write- or admin-scoped OAuth/MCP grant requires step-up as well. Browser JWTs now
carry a unique server-side session id: logout, per-session revocation (admin or self),
`resetAllSessions`, credential changes and user disable/credential resets invalidate them
immediately, including already-connected sockets. OAuth access/refresh tokens and pending
authorization codes are bound to the owner's auth_version and therefore cannot survive
`resetAllSessions` or credential changes; OAuth grants created before this change must be
re-authorized once. Personal access tokens (PATs) remain intentional standalone credentials
until expiry or explicit revocation. Tokens issued before the per-session change lack a session
id and are rejected so users sign in once after upgrading. See
[HARDENING.md](./HARDENING.md#admin-step-up-re-authentication) for the full RPC catalog,
limits and lifecycle, and
[HARDENING.md](./HARDENING.md#session-revocation-and-token-lifetimes) for session and token
revocation details.

## Do you accept other 3rd-party bug bounty platforms?

At this moment, I DO NOT accept other bug bounty platforms, because I am not familiar with these platforms and someone has tried to send a phishing link to me by doing this already. To minimize my own risk, please report through GitHub Advisories only. I will ignore all 3rd-party bug bounty platforms emails.
