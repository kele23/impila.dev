# plans/console-permissions.md — privileged terminal governance

Goal: the host console (a de-facto root shell when docker.sock is mounted)
becomes governance-aware: runtime kill-switch independent of the env var,
audit trail of console/exec openings and typed commands, and a settings UI
to see and control it. Single-user reality respected: no speculative
per-user matrix until a user-management UI exists upstream-side.

- [x] Backend: runtime gate `consoleAllow` (env stays master switch) — effective state surfaced to the client via `checkMainTerminal` `reason`.
- [x] Backend: `console_audit` table + `ConsoleAudit` writer/reader; audit writes never break the console (log-only on failure).
- [x] Backend: best-effort command reconstruction in `MainTerminal` (documented limits: no mid-line edit fidelity).
- [x] Backend: `getConsoleAuditLog` socket event (login-gated, paged, capped 200).
- [x] Frontend: Settings → Console panel (toggles + audit table + pagination + env hint) with nested i18n `consoleSettings.*`; Console page explains settings-off state.
- [x] Checks: eslint 0 errors, tsc, vite build.
- [x] E2E on fresh instance: setup → open console → run command → rows appear → toggle off → console refused.
  (`extra/e2e-console-permissions.ts`, 11/11 PASS inside `dockge-fork:test`; scratch container kept on :5052 for owner visual review.)
- [ ] Owner review of the Settings → Console panel, then promote image (`docker tag dockge-fork:test dockge-fork:1` + compose up -d) and retire :5052.

Known limitation (tracked for plans/quality.md): with remote Dockge agents, audit
rows land in the agent-local database, not the hub.
