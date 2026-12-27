# PLAN.md — index

Durable scope lives here; working micro-plans live in untracked
`../plans/<scope>-<topic>.md` — one file per unit of work, atomic `- [ ]`
steps with a status line when done, deleted once complete and summarized in
SPRINTS.md. The public repository is https://github.com/kele23/impila.dev and issues are
tracked there; untracked plans stay as working notes.

| Scope | Working plan (untracked) | Status |
|---|---|---|
| P1 terminal | — (done → SPRINTS.md) | **done, in production** |
| Console permissions | — (done → SPRINTS.md) | **done, promoted** |
| P2 Dockge-aware completion | ../plans/p2-dockge-completion.md | not started |
| P3 compose editor assist | ../plans/p3-compose-editor.md | step 1 done: schema completion (pure module, vitest 11/11) |
| P4 UI restyle | ../plans/p4-ui-restyle.md | superseded by the frontend rewrite (core screens replaced in Direction A) |
| Frontend rewrite — core screens | ../plans/frontend-rewrite.md | **core done (2026-12-26)**: new Vue app (Direction A, dark+light), dashboard, stacks workspace/detail, compose editor, terminal/logs; remaining screens are follow-up |
| Backend on Nitro v3 + folder restructure | ../plans/backend-nitro-restructure.md | **done (2026-12-26)**: Nitro v3 (Vite plugin, single entry, `.output`), native WebSocket RPC replacing Socket.IO, node:sqlite greenfield DB, root layout, legacy removed; see docs/SPRINTS.md |
| MCP backend + client auth | ../plans/mcp-server.md | **v1 + node routing + OAuth 2.1 implemented (2026-12-27)**: stateless Streamable HTTP `/mcp`, hashed PAT auth with read/write/admin scopes, 26 stack/file/container/node tools, optional `node` parameter over the encrypted peer tunnel (`mcpCall`), token modal, rate limits + audit; **OAuth 2.1**: RFC 9728/8414 metadata, DCR, PKCE authorization code + rotating refresh tokens, consent page, revocation and resource-bound access tokens; settings tools remain a follow-up |
| Master-master peer mesh | ../plans/peering.md | **phase 1 implemented (2026-12-26)** on feat/peer-mesh: node identity, passwordless invite pairing with SAS, application-encrypted persistent tunnel, per-peer scopes/revocation, browser RPC and Nodes UI; **phase 2 implemented (2026-12-27)**: signed UDP LAN discovery, QR pairing, nearby nodes and env/CLI auto-pair; **phase 3 implemented (2026-12-27)**: browser file and compose editing over the peer tunnel; **cross-node stack move** added (stop source, import/start target, remove source, migrate tags) with opt-in **copyData** streaming of files/folders under the stack directory (1 GiB / 5000 entries; named volumes, images and absolute binds still stay); MCP `node` routing implemented; see docs/PEERING.md |
| Rebranding (name + logo + rename) | ../plans/rebranding.md | **implemented (2026-12-26)** on feat/rebranding-impila: name `impila`, domain `impila.dev`, mark Offset Panes; assets/UI/i18n/backend strings/docs done; Docker registry rename + outlined wordmark open |
| P5 quality | ../plans/p5-quality.md | bootstrap done (vitest); coverage pending |
| Security hardening (pentest + 2FA review) | ../plans/security-hardening.md | **hardening pass implemented (2026-12-27)**: JWT expiry/rotation/RPC+CLI session reset, console kill-switch input denial/termination, login and public-auth per-IP rate limits, admin-only audit log, legacy TOTP lockout removed (passkeys are MFA), MCP trust-proxy-aware IP, passkey session binding, security headers, deployment guide in docs/HARDENING.md; universal admin step-up and per-session denylist remain follow-ups |
| Stack snapshots and backups | docs/BACKUP.md (design, tracked) | **phase A implemented (2026-12-27)** on feat/backup-snapshots: stack snapshot = stack directory files + declared named volumes, stored as manifest + parts with sha256; local or paired-node backup store over the encrypted peer tunnel (admin scope), manual create/list/restore-to-new-stack/delete via stack UI, agent RPCs and MCP tools (`stack_snapshot_*`); stack stopped during capture, checksums verified on restore, cleanup on failure. **Phase B implemented (2026-12-27)** on feat/backup-schedules (stacked): per-stack daily/weekly schedules with IANA timezones, retention (last N + daily/weekly/monthly), SQLite run history (migration v7), `snapshotJob` progress events, backup status badges, schedule UI, WS/MCP tools (`stack_snapshot_schedule_*`, `stack_snapshot_runs`). **Phase C implemented (2026-12-27)** on feat/backup-migration (stacked): peer capabilities (migration v8), volume-preserving moveStack v2 (staged snapshot, checksum verify, keepSource clone, cleanup, `moveProgress`), `migrationRestore` peer event, admin node drain with dry-run, MoveStackModal clone/progress and NodeDrainModal, MCP `stack_move`/`node_drain`. **Phase D implemented (2026-12-27)** on feat/backup-ops (stacked): ops config and generic webhook alerts with history/dedupe/retries, per-stack notify/update/heal policies with pre-update local snapshot and in-place rollback, opt-in prune hygiene, local+peer capacity inventory, admin `/ops` page, admin WS events and MCP tools (`ops_*`), peer `nodeInventory` admin event, SQLite migration v9 for `alert_event`/`ops_run`. Telegram/email channels, automatic placement thresholds, log rotation and auto-sleep remain follow-ups |

Hard invariants (from AGENTS.md): pnpm only; English everywhere except i18n;
user-facing strings via vue-i18n namespaced keys with `en` fallback; Tailwind
v4 tokens per DESIGN.md (preflight active in the new app); TS strict/ESM.
Upstream compatibility: the stack-on-disk format must keep working with
vanilla Dockge.
