// Build a temporary mock-mode bundle and exercise the real renderer in system Chromium.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { checkCanvasControls } from './check-canvas-controls.mjs';
import { checkCanvasUnmount } from './check-canvas-unmount.mjs';
import { checkCardTiers, checkNarrowCard } from './check-card-tiers.mjs';
import { checkLeftPanel } from './check-left-panel.mjs';
import { checkRelations } from './check-relations.mjs';
import { checkSearchCard } from './check-search-card.mjs';
import { chromium } from 'playwright-core';
import { build, preview } from 'vite';
import { frameStatistics, assertSmoothPan } from '../src/mock/frame-statistics.ts';

// Chromium puts Unix sockets below TMPDIR; long checkout paths exceed sun_path.
if (process.platform === 'linux') process.env.TMPDIR = '/tmp';
process.env.VITE_MOCK = '1';
const outDir = await mkdtemp(join(tmpdir(), 'rowtrail-graph-'));
let server, browser, disabledBrowser;
try {
  await build({ mode: 'development', build: { outDir, emptyOutDir: true }, logLevel: 'warn' });
  server = await preview({ mode: 'development', build: { outDir }, preview: { host: '127.0.0.1', port: 0, strictPort: false } });
  const url = `http://127.0.0.1:${server.httpServer.address().port}/`;
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium',
    args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--disable-background-networking', '--disable-features=AutofillServerCommunication'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(url);
  const nodes = page.locator('.graph-surface canvas.sigma-nodes');
  await nodes.waitFor();
  const gpu = await nodes.evaluate(canvas => {
    const gl = canvas.getContext('webgl2') ?? canvas.getContext('webgl');
    if (!gl || gl.isContextLost()) throw new Error('Node layer has no active WebGL context');
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    return debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  });
  // The framebuffer is discarded after compositing. Sample the Chromium screenshot
  // of just the node layer so labels, rings and the graph background cannot pass.
  const style = '.graph-canvas { background: black !important } .graph-surface canvas:not(.sigma-nodes), .graph-hint, .card-layer, .canvas-tools { visibility: hidden !important }';
  async function nodePixels() {
    const png = await nodes.screenshot({ style });
    return page.evaluate(async data => {
      const img = await globalThis.createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob());
      const ctx = new globalThis.OffscreenCanvas(img.width, img.height).getContext('2d');
      ctx.drawImage(img, 0, 0);
      const pixels = ctx.getImageData(0, 0, img.width, img.height).data;
      let count = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (Math.max(pixels[i], pixels[i + 1], pixels[i + 2]) > 120) count++;
      }
      return count;
    }, png.toString('base64'));
  }
  assert.equal(await nodePixels(), 0);
  await page.getByRole('searchbox').fill('juan.perez@example.com');
  await page.getByRole('searchbox').press('Enter');
  await page.getByTestId('search-results').getByRole('button').first().click();
  await page.getByTestId('row-details').waitFor();
  const pixels = await nodePixels();
  assert.ok(pixels > 80, `Only ${pixels} node pixels after selection`);
  if (process.env.GRAPH_SHOT) {
    const path = resolve(process.env.GRAPH_SHOT);
    await mkdir(dirname(path), { recursive: true });
    await page.screenshot({ path });
  }
  console.log(`Chromium ${browser.version()}, ${gpu}, empty 0 pixels, selected ${pixels} pixels`);
  await page.setViewportSize({ width: 800, height: 600 });
  const stressFailures = [];
  for (let run = 1; run <= 3; run++) {
    await page.goto(`${url}?graph-stress`);
    const result = await page.locator('[data-stress-result]').getAttribute('data-stress-result', { timeout: 60000 });
    const { intervals, ...sample } = JSON.parse(result);
    const stats = frameStatistics(intervals);
    assert.equal(sample.nodes, 10000);
    assert.equal(sample.edges, 9999);
    console.log(`Stress run ${run}: ${JSON.stringify({ ...sample, ...stats })}`);
    const focused = Number(await page.locator('[data-focus-ratio]').getAttribute('data-focus-ratio'));
    const focus = await page.locator('[data-focus-ratio]').evaluate(el => ({ ...el.dataset }));
    assert.ok(Number(focus.focusSpacing) >= Number(focus.nodeDiameter), 'Neighbourhood markers overlap');
    console.log(`Focus spacing ${focus.focusSpacing}px, node diameter ${focus.nodeDiameter}px`);
    assert.ok(sample.fitRatio > 1, 'Expected fit to zoom out on the stress graph');
    assert.equal(focused, Math.min(3, sample.fitRatio));
    try {
      assertSmoothPan(stats);
    } catch (error) {
      stressFailures.push(`Run ${run}: ${error.message}`);
    }
  }
  assert.deepEqual(stressFailures, []);
  await checkCardTiers(page, url);
  await checkNarrowCard(page, url);
  await checkRelations(page, url, process.env.RELATIONS_SHOTS);
  await checkSearchCard(browser, url);
  await checkCanvasControls(page, url);
  await checkCanvasUnmount(browser, url);
  await checkLeftPanel(browser, url);
  assert.deepEqual(errors, []);
  disabledBrowser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', args: ['--disable-webgl'] });
  const fallback = await disabledBrowser.newPage();
  await fallback.goto(url);
  await fallback.getByText('WebGL is unavailable. You can still search and inspect rows.').waitFor();
  console.log('WebGL disabled: fallback visible');
} finally {
  await disabledBrowser?.close();
  await browser?.close();
  await server?.close();
  await rm(outDir, { recursive: true, force: true });
}
