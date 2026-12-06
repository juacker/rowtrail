// Headless screenshots of the web UI in mock mode.
//
//   npm run shots
//
// Starts a Vite dev server with VITE_MOCK=1 on a free 127.0.0.1 port, drives the system Chromium via
// playwright-core (no browser download), writes PNGs to web/screenshots/ and always shuts both down.
// Env: CHROMIUM_PATH (default /usr/bin/chromium), SHOTS_DIR (default web/screenshots).

import { mkdir } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(process.env.SHOTS_DIR ?? join(webRoot, 'screenshots'));
const executablePath = process.env.CHROMIUM_PATH ?? '/usr/bin/chromium';
const VIEWPORT = { width: 1440, height: 900 };

function freePort() {
  return new Promise((ok, fail) => {
    const srv = createNetServer();
    srv.unref();
    srv.on('error', fail);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => ok(port));
    });
  });
}

async function main() {
  await mkdir(outDir, { recursive: true });
  process.env.VITE_MOCK = '1';
  const port = await freePort();
  const server = await createServer({
    root: webRoot,
    configFile: join(webRoot, 'vite.config.ts'),
    logLevel: 'warn',
    server: { host: '127.0.0.1', port, strictPort: true, hmr: false },
  });
  let browser;
  const written = [];
  const pageErrors = [];
  try {
    await server.listen();
    const url = `http://127.0.0.1:${port}/`;
    console.log(`vite (mock) listening on ${url}`);

    browser = await chromium.launch({
      executablePath,
      headless: true,
      args: [
        '--use-angle=swiftshader',
        '--enable-unsafe-swiftshader',
        '--ignore-gpu-blocklist',
        '--disable-background-networking',
        '--disable-features=AutofillServerCommunication',
      ],
    });
    const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 1 });
    page.on('pageerror', (e) => pageErrors.push(e.message));
    page.on('console', (m) => {
      if (m.type() === 'error') pageErrors.push(m.text());
    });
    page.on('response', (r) => {
      if (r.status() >= 400) pageErrors.push(`HTTP ${r.status()} ${r.url()}`);
    });

    const shot = async (name) => {
      const path = join(outDir, `${name}.png`);
      await page.screenshot({ path });
      written.push(path);
    };

    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="app-shell"][data-ready="true"]', { timeout: 30_000 });
    await page.waitForSelector('[data-testid="connection-c1"]');
    await shot('01-shell');

    await page.fill('input[name="q"]', 'juan.perez@example.com');
    await page.press('input[name="q"]', 'Enter');
    const hits = page.getByTestId('search-results').getByRole('button');
    for (const column of ['email', 'contact_email']) {
      await hits.filter({ has: page.locator('mark').getByText(column, { exact: true }) }).first().waitFor();
    }
    await shot('02-search');

    await page.click('[data-testid="search-results"] .hit >> nth=0');
    await page.waitForSelector('[data-testid="relation-list"] .relation');
    await shot('03-details');

    if (pageErrors.length > 0) throw new Error(`Page reported errors:\n${pageErrors.join('\n')}`);
  } finally {
    if (browser) await browser.close();
    await server.close();
  }
  for (const p of written) console.log(`wrote ${p}`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.stack ?? e.message : e);
  process.exit(1);
});
