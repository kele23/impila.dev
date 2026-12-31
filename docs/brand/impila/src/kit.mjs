// impila identity kit — shared helpers. Geometry comes read-only from the approved Offset Panes mark.
import { MARKS, PALETTES } from '../../src/marks.mjs';
import { WORDMARK_OUTLINE } from './wordmark-data.mjs';

export const mark = MARKS.find((m) => m.slug === 'offset-panes');
export const INLINE = { ink: 'currentColor', accent: 'var(--mark-accent, currentColor)' };
export const MONO = { ink: 'currentColor', accent: 'currentColor' };
export const ICON_SCALE = 0.70; // final icon mark scale; the approved mark geometry is untouched
export const TRACKING = WORDMARK_OUTLINE.trackingEm;
export const WORDMARK_PARTS = WORDMARK_OUTLINE.parts.map((p) => [p.text, p.weight]);
export const WM_WIDTH_36 = +((WORDMARK_OUTLINE.widthUnits / WORDMARK_OUTLINE.unitsPerEm) * 36).toFixed(2);
export const FONT_STACK = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Liberation Sans', Arial, sans-serif";

const fmt = (n) => {
  const v = Math.round(n * 100000000) / 100000000;
  return Object.is(v, -0) ? '0' : String(v);
};

// Outlined wordmark paths (lowercase impila, impil 500 + a 700, tracking -0.035em). The geometry
// comes from the committed wordmark-data.mjs, generated from Liberation Sans by outline-wordmark.mjs.
export function wordmarkGroup(fill = 'currentColor', { x = 0, y = 0, size = 36, anchor = 'start' } = {}) {
  const scale = size / WORDMARK_OUTLINE.unitsPerEm;
  const dx = anchor === 'middle' ? -WORDMARK_OUTLINE.widthUnits / 2 : 0;
  return `<g transform="translate(${fmt(x)} ${fmt(y)}) scale(${fmt(scale)})${dx ? ` translate(${fmt(dx)} 0)` : ''}" fill="${fill}">` +
    WORDMARK_OUTLINE.parts.map((p) => `<path data-weight="${p.weight}" d="${p.d}"/>`).join('') +
    `</g>`;
}

// Standalone inline wordmark (line box = 1em, baseline matches the live text it replaces).
export function wordmarkSvg({ className = '', label = '', xmlns = false } = {}) {
  const { unitsPerEm, widthUnits, lineBox, parts } = WORDMARK_OUTLINE;
  return `<svg${xmlns ? ' xmlns="http://www.w3.org/2000/svg"' : ''}${className ? ` class="${className}"` : ''} viewBox="0 0 ${widthUnits} ${unitsPerEm}"${label ? ` role="img" aria-label="${label}"` : ' aria-hidden="true"'} focusable="false">` +
    `<g transform="translate(0 ${lineBox.baselineFromTop})" fill="currentColor">` +
    parts.map((p) => `<path data-weight="${p.weight}" d="${p.d}"/>`).join('') +
    `</g></svg>`;
}

let uidCounter = 0;
export function nextUid(prefix = 'i') { return `${prefix}${++uidCounter}`; }

export function markSvg(size, { colors = INLINE, uid = nextUid('mark'), label = '', className = '', xmlns = true } = {}) {
  return `<svg${xmlns ? ' xmlns="http://www.w3.org/2000/svg"' : ''} viewBox="0 0 48 48" width="${size}" height="${size}"${className ? ` class="${className}"` : ''}${label ? ` role="img" aria-label="${label}"` : ' aria-hidden="true"'}>${mark.draw({ ...colors, uid })}</svg>`;
}

export function wordmarkHtml(className = '') {
  return wordmarkSvg({ className: `wm${className ? ' ' + className : ''}`, label: 'impila' });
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

// Outlined lockup: mark paths + wordmark paths (no live text, no font dependency).
export function lockupSvg(theme, { inline = false, mono = false, kind = 'horizontal', uid = nextUid('lk'), label = '' } = {}) {
  const pal = mono ? MONO : inline ? { ink: 'currentColor', accent: 'var(--mark-accent, currentColor)' } : PALETTES[theme];
  const textFill = inline || mono ? 'currentColor' : pal.ink;
  const a11y = label ? ` role="img" aria-label="${label}"` : '';
  if (kind === 'stacked') {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 132 100" width="132" height="100"${a11y}>` +
      `<g transform="translate(42 6)">${mark.draw({ ink: pal.ink, accent: pal.accent, uid })}</g>` +
      wordmarkGroup(textFill, { x: 66, y: 87, size: 32, anchor: 'middle' }) +
      `</svg>`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 64" width="160" height="64"${a11y}>` +
    `<g transform="translate(4 13) scale(0.791667)">${mark.draw({ ink: pal.ink, accent: pal.accent, uid })}</g>` +
    wordmarkGroup(textFill, { x: 52, y: 45, size: 36 }) +
    `</svg>`;
}
