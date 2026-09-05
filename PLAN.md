# PLAN.md — index

Durable scope lives here; working micro-plans live in untracked
`plans/<scope>-<topic>.md` — one file per unit of work, atomic `- [ ]`
steps with a status line when done, deleted once complete and summarized in
SPRINTS.md. No pushable remote is configured yet, so these files double as
the issue backlog; tracking moves to GitHub Issues once a fork remote exists.

| Scope | Working plan (untracked) | Status |
|---|---|---|
| P1 terminal | — (done → SPRINTS.md) | **done, in production** |
| Console permissions | — (done → SPRINTS.md) | **done, promoted** |
| P2 Dockge-aware completion | plans/p2-dockge-completion.md | not started |
| P3 compose editor assist | plans/p3-compose-editor.md | step 1 done: schema completion (pure module, vitest 11/11) |
| P4 UI restyle | plans/p4-ui-restyle.md | not started |
| P5 quality | plans/p5-quality.md | bootstrap done (vitest); coverage pending |
| Security hardening (pentest + 2FA review) | plans/security-hardening.md | backlog, owner-requested after feature work |

Hard invariants (from AGENTS.md): pnpm only; English everywhere except i18n;
user-facing strings via vue-i18n namespaced keys with `en` fallback; Tailwind
v4 tokens per DESIGN.md (no preflight during migration); TS strict/ESM.
Upstream compatibility: the stack-on-disk format must keep working with
vanilla Dockge.
