import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mark, markSvg, wordmarkHtml, appIconSvg, INLINE, MONO, nextUid } from './kit.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const baseCss = readFileSync(`${ROOT}/src/sheet-base.css`, 'utf8');
const sheetCss = readFileSync(`${ROOT}/src/brand-sheet.css`, 'utf8');

const metaFor = (theme) => theme === 'dark'
  ? 'canvas #0b0f14 · ink #e6edf3 · accent #4cc2ff'
  : 'canvas #f5f7fa · ink #0f1720 · accent #0a7ea4';

function boardBar(theme) {
  const isDark = theme === 'dark';
  return `<div class='board-bar'><div class='board-name'><span class='theme-swatch'></span>${isDark ? 'Dark board' : 'Light board'}</div><div class='board-meta'>${metaFor(theme)}</div></div>`;
}

function lockBoard(theme) {
  return `<div class='board ${theme} bs-lock-board'>
    ${boardBar(theme)}
    <div class='board-grid'>
      <div class='cell'><div class='cell-label'>Mark · 128 px</div><div class='stage mark-stage'>${markSvg(128, { colors: INLINE })}</div></div>
      <div class='cell'><div class='cell-label'>Horizontal lockup</div><div class='stage lockup-stage'><div class='lockup bs-lock-h'>${markSvg(42, { colors: INLINE })}${wordmarkHtml()}</div></div></div>
      <div class='cell'><div class='cell-label'>Stacked lockup</div><div class='stage'><div class='bs-stacked'>${markSvg(54, { colors: INLINE })}${wordmarkHtml()}</div></div></div>
      <div class='cell'><div class='cell-label'>One color</div><div class='stage'><div class='bs-mono-row'>${markSvg(44, { colors: MONO })}<div class='lockup bs-lock-mono'>${markSvg(28, { colors: MONO })}${wordmarkHtml()}</div></div></div></div>
    </div>
  </div>`;
}

function favRow(theme) {
  return [16, 24, 32].map((size) => `<div class='small-item'><span class='small-holder'>${appIconSvg(theme, { size })}</span><span class='cap'>${size}</span></div>`).join('');
}

function iconBoard(theme) {
  return `<div class='board ${theme} bs-icon-board'>
    ${boardBar(theme)}
    <div class='board-grid'>
      <div class='cell'><div class='cell-label'>Surface tile · 128 px</div><div class='stage bs-center'>${appIconSvg(theme, { size: 128, label: `Surface tile, ${theme}` })}</div></div>
      <div class='cell'><div class='cell-label'>Accent tile · 128 px</div><div class='stage bs-icon-stage'>${appIconSvg('accent', { size: 128, label: 'Accent tile' })}<span class='bs-rec'>Recommended</span></div></div>
      <div class='cell'><div class='cell-label'>Favicons · 16 / 24 / 32 · accent</div><div class='stage bs-favicons'>${favRow('accent')}</div></div>
      <div class='cell'><div class='cell-label'>Favicons · 16 / 24 / 32 · surface</div><div class='stage bs-favicons'>${favRow(theme)}</div></div>
    </div>
  </div>`;
}

function clearDiagram() {
  const uid = nextUid('cs');
  return `<svg class='bs-clear-diagram' viewBox='0 0 280 220' role='img' aria-label='Clearspace diagram: x clear on all sides of the mark'>` +
    `<rect x='50' y='20' width='180' height='180' rx='6' fill='none' stroke='#4cc2ff' stroke-opacity='.65' stroke-width='1.5' stroke-dasharray='6 5'/>` +
    `<g stroke='#8b9bad' stroke-width='1'><line x1='50' y1='34' x2='80' y2='34'/><line x1='50' y1='29' x2='50' y2='39'/><line x1='80' y1='29' x2='80' y2='39'/></g>` +
    `<text x='65' y='27' text-anchor='middle' class='cs-label'>x</text>` +
    `<svg x='80' y='50' width='120' height='120' viewBox='0 0 48 48'>${mark.draw({ ink: '#e6edf3', accent: '#4cc2ff', uid })}</svg>` +
    `</svg>`;
}

const html = `<!doctype html>
<html lang='en'>
<head>
<meta charset='utf-8'>
<meta name='viewport' content='width=device-width, initial-scale=1'>
<title>impila — final identity kit · Offset Panes × Console</title>
<meta name='description' content='Final identity kit for impila: Offset Panes mark, lowercase impila wordmark, app icons and favicons, built on the Console design direction.'>
<style>
${baseCss}
${sheetCss}
</style>
</head>
<body>
<header class='cover bs-cover on-dark' id='top'>
  <div class='wrap'>
    <div class='topbar'>
      <div class='topbar-l'><span class='sq'></span><span>impila · identity kit</span></div>
      <div class='topbar-r'><span>Direction A — Console</span><span class='sep'></span><span>Final · owner locked</span></div>
    </div>
    <div class='bs-hero'>
      <div>
        <div class='eyebrow'><span class='accent'>Final identity kit</span> — impila × Offset Panes</div>
        <h1 class='bs-hero-lockup'>${markSvg(184, { colors: INLINE })}<span class='bs-hero-word'>${wordmarkHtml()}</span></h1>
        <div class='bs-hero-domain'><span class='bs-domain'>impila.dev</span><span class='sep'></span><span class='bs-domain-note'>self-hosted Docker Compose stack manager</span></div>
        <p class='bs-lede'>Named for the Italian imperative <strong>&ldquo;stack it&rdquo;</strong>. The approved Offset Panes mark stays untouched; the lowercase wordmark is outlined from Liberation Sans, with one accent carrying through icon, favicon and lockup.</p>
      </div>
      <aside class='bs-hero-card' aria-label='Recommended app icon'>
        <div class='bs-hero-tile'>${appIconSvg('accent', { size: 196, label: 'impila app icon, accent tile' })}</div>
        <div class='mini-label'>Recommended icon — <span class='accent'>accent tile</span></div>
      </aside>
    </div>
  </div>
</header>
<main>
  <section class='bs-band' id='lockups'>
    <div class='wrap'>
      <div class='section-head bs-section-head'>
        <div class='section-label'><span class='num'>01</span><span class='rule'></span><span>Mark &amp; lockups</span></div>
        <div class='section-main'>
          <h2>One mark. One wordmark.</h2>
          <p class='section-intro'>Offset Panes carries over unchanged: 48-unit grid, three panes, accent front pane. The lockups set <strong>impila</strong> in outlined Liberation Sans — impil 500, a 700, tracking -0.035em — with a stacked version for square placements.</p>
        </div>
      </div>
      <div class='boards'>
        ${lockBoard('dark')}
        ${lockBoard('light')}
      </div>
      <p class='bs-fineprint'><span>lockups · <code>svg/lockup-{dark,light,inline}.svg</code></span><span>stacked · <code>svg/lockup-stacked-{dark,light,inline}.svg</code></span><span>mark · geometry unchanged</span></p>
    </div>
  </section>
  <section class='bs-band' id='icon'>
    <div class='wrap'>
      <div class='section-head bs-section-head'>
        <div class='section-label'><span class='num'>02</span><span class='rule'></span><span>Icon &amp; favicon</span></div>
        <div class='section-main'>
          <h2>Accent tile, recommended.</h2>
          <p class='section-intro'>Two tiles are supplied. The accent tile is the default for favicon, PWA and app icon; the surface tile is the quieter option when the icon sits inside Console. Both are shown at 128 px and at native favicon sizes on dark and light.</p>
        </div>
      </div>
      <div class='boards'>
        ${iconBoard('dark')}
        ${iconBoard('light')}
      </div>
      <div class='bs-callout'>
        <div class='bs-callout-kicker'><span class='dot'></span>Recommendation</div>
        <div class='bs-callout-body'><strong>Use the accent tile.</strong> At 16–32 px it keeps its edge on both light and dark browser chrome, and the full accent field carries the mark’s single accent into the tab. The surface tile remains the calmer in-product treatment; it is not the favicon default.</div>
      </div>
      <p class='bs-fineprint'><span>favicon PNGs · <code>favicon/favicon-{16,24,32,48,180,512}.png</code></span><span>16–48 · rounded tile, transparent corners</span><span>180 / 512 · full-bleed for Apple / PWA masks</span></p>
    </div>
  </section>
  <section class='bs-band' id='usage'>
    <div class='wrap'>
      <div class='section-head bs-section-head'>
        <div class='section-label'><span class='num'>03</span><span class='rule'></span><span>Clearspace &amp; usage</span></div>
        <div class='section-main'>
          <h2>Give it room. Keep it lowercase.</h2>
          <p class='section-intro'>The mark is compact and self-contained; it needs clear space and a clean field more than decoration. The wordmark is always lowercase impila.</p>
        </div>
      </div>
      <div class='bs-rules'>
        <div class='handoff-card bs-clear-card'>
          <div class='card-kicker'><span class='dot'></span>Clearspace</div>
          <h3>Give it room.</h3>
          ${clearDiagram()}
          <p class='bs-clear-note'>x = ¼ of the mark’s width; keep x clear on every side of the mark and lockup. Minimum mark: 16 px digital / 8 mm print. Below a 20 px wordmark, use the mark alone.</p>
        </div>
        <div class='handoff-card bs-usage-card'>
          <div class='card-kicker'><span class='dot'></span>Usage</div>
          <h3>Do / Don’t</h3>
          <div class='bs-dodont'>
            <div>
              <div class='bs-list-head do'>Do</div>
              <ul>
                <li>Use the supplied dark or light lockup, or the mono mark when only one color is available.</li>
                <li>Keep the wordmark lowercase: impila.</li>
                <li>Use the accent tile as the default app icon and favicon; use the surface tile when the icon should recede inside Console.</li>
                <li>Scale by type size and keep the SVGs’ proportions; never stretch or crop.</li>
              </ul>
            </div>
            <div class='dont'>
              <div class='bs-list-head dont'>Don’t</div>
              <ul>
                <li>Don’t set Impila or IMPILA in the wordmark; casing is part of the name.</li>
                <li>Don’t re-type, re-track, or add shadows, gradients, or outlines to the lockup.</li>
                <li>Don’t rotate, skew, recolor, or recompose the mark; the front pane stays accent.</li>
                <li>Don’t place the mark on busy or low-contrast imagery, or enclose it in another shape.</li>
              </ul>
            </div>
          </div>
          <div class='bs-usage-foot'>
            <div class='mini-label'>In the kit</div>
            <p>Flat SVGs for the mono mark, dark / light / inline lockups, stacked lockups and both icon tiles; favicon PNGs are exported from the accent tile.</p>
          </div>
        </div>
      </div>
      <div class='handoff-card bs-type-card'>
        <div class='card-kicker'><span class='dot'></span>Type &amp; production</div>
        <div class='bs-type-grid'>
          <div>
            <div class='bs-type-sample'>
              <div class='bs-type-half dark on-dark'>${wordmarkHtml()}</div>
              <div class='bs-type-half light on-light'>${wordmarkHtml()}</div>
            </div>
            <div class='bs-type-spec'>impil 500 · a 700 · tracking -0.035em · Liberation Sans</div>
          </div>
          <div class='bs-type-notes'>
            <h3>Outlined from Liberation Sans. Lockups ship as paths.</h3>
            <p><strong>Weight &amp; tracking</strong> — impila keeps the naming sheet’s root/ending contrast: impil in 500 (Liberation Sans Regular as the 500 fallback), a in 700 (Liberation Sans Bold), tracking -0.035em. The supplied lockups and the app/site wordmark use the same outlined paths.</p>
            <p><strong>Production</strong> — the supplied SVG lockups are outlined (no live text, no font dependency), so widths are identical on every OS. Regenerate with <code>node docs/brand/impila/src/outline-wordmark.mjs</code> and <code>node docs/brand/impila/src/build-assets.mjs</code>; custom lettering is optional.</p>
          </div>
        </div>
      </div>
    </div>
  </section>
</main>
<footer class='footer'>
  <div class='wrap'>
    <div>impila · impila.dev · final identity kit · Direction A Console · 26 Dec 2026 · <span class='accent'>design assets only</span></div>
  </div>
</footer>
</body>
</html>
`;

writeFileSync(`${ROOT}/brand-sheet.html`, html);
console.log('wrote brand-sheet.html', html.length, 'bytes');
