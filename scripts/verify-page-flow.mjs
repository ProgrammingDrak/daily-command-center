// Isolated browser check for full-screen page flow and the toolbar fit.
// No production requests or user storage: files are fulfilled from disk.
/* global document, window, sketch, getComputedStyle */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
const { chromium } = await import(process.env.QA_PLAYWRIGHT_MODULE || 'playwright-core');
const browser = await chromium.launch(process.env.CHROME_PATH
  ? { executablePath: process.env.CHROME_PATH, headless: true }
  : { channel: process.env.QA_BROWSER_CHANNEL || 'msedge', headless: true });
const shots = process.env.QA_SHOTS || '';
try {
  const context = await browser.newContext({ viewport: { width: 820, height: 1100 }, deviceScaleFactor: 1 });
  await context.route('http://journal-qa.test/**', async route => {
    const file = new URL(route.request().url()).pathname.slice(1);
    if (file.startsWith('api/')) return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
    await route.fulfill({ body: await readFile(path.resolve(file)), contentType:
      file.endsWith('.js') ? 'application/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://journal-qa.test/scripts/journal-pencil-fixture.html');
  const checks = [];
  const check = (condition, name) => { assert.ok(condition, name); checks.push(name); };
  const shot = async name => { if (shots) await page.screenshot({ path: path.join(shots, name + '.png') }); };

  await page.click('[data-expand]');
  await page.waitForSelector('.jsk-overlay.open .journal-sketchbook.is-fullscreen');
  await page.waitForTimeout(400);

  // ── Toolbar: every control is on screen at every width ──
  const clipped = () => page.evaluate(() => [...document.querySelectorAll('.jsk-fsbar button, .jsk-fsbar input')]
    .filter(el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden')
    .filter(el => {
      const r = el.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return r.left < 0 || r.right > window.innerWidth + 0.5 || !(top === el || el.contains(top) || top?.contains(el));
    }).map(el => el.getAttribute('aria-label') || el.textContent.trim()));
  for (const [w, h] of [[390, 844], [768, 1024], [820, 1180], [1024, 768], [1180, 820], [1366, 1024]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.waitForTimeout(250);
    const hidden = await clipped();
    check(hidden.length === 0, `${w}px: no toolbar control is cut off (${hidden.join(', ') || 'none'})`);
    const pressed = await page.locator('.jsk-fsbar [data-fs-tool="pen"]').getAttribute('aria-pressed');
    check(pressed === 'true', `${w}px: Pen is selected and visible`);
    await shot(`toolbar-${w}`);
  }
  const wrapped = () => page.evaluate(() => document.querySelector('.journal-sketchbook').classList.contains('fs-wrap'));
  check(!(await wrapped()), '1366px: the bar is one row');

  // ── Page flow ──
  await page.setViewportSize({ width: 820, height: 1100 });
  await page.waitForTimeout(250);
  const state = () => page.evaluate(() => {
    const top = s => { const el = document.querySelector(s); return el && el.getClientRects().length ? Math.round(el.getBoundingClientRect().top) : null; };
    return { label: document.querySelector('[data-fs-page]').textContent, paper: top('.jsk-paper'),
      prev: top('.jsk-peek-prev'), next: top('.jsk-peek-next'), card: top('[data-new-sheet]'),
      strokes: sketch.readCommitted().map(p => p.length), vh: window.innerHeight };
  });
  async function drawAt(x, y) {
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (let n = 1; n <= 10; n++) await page.mouse.move(x + n * 20, y + Math.sin(n) * 12);
    await page.mouse.up();
    await page.waitForTimeout(80);
  }
  let s = await state();
  check(s.label === '1 / 1' && s.prev === null && s.next === null && s.card !== null, 'one page: no neighbours, New page card under it');
  await drawAt(200, 300);
  check((await state()).strokes[0] === 1, 'drawing on the open page works');

  // New page from the last page: it arrives under page 1 and both stay on screen.
  await page.mouse.move(400, 600);
  await page.mouse.wheel(0, 2000);
  await page.waitForTimeout(200);
  await page.click('.jsk-overlay.open [data-new-sheet]');
  await page.waitForTimeout(900);
  s = await state();
  check(s.label === '2 / 2', 'New page: the new page is the open page');
  check(s.prev !== null && s.prev < 0 && s.paper > 100 && s.paper < s.vh * 0.6, `page 1 is still on screen above the new page (new page top at ${s.paper}px)`);
  await shot('flow-new-page');

  // Draw on the new page, then on page 1 above it, without turning a page.
  await drawAt(200, s.paper + 200);
  let after = await state();
  check(after.strokes[1] === 1 && after.label === '2 / 2', 'drawing on the new page lands on page 2');
  const before = after;
  await drawAt(200, before.paper - 120);
  after = await state();
  check(after.strokes[0] === 2 && after.strokes[1] === 1, 'pen down on the page above draws on page 1');
  check(after.label === '1 / 2', 'page 1 became the open page');
  check(Math.abs(after.next - before.paper) <= 2, `nothing moved on screen (page 2 top ${before.paper}px → ${after.next}px)`);
  await shot('flow-two-pages');

  // And back down: pen on the page below.
  await drawAt(200, after.next + 300);
  const down = await state();
  check(down.strokes[1] === 2 && down.label === '2 / 2', 'pen down on the page below draws on page 2');
  check(Math.abs(down.paper - after.next) <= 2, 'nothing moved on screen going back down');

  // Scrolling moves through pages with no jump.
  await page.click('.jsk-overlay.open [data-fs-add]');
  await page.waitForTimeout(900);
  check((await state()).label === '3 / 3', '+ Page from the last page adds page 3');
  await page.mouse.move(400, 600);
  const labels = new Set();
  for (let n = 0; n < 40; n++) {
    await page.mouse.wheel(0, -120);
    await page.waitForTimeout(40);
    labels.add((await state()).label);
  }
  check(['3 / 3', '2 / 3', '1 / 3'].every(l => labels.has(l)), `scrolling up passes every page (${[...labels].join(', ')})`);
  s = await state();
  check(s.label === '1 / 3' && s.prev === null, 'top of the sketchbook is page 1');
  for (let n = 0; n < 60; n++) { await page.mouse.wheel(0, 120); await page.waitForTimeout(25); }
  s = await state();
  check(s.label === '3 / 3' && s.card !== null, 'bottom of the sketchbook is the last page and the New page card');
  const kept = await page.evaluate(() => sketch.readCommitted().map(p => p.length));
  check(kept[0] === 2 && kept[1] === 2 && kept[2] === 0, 'no ink moved between pages');

  // The page pill still jumps, landing with the page at the top.
  await page.click('.jsk-overlay.open [data-fs-prev]');
  await page.waitForTimeout(150);
  s = await state();
  check(s.label === '2 / 3' && s.prev < s.paper, 'the pill arrow turns to page 2');
  const barBottom = await page.evaluate(() => Math.round(document.querySelector('.jsk-gallery').getBoundingClientRect().top));
  check(Math.abs(s.paper - barBottom) <= 2, 'a turned-to page starts at the top of the view');

  // Phone: same flow.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  s = await state();
  check(s.next !== null && s.next < s.vh, 'phone: the next page is visible under the open page');
  await shot('flow-phone');

  check(errors.length === 0, `no page errors (${errors.join('; ') || 'none'})`);
  console.log(checks.map(name => '  ✓ ' + name).join('\n'));
  console.log(`Page flow checks passed: ${checks.length}.`);
} finally {
  await browser.close();
}
