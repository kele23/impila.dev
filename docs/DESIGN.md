# DESIGN.md — Design system (Direction A: Console)

Refined ops console (VS Code-like): dense, technical, flat and sharp. One cyan accent used
sparingly, 1px hairlines, small radii, no soft shadows. Dark-first with a real light theme.
Brand: **impila** (always lowercase), site [impila.dev](https://impila.dev), mark **Offset
Panes**. The identity kit (brand sheet, mark/lockup SVGs, favicon PNGs, icon sources) lives in
[`docs/brand/impila/`](./brand/impila/) and is tracked with the repo.
The new app lives in `src/app/`; tokens are CSS custom properties switched through
`html[data-theme="dark"|"light"]` (dark default) and mapped to Tailwind v4 utilities with
`@theme inline` in `src/app/styles.css`. The legacy frontend tree was removed in the Nitro
restructuring.

## Tokens (`src/app/styles.css`)

| Token | Dark | Light | Usage |
|---|---|---|---|
| `--canvas` | `#0b0f14` | `#f5f7fa` | page background |
| `--surface` | `#101720` | `#ffffff` | panels, top bar, tables, cards |
| `--raised` | `#16202b` | `#eef2f6` | hover, quiet chips, raised controls |
| `--line` | `#23303d` | `#d9e1ea` | 1px hairlines, borders, dividers |
| `--ink` | `#e6edf3` | `#0f1720` | primary text |
| `--muted` | `#8b9bad` | `#5b6b7d` | secondary text, labels |
| `--subtle` | `#7c8da2` | `#5f6d7e` | hints, tertiary text, separators |
| `--accent` | `#4cc2ff` | `#0a7ea4` | brand, links, focus, active, primary button |
| `--accent-hover` | `#6fd3ff` | `#096a8a` | primary button hover |
| `--on-accent` | `#052031` | `#ffffff` | text/icons on accent fills |
| `--accent-soft` | `rgba(76,194,255,.12)` | `rgba(10,126,164,.10)` | soft accent/selection fills |
| `--ok` / `--ok-soft` | `#3fb950` / `rgba(63,185,80,.14)` | `#1a7f37` / `rgba(26,127,55,.12)` | running/healthy/success |
| `--warn` / `--warn-soft` | `#d29922` / `rgba(210,153,34,.14)` | `#9a6700` / `rgba(154,103,0,.12)` | warnings/update/stopped |
| `--err` / `--err-soft` | `#f85149` / `rgba(248,81,73,.14)` | `#cf222e` / `rgba(207,34,46,.10)` | errors/destructive/exited |
| `--field` | `#0d1522` | `#f8fafc` | input background |

Derived helpers: `--raised-2` (active), `--line-soft` (row dividers), `--accent-line` /
`--ok-line` / `--warn-line` / `--err-line` (chip hairlines), `--sel` (selected explorer row),
`--backdrop` (modal overlay), `--shadow-dropdown` (dropdown/modal minimum only).

Radii: panels/cards/tables `0.375rem` (6px), controls/fields/rows/chips `0.25rem` (4px),
`999px` pills only for the top-bar node selector/update pills. Shadows: none on panels/rows; only dropdowns
and modals use `--shadow-dropdown`.

Fonts: system sans UI (`--font-sans`) + JetBrains Mono (`--font-mono`, `@fontsource/jetbrains-mono`)
for machine values (paths, images, ports, YAML, terminal). Base UI 13px, line-height 1.45;
stack title 18px semibold; dashboard title ~24px; section labels 11px uppercase letter-spaced muted.

Theme persistence: `localStorage.theme` = `dark` | `light` | `system` (legacy `auto` migrates to
`system`); `system` follows `prefers-color-scheme` and reacts to changes. `#theme-color` meta
(dark `#0b0f14`, light `#f5f7fa`) and `color-scheme` update on every change. `initTheme()` runs
before mount (`stores/theme.ts`). Top-bar control: segmented sun/moon desktop, compact icon
toggle at <=900px; the user menu exposes Dark/Light/System.

## Layout / IA (Direction A)
- Top bar: 44px (48px mobile), flat `surface` with a 1px bottom hairline. Left: brand lockup
  (Offset Panes mark + lowercase `impila` wordmark, links to Dashboard) and a breadcrumb
  (`Dashboard`, or `Stacks / <stack>` with `Stacks` linking to `/stacks`). No nav pills and
  no mobile bottom nav. Right cluster:
  node selector pill (opens the node selector), update pill (desktop only), segmented theme switch
  (icon toggle on mobile), avatar menu.
- Mobile (<768px for layout, top bar compacts at <=900px): brand + node selector + theme icon +
  avatar; breadcrumb and update pill are hidden. Content gutters 20–24px desktop, 12–14px mobile.
- Stacks workspace keeps the 264px explorer inside `StacksLayout` (stacks worker), not in the shell.
- Routes: `/` dashboard, `/nodes` nodes (local identity, pairing, peers), `/stacks` index,
  `/stacks/:name` detail (query `tab` worker-owned);
  catch-all redirects to `/`. Auth/setup gating is state-based in `App.vue` (no router guards);
  `/setup` is not a route. Dashboard provides a link to `/stacks`.
- User menu: signed-in label, Nodes link, theme mode (Dark/Light/System), Logout. No dead links.

## Components (`src/app/components/ui`)
`BaseButton` (4px radius; 30px desktop / 40px mobile; variants primary|secondary|ghost|danger;
`size`, `loading`, `block`, `icon`), `BaseIconButton` (30–32px desktop, 40px mobile),
`BaseCard` (flat 6px panel; `padding`; `.panel` alias class), `BaseBadge` (4px soft-tinted chip
with 6px dot; tones neutral|ok|warn|err|accent; `mono`), `BaseInput` / `BaseSelect` (4px radius,
field background, accent focus ring), `BaseField`, `BaseTabs` (2px accent underline, count chip),
`BaseModal` (flat 6px panel, minimal overlay), `BaseConfirmHost`, `BaseToastHost` (flat bottom
center), `BaseSpinner`, `BaseEmptyState`, `ThemeSwitch`, `Icon` (inline SVG from `icons.ts`),
`BrandMark` (Offset Panes: three 27 × 14 panes stepping 6 × 10 on a 48-unit grid, 2.4-unit cut
gaps, ink panes + accent front pane, theme-aware through `--ink`/`--accent`, unique mask ids
per instance), `BrandWordmark` (outlined lowercase `impila` paths; no live text, no font
dependency) and `BrandLockup` (mark + wordmark: `impil` 500, `a` 700, tracking -0.035em,
wordmark 0.95× the mark size, gap 0.27×). Mark-only is used below a 20px wordmark (boot screen). Buttons/badges/fields/rows use 4px radii; tables/panels
use 6px. Section labels use `.label` / `.section-label`; machine values use `.mono`.

Interaction: destructive actions use `confirm()` (promise-based) with a disabled/loading state;
`Esc` closes overlays; focus-visible rings use accent; semantic buttons/labels/aria-labels.

## i18n
All static UI strings go through vue-i18n keys (`$t` in templates; `useI18n`/`translate` in
scripts). New strings live in `src/lang/en.json` under the app namespaces
(`appShell`, `auth`, `dashboard`, `stacks`, `editor`, `terminalView`, `nodes`); the former app-local
fragments were merged into that catalogue, and the pre-existing `terminal` key (label
"Terminal") is preserved. Locale comes from `localStorage.locale` / `navigator.language`,
loaded from `src/lang/<locale>.json`, fallback `en`.

## Module layout
All Vue UI lives in `src/app/`; static translations live in `src/lang/*.json`. Shared client
modules kept outside the app subtree: `src/compose/{schema,diagnostics,format}.ts` (+ vendored
`compose-spec.json`), `src/monaco-setup.ts` and `src/util-hoststats.ts`. Shared client/server
code lives in `common/`. The legacy Bootstrap/SCSS frontend tree was removed; Tailwind v4 with
preflight is imported in the app entry only.

## Brand assets

- **Mark:** Offset Panes — 48-unit grid, three 27 × 14 panes stepping 6 × 10, 2.4-unit cut
  gaps. The front pane is always accent; it is never rotated, skewed or recomposed.
- **Wordmark:** lowercase `impila`, outlined vector paths with no live text and no web font
  (`impil` 500 + `a` 700, tracking -0.035em). The kit's outlines come from Liberation Sans
  Regular/Bold; app (`BrandWordmark`) and site (`Wordmark`) inline the same paths.
  Use the mark alone below a 20px wordmark.
- **Colour:** mark ink = `--ink`, front pane = `--accent` (dark `#4cc2ff`, light `#0a7ea4`),
  so the mark follows the theme without separate assets.
- **Icons:** accent tile is the default favicon/PWA/app icon — `#4cc2ff` field with the mark
  in `#052031`; 180/192/512 exports are full-bleed squares for Apple/PWA masking.
  `public/` holds `icon.svg` (rounded accent tile), `favicon.ico`
  (16/24/32/48), `favicon-32.png`, `apple-touch-icon.png` (180),
  `icon-192x192.png`/`icon-512x512.png`, and the impila `manifest.json`
  (`theme_color`/`background_color` #0b0f14).
- **Site:** https://impila.dev. The wordmark is outlined in the kit, app and site.
  Environment variables use the `IMPILA_*` prefix. Compatibility identifiers kept:
  `data/dockge.db`, `x-dockge` YAML key and `isManagedByDockge` API field.
