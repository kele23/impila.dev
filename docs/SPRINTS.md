# SPRINTS.md

## Sprint 0 — Workspace & conventions ✅

- [x] Set up working tree at `dockge-fork/` (branch `feat/terminal-modern-ui`, upstream remote).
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

## Sprint 2 — Dockge-aware completion (P2) — complete

Original plan: `../plans/p2-dockge-completion.md` (untracked, predates Nitro v3); design refreshed for the native WS RPC architecture.

- [x] Backend PR (branch `feat/p2-suggest-backend`): `terminalSuggest` top-level/agent-wrapped read-only RPC with input validation and clamping (line ≤ 4096 UTF-16 code units, cursor clamped), bounded/ranked/deduped structured suggestions with replacement `start`/`end`, and a `fallback` flag so the client forwards Tab to the shell when there is nothing to insert.
- [x] Shared pure engine (`common/terminal-suggest.ts`): shell tokenizer/context analyzer (quotes, escapes, pipes/operators, env assignments, mid-line cursor, UTF-16 offsets), compose/docker subcommand + flag catalogs, service completion for compose subcommands, `cd` stack directory hints and `-f/--file` compose file hints; deterministic prefix ranking, dedupe, a 50-item cap and a replacement range that covers the full token when the cursor sits at its start.
- [x] Server context (`server/services/terminal-suggest.ts`): live MainTerminal cwd via `/proc/<pid>/cwd` on Linux (workingDirectory fallback elsewhere), realpath-contained cwd→stack resolution, safe explicit `-f` file resolution, compose service extraction with mtime/size cache and invalid-YAML fallback, ACL filtering per stack, associated stack for container shells (no host path/Docker hints there).
- [x] Docker passthrough (`server/services/docker-completion.ts`): Cobra protocol `docker __complete <args...>` (Docker CLI dispatches the compose plugin), argv array without a shell, 350ms timeout, 16K UTF-16 code-unit stdout buffer cap (`runCommand` `maxBuffer`), 40-suggestion/value/description caps, positive cache and a narrowed negative feature cache (15s TTL; only a missing Docker binary or an actual missing `__complete` protocol response disables it, query-level stderr errors never disable it globally). Timeout SIGKILLs only the direct docker child; a CLI-plugin grandchild may briefly outlive it while output is discarded and bounded. Only the admin host console gets host Docker completions.
- [x] Access: handler re-checks login, terminal existence/input capability, MainTerminal console kill-switch, admin vs. stack Manage context, and returns the same fallback for missing and unauthorized terminals (no existence/message oracle); dispatch exposes both top-level (self-service) and agent-wrapped events, with the agent rule delegating terminal ACLs to the handler while keeping instance access; peer scope admin; no step-up entry; per-session burst limit; command lines never logged.
- [x] Tests: tokenizer/context/ranking, engine suggestion sets, cwd/stack/symlink containment and Windows-safe helpers, compose caching/invalid files, ACL non-leakage, uniform missing/unauthorized fallback, mid-line cursor-at-token-start ranges, handler auth/console/validation/rate limit, Docker parser/runner fakes (success, timeout, error, caps, narrowed feature detection) and dispatch wiring. Fake runner only (no Docker on this host).
- [x] Frontend (PR #48, branch `feat/p2-suggest-ui`): pure UTF-16 input-line tracker (`src/app/lib/terminal-input-line.ts`: printable text/surrogate pairs, backspace/delete, Ctrl+C/U/W/K, Ctrl+A/E and cursor keys, plain/bracketed/multi-line paste, fresh-line reset on Enter/Ctrl+C for complete commands, multi-line pending buffer for unclosed quotes/backslash/heredocs/operators via `common/terminal-continuation.ts`, conservative invalidation on history recall/arrow-up-down, Tab, Shift+Tab, unknown escapes and control keys), alternate-screen output tracker (`src/app/lib/terminal-output-modes.ts` for `?1049`/`?47`/`?1047` h/l, chunked sequences) and completion controller (`src/app/lib/terminal-completion.ts`: stale/closed/continuation request rejection, wrap-around selection navigation, repeat-key suppression, replacement planning with arrow moves + backspaces by code point, safe-value validation, trailing space only for completed non-path tokens at end of line, no newline/execution bytes, popup anchoring/flipping/clamping). `TerminalConsole.vue` enables completion only for `mode="console"` (the host console); container, combined and log terminals send Tab natively with no tracker, repeat-suppression, popup DOM or `terminalSuggest` RPC. In console mode it intercepts unmodified Tab only for a valid non-continuation line outside alternate screen, queries `terminalSuggest` over the terminal's endpoint/name, renders an accessible `role="listbox"`/`role="option"` overlay anchored to the xterm cursor cell inside the terminal container, exposes selection to the focused xterm textarea via `aria-controls`/`aria-owns`/`aria-activedescendant` plus the `completion.selected` live announcement, handles Up/Down, Shift+Tab, Tab/Enter/click, Esc and typing dismissal before xterm, suppresses held-key repeats until keyup/blur, invalidates on joins with prior buffer content or alternate-screen transitions, and forwards exactly one real Tab on fallback/error/empty/timeout. `completion.*` keys added to `src/lang/en.json` (list label, loading status, selection announcement, hint, kind labels). Completion is restricted to the host console: the handler and service return fallback for container/combined terminals, shared terminals with more than one connected client, non-Linux/missing-prompt signals and incomplete shell input; the MainTerminal prompt check reads `/proc/<pid>/stat` tpgid vs pgrp through an injectable reader.
- [x] Host-console UI and gating (PR #48 review follow-up): admin-only `ConsolePage` at `/console` with sidebar entry and breadcrumb, using `TerminalConsole mode="console"` (local endpoint, terminal name `console`) calling `checkMainTerminal` then `mainTerminal`; admin-only, loading, offline, disabled (env/settings), step-up and error states plus clear/search/copy toolbar, responsive panel, retry/reconnect and status refresh; `appShell.nav.console` and `consolePage.*` i18n keys. Completion, alternate-screen, tracker and repeat-suppression paths are gated to console mode; container/combined/log terminals keep native Tab. Continuation scanner handles ANSI-C `$'...'`; compound PS2 forms remain a documented limit.
- [x] Review hardening verification (PR #48): 47 frontend pure specs (`terminal-input-line.spec.ts`, `terminal-completion.spec.ts`, `terminal-output-modes.spec.ts`), 7 shared continuation specs (`common/terminal-continuation.spec.ts`) and backend prompt/shared/restriction specs; temporary Playwright/Chromium harness mounting the Console page (`ConsolePage` + `TerminalConsole` with mocked socket/step-up) verified the reachable host-console popup and acceptance, admin-only/disabled/loading states, step-up modal + retry, container-native Tab with zero `terminalSuggest` RPC/live-region DOM, popup anchoring, keyboard navigation, Enter/click acceptance, fallback Tab forwarding, stale-response ignore, Ctrl+C dismissal, bounds (desktop dark, mobile light), held Tab/Enter repeat suppression, alternate-screen blocking, unclosed-quote/heredoc continuation blocking with recovery after the delimiter, prior-buffer join invalidation and textarea `aria-controls`/`aria-owns`/`aria-activedescendant` plus live selection announcements; full `pnpm test` (156 files / 1791 passed, 1 skipped), `pnpm lint`, `pnpm fmt:check`, `pnpm check-ts` and `pnpm build` green.

## Console permissions (owner-requested, ahead of P2/P3) ✅

- Runtime kill-switch + audit trail + settings panel; E2E 11/11 PASS (`scripts/e2e-console-permissions.ts`).
- Status: **promoted to production 2026-09-05** — :5001 runs this build; demo instances (:5051, :5052) removed; plan file closed and deleted per policy.

## Sprint 3 — Compose editor assist (P3) — DONE

Working steps in `../plans/p3-compose-editor.md` (untracked).

- [x] Step 1: vendored compose-spec schema (pinned sha256) + pure completion module + CodeMirror bridge + vitest bootstrap — 11/11 specs, build/lint green, commit `a7a3fb2`.
- [x] Steps 2-3: reference validation (depends_on/volumes/networks) + live inline diagnostics via @codemirror/lint — pure module `compose/diagnostics.ts` + 13 specs (24/24 total), commit `52793ed`; promoted with the P3 diagnostics checkpoint.
- [x] Step 4: format-on-save (prettier standalone + yaml plugin, lazy chunk) and diff-before-deploy (`@codemirror/merge` unified preview modal, disk copy read via the file API) — `compose/format.ts` + 4 specs (29/29), commits this checkpoint.
- [x] Step 5: fixture corpus under `src/compose/fixtures/` (valid multi-service stacks, env interpolation, anchors/extends, volumes/secrets/configs, deploy/healthcheck, edge cases; syntax- and reference-invalid cases) + `src/compose/roundtrip.spec.ts` (25 specs) covering parse → diagnostics → format → re-parse stability, semantic equality and completion-name indexing; 55/55 compose specs. Formatting now rejects duplicate-key YAML like diagnostics does; intentionally broken fixtures are excluded from json-yaml-validate via `.github/config/exclude.txt`.

## Sprint 6 — Stack explorer, VSCode-style file editing (P6) — DONE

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
- [x] Explorer: per-file monaco models (native undo per tab, inmemory URIs) + GlobalEnv swap — commit 3babb44.
- [x] CodeMirror stack removed entirely — commit 0ee3522.
      Terminal remains xterm.js (unrelated).

## Sprint 4 — UI restyle, page by page (P4) — SUPERSEDED by the frontend rewrite

Progress 2026-09-07: P4 rounds 1-3 + P5 usability (deploy guard, Ctrl+P,
Ctrl+K, tree keyboard, host resources card, file CRUD in explorer backend

- UI) + P6 **Bootstrap removal complete** (877f11c..0f685d4): Tailwind-only
  frontend with Preflight, DModal/DDropdown/CommandOverlay primitives,
  action-btn/note/chip/card utilities; bootstrap and bootstrap-vue-next
  removed from dependencies. Remaining: Compose.vue/Container.vue splits
  (p4 slice 7), log usability (p5 S4), then security-hardening.
  Working steps in ../plans/p4-ui-restyle.md (untracked).

* [x] Slice 1 (2127d90): stack dashboard full-width (editor column gone for
      existing stacks) + explorer VS Code styling: ghost-btn @utility
      (kills the UA buttonface bands), 13px tree with active-file highlight,
      35px tabs, icon refresh, back-to-stack link.

## Deployment switch (2026-09-05)

- Production compose runs `dockge-fork:1` (local build). Second promote same day added console permissions; P3 step 1 pending next promote.
- Rollback: set `image: louislam/dockge:1` and `docker compose up -d` (DB schema identical, no migrations).
- Data snapshot taken while stopped: `../data-backup-2026-09-05/`.

### Rebuilding the local image (2026-10-27)

The image is built on the local base image, not the upstream Docker Hub one:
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
      protected; canonical writes validate all accepted compose names. 4 specs + `scripts/e2e-file-api.ts` updated.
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

## Backend on Nitro v3 + native WebSocket + node:sqlite (2026-12-26) ✅

Branch `feat/nitro-v3` (stacked on the frontend rewrite); plan `plans/backend-nitro-restructure.md`.

- [x] Tooling refresh: Vite 8.4.6, Vue 3.5.48, Vue Router 5, vue-i18n 11, Vitest 5.1.2, Tailwind
      4.3.5, TypeScript 6.0.3 + vue-tsc (TS 7.1.2 rejected by vue-tsc 3.4.5), xterm 6 stable,
      node-pty 0.15.0 for Node 24; engines Node >=24. ESLint replaced by oxlint 1.99 + oxfmt
      0.84; legacy frontend tree and dead dependencies removed.
- [x] Root single-package layout: `index.html`, `src/` (Vue app + kept pure modules), `server/`
      (Nitro), `public/`, `common/`, `docker/`, `scripts/`, `docs/`. Single entry: `pnpm dev` =
      Vite + Nitro (UI, `/api`, `/ws` same-origin); `pnpm build` -> `.output/`; `pnpm preview`;
      `pnpm start`.
- [x] Server on Nitro v3: `nitro/vite` plugin, node-server preset, `server/plugins/` runtime
      init/cleanup (idempotent on dev reload), extracted services (auth, settings, files,
      stacks, terminals, agents, console audit, composerize, version), background timers,
      graceful shutdown, `IMPILA_*` env/CLI mapping (HOST/PORT, data/stacks dirs, console flag,
      TLS with encrypted-key passphrase).
- [x] Realtime: Socket.IO removed; native WebSocket `/ws` with a JSON RPC envelope
      (`call`/`callAgent`/`ack`/`event`/`agentEvent`), all events/acks/pushes preserved; remote
      agents rewritten as WS clients (proxy acks, reconnect, version guard, ALL_ENDPOINTS);
      origin check, 16 MiB frame limit. Spec: `plans/nitro-ws-protocol.md`.
- [x] Database: redbean-node + knex + @louislam/sqlite3 + mysql2 replaced by Node 24
      `node:sqlite`; fresh SQL schema (user, setting, agent, console_audit) with a PRAGMA
      `user_version` migration runner, WAL and pragmas; `CREATE TABLE IF NOT EXISTS` adopts
      existing data files.
- [x] Frontend transport: `src/app/lib/socket.ts` rewritten to native WebSocket (same
      exports/lifecycle/reconnect); stores/screens unchanged.
- [x] Docker/scripts/CI: Node 24 multi-stage build -> `.output` + `node .output/server/index.mjs`,
      healthcheck on `/api/health`, `reset-password` on node:sqlite, CI Node 24 + pnpm +
      oxlint/oxfmt; obsolete Socket.IO e2e scripts removed.
- [x] Verified: oxlint 0 errors/0 warnings, tsc + vue-tsc, vitest 9 files/68 tests, vite build;
      built-server WS smoke (setup/login/rate limit/settings/global.env/files/composerize/
      agents/stacks), console PTY smoke, fake-docker action smoke, protocol frame tests,
      two-instance remote-agent proxy + reconnect, TLS HTTPS+WSS, SIGTERM cleanup, dev reload;
      native WS mock smoke 182/182 and updated browser-check 17/17; independent E2E on the
      final branch: 187/187 Playwright checks against the native WS mock and 40/40 against the
      real Nitro production server (setup/login, real file API + mtime conflict, host PTY over
      /ws, restart/reconnect, 0 console/page errors).
- [x] Docker: self-contained multi-stage `docker/Dockerfile` (Node 24 base with Docker CLI
      and console tooling, Go healthcheck build, `pnpm install` + `pnpm build`, release from
      `.output`), `compose.yaml` for the published image, `compose.build.yaml` for source
      builds, README install/update/configuration docs, and `.github/workflows/docker.yml`
      publishing `linux/amd64` + `linux/arm64` images to `ghcr.io/kele23/impila.dev` on `main`
      and `v*` tags (verified: image built and published publicly; `latest`/`main`/`sha-*` tags).
- [ ] Not verified here (no Docker daemon in the dev sandbox): real Docker engine compose
      actions (covered by fake-docker and the mock). Paired nodes must run the compatible peer
      protocol version (v1); legacy Socket.IO agents are no longer supported.

## Rebranding — impila (2026-12-26) ✅

Branch `feat/rebranding-impila` (stacked on the Nitro migration); owner-locked identity: name
`impila`, site `impila.dev`, mark Offset Panes. Identity kit tracked in `docs/brand/impila/`
(proposals in `plans/rebranding-proposals/impila/`).

- [x] Static assets (`public/`): `icon.svg` (rounded accent tile), `favicon.ico`
      (16/24/32/48 PNG entries), `favicon-32.png`, `icon-192x192.png`/`icon-512x512.png`
      (full-bleed accent square), `apple-touch-icon.png` (180), impila `manifest.json`
      (`theme_color`/`background_color` `#0b0f14`, 192/512 any+maskable).
- [x] `index.html`: title `impila`, description, apple touch/favicon/manifest links,
      `apple-mobile-web-app-title`, unchanged `#theme-color` store hook; `main.ts` sets
      `impila - <host>`.
- [x] In-app brand: `BrandMark` (Offset Panes geometry from the kit, ink + accent via tokens,
      unique mask ids), new `BrandLockup` (lowercase wordmark: outlined 500 `impil` + 700
      `a`, -0.035em, from Liberation Sans), TopBar, Login/Setup; boot screen keeps the mark alone.
- [x] i18n: brand copy updated in `src/lang/en.json` (auth, appShell, agent, console,
      update, stack notice); brand string values in all 32 other locale files replaced with
      `impila` (keys/namespaces unchanged).
- [x] Backend display strings applied to the Nitro server (`server/runtime.ts`,
      `server/services/auth.ts`, `server/services/agent-manager.ts`): welcome log, setup/auth/
      agent errors, support URL. Compatibility kept: `data/dockge.db`, `x-dockge` YAML key,
      `isManagedByDockge` API field, socket event names, URL paths.
- [x] Environment variables renamed from `DOCKGE_*` to `IMPILA_*` across server config/logger/
      runtime, healthcheck, Docker/compose examples, README/docs, locale hints and tests (clean
      break: `DOCKGE_*` variables are no longer read).
- [x] `package.json`: name `impila`, description, homepage `https://impila.dev`, keywords;
      README/DESIGN/PLAN/SPRINTS/CONTRIBUTING brand presentation + upstream attribution.
- [x] Verified: independent Playwright E2E 187/187 on the native WS mock (brand, login/setup,
      shell, stacks, actions, editor, logs/terminal, mobile 390/360) and 40/40 on the real Nitro
      production server (setup/login, real file API + mtime conflict, host PTY, restart);
      screenshots in /tmp/verify-impila/shots (not committed).
- [ ] Follow-ups (owner): register `impila.dev`/`impila.app` (RDAP free at decision
      time); refreshed UI screenshots; version-check
      endpoint still upstream (dockge.kuma.pet); favicon.ico carries PNG entries only.

## MCP server v1 (2026-12-26) ✅

Stateless Streamable HTTP MCP endpoint for MCP clients, backed by scoped personal access
tokens. Plan: `../plans/mcp-server.md`; user guide: `docs/MCP.md`.

- [x] Auth/tokens: migration v2 adds `api_token` + `mcp_audit`; `ApiTokenService` issues
      `imp_` tokens stored only as SHA-256 hash + 12-char prefix, with read/write/admin scopes
      (hierarchy canonicalized), optional expiry (default 90 days, null/never), owner-scoped
      list/revoke, immediate revocation and `last_used_at`; top-level WS events
      `listApiTokens`/`createApiToken`/`revokeApiToken`; account-menu **API tokens** modal with
      one-time secret display, copy, revoke confirm and en.json copy.
- [x] Endpoint: `server/routes/mcp.ts` mounts a stateless
      `WebStandardStreamableHTTPServerTransport` + per-request `McpServer`
      (`enableJsonResponse`), POST-only (405 for GET/DELETE, 204 OPTIONS), bearer auth before
      transport, same-host Origin check (missing Origin allowed), 401 + `WWW-Authenticate`,
      scope-filtered tool registry, per-token 120 req/min and per-IP 20 auth-failure/min
      limits (429 + `Retry-After`), generic 500s; auth-disabled mode never bypasses MCP.
- [x] Tools (25): read = stacks_list, stack_get, stack_services_status, stack_logs,
      stack_operation_status, docker_stats, files_list, file_read; write = stack_save,
      stack_deploy/start/stop/restart/update, stack_operation_stop, service_start/stop/restart,
      file_write (requires expectedMtimeMs)/create/rename/delete; admin = stack_down,
      stack_delete, stack_exec.
      Headless output sink (256 KiB cap, ANSI stripped), 120 s stack-op timeout with
      force-kill, 30 s logs/exec timeouts, one operation per stack, stack-confined files and
      mtime conflict checks; every call audited with token/user/tool/scope/result/duration.
- [x] Independent verification found and we fixed two bugs before merge: `stack_save` could
      leave partial writes / overwrite `.env` without its own mtime guard (now pre-checks
      content, sizes and both mtimes, adds `envExpectedMtimeMs`, rolls back compose on a late
      `.env` failure; `file_write` requires `expectedMtimeMs`); the revoke confirm dialog was
      behind the tokens modal (BaseModal `zIndex` prop, confirm at 250).
- [x] Verified: `pnpm fmt:check`, oxlint 0 warnings/0 errors, `tsc` + `vue-tsc`, vitest
      17 files / 128 tests, `vite build`; independent production-server E2E with the MCP SDK
      client (auth/scopes/tools/files/audit/rate limits/restart/migration), 38/38 targeted fix
      checks and 36/36 browser checks (token modal dark/light/mobile, one-time secret, revoke
      Cancel/Confirm clickable, 0 console errors); screenshots in /tmp/mcp-verify/shots.

## Peer mesh (master-master) — phase 1

Branch `feat/peer-mesh` (worktree `.agents/worktrees/feat/peer-mesh`); implementation contract:
`../plans/peering-design.md` (untracked); plan: `../plans/peering.md`; user guide:
[PEERING.md](./PEERING.md).

- [x] Identity/storage: migration v3 `peer-mesh` adds `node_identity`, `peer` and `peer_invite` and
      drops the legacy `agent` table; lazy local identity (UUID nodeId, Ed25519 signing + X25519
      encryption keys, fingerprint) in `dockge.db`; invites store only SHA-256 hashes of the
      secret/code.
- [x] Pairing: 10-minute single-use invite (256-bit secret link + 16-char base32 code),
      AEAD-encrypted request/response over `POST /api/peer/pair` with an invite-derived HKDF key,
      SAS confirmation code, 10 failed attempts/minute/IP limit; no passwords or usernames.
- [x] Tunnel: persistent bidirectional `/ws/peer`; signed `peer-hello` with pinned keys; 4-DH
      transcript-bound HKDF-SHA256 key schedule; ChaCha20-Poly1305 frames with sequence/anti-replay,
      16 MiB frame cap and rekey; exponential reconnect backoff; duplicate-tunnel dedupe keeps the
      smaller-nodeId initiator.
- [x] Routing/permissions: peer scope table (read/write/admin mapped to stack and terminal
      events), `callAgent` routing by peer nodeId, ALL_ENDPOINTS remote broadcast, `peerList` push,
      ping, immediate local revocation with best-effort notify, stack-list push to read-scoped peers.
- [x] Browser RPC/UI: `peerList`, `createPeerInvite`, `consumePeerInvite`, `updatePeer`,
      `revokePeer`, `pingPeer`, `updateLocalNode`; `/nodes` page (local node, invite, pair, peer
      cards, ping/edit/revoke, SAS banner); TopBar node selector and dashboard node panel.
- [x] Verified: gates green (`pnpm fmt:check`, `pnpm lint` 0/0, `tsc` + `vue-tsc`, `pnpm test`
      27 files / 247 tests, `pnpm run build`); independent two-instance verification on the
      production build plus Playwright (two live nodes, reverse-proxy wire capture, fake docker,
      Chromium desktop + 390×844 dark/light): 310 checks, 309 passed in the main round and the
      remaining rate-limit message failure fixed and re-verified 7/7 (`/tmp/peer-verify/VERIFY.md`,
      scratch). Covered identity stability, secret/code pairing + SAS + single-use/expiry/429,
      encrypted tunnel wire capture (peer-hello + peer-enc only, no plaintext), scoped RPC
      allow/deny, single bidirectional tunnel, reconnect/restart, live rename, revocation,
      Nodes UI flows, token/MCP regression and log-secret scan. Not exercised E2E (unit-tested
      only): active frame tampering/replay, unknown-peer close, 1009 frame cap, rekey, interactive
      terminal/service actions. MCP node routing was added later and is unit-tested (see below).
- [ ] Follow-ups (phase 2/3): LAN discovery, QR, env/CLI auto-pair; remote file/compose editor
      for the browser UI.

## MCP node routing (2026-12-27)

Branch `feat/mcp-node-routing` (worktree `.agents/worktrees/feat/mcp-node-routing`).

- [x] Discovery/routing: `nodes_list` returns the local node plus peers the token's user may
      access (instance grants filtered); all 25 existing tools accept an optional `node`;
      omitted or local nodeId stays local, unknown/ungranted nodes return structured errors.
- [x] Peer relay: `mcpCall` peer event checks the requested tool's MCP scope against the peer
      row (read/write/admin; `nodes_list` is not relayable), validates arguments with the tool
      schema and runs the tool in peer mode without local user checks; the calling node enforces
      token scope, instance and stack-tag grants, filters remote stack lists and keeps tags
      local. Remote errors map to `conflict`/`forbidden`/`unavailable`; relays time out at 150 s.
- [x] Tests: node listing/filtering, local-node resolution, remote routing, tag persistence on
      remote `stack_save`, error mapping, peer-side execution/validation and peer scope denial.
- [x] Verified: `pnpm run lint`, `pnpm run fmt:check`, `pnpm run check-ts`, `pnpm test`
      (39 files / 315 tests), `pnpm run build`.

## Peer mesh phase 2 (2026-12-27)

Branch `feat/peer-phase2` (worktree `.agents/worktrees/feat/peer-phase2`).

- [x] Discovery: signed UDP LAN beacons (`server/peer/discovery.ts`) with multicast/broadcast targets,
      probe/reply, fingerprint/signature/timestamp validation, 30 s stale pruning, admin
      `discoveredNodes` RPC/push and paired address refresh that triggers redial; config
      `IMPILA_PEER_DISCOVERY`/`IMPILA_PEER_DISCOVERY_PORT` and CLI flags.
- [x] QR pairing: invite card renders the pairing link as an SVG QR (`uqr`), new `/pair` route
      prefills the pairing form after admin login, discovered nearby nodes can prefill the URL.
- [x] Auto-pair: `IMPILA_PEER_INVITE`/`--peerInvite` + `IMPILA_PEER_URL`/`--peerUrl`; startup
      consumes once, remembers the credential hash, retries unreachable inviters with backoff,
      redacts the invite from logs; `server/services/pairing-link.ts` parser.
- [x] Docs: README environment/CLI/pairing, docs/PEERING.md discovery/QR/auto-pair, RPC contract,
      networking, limits, troubleshooting and code map.
- [x] Verified: `pnpm fmt:check`, `pnpm lint` (0/0), `pnpm check-ts`, `pnpm test`
      (43 files / 336 tests), `pnpm build`; two-instance production verification: /pair SPA 200,
      automatic pairing via env, discovery address refresh on both nodes, invite secret 0 hits in
      logs, restart skips the consumed invite and keeps one peer.

## Peer mesh phase 3 — remote file and compose editing (2026-12-27)

Branch `feat/peer-phase3` (worktree `.agents/worktrees/feat/peer-phase3`).

- [x] Backend: file events added to the agent handler table and `AGENT_RULES`
      (list/read view, mutations manage), `PEER_EVENT_SCOPES` (read/write) and the
      `PeerManager` inbound handler lookup; peer sessions skip local per-stack authz while
      `FileService` path, symlink, canonical-write and size checks stay unchanged.
- [x] UI: `editor-api` uses `agentAck` with the selected endpoint and normalizes peer errors;
      `ComposeEditor`/`EditorFileTree` thread the endpoint through reads, writes and file CRUD;
      `StackComposeTab` renders the editor for paired nodes instead of the remote-unavailable state.
- [x] Tests: manager scope/relay coverage for file events (read/write scopes, handler lookup,
      peer authz bypass); ws dispatch coverage for local and remote file `callAgent`; docs
      updated in PEERING, PLAN and README.
- [x] Verified: `pnpm fmt:check`, `pnpm lint` (0/0), `pnpm check-ts`, `pnpm test` (40 files /
      323 tests), `pnpm build`; two-instance production run (paired over the real tunnel): remote
      list/read/write/create/rename/delete succeeded, disk content matched, traversal rejected,
      and a read-only peer scope denied a remote write without touching disk.

## MCP OAuth 2.1 (2026-12-27)

Branch `feat/mcp-oauth` (worktree `.agents/worktrees/feat/mcp-oauth`).

- [x] Storage: migration v6 adds `api_token.kind/oauth_client_id/oauth_family_id/resource`
      plus `oauth_client`, `oauth_authorization_code` and `oauth_refresh_token` (legacy-safe
      for version-2 databases); OAuth access tokens reuse hashed `api_token` rows with
      `kind='oauth'` so existing scope, user-grant, rate-limit and audit paths apply.
- [x] Endpoints: RFC 9728 protected-resource metadata (`/.well-known/oauth-protected-resource`
      and `/mcp` variant), RFC 8414 authorization-server metadata, RFC 7591 dynamic client
      registration, PKCE S256 authorization with `/oauth/authorize` -> `/oauth/consent`,
      token endpoint (`authorization_code` + rotating `refresh_token` with family reuse
      revocation and scope narrowing), RFC 7009 revocation and
      `IMPILA_PUBLIC_URL`/`--publicUrl` canonical origin handling.
- [x] Consent UI and RPCs: `OAuthConsentPage` on `/oauth/consent` with scope warnings and
      approve/deny actions over authenticated `getOAuthConsentRequest`/`decideOAuthConsent`;
      access tokens are resource-bound and never bypass `IMPILA_DISABLE_AUTH`.
- [x] Tests: OAuth service (registration, validation, PKCE, single-use codes, refresh
      rotation/reuse, scope downgrade/upgrade, client auth, revocation, rate limits), HTTP
      routes (metadata, DCR, authorize redirect, token/revoke, origin/errors), consent RPCs,
      migration version/table assertions and MCP 401 metadata header.
- [x] Verified: `pnpm fmt:check`, `pnpm lint` (0/0), `pnpm check-ts`, `pnpm test`
      (43 files / 343 tests), `pnpm build`; production two-process verification of metadata,
      DCR, authorize redirect, consent RPC, token exchange, MCP `initialize` with the OAuth
      access token, refresh rotation, revocation and post-revoke 401.

## Security hardening pass (2026-12-27)

Branch `feat/security-hardening` (worktree `.agents/worktrees/feat/security-hardening`).

- [x] Sessions/JWT: `IMPILA_SESSION_TTL_HOURS`/`--sessionTtlHours` (default 168 h),
      `expiresIn`, HS256 allow-list on verify, fresh token + user returned from
      `changePassword`, `resetAllSessions` admin RPC (rotates the secret live, bumps every
      auth_version, disconnects other sockets) and `pnpm reset-sessions` CLI; invite
      redemption disconnects existing sockets.
- [x] Auth/2FA review: legacy TOTP columns are ignored so stale flags no longer lock out
      password login (passkeys are the supported second factor); password login limited per
      IP+username and per IP without counting successes; passkey/recovery/invite attempts
      per IP; passkey finish challenges bound to the session user; reset-password enforces
      strength.
- [x] Console/audit: kill-switch now rejects input on an already-open main console and
      `consoleAllow=false` terminates the console PTY; console audit log handler is
      explicitly admin-only; `global.env` is preserved unless explicitly supplied.
- [x] Transport: MCP rate-limit IP obeys `trustProxy`; Nitro middleware adds nosniff,
      frame-deny/frame-ancestors, referrer, permissions and COOP headers.
- [x] Tests/docs: JWT expiry/rotation/revocation and console kill-switch specs; audit
      findings, residual risks and hardened deployment checklist in docs/HARDENING.md, with
      README/SECURITY/PLAN updates.
- [x] Verified: `pnpm fmt:check`, `pnpm lint` (0/0), `pnpm check-ts`, `pnpm test`
      (41 files / 323 tests), `pnpm build`; live header check on `/` and `/api/health`;
      production server check of the 1 h JWT TTL, changePassword token rotation (old token
      rejected/new accepted), resetAllSessions wrong-password denial + secret/av rotation and
      token swap, login throttling, and the reset-sessions CLI rotating the stored secret
      and bumping auth_version.
- [ ] Follow-ups: audit attribution on the shared host console remains best-effort (see
      docs/HARDENING.md); universal admin step-up and the per-session JWT denylist/logout
      endpoint were implemented later (see docs/HARDENING.md).

## Cross-node stack move (2026-12-27)

Branch `feat/stack-migration` (worktree `.agents/worktrees/feat/stack-migration`, stacked on
`feat/peer-phase3`).

- [x] Backend: new self-service `moveStack` RPC and `server/services/stack-move.ts`
      orchestration: source/target authz, target-collision and source-operation preflight,
      remote `admin` peer scope check, recursive text-file collection (100 files / 4 MiB,
      binary/truncated rejected before stopping anything), stop source, atomic
      `importStack`/`FileService.importStack` on the target (validates compose/.env, exclusive
      directory creation, cleans up and restarts source on failure), source delete, tag
      migration and stack-list refresh; process-local per-stack move lock.
- [x] Peer scope `importStack` (write) and inbound handler; handler not exposed to browser
      RPCs. UI: **Move stack…** action and `MoveStackModal` (target picker, warnings, busy and
      error states), long-timeout client wrapper, refresh both endpoints, select target node
      and navigate to the moved stack.
- [x] Tests: stack move orchestration (local->peer, peer->local, rollback, authz/preflight,
      collision/offline/missing scope, tag migration), FileService import atomicity and limits,
      peer `importStack` relay/scope, UI helper tests.
- [x] Verified: `pnpm fmt:check`, `pnpm lint` (0/0), `pnpm check-ts`, `pnpm test` (43 files /
      339 tests), `pnpm build`; two-instance production run with a fake Docker CLI: stack
      moved peer->local and local->peer with nested files, source removed, target collision
      rejected with both copies preserved, unknown target rejected.

## Stack move local data copy (2026-12-27)

Branch `feat/stack-move-data` (worktree `.agents/worktrees/feat/stack-move-data`), stacked on
`main`.

- [x] FileService data primitives: lstat-based `listStackDataDir` (5000-entry listing),
      `readStackDataChunk`/`writeStackDataChunk` (1 MiB chunks, sequential offset checks,
      exclusive create, symlink-aware containment), `ensureStackDataDir`; unit tests for
      classification, chunking, conflicts and traversal.
- [x] Peer events and scopes: `listStackDataDir`/`readStackDataChunk` (read),
      `writeStackDataChunk`/`importStackFiles`/`startImportedStack` (write) and
      `removeImportedStack` (admin); peer-only handlers; deferred import helper
      `importStackFiles` + start/cleanup helpers in `server/services/stack-import.ts`.
- [x] `moveStack` opt-in `copyData` mode: preflight the full tree (5000 entries / 1 GiB,
      reject symlinks/special files), import canonical compose/.env plus folder layout, stream
      every other file in 1 MiB chunks, start only after all data arrives, clean the partial
      target copy and restart the source on failure; default text-only flow unchanged.
- [x] UI/UX: default-off **Copy local stack data** checkbox, explicit dynamic warnings about
      source folder removal, relative bind mounts and limits, longer client timeout for data
      streaming, English strings and client tests.
- [x] Docs: README, docs/PEERING.md (steps, limits, event table), docs/PLAN.md; named Docker
      volumes, images, networks and absolute bind mounts remain out of scope.
- [x] Tests: stack move orchestration (local->peer and peer->local streaming, rollback after
      stream failure, preflight rejections), FileService data primitives, peer scopes/relay and
      stack-data handler validation, UI wrapper/timeout.
- [x] Verified: `pnpm fmt:check`, `pnpm lint` (0/0), `pnpm check-ts`, `pnpm test` (53 files /
      412 tests), `pnpm build`.
- [ ] Follow-up: optional transfer of named Docker volumes between nodes (protocol and
      storage design still to be defined).

## Host port inventory and conflict-aware moves (2026-12-28)

Branch `feat/port-inventory` (worktree `.agents/worktrees/feat/port-inventory`), stacked on
`main`. Design: `docs/PORTS.md`.

- [x] Shared contract `common/ports.ts`: bindings, conflict rule (protocol, host range
      overlap, wildcard and URL-canonicalized IPv6 bind IPs), range validation, suggestion
      scan avoiding the source stack's own bindings and earlier suggestions, conflict
      consolidation.
- [x] Inventory service: resolved `docker compose config --format json` plus static YAML
      fallback (process.env > stack .env > global.env), 1000-binding bound, redacted generic
      warnings, running state; `nodePorts` admin peer event + `port-inventory-v1`
      capability (120 s timeout; a capability-advertising node that fails to answer fails
      closed).
- [x] Move/drain: `previewMoveStackPorts` self-service with warnings filtered by view
      rights; active-conflict (running target stack) blocking before the source is
      stopped; optional `portRemap` validated against the source root compose before any
      snapshot/stop, applied to every matching service/protocol/hostPort binding for
      local/legacy and move-v2 (4th `migrationRestore` argument) with a target race guard;
      drain dry-run conflicts/warnings including planned-stack simulation.
- [x] UI: Ops Ports tab (cluster port map, conflicts, unsupported/offline states), Move
      modal conflict/remap section (suggestions, progressive disclosure, loading/error
      gating, mobile sticky footer), drain conflict/warning rows; English i18n keys.
- [x] MCP: `ops_ports`, `stack_move_preflight`, `stack_move` `portRemap` argument and
      `node_drain` dry-run conflicts; admin enforcement and scopes.
- [x] Docs: docs/PORTS.md, README, PLAN, PEERING, MCP, BACKUP.
- [x] Verified: `pnpm check-ts`, `pnpm lint` (0/0), `pnpm fmt:check`, `pnpm test` (83 files /
      804 tests), `pnpm build`; UI verified in Chromium against the mock (dark/light/mobile,
      conflicts, suggestion, unsupported, drain warnings), plus an independent read-only
      diff review whose high/medium findings were fixed with regression tests.
- [ ] Follow-ups: per-stack remap in the drain UI/input, remapping variable-driven ports,
      ingress/proxy awareness, live container port discovery, inventory caching.

## Host port inventory phase 2 (2026-12-28)

Branch `feat/port-inventory-p2` (worktree `.agents/worktrees/feat/port-inventory-p2`),
stacked on `feat/port-inventory` (phase 1, `bdbad4f`). Design: `docs/PORTS.md`.

- [x] Shared contract/API: `PortRemapMap`, `PortIngressEntry`/`IngressConflict` +
      `normalizeIngressHost`/`findIngressConflicts`, entry `declared`/`observed` flags,
      snapshot/ops `ingress` arrays with `nodeId`, preview `ingressConflicts` with
      `stackName`/`nodeId` identity, drain `portRemaps` and `ingressConflicts`, node-level
      warnings (empty `stackName`); `port-inventory-v1` unchanged (additive optional fields,
      old peers tolerated).
- [x] Variable-driven port remap: single-variable host port expressions (`${VAR}`,
      `${VAR:-default}`, `${VAR-default}`, `$VAR`) in short/long syntax update or create the
      stack `.env` (existing line edited in place preserving comments, order, `export`,
      quotes and inline comment; appended when absent); shared dotenv parser for inventory
      and remap; refuses compound expressions, a variable reused in another field, a
      variable referenced anywhere else in the root compose document (outside matched
      host-published bindings remapped to the same value) and variables locked in the target
      process environment; mixed literal+variable bindings rewritten together; post-rewrite
      validation. Source-side resolution only (local: process env + stack `.env` + local
      `global.env`; peer: root compose + `.env` only, so peer process env/global.env
      variables are rejected preflight); touched source-resolved values carried to the target
      (bounded payload). Local targets apply with coordinator locks before stop; legacy
      targets receive original files + optional `{ portRemap, env }` import argument and
      validate/apply before writing/starting (literal-only remaps pre-rewritten for old
      peers; variable remaps not applied by old peers that ignore the argument); move-v2
      restores apply compose + `.env` with carried env before validation/start (5th `{ env }`
      argument) and reject target process-env locks.
- [x] Drain per-stack remap: `drainNode`/WS/`node_drain` accept `portRemaps` (max 200
      stacks, selected stacks only, 50 entries per stack); the whole map is parsed/validated
      up front before any action and a real run validates source applicability for every
      selected stack with a remap before moving anything; dry-run validates per stack,
      simulates declared remapped bindings/planned stacks/ingress, returns conflicts after
      remap plus non-blocking `ingressConflicts`, and may report per-row applicability
      failures; live-only source bindings are excluded while live-only target entries stay
      occupied; drain UI adds per-conflict remap inputs with suggestions, validation,
      stale-dry-run gating and editable/removable planned remaps (registry pruned to latest
      dry-run stacks and cleared on target change/close/reopen).
- [x] Move-v2 source restart policy: a move-v2 failing after stopping a previously running
      source restarts only when the target definitively did not start (failure after stop
      before the restore call, or a `migrationRestore` reply with `started: false`),
      appending whether the restart succeeded. Timeouts/network errors, `started: true`
      replies and replies without `started` leave the source stopped and report that the
      target state is uncertain; originally stopped sources, failures before the stop,
      `keepSource` clones and failures after the target restore are not restarted.
- [x] Live container port discovery: one bounded `docker ps` call (5 s, 8 MiB, max 2000
      containers) for running managed compose containers, mapped by compose
      project/working_dir (resolved top-level name or directory-derived default project,
      falling back to the sanitized stack name only without a directory); declared entries
      get `observed: true` when matched, live-only
      bindings are added `declared: false`, `observed: true`, `running: true` (IPv4/IPv6
      wildcard duplicates collapsed, 1000-entry cap) and excluded from move/drain source
      checks; a failed call while a managed stack is running adds one node-level warning
      (`stackName: ""`); Ops Ports shows Live/observed indicators.
- [x] Ingress awareness: Traefik `traefik.http.routers.<name>.rule` `Host(...)` and Caddy
      `caddy`/`caddy_<digits>` host lists extracted from resolved config + static fallback,
      normalized/deduped and bounded; ingress entries carry `nodeId` in
      snapshots/ops/preview; preview/drain report duplicate hostnames as non-blocking
      `ingressConflicts` with `stackName`/`nodeId` row and target identity (same-named
      stacks on different nodes conflict; Traefik/Caddy sources stay separate rows); Ops UI
      shows ingress hosts, cross-node duplicate-host targets and bare node-level warnings;
      Nodes page Ports action links to `/ops?tab=ports&node=<id>` (focus).
- [x] Inventory caching: 5 s TTL in-memory cache for local and peer inventories with
      single-flight dedupe; `fresh: true` bypass/refresh used by preview/move/drain
      conflict-sensitive reads; `nodePorts` accepts optional `[{ fresh: true }]`; Ops listing
      uses cached reads; failed/offline/unsupported peer statuses are not cached; no SQLite
      storage.
- [x] Frontend/MCP: MoveStackModal non-blocking ingress warnings; NodeDrainModal ingress
      warnings + remap flow with editable/removable planned remaps and stale-dry-run
      gating; Ops Ports live/ingress/duplicate warnings keyed by node identity, bare
      node-level warning and node focus; Nodes page Ports links; i18n keys; MCP
      `ops_ports`/`stack_move_preflight` payload updates and `node_drain` `portRemaps`.
- [x] Docs: docs/PORTS.md, docs/MCP.md, docs/PLAN.md, docs/PEERING.md, docs/BACKUP.md,
      README.
- [x] Verified: `pnpm check-ts`, `pnpm lint` (0/0), `pnpm fmt:check`, `pnpm test` (88 files /
      924 tests), `pnpm build`; UI verified in Chromium against the mock (Ops Ports
      ingress/duplicate/live/focus, Nodes Ports links, Move ingress warnings, Drain
      remap/edit/remove/re-check, light/dark, mobile 390x844, no console errors), plus two
      independent read-only diff reviews whose high/medium findings were fixed with
      regression tests.
- [x] Follow-ups implemented on `feat/ports-followups` (2026-12-31): wildcard host
      overlap detection, persistent last-known inventory cache and variable-remap
      compatibility with old legacy peers. Automatic port allocation and live discovery of
      ports bound outside impila/compose remain; proxy configuration management is
      explicitly a separate design gap (see below).

## Ops workspace redesign (2026-12-29)

Branch `feat/ops-workspace-redesign` (784b863, merged e3b70a1).

- [x] Ops centered on a persistent machine selector scoping capacity and port inventory
      to the local node or a paired peer; local-only alerts, policies, hygiene and
      activity clearly gated.
- [x] Per-stack Ops tab in the stack workspace: edits the stack update policy and shows
      published ports, ingress hostnames, conflicts and recent activity; the Ops
      policies tab becomes a summary linked to the workspaces and keeps the global
      update check.

## Self-update of the Impila container (2026-12-29)

Branch `feat/self-update` (447dd70, merged b06a997).

- [x] Opt-in `selfUpdate` config (`enabled`, `autoApply`, `checkIntervalMinutes`) and
      scheduler cadence; pull the container image, compare image IDs with the running
      image, and recreate the Impila container through a detached helper container using
      the Docker Engine API, restoring the previous container if the new one fails to
      start.
- [x] Admin WS RPCs `getSelfUpdateStatus`/`runSelfUpdate`, `selfUpdate` push event, Ops
      Self-update tab and MCP tools `ops_self_update_status`/`ops_self_update_run`;
      helper script copied into the release image; local builds, digest-pinned images,
      auto-remove containers and missing socket mounts reported as unsupported.
- [x] Follow-up implemented on `feat/self-update-safety`: pre-update local stack snapshots
      (configurable `selfUpdate.preBackup`, retained generations, abort on failure) and
      webhook alerts (`self-update-available`, `self-update-pre-backup-failed`,
      `self-update-failed`); see the 2026-12-30 section below.

## Remote node Ops (2026-12-29)

Commits c120a73 (feat/remote-node-ops) and 6591db9 (fix/stack-ops-tab).

- [x] Node-local Ops RPCs (config, alerts, runs, tasks, self-update) exposed as
      admin-scoped agent events reachable over the peer tunnel; the Ops page loads and
      edits the selected machine; stack Ops policy and activity follow the stack
      endpoint and machine selection stays usable when a node's config is unreachable.
- [x] Stack Ops tab route guard accepts `ops`.

## Backup warning feedback (2026-12-29)

Commits 25cae6d (feat/backup-feedback) and 1f4a59e (fix/backup-readonly-mounts).

- [x] Show the local backup store path in the backup modal, render snapshot warnings
      inline, insert a freshly created snapshot immediately; stop flagging bind mounts
      inside the stack directory as warnings.
- [x] Read-only bind mounts (`:ro` or `read_only`) and tmpfs mounts are intentionally
      not backed up and no longer warn; writable external bind mounts, anonymous or
      external volumes and unknown mount types still warn.

## AI discoverability assets (2026-12-29)

Branch `feat/ai-discoverability` (e72a194, merged 90cf176).

- [x] Site: `/compare/` (impila vs Dockge vs Portainer CE) and `/faq/` with FAQPage and
      BreadcrumbList JSON-LD generated from visible content, expanded
      SoftwareApplication JSON-LD, `/llms.txt`, explicit AI crawler allowance in
      robots.txt, sitemap entries and an alternate Markdown link.
- [x] Repo: README comparison table and home lab FAQ, root `llms.txt`,
      `docs/AI-DISCOVERABILITY.md` maintainer playbook, home lab/Docker Compose/MCP
      keywords; site tests for the public discovery files.

## Managed gateway v1 (2026-12-29)

Commits 53dd400 (local gateway), 1f98231 (MCP routes), 7fd34a3 (endpoint routes,
custom ACME, admin page); docs in `docs/GATEWAY.md`.

- [x] Persist gateway routes (migration v10) with shared DTOs and settings; generate,
      validate and reload Caddy JSON for hostname and dedicated-port ingress; manage and
      protect the `impila-gateway` stack with Docker event reconciliation.
- [x] Gateway WS RPCs, peer scopes/capability and Stack detail Balancing UI.
- [x] Node-wide endpoint routes with explicit `host:port` upstreams and a
      `healthChecks` toggle; custom ACME directories, trusted root PEM, TLS-ALPN control
      and gateway DNS resolvers; Gateway admin page and WS/MCP admin tools; stop the
      managed gateway when disabled and restart it on re-enable.
- [x] MCP tools `gateway_status`, `gateway_save_route` and `gateway_delete_route` with
      stack view/manage access enforcement and node-aware relay.
- [x] Verified: `pnpm test` (102 files / 1028 tests then 103 files / 1064 tests), lint
      0 warnings, `fmt:check`, `check-ts`, `build`; ACME HTTP-01 issuance verified with
      Caddy 2.11.9 against local Pebble. Docker acceptance not run on this host (no
      Docker daemon).

## Gateway phase 2a — peer data plane (2026-12-29)

Branch `feat/gateway-data` (b94f728, merged 7b3ba95).

- [x] `gateway/` Go module: Caddy app `impila`, `admin.api.impila` status endpoint and
      `impila_peer` reverse_proxy transport.
- [x] QUIC (`impila-data/1`) with mutual TLS credentials and WS+TLS+smux fallback,
      connection manager, stream ACL/limits; node-signed gateway credentials;
      `gateway-data-v1`/`data-ws-v1` capabilities and peer descriptors (migration v11).
- [x] Allocate and publish `dataUdpPort`/`dataWsPort`; default to the custom gateway
      image; render entry-route config and internal loopback listeners; poll
      `/impila/status` into gateway status/overview.
- [x] Go CI job and gateway image workflow; docs updated.
- [x] Verified: `pnpm test` (103 files / 1087 tests), lint 0 warnings, `fmt:check`,
      `check-ts`, `build`; gofmt, `go vet`, `go test ./...` in `gateway/` and Caddy
      binary built; cross-language credentials validate with `caddy validate`.

## Gateway phase 2b — route announcements and symmetric entry (2026-12-29)

Branch `feat/gateway-multinode` (0f3248c, merged 1675913).

- [x] Announce enabled hostname stack routes over the peer tunnel
      (`gatewayAnnounceRoutes`, read scope) with capability/descriptor gating and
      conflict checks.
- [x] Derive per-node entry routes from compatible announcements: weighted round-robin
      by healthy target count, peer ACLs, all-down 503, image guard.
- [x] Join flow (`joinRouteId`) adopting route id/ingress for a local stack route,
      validation and MCP/WS plumbing; participants, remoteRoutes, warnings and
      data-plane status in overview with GatewayPage/StackGatewayTab join modal.
- [x] Gateway image built natively and cross-compiled to TARGETARCH.
- [x] Verified: `pnpm test` (105 files / 1121 tests), lint 0 warnings, `fmt:check`,
      `check-ts`, `build`; Go tests green.

## Site guides and Markdown for Agents (2026-12-29)

Branch `feat/site-guides` (b0269e4, merged 3115e74).

- [x] `/guides/` hub and five guides: home DNS with AdGuard Home and Caddy, MCP access
      to Compose stacks, multiple Docker hosts, rootless Docker and stack backups.
- [x] Visible homepage FAQ with FAQPage JSON-LD, generated `llms-full.txt` and
      `<lastmod>` entries in the sitemap.
- [x] Serve prebuilt Markdown for HTML pages on `Accept: text/markdown` with
      `Vary: Accept`; API and non-HTML assets unchanged.
- [x] Removed AI attribution lines and harness branding from site, repo docs and PR
      bodies, with guards; README, root `llms.txt` and AI discoverability playbook
      updated.
- [x] Verified: site check 0 errors, site test 50 passed, site build 11 pages / 10
      Markdown files.

## Gateway phase 2c — shared certificate store and TLS (2026-12-29)

Branch `feat/gateway-tls` (f13e8f1, merged a932104).

- [x] Replicated `cert_store`/`cert_lock` tables (migration v12), eager replication,
      read-through and anti-entropy over the peer tunnel, lease locks.
- [x] Authenticated internal HTTP API exposing the local certificate store with
      per-route hostname ACL; `impila_certstore` Caddy storage module (certmagic
      Storage/Locker/LeaseRenewer) with disk cache fallback and Pebble contract tests.
- [x] Render shared storage config, host-gateway compose host, disable storage
      check/cleanup flags and shared ACME gating on certstore capability; static TLS
      uploads (validated cert/key, rendered files, load_files), default
      hostname→acme/port→none, certificate inventory in overview and UI.
- [x] Reconnect fixes: connections recover after a peer restart (invalidate on failed
      round-trip, newest same-dialer wins, IPv4 QUIC bind) and announcements are stored
      before a peer descriptor exists and re-broadcast on descriptor change.
- [x] Verified: `pnpm test` (108 files / 1174 passed, 1 skipped), lint 0 warnings,
      `fmt:check`, `check-ts`, `build`; gofmt/vet clean, `go test ./...` (67 tests incl.
      Pebble issuance and reconnect), Caddy binary built and validated.

## Gateway hardening and follow-ups (2026-12-30)

Commits 25ab57d, 3517869, c85401a, 3424f4a, f48e568, 12e73e1 and 2d87812 (PRs #18–#21
and fix/gateway-followups).

- [x] Persist route saves before applying Caddy config (rollback on failure) so the
      certificate-store ACL sees a new hostname; scale certificate expiry warnings to
      20% of lifetime (capped at 7 days).
- [x] Encrypt `cert_store` values at rest with AES-256-GCM and a 0600 key file under the
      data directory, migrate legacy plaintext rows, skip corrupt rows, fail closed when
      the key is missing while encrypted rows exist; document key path, backup and
      residual risks.
- [x] Include host listeners in the port inventory (scan via a short-lived host-network
      container, `/proc/net` fallback), merge non-stack listeners into UI/conflict checks
      and gateway port allocation; allow managed ACME when port 80 or 443 with TLS-ALPN
      is available and emit only matching challenge types.
- [x] Emit HSTS on HTTPS hostname routes (`hstsEnabled`) and add `trustedProxies`
      validation/rendering as Caddy `trusted_proxies` (IPv4/IPv6/CIDR, max 32), wired
      through settings, MCP, UI, docs and tests.
- [x] Fix Caddy ACME issuer challenge key to `http`; run WebSocket fallback dialing with
      its own background budget so short request deadlines do not cancel the fallback.
- [x] Verified: `pnpm test` (108 files / 1174 passed, 1 skipped), lint 0 warnings,
      `fmt:check`, `check-ts`, `build`; inline host-listener fixtures.
- [ ] Follow-up: gateway route hostnames in the Ops ingress inventory; see remaining
      limits in `docs/GATEWAY.md`.

## Gateway publications and cluster UX (2026-12-30)

Commits 9e24ec3, d670da5, 29c933a and 4ca0bb9 (PRs #22–#24).

- [x] Publication roles on gateway routes: `local` (public, balanced locally),
      `backend` (serves only paired entry gateways, no public listener/TLS) and `entry`
      (exposes a remote backend without a local stack); roles immutable, peer
      announcements role-aware, entry mirrors backend settings and accepts only enabled
      updates; backend routes excluded from public Caddy servers/ACME policies.
- [x] Gateway page aggregates all nodes and shows entry→route→backend flows, manages all
      routes and offers a service-first publish wizard creating backend + entry routes;
      the stack tab becomes a read-only Published summary; managed stacks show a
      read-only notice; custom upstreams replace endpoint routes in the UI; MCP
      schemas/docs, GATEWAY.md and migrations updated.
- [x] Preserve the stored backend role on route updates; report unknown health when
      checks are disabled (hide stale Docker health); refresh the cluster on peer
      changes and remove the legacy Shared routes card; keep the certificate list
      scrollable.
- [x] Verified: `pnpm test` (108 files / 1174 passed, 1 skipped), lint 0 warnings,
      `fmt:check`, `check-ts`, `build`.

## Site gateway docs, favicon and UI shell (2026-12-30)

Commits d03e073, 09bd2eb, 61e8f27 and b05bb0f.

- [x] Site: homepage Gateway section, gateway FAQs, nav/footer links, JSON-LD feature
      list, `llms.txt`/`llms-full.txt` sources, README and AI playbook updates;
      48/96/144 px favicon PNGs linked explicitly; remove remaining fork wording; move
      the README compare section below the feature overview; site tests extended (52
      passed).
- [x] UI: lateral navigation sidebar moving account menu content out of the top bar,
      Dashboard/Stacks links, off-canvas drawer below 900px, close on route change,
      Escape and scrim; remove old user menu and top-bar theme switch.
- [x] Gateway page split into Overview/Routes/Certificates/Settings tabs backed by
      `?tab`, grouped settings with a two-column grid, certificate empty state and
      Gateway breadcrumb; certificate merging moved to a pure helper with tests.
- [x] Theme picker moved to the top bar; shared page-shell/header/layout tokens on a 4pt
      scale and standardized buttons, fields, tabs, cards, popovers, modals, dashboard,
      nodes, ops, gateway, stacks and auth views; gateway cluster headings and
      certificate facts fixed; tab icons hidden on mobile.
- [x] Verified: `pnpm check-ts`, `pnpm lint`, `pnpm fmt:check`, `pnpm test`, `pnpm build`;
      site check/test/build (52 passed).

## Self-update pre-update backups and webhook alerts (2026-12-30)

Branch `feat/self-update-safety`.

- [x] `selfUpdate.preBackup` (default on) snapshots every local managed stack into the
      local backup store through the existing snapshot pipeline before the self-update helper
      starts (stack files including compose/.env plus declared named volumes, stopped
      consistency); zero stacks, disabled backups and an unconfigured backup store skip the
      step, while any required-snapshot failure aborts the update with a clear error, failed
      `self-update` ops run and `self-update-pre-backup-failed` alert. Last three pre-update
      generations per stack are tracked and pruned; Impila's own compose project/data directory,
      `global.env`, unmanaged projects and the managed gateway stack remain out of scope.
- [x] Webhook alerts wired through the existing `ops-alerts` pipeline:
      `self-update-available` (deduped per target image ID under the normal cooldown),
      `self-update-pre-backup-failed` and `self-update-failed` (per-attempt keys; helper result
      failures are processed once per result file via a persisted marker); payloads carry
      image IDs/versions and bounded error text only.
- [x] Self-update status exposes `preUpdateSnapshot` (persisted outcome across restarts),
      Ops Self-update tab shows the pre-update backup result and toggle, Ops Alerts/Activity
      label the new kinds/statuses, and `src/lang/en.json` covers the new keys.
- [x] Docs: README self-update section, docs/BACKUP.md (alert kinds, pre-update snapshot
      contents/limits/retention), docs/PLAN.md, docs/SPRINTS.md, docs/MCP.md.
- [x] Verified: targeted self-update/ops specs, `pnpm test` (129 files / 1451 passed,
      1 skipped), `pnpm lint`, `pnpm check-ts`, `pnpm fmt:check`, `pnpm build`.

## Ops Telegram and email alert channels (2026-12-30)

Branch `feat/ops-alert-channels`.

- [x] New `ops_alert_channel` table (SQLite migration v16) stores webhook/Telegram/email
      channel config and AES-256-GCM encrypted secrets using the shared 0600 local key-file
      helper (`<dataDir>/ops-alert-channels.key`); missing key with encrypted rows fails
      closed, corrupt ciphertext is treated as unset and never logged, legacy plaintext
      webhook secrets are migrated and scrubbed. Public config exposes only
      `secretSet`/`botTokenSet`/`passwordSet`; omitted secrets are preserved and `""` clears.
- [x] Alert pipeline dispatches each recorded event to every enabled channel, records
      per-channel `deliveries` (status/attempts/error/sentAt) plus aggregate state, retries
      only failed channels up to 3 attempts (no duplicate sends to successful channels),
      isolates failures and redacts secrets from history/logs/test results.
- [x] Telegram Bot API sender (10 s timeout, bounded/split plain-text messages, optional
      thread id, 401/403/429-retry-after classification, token redaction); built-in minimal
      SMTP sender with STARTTLS default, implicit TLS, explicit plaintext opt-in, certificate
      verification (documented `tlsVerify` opt-out), AUTH PLAIN/LOGIN only when advertised,
      overall session deadline with response caps, bounded
      recipients/body and injection-safe encoded headers/body.
- [x] `testAlertChannel` remains step-up protected and accepts an optional channel selector,
      returning per-channel results without creating alert rows; Ops Alerts UI adds Telegram
      and email fieldsets, password-style secret inputs with clear controls, validation,
      per-channel and all-channel test buttons/results, event delivery chips and en.json
      keys; MCP docs/descriptions updated with redaction.
- [x] Docs: BACKUP.md, HARDENING.md, SECURITY.md, README.md, MCP.md, PLAN.md, SPRINTS.md.
- [x] Verified: `pnpm test` (133 files / 1488 passed, 1 skipped), `pnpm lint`,
      `pnpm check-ts`, `pnpm fmt:check`, `pnpm build`.

## Ops container log rotation (2026-12-30)

Branch `feat/log-rotation`.

- [x] Opt-in `logRotation` Ops config (`enabled: false`, `maxSize` 1m..100g default 10m,
      `maxFiles` 1..50 default 3), strict validation and round-trip via WS `getOpsConfig`/
      `setOpsConfig` and MCP `ops_config_get`/`ops_config_set`; Ops Hygiene tab log rotation
      card with validation, hints, compliance list and Apply now confirmation.
- [x] Generated hidden `.impila-log-rotation.yaml` Compose override in managed stack
      directories; `Stack.getComposeOptions` adds `-f main [-f user override] -f generated`
      only when the override exists, preserving env files, project name, custom compose
      filenames, existing user overrides, YAML anchors and byte-identical argv for stacks
      without rotation. Explicit non-json-file/local drivers and invalid compose are skipped
      gracefully; unsupported drivers are reported.
- [x] Generated override excluded from file APIs (hidden/reserved), snapshots and moves;
      refreshed on config changes, by the 5-minute scheduler sync and lazily before compose
      commands when the service list changed; removed when disabled or unsupported.
- [x] Explicit manual apply (`runOpsTask` task `log-rotation`) inspects
      `HostConfig.LogConfig` and recreates only non-compliant running stacks with
      `docker compose up -d` under the stack lock; skips active operations/locks, isolates
      failures, records `log-rotation` ops runs and alerts `log-rotation-failed`.
      Read-only compliance via `getOpsLogRotationStatus` (WS) and `ops_log_rotation_status`
      (MCP).
- [x] Tests: config validation/defaults, override generation (anchors, custom names, user
      overrides, invalid YAML, unsupported drivers), Compose argv, status/apply decisions,
      locks/failure isolation, disable cleanup, snapshots/moves/file visibility, WS/MCP/UI
      helpers and i18n; docs updated (BACKUP, PLAN, SPRINTS, MCP, README).

## Ops auto-sleep of idle stacks (2026-12-30)

Branch `feat/auto-sleep`.

- [x] Opt-in `autoSleep` Ops config (`enabled: false`, `idleMinutes` 5..10080 default 60),
      strict validation/round-trip via `getOpsConfig`/`setOpsConfig` and MCP
      `ops_config_get`/`ops_config_set`; per-stack `autoSleep` opt-in in `StackOpsPolicy`
      (default false, independent of update mode).
- [x] 5-minute scheduler sampling with its own in-flight guard; idle detection from
      `docker stats` (>=1 % CPU, >=1 MiB network I/O delta per sample), active gateway
      requests/streams and request counter growth; missing/failed stats, gateway signals or
      target discovery fail closed; first sample and >10 min gaps restart the window.
- [x] Stops eligible stacks with compose `stop` under the stack lock and placement lock
      namespace; skips stopped, unmanaged, missing, operation/terminal/lock-busy and active
      gateway traffic stacks; isolated failures; one `auto-sleep` ops run per action (success
      or failure) and a deduplicated `auto-sleep-failed` alert; no wake proxy (manual start).
- [x] Ops Auto-sleep tab, stack policy checkbox, activity label and en.json keys; docs
      updated (BACKUP, PLAN, SPRINTS, README).
- [x] Tests: parser, idle/activity/gateway resets, fail-closed signals, continuous window,
      gaps/restart, eligibility/skips, success/failure audit/alert/dedupe, config
      validation/round-trip, scheduler cadence/in-flight, disabled-gate reset through the
      scheduler and config save, pre-stop operation/terminal re-check and collision skip,
      legacy policy writes preserving autoSleep, client config and policy helpers.

## Ops automatic placement thresholds (2026-12-30)

Branch `feat/auto-placement`.

- [x] Opt-in `placement.auto` Ops config (`enabled: false`, `intervalMinutes` 5..1440
      default 15, `cooldownMinutes` 5..10080 default 60, `maxMovesPerRun` 1..10 default 1),
      strict validation/round-trip via WS `getOpsConfig`/`setOpsConfig` and MCP
      `ops_config_get`/`ops_config_set`; cooldown state reset on disable/config change.
- [x] Scheduler tick with its own in-flight guard and config-driven interval; sampling only
      while placement and automatic placement are enabled, disabled ticks only clear tracked
      cooldowns; manual run via step-up-protected `runOpsTask` task `placement-auto` and
      MCP `ops_run_task`.
- [x] Trigger from local Ops inventory admission thresholds (CPU/memory/disk/stacks/running
      stacks with incoming-stack projection); local source only, config per node; fail closed
      on missing/malformed inventory, missing live guard facts, old/unscoped peers, no
      candidate, invalid settings.
- [x] Only marked managed local stacks; guard/thresholds/capabilities/scopes/conflicts from
      the existing engine; skip held stack or placement locks, compose operations, terminals
      and cooldown; recompute plan under the placement lock and re-check trigger, fresh
      `placement.auto` (enabled and unchanged interval/cooldown/max moves) plus
      destination improvement before the existing gateway-aware execute internals
      (rollback/audit/alerts preserved).
- [x] Destination improvement check compares source pressure with destination pressure
      before and after adding the incoming stack (prevents ping-pong); at most
      `maxMovesPerRun` executions, 10 executable plans (non-executable stacks do not
      consume the budget; the pass rotates its starting stack) and a 60 s budget checked
      between stack evaluations.
- [x] Ops `placement` runs mark `trigger: "automatic"`; `placement-failed`/
      `placement-refused` alerts (bounded, no secrets, existing dedupe) also carry the
      trigger; successful moves record the run only, and nothing is recorded or alerted
      when nothing is over threshold or no safe move exists.
- [x] Ops Placement tab Automatic rebalancing controls (enable, interval, cooldown, max
      moves), run-now with confirmation, last automatic run status, automatic history badge,
      en.json keys; manual preview/execute unchanged.
- [x] Tests: trigger metrics over/under, opt-in/guard/missing live facts, candidate choice
      and pressure improvement/no ping-pong, cooldown/interval/max moves/evaluation cap,
      locks/operations/terminals, missing/incomplete inventory and old/unscoped peers,
      failure rollback audit/alert/cooldown, recomputed refusal, disabled reset, scheduler
      cadence/in-flight/disabled ticks, config validation/round-trip/reset, client
      form/normalization/history-summary/i18n.
- [x] Docs updated (GATEWAY, BACKUP, PLAN, SPRINTS, MCP, README, PORTS); host has no
      Docker/Go so live two-node automatic placement is fakes-only.

## P5 testing and quality follow-up (2026-12-31)

Branch `feat/p5-coverage`.

- [x] Audit of the tracked P5 plan against the current tree: Vitest node environment and
      143 spec files already existed; `stack.ts` was replaced by composition services
      tested through the compose fixture corpus; completion matching is covered in
      `src/compose/schema.spec.ts`; terminal naming helpers in `common/util-common.ts`
      had no direct specs. CI is already green on `ubuntu-latest`, `windows-latest` and
      the gateway job on current `main`, so the stale Windows cleanup follow-up was removed.
- [x] Playwright smoke (setup→login→create stack→edit YAML→deploy) evaluated and left
      open: the host has no Docker and the repo has no UI mock/dev harness, and a deploy
      is not faked without Docker. Kept as an explicit follow-up with the required
      environment; no new browser dependency was added.
- [x] Component-level tests not started: the repo has no jsdom/`@vue/test-utils`
      setup and adding it was not justified for this slice.
- [x] Shared snapshot schedule contract and validation extracted to
      `common/snapshot-schedule.ts` (types, retention bounds/defaults, time, weekday and
      strict timezone rules) and consumed by both `server/services/snapshot-jobs.ts` and
      `src/app/lib/stack-backup.ts`.
- [x] Regression fix: the browser form accepted offset timezones such as `+01:00` and
      `-05:00` (and overlong values) that the server rejects; shared validation now
      rejects them on both sides. `HH:MM` validation also rejects trailing newlines.
- [x] Tests: `common/snapshot-schedule.spec.ts` (frequency, time, weekday, retention and
      timezone boundaries), `common/util-common.spec.ts` (terminal name helpers and
      `parseDockerPort`), and client regression assertions in
      `src/app/lib/stack-backup.spec.ts`; server schedule validation specs unchanged.
- [x] Docs updated (PLAN, SPRINTS, CONTRIBUTING).
- [x] Verified: targeted specs, `pnpm test` (145 files / 1629 passed, 1 skipped),
      `pnpm lint` (0/0), `pnpm fmt:check`, `pnpm check-ts`, `pnpm build`.

## Host port inventory follow-ups (2026-12-31)

Branch `feat/ports-followups` (based on `main` at `f286145`).

- [x] Wildcard ingress overlap: single-label semantics matching Caddy/Traefik `Host()`
      (`*.example.com` matches one subdomain label, not the apex or deeper names; wildcard
      vs wildcard only when bases equal), symmetric in conflict detection with the target's
      declared host in conflict rows; applied in `findIngressConflicts`, gateway route-save
      uniqueness (routes reject wildcards), previews/drain/placement payloads and Ops UI
      helpers; backend route exclusion, disabled routes and same-stack self-exclusion kept.
- [x] Persistent inventory cache: migration v17 `port_inventory_cache` (node id, name,
      captured_at, sanitized entries/warnings/ingress JSON), 7-day TTL, max 256 nodes,
      2 MiB per node, prune on write and lazy delete on read; successful local/online
      computations upsert, failed/offline/unsupported reads never overwrite; Ops
      `getOpsPorts`/`ops_ports` serve stale last-known rows for offline/unreachable peers
      with `stale`/`capturedAt`/`ageMs`; conflict-sensitive paths remain fresh and fail
      closed; Ops Ports and stack Ops tab show a Last known badge/note with age.
- [x] Variable-driven legacy remap compatibility: new `port-remap-transfer-v1` peer
      capability; old legacy peers without it receive a source-side pre-rewritten copy
      (`literalHostPorts` writes the new host port literally into compose and updates the
      `.env` copy) with no transfer argument, so target process env cannot shadow the
      remap; capable peers keep target-side rewrite and lock validation; source files
      untouched, rollback/restart unchanged.
- [x] Tests: wildcard conflict matrix, gateway wildcard route save, preview wildcard,
      persistent cache across reopened DB, stale flags, fresh precedence, fail-closed
      preview, expiry/corrupt/prune bounds, migration/repository idempotency, literal remap
      mode, old vs capable legacy peer flows and rollback; frontend wildcard/stale helpers.
- [x] Docs: PORTS, GATEWAY, PEERING, MCP, PLAN, SPRINTS. Proxy configuration management
      documented as an intentional separate design gap.
- [x] Verified: targeted specs, `pnpm test` (147 files / 1649 passed, 1 skipped),
      `pnpm lint`, `pnpm check-ts`, `pnpm fmt:check`, `pnpm build` (host has no Docker/Go;
      legacy peer flows are fakes-only).

## Gateway two-node e2e harness (2026-12-31)

Branch `feat/gateway-e2e`.

- [x] `e2e/gateway/`: Docker Compose harness with two Impila nodes on separate
      Docker-in-Docker daemons (the managed gateway project name is fixed, so one
      host daemon cannot run both gateways), a pinned Pebble ACME server with
      runtime-generated TLS material, runtime image loading, timeout-bounded
      orchestration and compose/log cleanup.
- [x] Orchestrator: scripted setup/login, invite pairing with gateway
      capabilities, backend/entry publication across nodes, a local hostname
      route, ACME HTTP-01 through Pebble, certificate inventory/replication,
      HTTPS content/HSTS/certificate checks, HTTP 308 redirect and a backend
      non-exposure check.
- [x] `.github/workflows/gateway-e2e.yml`: BuildKit-cached Impila and gateway
      image builds with the harness on `ubuntu-latest`; triggers on
      `workflow_dispatch`, release tag pushes (`v*`/bare semver) and
      path-filtered gateway/harness pull requests; uploads logs on failure.
- [x] Docs: `e2e/gateway/README.md` (architecture, requirements, coverage and
      remaining manual checks), `docs/GATEWAY.md`, `README.md`, `docs/PLAN.md`.
- [x] Review follow-ups: main CI startup smoke (`scripts/startup-smoke.mjs`
      after the build), gateway-e2e path filters for `server/runtime.ts` and
      `server/runtime-singleton.ts`, `E2E_TMP` broad-path guards with a unique
      disposable `run.*` directory, logs-only failure artifacts (no image tar
      or TLS key), a same-repository fork guard for the privileged job and a
      three-part bare tag glob.
- [x] Verified: GitHub Actions run
      https://github.com/kele23/impila.dev/actions/runs/52885195933 (success,
      2m2s, commit 94d0479): harness PASS with Pebble-issued certificates
      (`CN=Pebble Intermediate CA`, shared in both stores), HTTPS body
      `node-a` through the entry gateway and `node-b` on the local route, 308
      redirects and HSTS, and backend non-exposure. `pnpm test` (147 files /
      1650 passed, 1 skipped), `pnpm lint`, `pnpm fmt:check`, `pnpm check-ts`,
      `pnpm build`, Node.js CI and `json-yaml-validate` are green. The harness
      also exposed a production startup crash fixed in 057acf6: Runtime pruned
      auth sessions before opening SQLite. Host has no Docker daemon, so local
      execution was not possible.

## Open follow-ups (as of 2026-12-31)

- [ ] Gateway phase 3 remaining limits: sticky sessions, static TLS for backend/entry
      routes, autoscaling and gateway hostnames in Ops ingress inventory (balancer-aware
      drain/move, opt-in placement and automatic placement are implemented).
- [x] P2 Dockge-aware completion frontend: admin Console page (`/console`) hosting the privileged host console with `TerminalConsole mode="console"`; Tab popup fed by the landed `terminalSuggest` backend (stacks/services/compose subcommands), conservative input-line/continuation/alternate-screen tracking, repeat-safe input, native Tab fallback, inline anchored accessible popup and the `completion.*` i18n namespace; completion is restricted to the host console (container/combined/log terminals send Tab natively) with foreground-process-group and shared-terminal fallback (PR #48).
- [ ] P5 browser smoke: Playwright setup→login→create stack→edit YAML→deploy remains
      open; needs a Docker-capable host plus an in-repo UI mock/dev harness (no deploy is
      faked). Vue component tests would also need jsdom/`@vue/test-utils`.
- [x] MCP settings tools: `settings_get` (read) and `settings_update` (admin) with redaction, allowlist, audit details and local-only peer gating.
- [x] Ops: scheduled automatic placement (see the Ops automatic placement thresholds section).
- [x] Rebranding: outlined wordmark (kit lockups, brand sheet, app `BrandWordmark`, site `Wordmark`; no live text or web font).
- [ ] Proxy configuration management (editing Traefik/Caddy labels, gateway routes or TLS rather than reporting them) remains a separate, larger design gap requiring its own design document; not part of the port-inventory follow-ups.
