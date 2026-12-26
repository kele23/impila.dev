import { writeFileSync } from 'node:fs';
import { markSvg, lockupSvg, appIconSvg, nextUid, ICON_SCALE, INLINE, MONO, mark, WORDMARK_PARTS, WM_WIDTH_36, FONT_STACK } from './kit.mjs';
import { PALETTES } from '../../src/marks.mjs';

const ROOT = '/tmp/rebranding/impila';
const write = (name, content) => writeFileSync(`${ROOT}/svg/${name}`, content.endsWith('\n') ? content : content + '\n');
const addTitle = (svg, title) => svg.replace(/>/, `><title>${title}</title>`);

// ——— Marks ———
for (const [kind, colors, label] of [
  ['dark', PALETTES.dark, 'dark'],
  ['light', PALETTES.light, 'light'],
  ['mono', MONO, 'one color'],
  ['inline', INLINE, 'inline'],
]) {
  const svg = markSvg(48, { colors, uid: `impila-mark-${kind}`, label: 'impila mark' });
  write(`mark-${kind}.svg`, addTitle(svg, `impila — Offset Panes mark (${label})`));
}

// ——— Horizontal lockups ———
for (const kind of ['dark', 'light', 'inline']) {
  const svg = lockupSvg(kind, { inline: kind === 'inline', label: 'impila' });
  write(`lockup-${kind}.svg`, addTitle(svg, `impila wordmark lockup (${kind})`));
}
{
  const svg = lockupSvg('dark', { mono: true, label: 'impila' });
  write('lockup-mono.svg', addTitle(svg, 'impila wordmark lockup (one color)'));
}
for (const kind of ['dark', 'light', 'inline']) {
  const svg = lockupSvg(kind, { inline: kind === 'inline', kind: 'stacked', label: 'impila' });
  write(`lockup-stacked-${kind}.svg`, addTitle(svg, `impila stacked lockup (${kind})`));
}

// ——— App icons ———
for (const [kind, theme] of [['dark', 'dark'], ['light', 'light'], ['accent', 'accent'], ['accent-square', 'accent-square']]) {
  const svg = appIconSvg(theme, { size: 512, uid: `impila-icon-${kind}`, label: 'impila app icon' });
  write(`app-icon-${kind}.svg`, addTitle(svg, `impila app icon (${kind})`));
}

console.log('wrote SVG assets');
console.log('mark scale in icons:', ICON_SCALE);
console.log('wordmark width at 36px:', WM_WIDTH_36);
