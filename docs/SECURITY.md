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

## Ops alert channel secrets

Ops alerts can be delivered through a webhook, Telegram and email/SMTP. Channel configuration is
admin-only and secrets (webhook signing secret, Telegram bot token, SMTP password) are
write-only in the API: clients only see `secretSet`/`botTokenSet`/`passwordSet`. Secrets are
encrypted at rest in SQLite (`ops_alert_channel`) with AES-256-GCM using a random 32-byte key
in `<dataDir>/ops-alert-channels.key` (mode 0600, shared key-file handling with the gateway
certificate store). The key file is never regenerated while encrypted rows exist: a missing key
fails closed and the key must be restored from backup together with the database. Losing both
requires clearing and re-entering channel secrets; corrupt ciphertext is treated as unset and
never logged. Legacy plaintext webhook secrets are encrypted and scrubbed from settings on
first read. Outbound delivery is admin-configured and bounded: the webhook refuses redirects
with a 10 s timeout; Telegram uses HTTPS to the Bot API only with bounded/split messages, a
10 s timeout, classified errors and token redaction; SMTP uses the configured host/port with
STARTTLS by default, certificate verification on unless the admin explicitly disables
`tlsVerify`, bounded recipients/body/timeout and encoded/validated headers to prevent
injection. The `none` SMTP security mode is plaintext and intended only for trusted local
relays. `setOpsConfig` and `testAlertChannel` remain step-up protected, and channel secrets are
redacted from alert history, test results, MCP responses/audit and logs. See
[HARDENING.md](./HARDENING.md#ops-alert-channel-secrets) for details.

## Do you accept other 3rd-party bug bounty platforms?

At this moment, I DO NOT accept other bug bounty platforms, because I am not familiar with these platforms and someone has tried to send a phishing link to me by doing this already. To minimize my own risk, please report through GitHub Advisories only. I will ignore all 3rd-party bug bounty platforms emails.
