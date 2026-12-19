import assert from 'node:assert/strict';
import { idle } from './check-relations.mjs';

// Mock mode: the connections panel collapses and reopens from the keyboard at each layout, while the canvas takes the
// freed space, Sigma draws at the new size and the exploration stays as it was.

/** The shell's layout and the canvas exploration, measured. */
function measure(page) {
  return page.evaluate(() => {
    const doc = globalThis.document;
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
    const toggle = doc.querySelector('.panel-toggle');
    const t = toggle.getBoundingClientRect();
    const hit = doc.elementFromPoint(t.left + t.width / 2, t.top + t.height / 2);
    const canvas = doc.querySelector('[data-testid=graph-canvas]');
    const surface = doc.querySelector('.graph-surface');
    const nodes = surface.querySelector('canvas.sigma-nodes');
    const panel = doc.querySelector('.panel-left');
    const c = canvas.getBoundingClientRect();
    const cards = Array.from(doc.querySelectorAll('.card-layer article'));
    const selected = cards.find((el) => el.dataset.selected === 'true');
    const s = selected?.getBoundingClientRect();
    return {
      expanded: toggle.getAttribute('aria-expanded'),
      focused: doc.activeElement === toggle,
      toggleReachable: toggle.contains(hit) && t.top >= 0 && t.left >= 0 && t.right <= globalThis.innerWidth && t.bottom <= globalThis.innerHeight,
      panelShown: panel.checkVisibility(),
      canvas: rect(canvas),
      visibleCanvasArea: Math.max(0, Math.min(c.right, globalThis.innerWidth) - Math.max(c.left, 0))
        * Math.max(0, Math.min(c.bottom, globalThis.innerHeight) - Math.max(c.top, 0)),
      details: rect(doc.querySelector('.panel-right')),
      // Sigma sizes its layers to the whole-pixel size of the surface it last measured.
      drawn: { width: parseFloat(nodes.style.width), height: parseFloat(nodes.style.height) },
      surface: { width: surface.offsetWidth, height: surface.offsetHeight },
      nodes: globalThis.graphView.nodes(),
      cards: cards.map((el) => el.getAttribute('aria-label')).sort(),
      selected: selected?.getAttribute('aria-label') ?? null,
      selectedInside: s !== undefined && s.left >= c.left - 0.5 && s.right <= c.right + 0.5 && s.top >= c.top - 0.5 && s.bottom <= c.bottom + 0.5,
    };
  });
}

/** Waits for the frame after the toggle, when Sigma has drawn at the canvas size. */
async function settle(page) {
  await page.evaluate(() => new Promise((done) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(done))));
  await idle(page);
}

/** Drags the empty canvas near its bottom-right corner, which ends the framing of the opened search hit. */
async function pan(page) {
  const canvas = await page.getByTestId('graph-canvas').boundingBox();
  const x = canvas.x + canvas.width - 12, y = canvas.y + canvas.height - 12;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 30, y - 10, { steps: 5 });
  // Held still past Sigma's drag timeout, so the release adds no inertia.
  await page.waitForTimeout(150);
  await page.mouse.up();
}

// Opening a search hit focuses Results in the details panel. Scrolling to that control must keep the graph in view.
async function checkCollapsedSearch(browser, url, keyboard) {
  const page = await browser.newPage({ viewport: { width: 320, height: 280 } });
  try {
    await page.goto(url);
    await page.locator('[data-ready=true]').waitFor();
    const toggle = page.getByRole('button', { name: 'Connections panel' });
    if (keyboard) {
      await page.keyboard.press('Tab');
      assert.ok(await toggle.evaluate(el => el === globalThis.document.activeElement));
      await page.keyboard.press('Enter');
    } else await toggle.click();
    const search = page.getByRole('searchbox');
    await search.fill('juan.perez@example.com');
    await search.press('Enter');
    const hit = page.getByTestId('search-results').getByRole('button').first();
    await hit.waitFor();
    if (keyboard) {
      for (let i = 0; i < 16 && !await hit.evaluate(el => el === globalThis.document.activeElement); i++) await page.keyboard.press('Tab');
      assert.ok(await hit.evaluate(el => el === globalThis.document.activeElement));
    } else await hit.click({ trial: true });
    const before = await measure(page);
    assert.ok(before.toggleReachable && before.visibleCanvasArea > 0);
    if (keyboard) await page.keyboard.press('Enter');
    else await hit.click();
    await page.getByTestId('row-details').waitFor();
    await settle(page);
    const closed = await measure(page);
    const state = await page.evaluate(() => {
      const doc = globalThis.document;
      const reachable = el => {
        const box = el.getBoundingClientRect();
        return el.contains(doc.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      };
      return { scrollY: globalThis.scrollY, title: reachable(doc.querySelector('article[data-selected=true] .row-title')),
        results: reachable(doc.activeElement) && doc.activeElement === doc.querySelector('[data-testid=row-details] button') };
    });
    const evidence = { ...state, canvasAreaBeforeHit: before.visibleCanvasArea, visibleCanvasArea: closed.visibleCanvasArea, toggle: closed.toggleReachable };
    assert.ok(closed.visibleCanvasArea > 0 && closed.toggleReachable && state.title && state.results, JSON.stringify(evidence));
    await page.keyboard.press('Enter');
    await hit.waitFor();
    assert.ok(await hit.evaluate(el => el === globalThis.document.activeElement));
    if (keyboard) {
      await page.keyboard.press('/');
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Space');
    } else await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
    console.log(`Collapsed search (${keyboard ? 'keyboard' : 'pointer'}): ${JSON.stringify(evidence)}`);
  } finally {
    await page.close();
  }
}

async function checkTabletResults(browser, url) {
  const page = await browser.newPage({ viewport: { width: 600, height: 900 } });
  try {
    await page.goto(url);
    await page.locator('[data-ready=true]').waitFor();
    const search = page.getByRole('searchbox');
    await search.fill('juan.perez@example.com');
    await search.press('Enter');
    const hits = page.getByTestId('search-results').getByRole('button');
    await hits.first().waitFor();
    assert.equal(await hits.count(), 4);
    const toggle = page.getByRole('button', { name: 'Connections panel' });
    await toggle.click();
    const panel = page.getByTestId('details-panel');
    for (const [width, height, track, canvas] of [[600, 900, 180, 623], [800, 1280, 256, 927], [900, 700, 180, 423]]) {
      await page.setViewportSize({ width, height });
      await settle(page);
      const closed = await measure(page);
      assert.equal(closed.details.height, track);
      assert.equal(Math.round(closed.canvas.height), canvas);
      assert.ok(closed.focused && closed.toggleReachable);
      const complete = await hits.evaluateAll(buttons => {
        const panel = buttons[0].closest('aside').getBoundingClientRect();
        return buttons.filter(el => {
          const box = el.getBoundingClientRect();
          return box.top >= panel.top && box.bottom <= panel.bottom;
        }).length;
      });
      assert.equal(complete, 1);
      console.log(`Tablet Results ${width}×${height}: ${track}px Results, ${canvas}px canvas, ${complete}/4 complete`);
    }
    await hits.first().click();
    const back = page.getByRole('button', { name: '← Results' });
    await back.waitFor();
    assert.ok(await back.evaluate(el => el === globalThis.document.activeElement));
    await page.keyboard.press('Enter');
    assert.ok(await hits.first().evaluate(el => el === globalThis.document.activeElement));
    for (let i = 1; i < 4; i++) await page.keyboard.press('Tab');
    assert.ok(await hits.last().evaluate(el => el === globalThis.document.activeElement));
    await hits.last().click({ trial: true });
    assert.ok(await panel.evaluate(el => el.scrollTop > 0 && globalThis.scrollY === 0));
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  } finally {
    await page.close();
  }
}

// A short viewport must scroll before the graph is squeezed to zero, including on a second collapse.
async function checkShortResize(page, selected, errors) {
  const camera = () => page.evaluate(() => globalThis.graphView.camera().getState());
  const panned = await camera();
  await page.keyboard.press('Space');
  await settle(page);
  await page.setViewportSize({ width: 320, height: 128 });
  const trace = [];
  for (const expanded of ['false', 'true', 'false']) {
    if (trace.length) await page.keyboard.press('Space');
    await settle(page);
    const state = await measure(page);
    assert.equal(state.expanded, expanded);
    trace.push({ canvas: state.canvas.height, surface: state.surface, drawn: state.drawn });
    assert.ok(state.toggleReachable && state.focused);
    assert.equal(state.selected, selected);
    assert.deepEqual(await camera(), panned);
  }
  console.log(`320×128 resize, reopen, recollapse: ${JSON.stringify(trace)}, errors: ${JSON.stringify(errors)}`);
  assert.deepEqual(errors, []);
  for (const { canvas, surface, drawn } of trace) {
    assert.ok(canvas > 0 && surface.width > 0 && surface.height === Math.round(canvas));
    assert.deepEqual(drawn, surface);
  }
  const back = page.getByTestId('row-details').getByRole('button').first();
  await back.focus();
  await back.click({ trial: true });
  assert.ok(await page.evaluate(() => globalThis.scrollY > 0));
  await page.getByRole('button', { name: 'Connections panel' }).click();
  assert.equal((await measure(page)).expanded, 'true');
}

export async function checkLeftPanel(browser, url) {
  await checkTabletResults(browser, url);
  for (const keyboard of [false, true]) await checkCollapsedSearch(browser, url, keyboard);
  const viewports = [[375, 330], [320, 280], [600, 330], [1440, 900], [1280, 520], [800, 600], [600, 900], [375, 667], [375, 480]];
  // Panning releases the opened hit's automatic framing, which otherwise also triggers a redraw.
  const cases = viewports.flatMap(([width, height]) => [false, true].map((panned) => ({ width, height, panned })));
  // With the connection rows closed, the details determine the height of the tablet's shared panel row.
  for (const panned of [false, true]) cases.push({ width: 800, height: 1280, closeRows: true, panned });
  for (const { width, height, closeRows, panned } of cases) {
    const name = `${width}×${height}${panned ? ' after a pan' : ''}`;
    const page = await browser.newPage({ viewport: { width, height } });
    try {
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(url);
      await page.locator('.graph-surface canvas.sigma-nodes').waitFor();
      if (closeRows) {
        const connections = page.getByRole('complementary', { name: 'Connections' });
        const rows = connections.getByRole('button', { expanded: true });
        await rows.first().waitFor();
        assert.equal(await rows.count(), 2);
        await rows.first().click();
        await rows.first().click();
        assert.equal(await rows.count(), 0);
      }
      await page.getByRole('searchbox').fill('juan.perez@example.com');
      await page.getByRole('searchbox').press('Enter');
      await page.getByTestId('search-results').getByRole('button').first().click();
      await page.getByTestId('row-details').waitFor();
      await settle(page);
      if (panned) {
        await pan(page);
        await settle(page);
      }
      const camera = () => page.evaluate(() => globalThis.graphView.camera().getState());
      const originalCamera = panned ? await camera() : null;
      const open = await measure(page);
      assert.equal(open.expanded, 'true', `${name}: the panel starts open`);
      assert.ok(open.panelShown && open.selected !== null, `${name}: ${JSON.stringify(open)}`);
      assert.deepEqual(open.drawn, open.surface, `${name}: Sigma did not draw at the starting size`);

      // Keyboard only: the toggle is the stop before the search field, the page's first.
      await page.keyboard.press('/');
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Enter');
      await settle(page);
      const closed = await measure(page);
      assert.deepEqual({ expanded: closed.expanded, focused: closed.focused, reachable: closed.toggleReachable, shown: closed.panelShown },
        { expanded: 'false', focused: true, reachable: true, shown: false }, `${name}: collapsed`);
      const area = ({ width, height }) => width * height;
      assert.ok(area(closed.canvas) > area(open.canvas), `${name}: the canvas did not grow: ${JSON.stringify(open.canvas)} → ${JSON.stringify(closed.canvas)}`);
      assert.ok(closed.visibleCanvasArea > open.visibleCanvasArea, `${name}: visible canvas did not grow: ${open.visibleCanvasArea} → ${closed.visibleCanvasArea}`);
      assert.deepEqual(closed.drawn, closed.surface, `${name}: Sigma did not draw at the new size`);
      assert.deepEqual({ nodes: closed.nodes, cards: closed.cards, selected: closed.selected }, { nodes: open.nodes, cards: open.cards, selected: open.selected },
        `${name}: the exploration changed`);
      if (panned) assert.deepEqual(await camera(), originalCamera);
      if (open.selectedInside) assert.ok(closed.selectedInside, `${name}: the selected card left the canvas`);

      await page.getByTestId('relation-list').getByRole('listitem').last().click({ trial: true });
      // Focus brings the Back button back into view after scrolling to the last relation.
      const back = page.getByTestId('row-details').getByRole('button').first();
      await back.focus();
      assert.ok(await back.evaluate(el => {
        const box = el.getBoundingClientRect();
        return el.contains(globalThis.document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      }), `${name}: cannot reach row details`);
      await page.getByRole('button', { name: 'Connections panel' }).focus();
      await page.keyboard.press('Space');
      await settle(page);
      const reopened = await measure(page);
      assert.deepEqual({ expanded: reopened.expanded, focused: reopened.focused, reachable: reopened.toggleReachable, shown: reopened.panelShown },
        { expanded: 'true', focused: true, reachable: true, shown: true }, `${name}: reopened`);
      assert.deepEqual(reopened.canvas, open.canvas, `${name}: the canvas did not return to its size`);
      assert.deepEqual(reopened.drawn, open.surface, `${name}: Sigma did not draw at the restored size`);
      assert.deepEqual({ nodes: reopened.nodes, cards: reopened.cards, selected: reopened.selected }, { nodes: open.nodes, cards: open.cards, selected: open.selected },
        `${name}: the exploration changed on reopening`);
      if (panned) assert.deepEqual(await camera(), originalCamera);
      if (width === 320 && height === 280 && panned) await checkShortResize(page, reopened.selected, errors);
      assert.deepEqual(errors, []);
      const size = ({ width, height }) => `${Math.round(width)}×${Math.round(height)}`;
      console.log(`Left panel ${name}: canvas ${size(open.canvas)} → ${size(closed.canvas)}, details ${size(open.details)} → ${size(closed.details)}, selected card inside ${open.selectedInside}/${closed.selectedInside}/${reopened.selectedInside}`);
    } finally {
      await page.close();
    }
  }
}
