# PLAN.md — index

Durable scope lives here; working micro-plans live in untracked
`../plans/<scope>-<topic>.md` — one file per unit of work, atomic `- [ ]`
steps with a status line when done, deleted once complete and summarized in
SPRINTS.md. No pushable remote is configured yet, so these files double as
the issue backlog; tracking moves to GitHub Issues once a fork remote exists.

| Scope | Working plan (untracked) | Status |
|---|---|---|
| P1 terminal | — (done → SPRINTS.md) | **done, in production** |
| Console permissions | — (done → SPRINTS.md) | **done, promoted** |
| P2 Dockge-aware completion | ../plans/p2-dockge-completion.md | not started |
| P3 compose editor assist | ../plans/p3-compose-editor.md | step 1 done: schema completion (pure module, vitest 11/11) |
| P4 UI restyle | ../plans/p4-ui-restyle.md | superseded by the frontend rewrite (core screens replaced in Direction A) |
| Frontend rewrite — core screens | ../plans/frontend-rewrite.md | **core done (2026-12-26)**: new Vue app (Direction A, dark+light), dashboard, stacks workspace/detail, compose editor, terminal/logs; remaining screens are follow-up |
| Backend on Nitro v3 + folder restructure | ../plans/backend-nitro-restructure.md | **done (2026-12-26)**: Nitro v3 (Vite plugin, single entry, `.output`), native WebSocket RPC replacing Socket.IO, node:sqlite greenfield DB, root layout, legacy removed; see docs/SPRINTS.md |
| MCP backend + client auth | ../plans/mcp-server.md | backlog; after Nitro migration (PAT first, then OAuth 2.1; read/write/admin scopes) |
| Rebranding (name + logo + rename) | ../plans/rebranding.md | **implemented (2026-12-26)** on feat/rebranding-impila: name `impila`, domain `impila.dev`, mark Offset Panes; assets/UI/i18n/backend strings/docs done; Docker registry rename + outlined wordmark open |
| P5 quality | ../plans/p5-quality.md | bootstrap done (vitest); coverage pending |
| Security hardening (pentest + 2FA review) | ../plans/security-hardening.md | backlog, owner-requested after feature work |

Hard invariants (from AGENTS.md): pnpm only; English everywhere except i18n;
user-facing strings via vue-i18n namespaced keys with `en` fallback; Tailwind
v4 tokens per DESIGN.md (preflight active in the new app); TS strict/ESM.
Upstream compatibility: the stack-on-disk format must keep working with
vanilla Dockge.
