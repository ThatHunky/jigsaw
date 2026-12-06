// Daily puzzle flow: start, park half-way, reload and resume, finish, check the
// streak and the share picture. Usage: node scripts/smoke-daily.mjs [url] [outdir]
import { writeFileSync } from 'node:fs';
import { chromium } from '../web/node_modules/playwright-core/index.mjs';

const url = process.argv[2] ?? 'http://localhost:4173/?debug';
const out = process.argv[3] ?? '.';
const browser = await chromium.launch({
  executablePath: '/usr/bin/google-chrome',
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, locale: process.env.UI_LOCALE ?? 'en-US' });
const page = await ctx.newPage();
const errors = [];
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
const ready = () => page.waitForFunction(() => window.__game && window.__game.total() > 0, null, { timeout: 15000 });
const solve = (k) => page.evaluate(async (k) => {
  for (let i = 0; i < k; i++) { window.__game.solve_one(); await new Promise((r) => setTimeout(r, 30)); }
}, k);

// No API server in local preview: login not configured, empty community pool.
await page.route('**/api/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"user":null,"login":{}}' }));
await page.route('**/community/manifest.json', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
await page.goto(url);
await ready();
await page.waitForTimeout(1000);
await page.screenshot({ path: `${out}/d0-menu.png` });
console.log('menu daily:', await page.textContent('#daily'));

await page.click('#daily');
await page.waitForFunction(() => window.__game.total() > 4, null, { timeout: 15000 });
const total = await page.evaluate(() => window.__game.total());
await page.waitForTimeout(3000);
await solve(5);
await page.waitForTimeout(1500);
await page.click('#pauseBtn');
await page.waitForSelector('#pause:not([hidden])');
await page.click('#exit');
await page.waitForTimeout(500);
await page.reload();
await ready();
await page.waitForTimeout(800);
console.log('after reload:', await page.textContent('#daily'));

await page.click('#daily');
await page.waitForFunction(() => window.__game.total() > 4, null, { timeout: 15000 });
console.log('resumed placed', await page.evaluate(() => window.__game.placed()), 'of', total);
await solve(total);
await page.waitForSelector('#card:not([hidden])', { timeout: 30000 });
await page.waitForFunction(() => window.__share(), null, { timeout: 20000 });
await page.screenshot({ path: `${out}/d1-card.png` });
console.log('card:', (await page.textContent('#card')).replace(/\s+/g, ' ').trim());
const b64 = await page.evaluate(async () => {
  const f = window.__share();
  const b = new Uint8Array(await f.arrayBuffer());
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return [f.name, btoa(s)];
});
writeFileSync(`${out}/${b64[0]}`, Buffer.from(b64[1], 'base64'));
console.log('share file:', b64[0], Math.round(b64[1].length * 0.75 / 1024), 'KB');
await page.click('#again'); // daily: "Menu"
await page.waitForTimeout(800);
await page.screenshot({ path: `${out}/d2-menu-after.png` });
console.log('menu after:', await page.textContent('#daily'));
console.log(errors.length ? errors.join('\n') : 'console: clean');
await browser.close();
