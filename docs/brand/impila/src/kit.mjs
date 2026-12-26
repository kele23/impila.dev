// impila identity kit — shared helpers. Geometry comes read-only from the approved Offset Panes mark.
import { MARKS, PALETTES } from '../../src/marks.mjs';

export const mark = MARKS.find((m) => m.slug === 'offset-panes');
export const INLINE = { ink: 'currentColor', accent: 'var(--mark-accent, currentColor)' };
export const MONO = { ink: 'currentColor', accent: 'currentColor' };
export const ICON_SCALE = 0.70; // final icon mark scale; the approved mark geometry is untouched
export const TRACKING = -0.035;
export const WORDMARK_PARTS = [['impil', 500], ['a', 700]];
export const WM_WIDTH_36 = 86.48; // measured in Chromium at 36 px, tracking -0.035em
export const FONT_STACK = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Liberation Sans', Arial, sans-serif";

let uidCounter = 0;
export function nextUid(prefix = 'i') { return `${prefix}${++uidCounter}`; }

export function markSvg(size, { colors = INLINE, uid = nextUid('mark'), label = '', className = '', xmlns = true } = {}) {
  return `<svg${xmlns ? ' xmlns="http://www.w3.org/2000/svg"' : ''} viewBox="0 0 48 48" width="${size}" height="${size}"${className ? ` class="${className}"` : ''}${label ? ` role="img" aria-label="${label}"` : ' aria-hidden="true"'}>${mark.draw({ ...colors, uid })}</svg>`;
}

export function wordmarkHtml(className = '') {
  return `<span class="wm${className ? ' ' + className : ''}">` + WORDMARK_PARTS.map(([t, w]) => `<span class="w${w}">${t}</span>`).join('') + `</span>`;
}

export function wordmarkTsps() {
  return WORDMARK_PARTS.map(([t, w]) => `<tspan font-weight="${w}">${t}</tspan>`).join('');
}

const TILES = {
  dark: { fill: '#101720', line: '#23303d', ink: '#e6edf3', accent: '#4cc2ff' },
  light: { fill: '#ffffff', line: '#d9e1ea', ink: '#0f1720', accent: '#0a7ea4' },
  accent: { fill: '#4cc2ff', line: null, ink: '#052031', accent: '#052031' },
  'accent-square': { fill: '#4cc2ff', line: null, ink: '#052031', accent: '#052031', square: true },
};

export function appIconBody(theme, uid = nextUid('icon')) {
  const t = TILES[theme];
  const pad = 24 - 24 * ICON_SCALE;
  const tile = t.square
    ? `<rect width="48" height="48" fill="${t.fill}"/>`
    : `<rect x="0.5" y="0.5" width="47" height="47" rx="10.5" fill="${t.fill}"${t.line ? ` stroke="${t.line}"` : ''}/>`;
  return tile + `<g transform="translate(${pad.toFixed(3)} ${pad.toFixed(3)}) scale(${ICON_SCALE})">${mark.draw({ ink: t.ink, accent: t.accent, uid })}</g>`;
}

export function appIconSvg(theme, { size = 512, uid = nextUid('icon'), label = '', className = '', xmlns = true } = {}) {
  return `<svg${xmlns ? ' xmlns="http://www.w3.org/2000/svg"' : ''} viewBox="0 0 48 48" width="${size}" height="${size}"${className ? ` class="${className}"` : ''}${label ? ` role="img" aria-label="${label}"` : ' aria-hidden="true"'}>${appIconBody(theme, uid)}</svg>`;
}

// Live-text lockup. Production note: outline the wordmark before release.
export function lockupSvg(theme, { inline = false, mono = false, kind = 'horizontal', uid = nextUid('lk'), label = '' } = {}) {
  const pal = mono ? MONO : inline ? { ink: 'currentColor', accent: 'var(--mark-accent, currentColor)' } : PALETTES[theme];
  const textFill = inline || mono ? 'currentColor' : pal.ink;
  const a11y = label ? ` role="img" aria-label="${label}"` : '';
  if (kind === 'stacked') {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 132 100" width="132" height="100"${a11y}>` +
      `<g transform="translate(42 6)">${mark.draw({ ink: pal.ink, accent: pal.accent, uid })}</g>` +
      `<text x="66" y="87" text-anchor="middle" font-family="${FONT_STACK}" font-size="32" letter-spacing="-1.12" fill="${textFill}">${wordmarkTsps()}</text>` +
      `</svg>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 64" width="160" height="64"${a11y}>` +
    `<g transform="translate(4 13) scale(0.791667)">${mark.draw({ ink: pal.ink, accent: pal.accent, uid })}</g>` +
    `<text x="52" y="45" font-family="${FONT_STACK}" font-size="36" letter-spacing="-1.26" fill="${textFill}">${wordmarkTsps()}</text>` +
    `</svg>`;
}
