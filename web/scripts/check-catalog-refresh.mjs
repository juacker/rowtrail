// Run against the production bundle. Only API responses are supplied by the test.
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { preview } from 'vite';

const books = { id: 'c1', name: 'Books', engine: 'sqlite', database: 'books.db', entity_count: 1,
  readonly: { session_enforced: true, user_can_write: false, notes: [] } };
const movies = { ...books, id: 'c2', name: 'Movies' };
const entity = { id: 'c1:main.books', connection_id: 'c1', schema: 'main', table: 'books', display_name: 'Books',
  columns: [], primary_key: ['id'], label_column: 'title', row_estimate: 1 };
const row = { entity: entity.id, key: { id: 1 }, label: 'Book One', row: { id: 1, title: 'Book One' } };

async function assertShortReasonVisible(description) {
  const reason = description.locator('p');
  assert.equal(await reason.textContent(), 'Offline (unavailable)');
  const measured = await reason.evaluate(el => {
    const scroller = el.parentElement;
    const clip = scroller.getBoundingClientRect();
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    const text = range.getBoundingClientRect();
    return { top: text.top - clip.top, bottom: text.bottom - clip.top, left: text.left - clip.left,
      right: text.right - clip.left, width: scroller.clientWidth, height: scroller.clientHeight, scrollTop: scroller.scrollTop };
  });
  assert.ok(measured.scrollTop === 0 && measured.bottom > measured.top && measured.top >= 0 &&
    measured.bottom <= measured.height && measured.left >= 0 && Math.round(measured.right) <= measured.width,
  `Offline (unavailable) must be fully visible: ${JSON.stringify(measured)}`);
}

async function check(browser, url, message) {
  const page = await browser.newPage({ viewport: { width: 800, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  let adds = 0, refreshes = 0;
  let removed = false;
  const longError = message !== 'Offline';
  const retryMessage = longError ? 'Still offline. '.repeat(24).trim() : 'Still offline';
  const transitions = longError ? ['Offline', message, 'Offline'] : [];
  const failures = [message, retryMessage, ...transitions];
  const delayedRemoval = Promise.withResolvers();
  const delayedRetry = Promise.withResolvers();
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/connections' && route.request().method() === 'POST') {
      adds++;
      return route.fulfill({ status: 201, json: movies });
    }
    if (path === '/api/connections/c2' && route.request().method() === 'DELETE') {
      await delayedRemoval.promise;
      removed = true;
      return route.fulfill({ status: 204 });
    }
    if (path === '/api/schema' && adds) {
      refreshes++;
      if (refreshes === 2) await delayedRetry.promise;
      if (refreshes <= failures.length) return route.fulfill({ status: 503, json: { error: { code: 'unavailable', message: failures[refreshes - 1] } } });
    }
    const responses = {
      '/api/health': { ok: true, version: 'test' }, '/api/connections': adds && !removed ? [books, movies] : [books],
      '/api/schema': { entities: [entity], relations: [] }, '/api/neighbors': { groups: [] },
      '/api/search': { query_kind: 'text', hits: [{ column: 'title', entity: entity.id, row }], searched: 1, truncated: false, elapsed_ms: 1, errors: [] },
    };
    assert.ok(Object.hasOwn(responses, path), path);
    return route.fulfill({ json: responses[path] });
  });
  try {
    await page.goto(url);
    const toggle = page.getByRole('button', { name: 'Connections panel' });
    const canvas = page.getByTestId('graph-canvas');
    await page.getByRole('button', { name: 'Books', expanded: true }).click();
    const open = await canvas.boundingBox();
    await toggle.click();
    const closed = await canvas.boundingBox();
    assert.ok(closed.height >= open.height, `Sparse tablet canvas ${open.height} → ${closed.height}`);
    await toggle.click();
    await page.setViewportSize({ width: 320, height: 280 });
    await page.getByRole('button', { name: 'Add connection' }).click();
    await toggle.click();
    await page.getByLabel('Connection URL').fill('sqlite://movies.db');
    await page.getByRole('main').getByRole('button', { name: 'Add connection' }).click();
    const alert = page.getByRole('alert');
    await alert.waitFor();
    const retry = alert.getByRole('button', { name: 'Retry refresh' });
    const box = await alert.boundingBox();
    const searchBox = await page.getByRole('searchbox').boundingBox();
    assert.ok(box.y >= searchBox.y + searchBox.height && box.y + box.height <= 280);
    await retry.click({ trial: true });
    const description = alert.getByText('Refresh failed').locator('..');
    if (!longError) await assertShortReasonVisible(description);
    if (longError && process.platform === 'linux') {
      assert.equal(await description.evaluate(el => el.offsetWidth - el.clientWidth), 15, 'Exercise classic Linux scrollbars');
    }
    await description.focus();
    assert.ok(await description.evaluate(el => el === globalThis.document.activeElement));
    await description.press('End');
    await page.waitForFunction(() => {
      const el = globalThis.document.activeElement;
      return el.scrollHeight - el.scrollTop <= el.clientHeight + 1;
    });
    const search = page.getByRole('searchbox');
    await search.fill('Book One');
    await search.press('Enter');
    const hit = page.getByTestId('search-results').getByRole('button');
    await hit.click();
    const results = page.getByRole('button', { name: '← Results' });
    await results.waitFor();
    assert.ok(await results.evaluate(el => el === globalThis.document.activeElement));
    const title = canvas.getByRole('button', { name: 'Book One', exact: true });
    await title.waitFor();
    const reachable = el => {
      const box = el.getBoundingClientRect();
      return el.contains(globalThis.document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    };
    const graph = await canvas.boundingBox();
    assert.ok(graph.height > 0 && graph.y >= box.y + box.height && graph.y + graph.height <= 280);
    for (const control of [toggle, title, results, retry]) assert.ok(await control.evaluate(reachable), `${control} is offscreen or covered`);
    assert.equal(await page.evaluate(() => globalThis.scrollY), 0);
    assert.ok((await alert.innerText()).includes(message));
    await results.press('Enter');
    assert.ok(await hit.evaluate(el => el === globalThis.document.activeElement));
    const originalAlert = await alert.elementHandle();
    await retry.click();
    if (longError) {
      await description.focus();
      assert.ok(await description.evaluate(el => el.scrollTop > 0));
    } else await toggle.click();
    delayedRetry.resolve();
    await alert.getByText(/Still offline/).waitFor();
    if (longError) {
      assert.equal(await description.evaluate(el => el.scrollTop), 0, 'Changed error must start at the top');
      assert.ok(await description.evaluate(el => {
        const reason = el.querySelector('p').firstChild;
        const firstWord = el.ownerDocument.createRange();
        firstWord.setStart(reason, 0);
        firstWord.setEnd(reason, 5);
        const word = firstWord.getBoundingClientRect();
        const clip = el.getBoundingClientRect();
        return word.height > 0 && word.top >= clip.top && word.bottom <= clip.bottom;
      }));
      assert.ok(await description.evaluate(el => el === globalThis.document.activeElement));
      assert.equal((await alert.boundingBox()).height, box.height);
    } else {
      assert.ok(await toggle.evaluate(el => el === globalThis.document.activeElement));
      assert.ok(await alert.evaluate((el, original) => el === original, originalAlert));
      await toggle.click();
    }
    assert.ok(await alert.evaluate((el, original) => el === original, originalAlert));
    for (const next of transitions) {
      if (next === 'Offline') {
        await description.press('End');
        await page.waitForFunction(() => {
          const el = globalThis.document.activeElement;
          return el.scrollTop > 0 && el.scrollHeight - el.scrollTop <= el.clientHeight + 1;
        });
        await description.press('Tab');
        assert.ok(await retry.evaluate(el => el === el.ownerDocument.activeElement));
      }
      await retry.press('Enter');
      await alert.getByText(`${next} (unavailable)`, { exact: true }).waitFor();
      if (next === 'Offline') await assertShortReasonVisible(description);
      assert.equal(await description.evaluate(el => el.scrollTop), 0);
      assert.equal(Math.round((await alert.boundingBox()).height), 49);
      assert.equal(Math.round((await canvas.boundingBox()).height), 91);
      assert.ok(await retry.evaluate(el => el === el.ownerDocument.activeElement));
      assert.ok(await alert.evaluate((el, original) => el === original, originalAlert));
    }
    await retry.click();
    await alert.waitFor({ state: 'detached' });
    assert.ok(await toggle.evaluate(el => el === globalThis.document.activeElement));
    await toggle.click();
    assert.equal(await page.getByRole('button', { name: 'Movies', exact: true }).count(), 1);
    assert.equal(adds, 1);
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Remove Movies' }).click();
    await toggle.click();
    await search.fill('Before');
    delayedRemoval.resolve();
    await page.waitForFunction(() => !globalThis.document.querySelector('.panel-left .link').disabled);
    assert.ok(await search.evaluate(el => el === globalThis.document.activeElement));
    await page.keyboard.type(' after');
    assert.equal(await search.inputValue(), 'Before after');
    assert.equal(await page.getByTestId('connection-c2').count(), 0);
    assert.deepEqual(errors, []);
    console.log(`Sparse canvas ${Math.round(open.height)} → ${Math.round(closed.height)}px at 800×900. Error (${message.length} chars) ${Math.round(box.height)}px, canvas ${Math.round(graph.height)}px at 320×280. Search, retry and reopen passed.`);
  } finally { delayedRemoval.resolve(); delayedRetry.resolve(); await page.close(); }
}

async function checkPickerRecovery(browser, url) {
  const page = await browser.newPage({ viewport: { width: 320, height: 280 } });
  const requests = [];
  let registered = false;
  let schemaOffline = false;
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    requests.push(`${route.request().method()} ${path}`);
    if (path === '/api/connections/pick-sqlite') return route.fulfill({ status: 201, body: 'null' });
    if (path === '/api/connections') return route.fulfill({ json: registered ? [books, movies] : [books] });
    if (path === '/api/schema') return schemaOffline
      ? route.fulfill({ status: 503, json: { error: { code: 'unavailable', message: 'Offline' } } })
      : route.fulfill({ json: { entities: [entity], relations: [] } });
    assert.equal(path, '/api/health');
    return route.fulfill({ json: { ok: true, version: 'test' } });
  });
  try {
    await page.goto(url);
    await page.getByRole('button', { name: 'Add connection' }).click();
    const toggle = page.getByRole('button', { name: 'Connections panel' });
    await toggle.click();
    const draft = page.getByLabel('Connection URL');
    const editor = page.locator('.connection-editor');
    await draft.fill('sqlite://draft.db');
    const picker = page.getByRole('button', { name: 'Open SQLite file…' });
    await picker.click();
    const refresh = page.getByRole('button', { name: 'Refresh connections' });
    await refresh.waitFor();
    assert.ok(await picker.evaluate(el => el === globalThis.document.activeElement));
    assert.equal(await draft.inputValue(), 'sqlite://draft.db');
    const staleRead = requests.length;
    await refresh.click();
    await page.waitForFunction(() => !globalThis.document.querySelector('.catalog-notice button').disabled);
    assert.deepEqual(requests.slice(staleRead), ['GET /api/connections', 'GET /api/schema']);
    assert.ok(await refresh.evaluate(el => el === globalThis.document.activeElement));
    assert.equal(await draft.inputValue(), 'sqlite://draft.db');
    await draft.focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    const cancel = page.getByRole('button', { name: 'Cancel' });
    assert.ok(await cancel.evaluate(el => el === el.ownerDocument.activeElement));
    assert.ok(await editor.evaluate(el => el.scrollTop > 0));
    await cancel.press('Enter');
    assert.ok(await toggle.evaluate(el => el === globalThis.document.activeElement));
    assert.ok(await refresh.evaluate(el => {
      const box = el.getBoundingClientRect();
      return el === el.ownerDocument.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    }));
    const header = await page.locator('.topbar').boundingBox();
    const graph = await page.getByTestId('graph-canvas').boundingBox();
    assert.equal(Math.round(graph.y - header.y - header.height), 52, 'Collapsed Refresh track height');
    const start = requests.length;
    registered = true;
    schemaOffline = true;
    await refresh.click();
    const retry = page.getByRole('alert').getByRole('button', { name: 'Retry refresh' });
    await retry.waitFor();
    assert.ok(await retry.evaluate(el => el === globalThis.document.activeElement));
    schemaOffline = false;
    await retry.press('Enter');
    await refresh.waitFor();
    assert.ok(await refresh.evaluate(el => el === globalThis.document.activeElement));
    assert.deepEqual(requests.slice(start), ['GET /api/connections', 'GET /api/schema', 'GET /api/connections', 'GET /api/schema']);
    assert.deepEqual(requests.filter(r => r.startsWith('POST')), ['POST /api/connections/pick-sqlite']);
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
    await toggle.click();
    assert.equal(await page.getByRole('button', { name: 'Movies', exact: true }).count(), 1);
    console.log('Collapsed picker recovery retained the draft until Cancel and recovered one late registration using read-only refresh and retry.');
  } finally { await page.close(); }
}

const server = await preview({ preview: { host: '127.0.0.1', port: 0 } });
let browser;
try {
  browser = await chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'], executablePath: process.env.CHROMIUM_PATH ?? '/usr/bin/chromium', args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-background-networking', '--disable-features=AutofillServerCommunication'] });
  const url = `http://127.0.0.1:${server.httpServer.address().port}/`;
  await checkPickerRecovery(browser, url);
  for (const message of ['Schema unavailable. '.repeat(15).slice(0, 290), 'Offline']) {
    await check(browser, url, message);
  }
} finally { await browser?.close(); await server.close(); }
