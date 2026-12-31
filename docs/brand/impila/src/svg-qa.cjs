const { chromium } = require('playwright');
const { pathToFileURL } = require('node:url');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, 'svg', f), 'utf8').replace(/<\?xml[^>]*\?>/, '');
const row = (theme) => `<div class='panel ${theme}'>` +
  `<figure><img src='../svg/mark-${theme}.svg' width='52' height='52' alt=''><figcaption>mark-${theme}</figcaption></figure>` +
  `<figure><img src='../svg/lockup-${theme}.svg' alt=''><figcaption>lockup-${theme}</figcaption></figure>` +
  `<figure><img src='../svg/lockup-stacked-${theme}.svg' alt=''><figcaption>lockup-stacked-${theme}</figcaption></figure>` +
  `<figure><img src='../svg/app-icon-${theme}.svg' width='64' height='64' alt=''><figcaption>app-icon-${theme}</figcaption></figure>` +
  `<figure><img src='../svg/app-icon-accent.svg' width='48' height='48' alt=''><figcaption>app-icon-accent</figcaption></figure>` +
  `</div>`;
const inlineHost = (theme) => `<div class='panel ${theme} host'><span class='tag'>inline · ${theme} host</span><div class='slot'>${read('mark-inline.svg')}${read('lockup-inline.svg')}${read('lockup-stacked-inline.svg')}</div></div>`;
const monoHost = (theme) => `<div class='panel ${theme} host'><span class='tag'>mono · ${theme} host</span><div class='slot'>${read('mark-mono.svg')}${read('lockup-mono.svg')}</div></div>`;
const html = `<!doctype html><html><head><meta charset='utf-8'><title>impila SVG QA</title><style>
*{box-sizing:border-box}body{margin:0;padding:22px;background:#15191f;font-family:'Liberation Sans',Arial,sans-serif;color:#cdd6e0}
h2{font:600 13px 'Liberation Mono',monospace;color:#4cc2ff;margin:0 0 10px}
.row{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:12px}.panel{display:flex;align-items:center;gap:22px;padding:14px 20px;border-radius:8px;border:1px solid #2a3644;min-height:96px}
.panel.dark{background:#0b0f14;color:#e6edf3;--mark-accent:#4cc2ff}.panel.light{background:#f5f7fa;color:#0f1720;border-color:#d9e1ea;--mark-accent:#0a7ea4}
figure{margin:0;display:flex;flex-direction:column;align-items:center;gap:6px}figcaption{font:9px 'Liberation Mono',monospace;opacity:.7}img{display:block}
.inlines{display:grid;grid-template-columns:1fr 1fr;gap:10px}.host{flex-direction:column;align-items:flex-start;gap:8px;min-height:130px}
.tag{font:500 9px 'Liberation Mono',monospace;letter-spacing:.1em;text-transform:uppercase;opacity:.7}.slot{display:flex;align-items:center;gap:16px;flex-wrap:wrap}
</style></head><body><h2>impila SVG assets — standalone dark / light</h2><div class='row'>${row('dark')}${row('light')}</div><h2>inline SVGs — colors from host (color + --mark-accent)</h2><div class='inlines'>${inlineHost('dark')}${inlineHost('light')}</div><h2>one-color SVGs — currentColor</h2><div class='inlines'>${monoHost('dark')}${monoHost('light')}</div></body></html>`;
fs.mkdirSync(path.join(ROOT, 'renders'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'renders', 'svg-qa.html'), html);
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
  await page.goto(pathToFileURL(path.join(ROOT, 'renders', 'svg-qa.html')).href, { waitUntil: 'load' });
  await page.waitForTimeout(300);
  const imgs = await page.evaluate(() => [...document.images].map((i) => ({ src: i.getAttribute('src'), ok: i.complete && i.naturalWidth > 0, w: i.naturalWidth, h: i.naturalHeight })));
  console.log('imgs', imgs.length, 'broken', JSON.stringify(imgs.filter((i) => !i.ok)));
  const files = fs.readdirSync(path.join(ROOT, 'svg')).filter((f) => f.endsWith('.svg')).sort();
  const checks = [];
  for (const f of files) {
    const content = read(f);
    const res = await page.evaluate(({ content, f }) => {
      const doc = new DOMParser().parseFromString(content, 'image/svg+xml');
      const pe = doc.querySelector('parsererror');
      if (pe) return { f, error: pe.textContent.slice(0, 120) };
      const el = document.importNode(doc.documentElement, true);
      el.setAttribute('style', 'position:absolute;left:-9999px;top:0;visibility:hidden');
      document.body.appendChild(el);
      const vb = el.viewBox.baseVal; const bbox = el.getBBox(); const liveText = el.querySelectorAll('text,tspan').length;
      let text = null; if (liveText > 0) { const t = el.querySelector('text'); if (t) { const b = t.getBBox(); text = { x: +b.x.toFixed(1), right: +(b.x + b.width).toFixed(1), bottom: +(b.y + b.height).toFixed(1) }; } }
      el.remove();
      return { f, vb: { w: vb.width, h: vb.height }, bbox: { x: +bbox.x.toFixed(1), y: +bbox.y.toFixed(1), right: +(bbox.x + bbox.width).toFixed(1), bottom: +(bbox.y + bbox.height).toFixed(1) }, liveText, text };
    }, { content, f });
    checks.push(res);
  }
  const outOfBounds = checks.filter((c) => c.error || c.bbox.x < -0.5 || c.bbox.y < -0.5 || c.bbox.right > c.vb.w + 0.5 || c.bbox.bottom > c.vb.h + 0.5);
  const liveText = checks.filter((c) => c.liveText > 0);
  console.log('files', files.length, 'parse/bbox problems', JSON.stringify(outOfBounds, null, 1));
  console.log('live text files', JSON.stringify(liveText.map((c) => c.f)));
  await page.screenshot({ path: path.join(ROOT, 'renders', 'svg-qa.png'), fullPage: true });
  await browser.close();
  if (imgs.some((i) => !i.ok) || outOfBounds.length > 0 || liveText.length > 0) process.exitCode = 1;
})().catch((e) => { console.error(e); process.exit(1); });
