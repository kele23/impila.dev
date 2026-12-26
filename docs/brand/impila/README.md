# impila — final identity kit (impila × Offset Panes)

Owner-locked: name **impila** (lowercase wordmark), site **impila.dev**, mark **Offset Panes**. Direction A — Console. Design assets only; nothing is wired into the Dockge fork and no repository file was touched. Prepared 2026-12-26.

## Start here

| File | What it is |
|---|---|
| `brand-sheet.png` | Final brand sheet, 1600 × 3260: hero lockup, mark/lockups, icon + favicon comparisons, clearspace, usage and production notes, in dark and light. |
| `brand-sheet.html` | Source sheet: inline SVG, CSS, local JetBrains Mono. |
| `svg/` | 15 standalone SVGs (manifest below). |
| `favicon/` | PNG exports at 16 / 24 / 32 / 48 / 180 / 512. |
| `fonts/` | JetBrains Mono 400/500/600 (latin woff2) + licence, copied from the repo's bundled `@fontsource/jetbrains-mono`. |
| `src/` | Shared helpers, SVG builder, sheet builder, favicon exporter, render + QA scripts. |
| `renders/` | QA crops, favicon proof, SVG asset proof and layout metrics. |

## Wordmark

- **Name:** `impila`, always lowercase. Italian imperative of *impilare*, “to stack”.
- **Family:** Console system sans stack: `-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Liberation Sans", Arial, sans-serif`. No web font is added.
- **Weight:** `impil` in 500, `a` in 700 — the same root/ending contrast used for the Italian verbs in the naming sheet, and consistent with the original `compose | dock` split.
- **Tracking:** `-0.035em` for the lockups. The 176 px hero opens slightly to `-0.04em` for display.
- **Lockup files:** live text with the stack above (36 px wordmark in `svg/lockup-*.svg`, 32 px in `svg/lockup-stacked-*.svg`). Measured width at 36 px: 86.48 px.
- **Production:** outline the wordmark (convert text to paths) before launch. Live SVG text will render with different widths on macOS, Windows and Linux. Custom lettering is optional; the system sans is strong enough to ship as-is once outlined.
- **Open question:** whether to keep the `impil | a` weight contrast or move to uniform 500 for the final lockup. The kit uses the split; it is a single style change if the owner prefers uniformity.

## Mark

- **Offset Panes 04**, geometry unchanged from the approved mark: 48-unit grid, three 27 × 14 panes stepping 6 × 10, 2.4-unit cut gaps, accent front pane.
- Source of truth: `../src/marks.mjs` (`offsetPanes`). This kit imports it; no mark path was edited.
- **No 16 px optical correction was needed.** At 16 px the one-color and two-tone marks still read as a stack. The icon tile uses the mark at **70 %** (the earlier concept sheet used 64 %); this is an icon-composition choice, not a geometry change, and keeps the 16–32 px favicon clearer.

## Icon recommendation

- **Accent tile is the default** for favicon, PWA and app icon. At 16–32 px it keeps contrast on both light and dark browser chrome, and the full accent field carries the mark's single accent into the tab.
- **Surface tile is the in-product option.** It is quieter and sits naturally inside Console chrome, but it is not the favicon default.
- Accent tile: `#4cc2ff` field, mark in on-accent `#052031` (8.33:1). Surface tile: dark `#101720` with `#23303d` line, light `#ffffff` with `#d9e1ea` line.
- Favicon PNGs are exported from the accent tile. A 64 %-vs-70 % mark-scale test at 16 / 24 / 32 px led to the 70 % icon setting.

## Files in detail

`svg/` (15 files):
- `mark-dark.svg`, `mark-light.svg`, `mark-mono.svg`, `mark-inline.svg`
- `lockup-dark.svg`, `lockup-light.svg`, `lockup-inline.svg`, `lockup-mono.svg` — horizontal mark + lowercase `impila`
- `lockup-stacked-dark.svg`, `lockup-stacked-light.svg`, `lockup-stacked-inline.svg` — optional stacked lockup
- `app-icon-dark.svg`, `app-icon-light.svg`, `app-icon-accent.svg` — rounded tile, 48-unit, 512 px export
- `app-icon-accent-square.svg` — bonus full-bleed square source for the 180 / 512 exports and maskable PWA use

How the SVG colour variants work:
- `*-dark.svg` / `*-light.svg` carry explicit palette colours and transparent backgrounds.
- `*-inline.svg` use `currentColor` for ink and `var(--mark-accent, currentColor)` for the accent. Inline them and set `color` and `--mark-accent` on a host; with `--mark-accent` unset they fall back to one color.
- `mark-mono.svg` / `lockup-mono.svg` use only `currentColor`.

`favicon/` (6 PNGs):
- `favicon-16.png`, `favicon-24.png`, `favicon-32.png`, `favicon-48.png` — rounded accent tile, RGBA (transparent corners).
- `favicon-180.png`, `favicon-512.png` — full-bleed accent square, opaque RGB, for Apple touch / PWA masks.
- Export logic: `src/export-favicons.cjs` (Playwright, already installed). A `.ico` is not included; generate one from the 16/32/48 PNGs if the deployment needs it.

`fonts/`: `jetbrains-mono-latin-400-normal.woff2`, `-500-normal.woff2`, `-600-normal.woff2`, `LICENSE.txt`.

`src/`: `kit.mjs` (mark, wordmark, icon helpers), `build-assets.mjs`, `build-sheet.mjs`, `brand-sheet.css`, `export-favicons.cjs`, `render-sheet.cjs`, `svg-qa.cjs`.

`renders/`: `sheet-header.png`, `sheet-lockups.png`, `sheet-icon.png`, `sheet-usage.png`, `sheet-footer.png`, `favicon-qa.png`, `svg-qa.png`, plus the JSON/text metrics.

## Usage at a glance

- **Clearspace:** x = ¼ of the mark's width; keep x clear on all sides of the mark or lockup. Scale x with the mark.
- **Minimum sizes:** mark 16 px digital / 8 mm print; use the horizontal lockup down to a 20 px wordmark, then switch to the mark alone.
- **Casing:** `impila` only. Never `Impila` or `IMPILA` in the wordmark.
- **Do not** rotate, skew, recolor or recompose the mark; the front pane stays accent. Do not re-type, add effects to, or outline the lockup; use the supplied files.
- **Icon:** accent tile for favicon/PWA/app icon; surface tile in-product. Keep the supplied tile geometry and colours.

## Checks performed

- **Brand sheet:** 1600 × 3260; `scrollWidth` 1600; no horizontal overflow, no elements beyond the viewport, no clipped boxes, no duplicate IDs, no console/page errors; all three JetBrains Mono weights loaded.
- **SVG assets:** 15/15 parse; 10 standalone image references load in the asset sheet; no bbox exceeds its viewBox; lockup text fits at 140.7 of 160 units, stacked at 105.8 of 132; inline SVGs re-color correctly on dark and light hosts; mono SVGs inherit `currentColor`.
- **Favicon PNGs:** dimensions confirmed 16 / 24 / 32 / 48 / 180 / 512; 16–48 are RGBA (color type 6) and 180/512 are RGB (color type 2); the 16 / 24 / 32 / 48 files were inspected at native size and at 8× / 6× / 5× / 3× nearest-neighbour zoom on dark and light.
- **Icon legibility:** accent tile vs surface tile and 64 % vs 70 % mark scale tested at 16 / 24 / 32 px; accent tile is visibly stronger on both themes at 16 px and the 70 % mark is clearer.
- **Contrast:** accent tile mark `#052031` on `#4cc2ff` 8.33:1; on the sheet tokens ink/canvas 16.27 dark and 16.81 light, accent/canvas 9.58 dark and 4.32 light.
- **Scope:** every asset is flat vector; no new dependencies; repo untouched; no commits.

## Production caveats

- The SVG lockups contain **live text**; outline them before shipping. If the wordmark is ever set in a different font, the widths in `kit.mjs` (`WM_WIDTH_36`) and the lockup viewBoxes must be re-measured.
- `impila.dev` appears on the sheet as text; it is not linked and no DNS/site work is implied.
- 180 / 512 PNGs are full-bleed squares, not rounded; this is intentional for Apple/PWA masking. A rounded 512 can be derived from `app-icon-accent.svg` if a store requires one.
- The earlier naming comparison sheets remain in `/tmp/rebranding/` for background only (`naming-offset-panes.png`, `naming-offset-panes-all.png`); the owner has locked `impila`.

---

Written by an AI agent on behalf of @kele23
