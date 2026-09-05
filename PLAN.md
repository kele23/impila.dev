# PLAN.md — index

Micro-plans live one file per topic: `plan-<topic>.md`. Each step is atomic,
verifiable and leaves the tree working; done steps get a status line. A plan
file is deleted once fully complete and summarized in SPRINTS.md.

| Plan | Scope | Status |
|---|---|---|
| ~~P1 terminal~~ | P1: usable raw-PTY console | **done** — see SPRINTS.md Sprint 1; plan file deleted per policy |
| [plans/dockge-completion.md](plans/dockge-completion.md) | P2: Dockge-aware completion (stacks/services/subcommands over agent socket) | not started |
| [plans/console-permissions.md](plans/console-permissions.md) | Cross-cutting: console runtime kill-switch + audit trail + settings UI | implementation done, E2E pending |
| [plans/compose-editor.md](plans/compose-editor.md) | P3: compose-spec completions, inline diagnostics, diff-before-deploy | not started |
| [plans/ui-restyle.md](plans/ui-restyle.md) | P4: Tailwind migration of pages (Console first), Pinia, split Compose.vue, Ctrl+K palette | not started |
| [plans/quality.md](plans/quality.md) | P5: Vitest + Playwright baseline (upstream ships zero tests) | not started |
| [plans/security-hardening.md](plans/security-hardening.md) | Owner-requested: authorized pentest + 2FA/MFA hardening after the feature work | backlog (scheduled after P3–P5) |

Hard invariants (from AGENTS.md): pnpm only; English everywhere except i18n;
user-facing strings via vue-i18n namespaced keys with `en` fallback; Tailwind
v4 tokens per DESIGN.md (no preflight during migration); TS strict/ESM.
Upstream compatibility: the stack-on-disk format must keep working with
vanilla Dockge.
