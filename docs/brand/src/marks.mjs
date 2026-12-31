// impila — approved mark geometry and palette. The Offset Panes path is unchanged from the
// owner-locked kit; the impila brand kit (../impila/src/kit.mjs) imports it read-only.
export const PALETTES = {
  dark: { ink: '#e6edf3', accent: '#4cc2ff', canvas: '#0b0f14', surface: '#101720', line: '#23303d', muted: '#8b9bad', onAccent: '#052031' },
  light: { ink: '#0f1720', accent: '#0a7ea4', canvas: '#f5f7fa', surface: '#ffffff', line: '#d9e1ea', muted: '#5f6f80', onAccent: '#ffffff' },
};

// 04 — Offset Panes: three 27 x 14 panes stepping 6 x 10 on a 48-unit grid, 2.4-unit cut gaps.
function offsetPanes({ ink, accent, uid }) {
  const w = 27, h = 14, rx = 4, sx = 4.5, sy = 7, dx = 6, dy = 10, gap = 2.4;
  const p1 = { x: sx, y: sy }, p2 = { x: sx + dx, y: sy + dy }, p3 = { x: sx + 2 * dx, y: sy + 2 * dy };
  const cut = (p) => `<rect x="${p.x}" y="${p.y}" width="${w}" height="${h}" rx="${rx}" fill="#000" stroke="#000" stroke-width="${gap * 2}"/>`;
  return `<defs>` +
    `<mask id="${uid}-c1"><rect width="48" height="48" fill="#fff"/>${cut(p2)}${cut(p3)}</mask>` +
    `<mask id="${uid}-c2"><rect width="48" height="48" fill="#fff"/>${cut(p3)}</mask>` +
    `</defs>` +
    `<rect x="${p1.x}" y="${p1.y}" width="${w}" height="${h}" rx="${rx}" fill="${ink}" mask="url(#${uid}-c1)"/>` +
    `<rect x="${p2.x}" y="${p2.y}" width="${w}" height="${h}" rx="${rx}" fill="${ink}" mask="url(#${uid}-c2)"/>` +
    `<rect x="${p3.x}" y="${p3.y}" width="${w}" height="${h}" rx="${rx}" fill="${accent}"/>`;
}

export const MARKS = [
  {
    id: '04',
    slug: 'offset-panes',
    name: 'Offset Panes',
    tagline: 'Panes cascading into a dock',
    rationale: 'Three equal service panes cascade into a dock; the leading pane carries the accent. The 2.4-unit cut gaps keep each layer separate, so the mark reads as a stack rather than a single block — no letter required.',
    draw: offsetPanes,
  },
];
