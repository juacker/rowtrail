// Run from web/ with node scripts/check-cards.mjs.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { build, preview } from 'vite';

process.env.VITE_MOCK = '1';
if (process.platform === 'linux') process.env.TMPDIR = '/tmp';
const outDir = await mkdtemp(join(tmpdir(), 'rowtrail-cards-'));
const light = process.argv.includes('--light');
const lightNodes = Number(process.env.CARD_LIGHT_NODES ?? 500);
let server, browser;
try {
  await build({ mode: 'development', build: { outDir }, logLevel: 'error' });
  server = await preview({ mode: 'development', build: { outDir }, preview: { host: '127.0.0.1', port: 0 } });
  const args = ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--disable-background-networking', '--disable-features=AutofillServerCommunication'];
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', args });
  console.log(JSON.stringify({ browser: browser.version(), args }));
  const page = await browser.newPage({ viewport: light ? { width: 320, height: 320 } : { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  // Latin square: every count occupies every position once.
  for (const counts of [[0, 50, 300, 150], [50, 150, 0, 300], [150, 300, 50, 0], [300, 0, 150, 50]]) {
    for (const count of counts) {
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/?graph-stress&cards=${count}${light ? `&light&nodes=${lightNodes}` : ''}`);
      const json = await page.locator('[data-card-result]').getAttribute('data-card-result', { timeout: 60000 });
      const result = JSON.parse(json);
      console.log(json);
      assert.deepEqual(errors, []);
      assert.equal(result.nodes, light ? lightNodes : 10000);
      assert.equal(result.edges, result.nodes - 1);
      if (light) assert.ok(result.overlayMs.length >= 2);
      assert.equal(result.minVisible, count);
      assert.ok(!count || result.motion > 10);
      assert.ok(result.maxDrift < 1);
      assert.ok(result.intervals.length >= 2);
    }
  }
} finally {
  await browser?.close();
  await server?.close();
  await rm(outDir, { recursive: true, force: true });
}
