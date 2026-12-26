# SPRINTS.md

## Sprint 0 — Workspace & conventions  ✅
- [x] Fork working tree at `dockge-fork/` (branch `feat/terminal-modern-ui`, upstream remote).
- [x] Conventions captured in `../AGENTS.md` (pnpm, English, i18n-only strings, Tailwind v4 dark-first, TS strict/ESM).
- [x] DESIGN.md / PLAN.md / SPRINTS.md drafted.
- [x] `tsconfig` already strict+ESM and package.json already `"type": "module"` — no change needed.

## Sprint 1 — Terminal foundation (P1) ✅
- [x] pnpm migration: drop `package-lock.json`, commit `pnpm-lock.yaml`.
  (pnpm 11 detail: build-script allow-list is `allowBuilds:` in
  `pnpm-workspace.yaml`, not `onlyBuiltDependencies`; store kept in-repo via
  `.npmrc`; native prebuilds resolve on node 22, host node 24 needs
  `--ignore-scripts` for tooling-only installs.)
- [x] Backend: spawn PTYs with `TERM=xterm-256color` instead of internal id.
- [x] Image: `bash-completion` package + system-wide bashrc (completion, PS1, `dc` alias, `show-all-if-ambiguous` so the first cold Tab lists candidates).
- [x] Frontend: Console switches to raw key pass-through (delete client line-editing emulation).
- [x] Frontend: xterm theme from DESIGN tokens, scrollback 1000, ResizeObserver-driven fit.
- [x] Frontend: @xterm/addon-web-links (URLs in output) + @xterm/addon-search (Ctrl+F overlay, i18n).
- [x] Pin `@xterm/*` versions (were floating `beta` tags).
- [x] Checks: eslint 0 errors, `tsc --noEmit`, vite build.
- [x] Verify: pty probe asserts docker completion inside image (`scripts/console-smoke.ts` → termOk/promptOk/completionOk all true on `dockge-fork:test`).
- [x] Verify: manual console smoke by owner on the isolated instance at http://127.0.0.1:5051 (Tab, ↑↓, Ctrl-R, Ctrl+F). Status: approved 2026-09-05 ("il terminale è molto buono ora"); plan-terminal.md deleted per policy.

## Sprint 2 — Dockge-aware completion (P2)
Steps in `../plans/p2-dockge-completion.md` (untracked). Deferred by owner: P3 first.

## Console permissions (owner-requested, ahead of P2/P3) ✅
- Runtime kill-switch + audit trail + settings panel; E2E 11/11 PASS (`scripts/e2e-console-permissions.ts`).
- Status: **promoted to production 2026-09-05** — :5001 runs this build; demo instances (:5051, :5052) removed; plan file closed and deleted per policy.

## Sprint 3 — Compose editor assist (P3) — IN PROGRESS
Working steps in `../plans/p3-compose-editor.md` (untracked).
- [x] Step 1: vendored compose-spec schema (pinned sha256) + pure completion module + CodeMirror bridge + vitest bootstrap — 11/11 specs, build/lint green, commit `a7a3fb2`.
- [x] Steps 2-3: reference validation (depends_on/volumes/networks) + live inline diagnostics via @codemirror/lint — pure module `compose/diagnostics.ts` + 13 specs (24/24 total), commit `52793ed`; promoted with the P3 diagnostics checkpoint.
- [x] Step 4: format-on-save (prettier standalone + yaml plugin, lazy chunk) and diff-before-deploy (`@codemirror/merge` unified preview modal, disk copy read via the file API) — `compose/format.ts` + 4 specs (29/29), commits this checkpoint.
- [ ] Step 5 (optional): richer vitest fixtures — current specs already cover parse/validate/format round-trips.

## Sprint 6 — Stack explorer, VSCode-style file editing (P6) — IN PROGRESS
Working steps in `../plans/p6-vscode-file-editing.md` (untracked).
- [x] Backend file socket API (list/read/write, stack-scoped, traversal + symlink safe, conflict mtime) — commits `e53de67`, `9650674`; e2e 23 checks green.
- [x] Explorer page shell: file tree + tabbed editors + Ctrl+S save with conflict warning — this checkpoint.
- [x] Header navigation button (Files, local stacks only) — commit e1e73e8; mobile affordance folded into P4 restyle.
- [x] Workspace flow (owner follow-up): compose page is now a dashboard - Edit
      toggle/Save/Format/inline editors removed for existing stacks; Files gets
      a Deploy button (fresh-from-disk); canonical saves validate like saveStack
      and refresh dashboards; deploy refreshes stack text (stale-copy path
      closed). Commits 9ed0481 + 94f3097 + ad4ea9f. P6 plan complete - deleted.

## Sprint 7 — Monaco editor adoption (P7) — DONE
Owner request: the editor should feel like home (VS Code). Adopted
monaco-editor 0.52.2 (pinned); LAN-local serving makes the payload free.
- [x] Shell: monaco-setup.ts (local ?worker modules, dockge-dark theme from
      DESIGN tokens) + MonacoEditor.vue v-model wrapper — commit bfd2cb7.
- [x] Compose bridge: completion from schema.ts, markers from diagnostics.ts,
      format via format.ts (Shift+Alt+F + context menu); the pure modules
      survived unchanged — commit bfd2cb7.
- [x] Diff modal: monaco createDiffEditor (side-by-side, read-only) — 61b7a41.
- [x] Explorer: per-file monaco models (native undo per tab, inmemory URIs)
      + GlobalEnv swap — commit 3babb44.
- [x] CodeMirror stack removed entirely — commit 0ee3522.
Terminal remains xterm.js (unrelated).


## Sprint 4 — UI restyle, page by page (P4) — IN PROGRESS

Progress 2026-09-07: P4 rounds 1-3 + P5 usability (deploy guard, Ctrl+P,
Ctrl+K, tree keyboard, host resources card, file CRUD in explorer backend
+ UI) + P6 **Bootstrap removal complete** (877f11c..0f685d4): Tailwind-only
frontend with Preflight, DModal/DDropdown/CommandOverlay primitives,
action-btn/note/chip/card utilities; bootstrap and bootstrap-vue-next
removed from dependencies. Remaining: Compose.vue/Container.vue splits
(p4 slice 7), log usability (p5 S4), then security-hardening.
Working steps in ../plans/p4-ui-restyle.md (untracked).
- [x] Slice 1 (2127d90): stack dashboard full-width (editor column gone for
      existing stacks) + explorer VS Code styling: ghost-btn @utility
      (kills the UA buttonface bands), 13px tree with active-file highlight,
      35px tabs, icon refresh, back-to-stack link.

## Deployment switch (2026-09-05)
- Production compose runs `dockge-fork:1` (local build). Second promote same day added console permissions; P3 step 1 pending next promote.
- Rollback: set `image: louislam/dockge:1` and `docker compose up -d` (DB schema identical, no migrations).
- Data snapshot taken while stopped: `../data-backup-2026-09-05/`.

### Rebuilding the local image (2026-10-27)
The image is built on the fork base image, not the upstream Docker Hub one:
`docker/Base.Dockerfile` adds pnpm, bash-completion and the console defaults.
Build base + app with:
```
pnpm run build:image-local
```
which is `pnpm run build`, then
`docker build -f docker/Base.Dockerfile -t dockge-fork:base .`, then
`docker build -t dockge-fork:1 -f docker/Dockerfile .`. Finish with
`docker compose up -d` in the workspace root. A plain `docker build` against
the upstream base now fails fast with a readable hint instead of
`pnpm: not found`.

## Owner bugfix round (2026-10-27) ✅
Owner reports: terminal copy dead, `.env` only creatable in the add-stack
screen (which cannot be reopened), no way to deploy with `--build`.
- [x] Terminal clipboard: `src/mixins/clipboard.ts` uses the async
      Clipboard API only in secure contexts and falls back to
      `execCommand("copy")` on plain HTTP; copy gestures Ctrl+Shift+C / Cmd+C /
      Ctrl+C-with-selection and right-click-on-selection; Ctrl+F now also works
      in displayOnly log terminals. 7 specs.
- [x] Explorer `.env`: `common/stack-file-policy.ts` splits stack identity
      files (all accepted compose names) from user content, so `.env` can be
      created/renamed/deleted from the Files explorer while compose files stay
      protected; canonical writes validate all accepted compose names. 4 specs
      + `scripts/e2e-file-api.ts` updated.
- [x] Deploy with `--build`: `Stack.deploy(socket, build)` and the
      `deployStack` socket payload (backward compatible) run
      `docker compose up -d --build --remove-orphans`; wrench menu next to
      Deploy in the Compose dashboard and the Files explorer.
      `common/compose-command.ts` extracts argv building (5 specs).
- [x] Add-stack screen: removed the right-hand YAML/.env editor column
      (owner: "si gestirà dai file system"): the structured form (general,
      containers, extra URLs) creates `compose.yaml`, then the Files explorer
      owns compose/.env content. Monaco editors, network input and the related
      watchers/CSS are dropped from the page; parse errors still surface in the
      left column.
- Checks: vitest 66/66, `tsc --noEmit`, eslint 0 errors, `vite build` green.
  `e2e-file-api` was not runnable on the dev host (no docker, native node
  modules unavailable); rerun it inside a scratch container before promote.

## Frontend rewrite — Direction A core screens (2026-12-26) ✅
- Owner chose Direction A ("Console") between two mockups; the new Vue 3 + Vite app lives in
  `src/app/` with the entry switched in `index.html`. Legacy frontend sources
  stay untouched for rollback and are not imported.
- Foundation: Direction A dark + light tokens (flat hairlines, 4-6px radii, cyan accent),
  persisted theme switch (dark/light/system), typed Socket.IO adapter isolated in
  `lib/socket.ts` (single transport boundary for the planned Nitro WebSocket swap), stores
  (session/theme/agents/stacks/toasts/confirm/app-info), base UI, 44px top bar + breadcrumb
  shell, minimal Login/Setup screens, routes.
- Core screens: Dashboard (host stats via dockerStats + util-hoststats 5s poll, stacks overview,
  agent/update info); Stacks workspace/detail (264px explorer, services table + project strip,
  mobile cards + sticky actions, structured new-stack form, deploy/start/stop/restart/update/
  down/delete with operation panel and confirms, `?tab=` and `?new=1`); Compose editor (lazy
  file tree, Monaco, Ctrl+S save with expectedMtimeMs conflict modal, CRUD, diagnostics/format,
  outline, unsaved guards, mobile drawer); Logs/Terminal (xterm 6 dark/light themes, combined
  logs, interactive compose terminal, docked Services terminal, follow/copy/clear/search,
  reconnect re-join).
- i18n: new keys merged into `src/lang/en.json` (namespaces appShell, auth, dashboard,
  stacks, editor, terminalView); existing `terminal` string preserved; no app-local fragments.
- Verification: `pnpm run lint` 0 errors (69 legacy warnings), `pnpm run check-ts`, vitest
  66/66, `pnpm run build`; independent Playwright E2E against the in-memory Socket.IO
  mock: 136/136 checks (auth, theme, dashboard, stacks, actions, editor, logs/terminal, mobile
  390/360, production preview), 0 console/page errors; screenshots desktop 1440×900 and mobile
  390×844 dark/light in /tmp/final-shots. No Docker here: real backend, JWT, remote agents,
  builds/pulls and the Docker image were not exercised end-to-end.
- Follow-ups: settings/setup polish, 2FA, console, container terminal; deploy-time compose
  visual diff and Ctrl+P quick-open not ported; uptime/stacksDir/exposed-only ports/disk not
  exposed by the backend; legacy agent CRUD UI not rebuilt yet (agent selector only).
- Next (owner-approved, see PLAN.md): Nitro v3 backend + folder restructure (single Vite entry
  via Nitro plugin, native WebSocket replacing Socket.IO), then MCP server (PAT then OAuth 2.1,
  read/write/admin scopes), then rebranding, then the remaining screens.

## Rebranding — impila (2026-12-26) — IN PROGRESS
Branch `feat/rebranding-impila`; owner-locked identity: name `impila`, site `impila.dev`, mark
Offset Panes. Brand kit in `plans/rebranding-proposals/impila/`.
- [x] Static assets (`frontend/public/`): `icon.svg` (rounded accent tile), `favicon.ico`
      (16/24/32/48 PNG entries), `favicon-32.png`, `icon-192x192.png`/`icon-512x512.png`
      (full-bleed accent square), `apple-touch-icon.png` (180), impila `manifest.json`
      (`theme_color`/`background_color` `#0b0f14`, 192/512 any+maskable).
- [x] `frontend/index.html`: title `impila`, description, apple touch/favicon/manifest links,
      `apple-mobile-web-app-title`, unchanged `#theme-color` store hook; `main.ts` sets
      `impila - <host>`.
- [x] In-app brand: `BrandMark` (Offset Panes geometry from the kit, ink + accent via tokens,
      unique mask ids), new `BrandLockup` (lowercase wordmark: system sans, 500 `impil` + 700
      `a`, -0.035em), TopBar, Login/Setup; boot screen keeps the mark alone.
- [x] i18n: brand copy updated in `frontend/src/lang/en.json` (auth, appShell, agent, console,
      update, stack notice); keys/namespaces unchanged, other locales still fall back to en.
- [x] Backend display strings: welcome log, DB migration warning, setup/auth/agent errors,
      support URL. Env vars `DOCKGE_*`, data dir, DB filename, `x-dockge` YAML key, cookie/token
      formats, socket events and URL paths unchanged for compatibility.
- [x] `package.json`: name `impila`, description, homepage `https://impila.dev`, keywords only
      (no dependency/script/version changes). README/DESIGN brand presentation + fork attribution.
- [ ] Follow-ups (owner): Docker image/registry and repository URLs; outlined wordmark; cookie/DB
      rename; other-locale strings; refreshed UI screenshots; version-check endpoint still
      upstream (dockge.kuma.pet).
