// Headless smoke test: loads the built app, checks WebGL2 + wasm start,
// drags pieces home and checks they snap, and saves screenshots.
// Usage: node scripts/smoke.mjs [url] [outdir]
import { chromium } from '../web/node_modules/playwright-core/index.mjs';

const url = process.argv[2] ?? 'http://localhost:4173/?debug';
const out = process.argv[3] ?? '.';
const browser = await chromium.launch({
  executablePath: '/usr/bin/google-chrome',
  args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, locale: process.env.UI_LOCALE ?? 'en-US' });
const errors = [];
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') errors.push(`${m.type()}: ${m.text()}`); });
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
// No API server in local preview: login not configured, empty community pool.
await page.route('**/api/**', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '{"user":null,"login":{}}' }));
await page.route('**/community/manifest.json', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
await page.goto(url);
await page.waitForFunction(() => window.__game && window.__game.total() > 0, null, { timeout: 15000 });
await page.waitForTimeout(1200);
await page.screenshot({ path: `${out}/00-menu.png` });
// Start from the menu: Play sends the preview's last piece home.
await page.click('#play');
await page.waitForFunction(() => window.__game.total() > 4, null, { timeout: 15000 });
await page.waitForTimeout(700);
await page.screenshot({ path: `${out}/01-burst.png` });
await page.waitForTimeout(4000); // let the burst settle, even at software-GL frame rates
await page.screenshot({ path: `${out}/01-start.png` });

const total = await page.evaluate(() => window.__game.total());
let placed = 0;
const drag = async (i) => {
  const [x, y, hx, hy] = await page.evaluate((i) => Array.from(window.__game.debug_piece(i)), i);
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let k = 1; k <= 12; k++) {
    await page.mouse.move(x + ((hx - x) * k) / 12, y + ((hy - y) * k) / 12);
    await page.waitForTimeout(16);
  }
  // Software GL in CI can run at a few fps: wait until the piece is under the finger.
  await page.waitForFunction(([i, hx, hy]) => {
    const [nx, ny] = window.__game.debug_piece(i);
    return Math.hypot(nx - hx, ny - hy) < 4;
  }, [i, hx, hy], { timeout: 20000, polling: 100 }).catch(() => {});
  const before = await page.evaluate(() => window.__game.placed());
  const offs = await page.evaluate((i) => Array.from(window.__game.debug_offsets(i)).map((v) => v.toFixed(3)).join(' '), i);
  await page.mouse.up();
  await page.waitForTimeout(350);
  const after = await page.evaluate(() => window.__game.placed());
  if (after === before) {
    const [nx, ny, hx3, hy3] = await page.evaluate((i) => Array.from(window.__game.debug_piece(i)), i);
    console.log(`piece ${i} did not snap: grabbed at ${x.toFixed(0)},${y.toFixed(0)} now ${nx.toFixed(0)},${ny.toFixed(0)} home ${hx3.toFixed(0)},${hy3.toFixed(0)} | at release: table/raw/z ${offs}`);
  }
};
await drag(0);
placed = await page.evaluate(() => window.__game.placed());
console.log(`after 1 drag: placed ${placed}/${total}`);
await page.screenshot({ path: `${out}/02-one-placed.png` });

// mid-drag screenshot: lift a piece and hold it
const [x, y] = await page.evaluate(() => Array.from(window.__game.debug_piece(5)));
await page.mouse.move(x, y);
await page.mouse.down();
await page.mouse.move(x + 40, y - 120, { steps: 8 });
await page.waitForTimeout(200);
await page.screenshot({ path: `${out}/03-dragging.png` });
await page.mouse.up();
await page.waitForTimeout(400);

for (let i = 1; i < total; i++) await drag(i);
placed = await page.evaluate(() => window.__game.placed());
console.log(`after all drags: placed ${placed}/${total}, complete=${await page.evaluate(() => window.__game.complete())}`);
await page.waitForTimeout(1200);
await page.screenshot({ path: `${out}/04-complete.png` });
await page.waitForTimeout(1500);
await page.screenshot({ path: `${out}/05-card.png` });
for (const i of [0, 7, total - 1]) {
  console.log(`piece ${i} screen now/home`, (await page.evaluate((i) => Array.from(window.__game.debug_piece(i)).map((v) => v.toFixed(0)).join(' '), i)),
    '| offsets', await page.evaluate((i) => Array.from(window.__game.debug_offsets(i)).map((v) => v.toFixed(3)).join(' '), i));
}
console.log(errors.length ? `console:\n${errors.join('\n')}` : 'console: clean');
await browser.close();
