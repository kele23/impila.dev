const { chromium } = require('playwright');
const { pathToFileURL } = require('node:url');
const { mkdirSync, writeFileSync } = require('node:fs');
const { dirname, resolve } = require('node:path');
const ROOT = resolve(__dirname, '..');
const RENDERS = `${ROOT}/renders`;
mkdirSync(RENDERS, { recursive: true });
(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push('console: ' + msg.text()); });
  page.on('pageerror', (err) => errors.push('pageerror: ' + String(err)));
  await page.goto(pathToFileURL(`${ROOT}/brand-sheet.html`).href, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(500);
  const info = await page.evaluate(() => {
    const q = (s) => [...document.querySelectorAll(s)];
    const overflow = q('body *').filter((el) => { const cs = getComputedStyle(el); if (cs.display === 'none' || cs.visibility === 'hidden') return false; return el.scrollWidth > el.clientWidth + 1 && cs.overflowX !== 'visible'; }).map((el) => ({ tag: el.tagName, cls: el.className, text: (el.textContent || '').trim().slice(0, 80), sw: el.scrollWidth, cw: el.clientWidth }));
    const beyond = q('body *').filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.right > 1601 || r.left < -1); }).map((el) => ({ tag: el.tagName, cls: el.className, text: (el.textContent || '').trim().slice(0, 50), left: Math.round(el.getBoundingClientRect().left), right: Math.round(el.getBoundingClientRect().right) })).slice(0, 20);
    const ids = q('[id]').map((el) => el.id); const seen = new Set(); const dupes = new Set(); for (const id of ids) { if (seen.has(id)) dupes.add(id); seen.add(id); }
    const brokenImgs = [...document.images].filter((i) => !(i.complete && i.naturalWidth > 0)).map((i) => i.getAttribute('src'));
    return {
      scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, scrollHeight: document.documentElement.scrollHeight,
      fonts: [...document.fonts].map((f) => `${f.family} ${f.weight} ${f.status}`),
      overflow, beyond, duplicateIds: [...dupes], brokenImgs,
      title: document.title,
      sections: ['#top', '#lockups', '#icon', '#usage', '.footer'].map((s) => { const el = document.querySelector(s); const r = el.getBoundingClientRect(); return { s, top: Math.round(r.top + scrollY), h: Math.round(r.height), w: Math.round(r.width) }; }),
      heroLockup: (() => { const el = document.querySelector('.bs-hero-lockup'); const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; })(),
      boards: q('.board').length, cells: q('.cell').length,
    };
  });
  console.log(JSON.stringify(info, null, 1));
  await page.screenshot({ path: `${ROOT}/brand-sheet.png`, fullPage: true });
  await page.locator('#top').screenshot({ path: `${RENDERS}/sheet-header.png` });
  await page.locator('#lockups').screenshot({ path: `${RENDERS}/sheet-lockups.png` });
  await page.locator('#icon').screenshot({ path: `${RENDERS}/sheet-icon.png` });
  await page.locator('#usage').screenshot({ path: `${RENDERS}/sheet-usage.png` });
  await page.locator('.footer').screenshot({ path: `${RENDERS}/sheet-footer.png` });
  writeFileSync(`${RENDERS}/sheet-info.json`, JSON.stringify({ ...info, errors }, null, 1));
  console.log('errors', JSON.stringify(errors));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
