# PLAN.md — Dockge fork roadmap

Goal: make the UI feel modern and make the terminal genuinely usable, keeping
upstream's stack-folder model intact so stacks stay portable with vanilla Dockge.

Baseline analyzed: upstream `f809ae1` (2026-04-18). Upstream remote kept as
`upstream`; our work on branch `feat/terminal-modern-ui`.

## Phases

### P1 — Terminal foundation (Sprint 1)
Root causes fixed (see SPRINTS.md Sprint 1 for tasks):
1. Console swallowed keystrokes client-side (no Tab/readline) → raw pass-through.
2. node-pty `name` (TERM) was set to internal terminal ids → `xterm-256color`.
3. Image lacked `bash-completion` + rc wiring → install + system bashrc.
4. xterm.js underused (search, links, theme, fit-on-layout).
Exit criteria: Tab completes `docker com…` → `docker compose` in the web console;
history (↑↓/Ctrl-R), Ctrl-C, less/vim usable; links clickable; Ctrl+F finds text.

### P2 — Dockge-aware completion (Sprint 2)
Backend exposes stack/service/container names over the existing agent socket;
console offers a completion popup (Tab/ghost text) composed of shell completions
+ Dockge domain data (stack names, service names, compose subcommands).
Exit criteria: `dc up <Tab>` suggests the current stack's services.

### P3 — Compose editor assist (Sprint 3)
CodeMirror completion + inline diagnostics driven by the compose-spec JSON schema,
plus service-reference validation (`depends_on`, `networks`, named volumes) and
diff-before-deploy. `Ctrl+K` palette (jump to stack, actions) lands here.

### P4 — UI restyle (Sprints 4–5)
Migrate pages to Tailwind + DESIGN.md tokens progressively (Console → Stack list →
Compose editor → Settings); Pinia store to replace `$root` mixin state; split
Compose.vue; xterm/Bootstrap theming unified; responsive sidebar.

### P5 — Quality (continuous, starts Sprint 1)
Vitest units (stack config parsing, terminal naming, completion matching),
Playwright happy paths (login, stack create, console smoke). Zero tests upstream
is the top structural risk for a tool that writes your compose files.

## Non-goals
- No changes to the stack-on-disk format (portability with upstream preserved).
- No light theme until P4 is done.
- Backend stays Express+Socket.io (no framework swap).
