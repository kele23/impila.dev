# SPRINTS.md

## Sprint 0 — Workspace & conventions  ✅
- [x] Fork working tree at `dockge-fork/` (branch `feat/terminal-modern-ui`, upstream remote).
- [x] Conventions captured in `../AGENTS.md` (pnpm, English, i18n-only strings, Tailwind v4 dark-first, TS strict/ESM).
- [x] DESIGN.md / PLAN.md / SPRINTS.md drafted.
- [x] `tsconfig` already strict+ESM and package.json already `"type": "module"` — no change needed.

## Sprint 1 — Terminal foundation (P1)
- [x] pnpm migration: drop `package-lock.json`, commit `pnpm-lock.yaml`.
- [x] Backend: spawn PTYs with `TERM=xterm-256color` instead of internal id.
- [x] Image: `bash-completion` package + system-wide bashrc (completion, PS1, `dc` alias).
- [x] Frontend: Console switches to raw key pass-through (delete client line-editing emulation).
- [x] Frontend: xterm theme from DESIGN tokens, scrollback 1000, ResizeObserver-driven fit.
- [x] Frontend: @xterm/addon-web-links (URLs in output) + @xterm/addon-search (Ctrl+F overlay, i18n).
- [x] Pin `@xterm/*` versions (were floating `beta` tags).
- [x] Checks: eslint 0 errors, `tsc --noEmit`, vite build.
- [x] Verify: pty probe asserts docker completion inside image (`extra/console-smoke.ts` → termOk/promptOk/completionOk all true on `dockge-fork:test`).
- [ ] Verify: manual console smoke by owner on the isolated instance at http://127.0.0.1:5051 (Tab, ↑↓, Ctrl-R, Ctrl+F).

## Sprint 2 — Dockge-aware completion (P2)
(next: break down after P1 review)
