# plans/security-hardening.md — pentest + login/MFA hardening

Owner-requested 2026-09-05, scheduled AFTER P3–P5 ("dopo le altre modifiche").

## Threat model (agreed in chat)
Logging into Dockge is equivalent to root on the host: the container mounts
/var/run/docker.sock and the web console is a root shell inside it. From
there: full host filesystem, every container's data (exec/volume access),
LAN pivoting, agent tokens, JWT secret and TOTP secrets from the DB. Audit +
runtime kill-switch (done) are accountability layers, NOT a defense. The real
defense is that the UI must never be reachable by untrusted parties.

## Scope
### MFA / auth (verify before building)
- [ ] Inventory existing 2FA (upstream already ships TOTP setup in Settings → Security): flow review, login-time enforcement, recovery codes, per-user state, QR behind reverse proxy/TLS
- [ ] Gap list first, then minimal changes (e.g. "require 2FA for accounts without it" option, session TTL/JWT rotation after password change)
- [ ] Token invalidation on DB theft: JWT secret re-generation + forced re-login tooling

### Authorized penetration test (this box only, owner-approved)
- [ ] Scope doc: :5001, LAN-side ports from docker ps, no external targets
- [ ] Recon: exposed surfaces, versions, rate-limiter effectiveness
- [ ] Auth: brute force, token reuse after password change, disableAuth path
- [ ] Console containment: kill-switch race (already opened session), audit tampering (documented), settings save without 2FA re-check
- [ ] Socket blast-radius test + evaluate docker-socket-proxy (tecnativa) with Dockge compose ops whitelist as optional deployment profile
- [ ] Network: bind :5001 to 127.0.0.1 + Tailscale/reverse-proxy recipe for the owner
- [ ] Report with findings → fixes become normal plan-*.md work

## Explicit non-goals
- No "secure console inside a root-with-sock container" theater; hardening = reduce reachability + detection.
