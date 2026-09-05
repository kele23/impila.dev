# PLAN.md — index

Micro-plans live one file per topic: `plan-<topic>.md`. Each step is atomic,
verifiable and leaves the tree working; done steps get a status line. A plan
file is deleted once fully complete and summarized in SPRINTS.md.

| Plan | Scope | Status |
|---|---|---|
| [plan-terminal.md](plan-terminal.md) | P1: usable raw-PTY console (TERM, pass-through, bash-completion, xterm addons/theme) | implementation done, image-verified; owner browser smoke pending |
| [plan-dockge-completion.md](plan-dockge-completion.md) | P2: Dockge-aware completion (stacks/services/subcommands over agent socket) | not started |
| [plan-compose-editor.md](plan-compose-editor.md) | P3: compose-spec completions, inline diagnostics, diff-before-deploy | not started |
| [plan-ui-restyle.md](plan-ui-restyle.md) | P4: Tailwind migration of pages (Console first), Pinia, split Compose.vue, Ctrl+K palette | not started |
| [plan-quality.md](plan-quality.md) | P5: Vitest + Playwright baseline (upstream ships zero tests) | not started |

Hard invariants (from AGENTS.md): pnpm only; English everywhere except i18n;
user-facing strings via vue-i18n namespaced keys with `en` fallback; Tailwind
v4 tokens per DESIGN.md (no preflight during migration); TS strict/ESM.
Upstream compatibility: the stack-on-disk format must keep working with
vanilla Dockge.
