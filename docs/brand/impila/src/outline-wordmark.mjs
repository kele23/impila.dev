// Regenerates wordmark-data.mjs from local TrueType fonts (no npm dependencies).
// Run: node docs/brand/impila/src/outline-wordmark.mjs
// Default source: Liberation Sans Regular (for the 500 "impil") and Bold (for the 700 "a"),
// installed by the fonts-liberation package at /usr/share/fonts/truetype/liberation.
// Override the directory with IMPILA_WORDMARK_FONT_DIR=/path/to/fonts (file names must stay
// LiberationSans-Regular.ttf / LiberationSans-Bold.ttf; edit FONTS for another family).
// Extractor limits: simple TrueType glyf contours only (composite glyphs abort), and no
// GPOS/kern pair handling: glyph positions are advance widths plus the explicit -0.035em
// tracking. That is exact for these six simple glyphs (i, m, p, i, l, a) in Liberation Sans;
// a different font or new letters may need composite/kerning support and a visual re-check.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const FONT_DIR = process.env.IMPILA_WORDMARK_FONT_DIR || '/usr/share/fonts/truetype/liberation';
const FONTS = {
  500: join(FONT_DIR, 'LiberationSans-Regular.ttf'),
  700: join(FONT_DIR, 'LiberationSans-Bold.ttf'),
};
// Owner-locked lockup wordmark: lowercase impila, impil 500 + a 700, tracking -0.035em.
const WEIGHTS = [500, 500, 500, 500, 500, 700];
const TEXT = ['i', 'm', 'p', 'i', 'l', 'a'];
const TRACKING_EM = -0.035;

const fmt = (n) => {
  const v = Math.round(n * 100) / 100;
  return Object.is(v, -0) ? '0' : String(v);
};

function parseFont(file) {
  const buf = readFileSync(file);
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const numTables = dv.getUint16(4);
  const tables = {};
  for (let i = 0; i < numTables; i += 1) {
    const o = 12 + i * 16;
    const tag = buf.subarray(o, o + 4).toString('latin1');
    tables[tag] = { offset: dv.getUint32(o + 8), length: dv.getUint32(o + 12) };
  }
  const head = tables.head.offset;
  const unitsPerEm = dv.getUint16(head + 18);
  const indexToLocFormat = dv.getInt16(head + 50);
  const hhea = tables.hhea.offset;
  const ascent = dv.getInt16(hhea + 4);
  const descent = dv.getInt16(hhea + 6);
  const numberOfHMetrics = dv.getUint16(hhea + 34);
  const numberOfGlyphs = dv.getUint16(tables.maxp.offset + 4);
  const hmtx = tables.hmtx.offset;
  const advance = (gid) => dv.getUint16(hmtx + Math.min(gid, numberOfHMetrics - 1) * 4);
  const loca = tables.loca.offset;
  const glyf = tables.glyf.offset;
  const glyphOffset = (gid) => {
    if (indexToLocFormat === 0) return dv.getUint16(loca + gid * 2) * 2;
    return dv.getUint32(loca + gid * 4);
  };
  const glyphLength = (gid) => {
    if (indexToLocFormat === 0) return (dv.getUint16(loca + gid * 2 + 2) - dv.getUint16(loca + gid * 2)) * 2;
    return dv.getUint32(loca + gid * 4 + 4) - dv.getUint32(loca + gid * 4);
  };
  const cmap = tables.cmap.offset;
  const cmapCount = dv.getUint16(cmap + 2);
  let cmap4 = 0;
  let cmap12 = 0;
  for (let i = 0; i < cmapCount; i += 1) {
    const rec = cmap + 4 + i * 8;
    const platform = dv.getUint16(rec);
    const encoding = dv.getUint16(rec + 2);
    const sub = cmap + dv.getUint32(rec + 4);
    const format = dv.getUint16(sub);
    if ((platform === 3 && encoding === 1) || (platform === 0 && encoding === 3)) {
      if (format === 4) cmap4 = sub;
    }
    if ((platform === 3 && encoding === 10) || (platform === 0 && encoding === 4)) {
      if (format === 12) cmap12 = sub;
    }
  }
  if (!cmap4 && !cmap12) throw new Error('No usable cmap format 4/12 in ' + file);
  const glyphFor = (code) => {
    if (cmap12) {
      const nGroups = dv.getUint32(cmap12 + 12);
      for (let i = 0; i < nGroups; i += 1) {
        const g = cmap12 + 16 + i * 12;
        const start = dv.getUint32(g);
        const end = dv.getUint32(g + 4);
        if (code >= start && code <= end) return dv.getUint32(g + 8) + (code - start);
      }
    }
    if (cmap4) {
      const segCount = dv.getUint16(cmap4 + 6) / 2;
      const endCodes = cmap4 + 14;
      const startCodes = endCodes + segCount * 2 + 2;
      const idDeltas = startCodes + segCount * 2;
      const idRangeOffsets = idDeltas + segCount * 2;
      for (let i = 0; i < segCount; i += 1) {
        const end = dv.getUint16(endCodes + i * 2);
        const start = dv.getUint16(startCodes + i * 2);
        if (code < start || code > end) continue;
        const delta = dv.getInt16(idDeltas + i * 2);
        const rangeOffset = dv.getUint16(idRangeOffsets + i * 2);
        if (rangeOffset === 0) return (code + delta) & 0xffff;
        const at = idRangeOffsets + i * 2 + rangeOffset + (code - start) * 2;
        const gid = dv.getUint16(at);
        return gid === 0 ? 0 : (gid + delta) & 0xffff;
      }
    }
    throw new Error('No glyph for U+' + code.toString(16));
  };
  const glyphContours = (gid) => {
    const off = glyf + glyphOffset(gid);
    const len = glyphLength(gid);
    if (len === 0) return [];
    const nContours = dv.getInt16(off);
    // Simple glyf contours only; composite glyphs are out of scope for the current six glyphs.
    if (nContours < 0) throw new Error('Composite glyph not supported (gid ' + gid + ')');
    let p = off + 10;
    const endPts = [];
    for (let i = 0; i < nContours; i += 1) {
      endPts.push(dv.getUint16(p));
      p += 2;
    }
    const instrLen = dv.getUint16(p);
    p += 2 + instrLen;
    const nPoints = nContours === 0 ? 0 : endPts[endPts.length - 1] + 1;
    const flags = [];
    while (flags.length < nPoints) {
      const flag = buf[p];
      p += 1;
      flags.push(flag);
      if (flag & 0x08) {
        const repeat = buf[p];
        p += 1;
        for (let r = 0; r < repeat; r += 1) flags.push(flag);
      }
    }
    let x = 0;
    const xs = [];
    for (let i = 0; i < nPoints; i += 1) {
      const f = flags[i];
      if (f & 0x02) {
        const v = buf[p];
        p += 1;
        x += f & 0x10 ? v : -v;
      } else if (!(f & 0x10)) {
        x += dv.getInt16(p);
        p += 2;
      }
      xs.push(x);
    }
    let y = 0;
    const ys = [];
    for (let i = 0; i < nPoints; i += 1) {
      const f = flags[i];
      if (f & 0x04) {
        const v = buf[p];
        p += 1;
        y += f & 0x20 ? v : -v;
      } else if (!(f & 0x20)) {
        y += dv.getInt16(p);
        p += 2;
      }
      ys.push(y);
    }
    const contours = [];
    let start = 0;
    for (const end of endPts) {
      const pts = [];
      for (let i = start; i <= end; i += 1) {
        pts.push({ x: xs[i], y: ys[i], on: (flags[i] & 0x01) !== 0 });
      }
      contours.push(pts);
      start = end + 1;
    }
    return contours;
  };
  return { unitsPerEm, ascent, descent, glyphFor, advance, glyphContours, numberOfGlyphs };
}

const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, on: true });

function contourPath(points, xOffset) {
  if (points.length === 0) return '';
  const n = points.length;
  let arr;
  if (points[0].on) arr = points;
  else if (points[n - 1].on) arr = [points[n - 1], ...points.slice(0, n - 1)];
  else arr = [mid(points[n - 1], points[0]), ...points];
  const start = arr[0];
  let d = 'M' + fmt(start.x + xOffset) + ' ' + fmt(-start.y);
  let i = 1;
  while (i <= arr.length) {
    const pt = arr[i % arr.length];
    if (pt.on) {
      d += 'L' + fmt(pt.x + xOffset) + ' ' + fmt(-pt.y);
      i += 1;
    } else {
      const next = arr[(i + 1) % arr.length];
      if (next.on) {
        d += 'Q' + fmt(pt.x + xOffset) + ' ' + fmt(-pt.y) + ' ' + fmt(next.x + xOffset) + ' ' + fmt(-next.y);
        i += 2;
      } else {
        const m = mid(pt, next);
        d += 'Q' + fmt(pt.x + xOffset) + ' ' + fmt(-pt.y) + ' ' + fmt(m.x + xOffset) + ' ' + fmt(-m.y);
        i += 1;
      }
    }
  }
  return d + 'Z';
}

const fonts = { 500: parseFont(FONTS[500]), 700: parseFont(FONTS[700]) };
const upm = fonts[500].unitsPerEm;
for (const w of [500, 700]) {
  if (fonts[w].unitsPerEm !== upm) throw new Error('Font unitsPerEm mismatch');
}
const track = TRACKING_EM * upm;
const parts = [];
let x = 0;
let current = null;
for (let i = 0; i < TEXT.length; i += 1) {
  const weight = WEIGHTS[i];
  const font = fonts[weight];
  const gid = font.glyphFor(TEXT[i].codePointAt(0));
  const contours = font.glyphContours(gid);
  // Advance width + tracking only; GPOS/kern pairs are intentionally not applied (Liberation
  // Sans has no pair adjustments for impila; Chromium glyph positions matched these advances).
  const d = contours.map((c) => contourPath(c, x)).join('');
  if (!current || current.weight !== weight) {
    current = { text: '', weight, xUnits: +x.toFixed(2), d: '' };
    parts.push(current);
  }
  current.text += TEXT[i];
  current.d += d;
  x += font.advance(gid) + track;
}
const widthUnits = +x.toFixed(2);
const lineBox = { ascent: fonts[500].ascent, descent: fonts[500].descent, baselineFromTop: fonts[500].ascent + (upm - (fonts[500].ascent - fonts[500].descent)) / 2 };
const data = {
  text: TEXT.join(''),
  source: 'Liberation Sans Regular (500 / impil) + Liberation Sans Bold (700 / a)',
  unitsPerEm: upm,
  trackingEm: TRACKING_EM,
  widthUnits,
  lineBox,
  parts,
};
const out = [
  '// Generated by outline-wordmark.mjs from local TrueType fonts. Do not edit by hand.',
  '// Source: Liberation Sans Regular (500 "impil") + Liberation Sans Bold (700 "a"), UPM ' + upm + '.',
  '// Coordinates are font units, y-down, relative to the wordmark baseline at x=0.',
  '// Regenerate: node docs/brand/impila/src/outline-wordmark.mjs',
  'export const WORDMARK_OUTLINE = ' + JSON.stringify(data, null, 2) + ';',
  '',
].join('\n');
writeFileSync(join(HERE, 'wordmark-data.mjs'), out);
console.log('wordmark: ' + data.text + ' width ' + widthUnits + ' units (' + (widthUnits / upm).toFixed(4) + ' em)');
console.log('parts: ' + parts.map((p) => p.text + ' ' + p.weight + ' @ ' + p.xUnits).join(', '));
console.log('baseline from top: ' + lineBox.baselineFromTop + ' / ' + upm);
