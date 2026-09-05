# DESIGN.md — Design system (v0 draft, pending owner review)

Dark-first single theme for the Dockge fork. Tokens are declared once in
`frontend/src/style.css` under Tailwind v4 `@theme` and consumed everywhere else
via utilities or CSS variables. No arbitrary values in components.

## Principles
1. **Dark-first**: `color-scheme: dark` globally; light mode is deferred and out of scope for now.
2. **Density**: this is an ops tool; compact spacing, monospace for anything machine-facing (stack paths, container ids, YAML, terminal).
3. **One accent**: sky/cyan family (keeps brand affinity with upstream). Semantic colors are reserved for state, never decoration.
4. **Terminal parity**: the xterm theme is derived from the same tokens — the console must not look like a foreign app.

## Color tokens (@theme)

| Token | Value | Usage |
|---|---|---|
| `--color-canvas` | `oklch(17.8% 0.02 250)` ≈ #0b0f14 | page background |
| `--color-surface` | `oklch(21.4% 0.022 250)` | cards, shadow-box, panels |
| `--color-raised` | `oklch(25.6% 0.024 250)` | hover states, inputs, modals |
| `--color-line` | `oklch(31% 0.028 250)` | borders, dividers |
| `--color-ink` | `oklch(93% 0.01 250)` | primary text |
| `--color-ink-muted` | `oklch(68% 0.02 250)` | secondary text, icons |
| `--color-accent` | `oklch(78% 0.13 225)` | links, focus rings, active nav |
| `--color-accent-strong` | `oklch(68% 0.15 225)` | primary buttons |
| `--color-ok` | `oklch(77% 0.16 165)` | running/healthy |
| `--color-warn` | `oklch(82% 0.16 85)` | exited/degraded |
| `--color-err` | `oklch(66% 0.2 20)` | stopped/errors, destructive |
| `--color-danger` | `#f43f5e` | destructive fills, lost-connection banner |
| `--color-hover` | `#18222f` | row hover (between surface and raised) |
| `--color-field` | `#0d1522` | inputs, port chips |
| `--color-subtle` | `#6b7c91` | tertiary text, section labels |
| `--color-on-accent` | `#052031` | text/icon placed on accent fills |

xterm palette (16 ANSI slots) maps to the same families; terminal background =
`--color-canvas`, selection = accent @ 30%.

## Typography
- UI: system sans stack (`-apple-system, "Segoe UI", Roboto, sans-serif`).
- Mono: JetBrains Mono (already bundled via `@fontsource/jetbrains-mono`).
- Scale: 12 / 13 (body) / 14 (terminal default) / 16 / 20 / 28 px.
- Units: rem for anything that scales (sizes, spacing, radii), em for font-relative
  padding (chip/button), px only for hairline borders/focus rings and the pill
  radius, with the reason stated at the declaration. Tailwind scale utilities
  preferred; arbitrary values stay on the rem scale (`w-[20rem]`, not px).

## Spacing & radii
- Spacing: Tailwind default 4px scale; page gutter 16px, card padding 20px, terminal padding 8px.
- Radii: `--radius-card: 0.75rem`, `--radius-control: 0.5rem`, `--radius-pill: 999px` (intentional pill), `--radius-row: 0.375rem` (list rows/nav pills), `--radius-menu: 0.625rem` (dropdowns), `--radius-tab: 0.25rem` (badges inside titles).

## Bootstrap migration policy
Tailwind v4 `@import "tailwindcss"` includes Preflight, which would reset every
Bootstrap component still in place. During the transition the entry CSS imports
only `theme` and `utilities` layers (no preflight). Legacy pages keep Bootstrap
classes; migrated pages use Tailwind utilities only. Never mix token-based
styling into a Bootstrap component; replace it wholesale instead.

## Interaction
- All destructive actions (down, delete stack) go through the Confirm dialog and keep an
  explicit disabled state while in-flight.
- Keyboard: `Ctrl+K` command palette (Sprint 3+), `Ctrl+F` search inside terminal output,
  `Esc` closes overlays. Tab = shell completion in the console (server-side readline).
