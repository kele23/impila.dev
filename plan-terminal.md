# plan-terminal.md — P1 usable console

Goal: the web console behaves like a real terminal: Tab completion, history,
clean redraw, search, links.

- [x] `fix(backend): give spawned PTYs a valid TERM instead of the internal terminal id` — node-pty `name` is TERM; was e.g. `console` / `container-exec--stack-…` (no terminfo). Status: verified by PTY smoke (TERM=xterm-256color echoed).
- [x] `feat(frontend): raw PTY pass-through console` — client-side line-editing emulation (local buffer, swallowed Tab/arrows) replaced by onKey forwarding; readline does the rest. Status: extracted to `mixins/terminalPassthrough.js` (file ≤300 lines rule).
- [x] `feat(docker): bash-completion + console defaults` — base image installs `bash-completion`; `/etc/dockge-console.bashrc` sources it, sets PS1/`dc` alias, enables `show-all-if-ambiguous` so the first Tab lists candidates. Status: image probe shows `docker com<Tab>` → commit/compose on cold shell.
- [x] xterm polish — scrollback 1000, DESIGN-token theme, WebLinksAddon, SearchAddon with Ctrl+F overlay (i18n `search.*`), ResizeObserver-based fit, pinned `@xterm/*`.
- [x] pnpm + dependency hygiene — lockfile committed; floating `beta` tags pinned (`@xterm/xterm 6.1.0-beta.304`, `addon-fit 0.12.0-beta.301`); phantom dep `@codemirror/view` declared.
- [x] automated verify — `extra/console-smoke.ts` passes inside `dockge-fork:test` (termOk/promptOk/completionOk all true).
- [ ] owner smoke — open http://127.0.0.1:5051 (isolated instance), login, Console page: Tab / ↑↓ / Ctrl-R / Ctrl+F. Delete this file once done.
