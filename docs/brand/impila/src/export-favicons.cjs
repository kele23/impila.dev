const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
fs.mkdirSync(path.join(ROOT, 'favicon'), { recursive: true });
const jobs = [
  { src: 'app-icon-accent.svg', out: 'favicon-16.png', size: 16 },
  { src: 'app-icon-accent.svg', out: 'favicon-24.png', size: 24 },
  { src: 'app-icon-accent.svg', out: 'favicon-32.png', size: 32 },
  { src: 'app-icon-accent.svg', out: 'favicon-48.png', size: 48 },
  { src: 'app-icon-accent-square.svg', out: 'favicon-180.png', size: 180 },
  { src: 'app-icon-accent-square.svg', out: 'favicon-512.png', size: 512 },
];
(async () => {
  const browser = await chromium.launch();
  for (const job of jobs) {
    const svg = fs.readFileSync(path.join(ROOT, 'svg', job.src), 'utf8');
    const page = await browser.newPage({ viewport: { width: Math.max(job.size, 64), height: Math.max(job.size, 64) }, deviceScaleFactor: 1 });
    await page.setContent(`<!doctype html><html><head><style>html,body{margin:0;background:transparent}#wrap{width:${job.size}px;height:${job.size}px;line-height:0}#wrap svg{display:block;width:${job.size}px;height:${job.size}px}</style></head><body><div id="wrap">${svg}</div></body></html>`);
    await page.waitForTimeout(80);
    await page.locator('#wrap').screenshot({ path: path.join(ROOT, 'favicon', job.out), omitBackground: true });
    await page.close();
  }
  await browser.close();
  for (const job of jobs) {
    const b = fs.readFileSync(path.join(ROOT, 'favicon', job.out));
    console.log(job.out, b.readUInt32BE(16) + 'x' + b.readUInt32BE(20), 'colorType', b[25]);
  }
})().catch((e) => { console.error(e); process.exit(1); });
