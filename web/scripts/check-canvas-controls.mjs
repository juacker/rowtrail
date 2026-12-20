import assert from 'node:assert/strict';
import { focusedInView, idle } from './check-relations.mjs';

// Mock mode: canvas management on cards and group cards, from the pointer and from the keyboard.

/** Labels of the cards shown, and of the selected one. */
function cards(page) {
  return page.evaluate(() => {
    const articles = Array.from(globalThis.document.querySelectorAll('.card-layer article'));
    return { shown: articles.map(el => el.getAttribute('aria-label')).sort(),
      selected: articles.find(el => el.dataset.selected === 'true')?.getAttribute('aria-label') ?? null };
  });
}

/**
 * Shown cards, or the named ones, whose box is not wholly inside the canvas or that the canvas controls overlap, by
 * label. A missing named card counts too.
 */
function cardsOutside(page, names = null) {
  return page.evaluate((names) => {
    const canvas = globalThis.document.querySelector('[data-testid=graph-canvas]').getBoundingClientRect();
    const tools = globalThis.document.querySelector('.canvas-tools').getBoundingClientRect();
    const articles = Array.from(globalThis.document.querySelectorAll('.card-layer article'));
    const label = el => el.getAttribute('aria-label');
    const wanted = names ?? articles.map(label);
    return wanted.filter(name => {
      const el = articles.find(article => label(article) === name);
      if (!el) return true;
      const box = el.getBoundingClientRect();
      const inside = box.left >= canvas.left && box.right <= canvas.right && box.top >= canvas.top && box.bottom <= canvas.bottom;
      const covered = box.left < tools.right && box.right > tools.left && box.top < tools.bottom && box.bottom > tools.top;
      return !inside || covered;
    });
  }, names);
}

/**
 * Whether the named cards could all show whole, below the canvas controls, at the farthest zoom that still shows full
 * cards: cards keep their size on screen, while the distances between their nodes scale with the zoom. On-screen grid
 * spacing is then 252 px, 5% over the 240 px at which cards show. Measured from the cards and plotted nodes shown.
 */
function roomAtCardSize(page, names) {
  return page.evaluate((names) => {
    const canvas = globalThis.document.querySelector('[data-testid=graph-canvas]').getBoundingClientRect();
    const tools = globalThis.document.querySelector('.canvas-tools').getBoundingClientRect();
    const plotted = globalThis.graphView.plotted();
    const a = plotted[0], b = plotted.find(({ graph }) => graph.x !== a.graph.x);
    const spacing = 4 * Math.abs((b.view.x - a.view.x) / (b.graph.x - a.graph.x));
    const scale = 252 / spacing;
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (const name of names) {
      const node = plotted.find(({ label }) => label === name);
      const box = Array.from(globalThis.document.querySelectorAll('.card-layer article')).find(el => el.getAttribute('aria-label') === name).getBoundingClientRect();
      const x = node.view.x * scale, y = node.view.y * scale;
      const dx = box.left - canvas.left - node.view.x, dy = box.top - canvas.top - node.view.y;
      left = Math.min(left, x + dx); right = Math.max(right, x + dx + box.width);
      top = Math.min(top, y + dy); bottom = Math.max(bottom, y + dy + box.height);
    }
    return right - left <= canvas.width && bottom - top <= canvas.height - (tools.bottom - canvas.top);
  }, names);
}

/** Card titles, by label, not wholly inside the canvas or under the canvas controls. */
function titlesOutside(page, names) {
  return page.evaluate((names) => {
    const canvas = globalThis.document.querySelector('[data-testid=graph-canvas]').getBoundingClientRect();
    const tools = globalThis.document.querySelector('.canvas-tools').getBoundingClientRect();
    return names.filter((name) => {
      const title = Array.from(globalThis.document.querySelectorAll('.card-layer .row-title')).find(el => el.closest('article').getAttribute('aria-label') === name);
      if (!title) return true;
      const box = title.getBoundingClientRect();
      const covered = box.left < tools.right && box.right > tools.left && box.top < tools.bottom && box.bottom > tools.top;
      return covered || box.left < canvas.left || box.right > canvas.right || box.top < canvas.top || box.bottom > canvas.bottom;
    });
  }, names);
}

/** Nodes plotted outside the canvas, by label. */
function nodesPlottedOutside(page) {
  return page.evaluate(() => {
    const canvas = globalThis.document.querySelector('[data-testid=graph-canvas]').getBoundingClientRect();
    return globalThis.graphView.plotted().filter(({ view }) => view.x < 0 || view.y < 0 || view.x > canvas.width || view.y > canvas.height)
      .map(({ label }) => label);
  });
}

/** Controls of the named cards, as `card: control`, that a pointer cannot reach at their midpoint. */
function controlsOutOfReach(page, names) {
  return page.evaluate((names) => Array.from(globalThis.document.querySelectorAll('.card-layer article'))
    .filter(el => names.includes(el.getAttribute('aria-label')))
    .flatMap(el => Array.from(el.querySelectorAll('.row-title, .group-foot button, .row-actions button')).filter((control) => {
      const box = control.getBoundingClientRect(), x = box.left + box.width / 2, y = box.top + box.height / 2;
      return !control.contains(globalThis.document.elementFromPoint(x, y));
    }).map(control => `${el.getAttribute('aria-label')}: ${control.textContent}`)), names);
}

async function inOwnPage(page, viewport, fn, hasTouch = false) {
  const context = await page.context().browser().newContext({ viewport, hasTouch });
  try {
    const tab = await context.newPage();
    tab.setDefaultTimeout(15000);
    await fn(tab);
  } finally {
    await context.close();
  }
}

/** Whether each card's action buttons fit inside the card, and the controls inside the window. */
function actionsFit(page) {
  return page.evaluate(() => {
    const inside = (inner, outer) => inner.left >= outer.left - 0.5 && inner.right <= outer.right + 0.5;
    const tools = Array.from(globalThis.document.querySelectorAll('.canvas-tools button'))
      .every(el => inside(el.getBoundingClientRect(), { left: 0, right: globalThis.innerWidth }));
    const actions = Array.from(globalThis.document.querySelectorAll('.card-layer .row-actions button'))
      .every(el => inside(el.getBoundingClientRect(), el.closest('article').getBoundingClientRect()));
    return { tools, actions };
  });
}

async function openMaria(page, url) {
  await page.goto(url);
  await page.getByRole('searchbox').fill('maria.garcia@example.com');
  await page.getByRole('searchbox').press('Enter');
  await page.getByTestId('search-results').getByRole('region', { name: /^accounts/i }).getByRole('button').first().click();
  const account = page.getByRole('article', { name: 'maria.garcia@example.com', exact: true });
  const users = account.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Users/ });
  // A key, since on a phone the relation can hang below the canvas, where a pointer cannot reach it.
  await users.focus();
  await page.keyboard.press('Enter');
  const maria = page.getByRole('article', { name: 'María García', exact: true });
  await maria.waitFor();
  await idle(page);
  return { account, maria };
}

export async function checkCanvasControls(page, url) {
  await page.setViewportSize({ width: 1440, height: 900 });
  const tools = page.getByRole('group', { name: 'Graph controls' });
  const { account, maria } = await openMaria(page, url);
  assert.deepEqual(await actionsFit(page), { tools: true, actions: true });

  // Opening María's orders adds a group card; collapsing María keeps her connections, so her neighbourhood still
  // frames the account and the group.
  await maria.getByRole('button', { name: 'María García', exact: true }).click();
  const ordersButton = maria.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Orders/ });
  await ordersButton.focus();
  await page.keyboard.press('Enter');
  const orders = page.getByRole('article', { name: '300 orders', exact: true });
  await orders.waitFor();
  await idle(page);
  await maria.getByRole('button', { name: 'Collapse' }).click();
  await maria.getByRole('button', { name: 'Expand' }).waitFor();
  assert.deepEqual(await actionsFit(page), { tools: true, actions: true });
  // Select María, which centres her title, and zoom in there, pushing her neighbours off the canvas, so the
  // neighbourhood framing has to bring them back.
  await maria.getByRole('button', { name: 'María García', exact: true }).click();
  await idle(page);
  await page.evaluate(() => { const camera = globalThis.graphView.camera(); camera.setState({ ratio: camera.ratio / 4 }); });
  await idle(page);
  const neighbourhood = ['María García', 'maria.garcia@example.com', '300 orders'];
  assert.notDeepEqual(await cardsOutside(page, neighbourhood), [], 'Zooming in left every card on the canvas');
  await maria.getByRole('button', { name: 'Focus neighborhood' }).click();
  await idle(page);
  assert.equal((await cards(page)).selected, 'María García');
  // The orders group card is too tall to show whole with the account two cells above it, so the cards take a compact
  // layout, with smaller bodies, in which every card and control is within pointer reach.
  assert.equal(await page.locator('.card-layer').getAttribute('data-compact'), 'true');
  assert.deepEqual(await cardsOutside(page, neighbourhood), [], 'Cards are clipped or covered after focusing the neighbourhood');
  assert.deepEqual(await controlsOutOfReach(page, neighbourhood), [], 'Controls are out of reach after focusing the neighbourhood');

  // From the keyboard, focus stays on a visible, usable control in the group card once the camera settles.
  await orders.getByRole('button', { name: 'Focus neighborhood' }).focus();
  await page.keyboard.press('Enter');
  await idle(page);
  assert.equal((await cards(page)).selected, '300 orders');
  const focus = await focusedInView(page);
  assert.ok(focus.inside && focus.hit, `Keyboard neighbourhood focus lost its control: ${JSON.stringify(focus)}`);

  // History: back to María, back to the account, forward to María.
  const back = tools.getByRole('button', { name: 'Back' }), forward = tools.getByRole('button', { name: 'Forward' });
  await back.click();
  await idle(page);
  assert.equal((await cards(page)).selected, 'María García');
  while ((await cards(page)).selected !== 'maria.garcia@example.com') {
    assert.equal(await back.getAttribute('aria-disabled'), 'false', 'Back ran out before the account card');
    await back.click();
    await idle(page);
  }
  await forward.click();
  await idle(page);
  assert.notEqual((await cards(page)).selected, 'maria.garcia@example.com');

  // F fits every card to the screen.
  await page.mouse.move(700, 450);
  await page.mouse.wheel(0, -2400);
  await idle(page);
  await page.locator('body').focus();
  await page.keyboard.press('f');
  await idle(page);
  const all = (await cards(page)).shown;
  assert.equal(all.length, await page.evaluate(() => globalThis.graphView.nodes()));
  // Whole cards where they have room, otherwise their titles.
  if (await roomAtCardSize(page, all)) assert.deepEqual(await cardsOutside(page), [], 'Cards are clipped or covered after F');
  else assert.deepEqual(await titlesOutside(page, all), [], 'Titles are clipped or covered after F');

  // A card title dragged under the controls is brought clear of them when Tab reaches it from the canvas.
  const first = page.locator('.card-layer .row-title').first();
  const name = await first.textContent();
  const [from, under] = await Promise.all([first.boundingBox(), tools.boundingBox()]);
  const start = await page.evaluate(() => {
    const canvas = globalThis.document.querySelector('[data-testid=graph-canvas]').getBoundingClientRect();
    for (let y = canvas.bottom - 12; y > canvas.top + 12; y -= 12) {
      for (let x = canvas.left + 12; x < canvas.right - 12; x += 12) {
        if (globalThis.document.elementFromPoint(x, y)?.tagName === 'CANVAS') return { x, y };
      }
    }
    return null;
  });
  const shift = { x: under.x + 20 - from.x, y: under.y + under.height / 2 - (from.y + from.height / 2) };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(start.x + shift.x * i / 10, start.y + shift.y * i / 10);
  // Hold still past Sigma's 100 ms drag timeout, so the release adds no inertia.
  await page.waitForTimeout(250);
  await page.mouse.up();
  await idle(page);
  const hidden = await page.evaluate(() => {
    const title = globalThis.document.querySelector('.card-layer .row-title').getBoundingClientRect();
    return globalThis.document.elementFromPoint(title.left + 4, title.top + title.height / 2)?.closest('.canvas-tools') !== null;
  });
  assert.ok(hidden, `${name} is not under the canvas controls`);
  // The press on the canvas focused it, so Tab goes to the first card.
  assert.equal(await page.evaluate(() => globalThis.document.activeElement?.dataset.testid), 'graph-canvas');
  await page.keyboard.press('Tab');
  await idle(page);
  const revealed = await focusedInView(page);
  assert.deepEqual(revealed, { inside: true, hit: true, label: name }, 'Tab left the card title under the canvas controls');

  await page.keyboard.press('f');
  await idle(page);

  // Delete closes the card holding focus and hands focus to another card's title.
  await maria.getByRole('button', { name: 'María García', exact: true }).focus();
  await page.keyboard.press('Delete');
  await idle(page);
  assert.ok(!(await cards(page)).shown.includes('María García'));
  assert.equal(await page.evaluate(() => globalThis.document.activeElement?.className), 'row-title');
  // Escape clears the selection and returns the details panel to the results.
  await account.getByRole('button', { name: 'maria.garcia@example.com', exact: true }).click();
  await page.getByTestId('row-details').waitFor();
  await page.keyboard.press('Escape');
  await page.getByTestId('search-results').waitFor();
  await idle(page);
  assert.equal((await cards(page)).selected, null);

  // Clear empties the canvas, keeps focus on Clear and ends the history.
  const clear = tools.getByRole('button', { name: 'Clear' });
  await clear.click();
  await page.getByRole('status').filter({ hasText: 'Search a value' }).waitFor();
  await idle(page);
  assert.deepEqual((await cards(page)).shown, []);
  assert.equal(await page.evaluate(() => globalThis.document.activeElement?.textContent), 'Clear');
  assert.deepEqual(await Promise.all([back, forward, clear].map(button => button.getAttribute('aria-disabled'))), ['true', 'true', 'true']);

  // On a phone the controls and the card actions still fit.
  await page.setViewportSize({ width: 390, height: 844 });
  await openMaria(page, url);
  assert.deepEqual(await actionsFit(page), { tools: true, actions: true });
  await page.setViewportSize({ width: 185, height: 844 });
  assert.ok((await actionsFit(page)).tools, 'Wrapped controls must fit within the narrow canvas');
  await checkCardDrag(page, url);
  await checkTouchDrag(page, url);
  for (const initiallySelected of [true, false]) {
    for (const trigger of ['click', 'Enter']) await checkLateAddresses(page, url, 'Escape', initiallySelected, trigger);
  }
  for (const input of ['pan', 'search']) await checkLateAddresses(page, url, input);
  await checkFitMount(page, url);
  for (const scenario of ['keys', 'error', 'drag', 'Tab', 'Shift+Tab', 'neighborhood', 'keyboard neighborhood']) await checkPagedFit(page, url, scenario);
  // On shorter canvases the group shows whole only in a compact layout, whether it stayed mounted or was paged offscreen.
  for (const height of [700, 600]) {
    for (const scenario of ['neighborhood', 'keyboard neighborhood', 'F']) await checkPagedFit(page, url, scenario, height);
  }
  for (const scenario of ['neighborhood', 'keyboard neighborhood', 'F']) await checkPagedFit(page, url, scenario, 700, true);
  await checkDragDuringFit(page, url);
  // Orders opens a group card at once, so only rows opened in place can arrive after F.
  await checkFitDuringOpen(page, url, /^Addresses/, false);
  await checkFitDuringOpen(page, url, /^Addresses/, true);
  await checkDeleteFromDetails(page, url);
  await checkFitCrowd(page, url);
  await checkPhone(page, url);
  console.log('Canvas controls: neighbourhood, history, F, Delete, Escape, Clear, card drags and phone framing passed');
}

/** A card's graph position, a card's and a control's place on screen, and the camera. */
async function where(page, card, control) {
  const [cardBox, controlBox, graph] = await Promise.all([card.boundingBox(), control.boundingBox(), page.evaluate((name) => {
    const node = globalThis.graphView.plotted().find(({ label }) => label === name);
    const { x, y, ratio } = globalThis.graphView.camera().getState();
    return { node: node.graph, camera: { x, y, ratio } };
  }, await card.getAttribute('aria-label'))]);
  return { card: { x: cardBox.x, y: cardBox.y }, control: { x: controlBox.x, y: controlBox.y }, ...graph };
}

/** Presses at `from`, moves by `by` in steps and holds still past Sigma's drag timeout, so the release adds no inertia. */
async function drag(page, from, by, steps = 10) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  for (let i = 1; i <= steps; i++) await page.mouse.move(from.x + by.x * i / steps, from.y + by.y * i / steps);
  await page.waitForTimeout(250);
  await page.mouse.up();
  await idle(page);
}

// A drag from a card's title or subtitle pans the canvas as one from bare canvas does: the card and a control on another
// card move by the drag, and the card keeps its graph position. A click on a card button runs it without moving the
// camera; a press on one that travels pans instead. A drag in a scrolling list selects text there, and the wheel scrolls it.
async function checkCardDrag(page, url) {
  await inOwnPage(page, { width: 1440, height: 900 }, async (tab) => {
    const { account, maria } = await openMaria(tab, url);
    const neighbour = maria.getByRole('button', { name: 'Close' });
    for (const part of ['.row-title', '.row-entity']) {
      const before = await where(tab, account, neighbour);
      const box = await account.locator(part).boundingBox();
      const by = { x: 60, y: 40 };
      await drag(tab, { x: box.x + 20, y: box.y + box.height / 2 }, by, 1);
      const after = await where(tab, account, neighbour);
      const moved = (a, b) => ({ x: Math.round(b.x - a.x), y: Math.round(b.y - a.y) });
      assert.deepEqual([moved(before.card, after.card), moved(before.control, after.control)], [by, by], `A drag from the card ${part} did not pan by the drag`);
      assert.deepEqual(after.node, before.node, `A drag from the card ${part} moved the row in the graph`);
      assert.equal(await account.getAttribute('data-selected'), 'true', `A drag from the card ${part} changed the selection`);
      assert.equal(await tab.evaluate(() => globalThis.getSelection().toString()), '', `A drag from the card ${part} selected text`);
    }
    const camera = () => tab.evaluate(() => globalThis.graphView.camera().getState());
    const still = await camera();
    await account.getByRole('button', { name: 'Collapse' }).click();
    await account.getByRole('button', { name: 'Expand' }).waitFor();
    await idle(tab);
    assert.deepEqual(await camera(), still, 'A click on Collapse moved the camera');
    await account.getByRole('button', { name: 'Expand' }).click();
    await idle(tab);
    const close = await account.getByRole('button', { name: 'Close' }).boundingBox();
    await drag(tab, { x: close.x + close.width / 2, y: close.y + close.height / 2 }, { x: 40, y: 0 });
    assert.equal(await account.count(), 1, 'A drag from Close closed the card');
    assert.notDeepEqual(await camera(), still, 'A drag from Close did not pan');
    // The full field list scrolls; a drag in it selects its text and leaves the camera.
    await maria.getByRole('button', { name: /more$|Show all/ }).click();
    const list = maria.locator('.field-list');
    await list.waitFor();
    await idle(tab);
    const fixed = await camera();
    const value = await list.locator('dd').first().boundingBox();
    await drag(tab, { x: value.x + 2, y: value.y + value.height / 2 }, { x: 60, y: 0 });
    assert.deepEqual(await camera(), fixed, 'A drag in the field list moved the camera');
    assert.notEqual(await tab.evaluate(() => globalThis.getSelection().toString()), '', 'A drag in the field list selected no text');
    const top = await list.evaluate(el => el.scrollTop);
    await tab.mouse.move(value.x + 10, value.y + value.height / 2);
    await tab.mouse.wheel(0, 80);
    await tab.waitForFunction(top => globalThis.document.querySelector('.field-list').scrollTop > top, top);
    await idle(tab);
    assert.deepEqual(await camera(), fixed, 'The wheel over the field list moved the camera');
  });
}

async function checkTouchDrag(page, url) {
  await inOwnPage(page, { width: 1440, height: 900 }, async tab => {
    const { account, maria } = await openMaria(tab, url);
    const cdp = await tab.context().newCDPSession(tab);
    const neighbor = maria.locator('.row-title');
    for (const part of ['.row-title', '.row-entity']) {
      const before = await where(tab, account, neighbor);
      const b = await account.locator(part).boundingBox();
      const x = Math.round(b.x + 10), y = Math.round(b.y + b.height / 2);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + 40, y: y + 20 }] });
      await tab.waitForTimeout(250);
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await idle(tab);
      const after = await where(tab, account, neighbor);
      for (const el of ['card', 'control']) {
        assert.deepEqual([Math.round(after[el].x - before[el].x), Math.round(after[el].y - before[el].y)], [40, 20], part);
      }
      assert.deepEqual(before.node, after.node);
    }
    await account.getByRole('button', { name: 'Collapse' }).tap();
    await account.getByRole('button', { name: 'Expand' }).tap();
    await maria.locator('.row-title').tap();
    await idle(tab);
    assert.equal(await maria.getAttribute('data-selected'), 'true');
    await idle(tab);
    await maria.getByRole('button', { name: /more$|Show all/ }).tap();
    const list = maria.locator('.field-list');
    const b = await list.boundingBox();
    const x = Math.round(b.x + 30), y = Math.round(b.y + b.height - 8);
    const fixed = await tab.evaluate(() => globalThis.graphView.camera().getState());
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - 65 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await tab.waitForFunction(() => globalThis.document.querySelector('.field-list').scrollTop > 0);
    assert.deepEqual(await tab.evaluate(() => globalThis.graphView.camera().getState()), fixed);
    await tab.getByRole('button', { name: 'Fit', exact: true }).tap();
    await idle(tab);
    await account.getByRole('button', { name: 'Close' }).tap();
    await account.waitFor({ state: 'detached' });
  }, true);
}

async function checkLateAddresses(page, url, input, initiallySelected = true, trigger = 'click') {
  await inOwnPage(page, { width: 1440, height: 900 }, async tab => {
    const { maria } = await openMaria(tab, url);
    await maria.locator('.row-title').click();
    await idle(tab);
    if (!initiallySelected) {
      await tab.keyboard.press('Escape');
      await idle(tab);
    }
    assert.equal(await tab.evaluate(() => globalThis.graphView.selected()), initiallySelected ? 'María García' : null);
    await tab.evaluate(() => {
      const read = globalThis.Response.prototype.text;
      globalThis.Response.prototype.text = async function () {
        const body = await read.call(this);
        if (JSON.parse(body).rows?.[0]?.entity.endsWith('addresses')) {
          globalThis.addressLabels = JSON.parse(body).rows.map(row => row.label);
          globalThis.Response.prototype.text = read;
          await new Promise(resolve => { globalThis.releaseAddresses = resolve; });
        }
        return body;
      };
    });
    const opener = maria.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Addresses/ });
    if (trigger === 'click') await opener.click();
    else await opener.press('Enter');
    await tab.waitForFunction(() => !!globalThis.releaseAddresses);
    if (input === 'pan') {
      const b = await maria.locator('.row-entity').boundingBox();
      await drag(tab, { x: b.x + 12, y: b.y + 6 }, { x: 45, y: 30 });
    } else if (input === 'Escape') await tab.keyboard.press('Escape');
    else {
      const search = tab.getByRole('searchbox');
      await search.fill('juan.perez@example.com');
      await search.press('Enter');
      await tab.getByTestId('search-results').getByRole('button').first().click();
    }
    await idle(tab);
    const before = await tab.evaluate(() => {
      globalThis.beforeReplyFocus = globalThis.document.activeElement;
      return { camera: globalThis.graphView.camera().getState(), count: globalThis.graphView.nodes(), selected: globalThis.graphView.selected() };
    });
    if (input === 'Escape') assert.equal(before.selected, null);
    await tab.evaluate(() => globalThis.releaseAddresses());
    await tab.waitForFunction(n => globalThis.graphView.nodes() === n + globalThis.addressLabels.length
      && globalThis.addressLabels.every(label => globalThis.graphView.plotted().some(node => node.label === label)), before.count);
    await idle(tab);
    assert.deepEqual(await tab.evaluate(() => [globalThis.graphView.camera().getState(), globalThis.graphView.selected(),
      globalThis.document.activeElement === globalThis.beforeReplyFocus]), [before.camera, before.selected, true], input);
  });
}

async function trackCardMeasurements(tab) {
  await tab.evaluate(() => {
    const rect = globalThis.Element.prototype.getBoundingClientRect;
    const reads = [];
    globalThis.Element.prototype.getBoundingClientRect = function () {
      if (this.matches('.row-anchor')) reads.push(this.dataset.cardId);
      return rect.call(this);
    };
    globalThis.finishReads = () => { globalThis.Element.prototype.getBoundingClientRect = rect; return reads; };
  });
}

// Follow the same Fit from its first measurements through the render that mounts the offscreen neighbor.
async function checkFitMount(page, url) {
  await inOwnPage(page, { width: 1440, height: 900 }, async tab => {
    const { account, maria } = await openMaria(tab, url);
    await tab.getByTestId('graph-canvas').focus();
    const box = await account.boundingBox(), neighbor = await maria.boundingBox();
    const canvas = await tab.getByTestId('graph-canvas').boundingBox();
    const direction = Math.sign(neighbor.x - box.x);
    const from = { x: canvas.x + canvas.width / 2, y: canvas.y + canvas.height - 8 };
    for (let i = 0; i < 10 && await maria.count(); i++) await drag(tab, from, { x: direction * 80, y: 0 });
    await account.waitFor();
    assert.equal(await maria.count(), 0, 'Fit needs to start with the neighbor offscreen');
    await trackCardMeasurements(tab);
    await tab.getByRole('button', { name: 'Fit', exact: true }).click();
    await maria.waitFor();
    await idle(tab);
    const reads = await tab.evaluate(() => globalThis.finishReads());
    const ids = await tab.locator('.row-anchor').evaluateAll(nodes => nodes.map(node => node.dataset.cardId));
    assert.equal(ids.length, 2);
    assert.deepEqual(reads.sort(), ids.sort(), 'Fit must measure each card once through neighbor mount and layout');
  });
}

// The loading group receives its rows or an error alert while it is outside the card layer, or, when `mounted`, its rows
// while it stays on the canvas.
async function checkPagedFit(page, url, scenario, height = 900, mounted = false) {
  await inOwnPage(page, { width: 1440, height }, async tab => {
    await tab.goto(url);
    const search = tab.getByRole('searchbox');
    await search.fill('María García');
    await search.press('Enter');
    await tab.getByTestId('search-results').getByRole('region', { name: /^users/i }).getByRole('button').first().click();
    const maria = tab.getByRole('article', { name: 'María García', exact: true });
    const group = tab.getByRole('article', { name: '300 orders', exact: true });
    if (!mounted) await tab.evaluate(fail => {
      const read = globalThis.Response.prototype.text;
      globalThis.Response.prototype.text = async function () {
        const body = await read.call(this);
        if (JSON.parse(body).rows?.[0]?.entity.endsWith('orders')) {
          globalThis.Response.prototype.text = read;
          await new Promise(resolve => { globalThis.releaseOrders = resolve; });
          if (fail) throw new Error('Orders temporarily unavailable');
        }
        return body;
      };
    }, scenario === 'error');
    await maria.getByRole('button', { name: /^Orders/ }).press('Enter');
    const canvas = tab.getByTestId('graph-canvas');
    const b = await canvas.boundingBox();
    if (mounted) {
      await group.locator('.group-row').first().waitFor();
      await idle(tab);
      await canvas.focus();
    } else {
      await tab.waitForFunction(() => !!globalThis.releaseOrders);
      await group.getByRole('button', { name: 'Loading…' }).waitFor();
      await idle(tab);
      await canvas.focus();
      const from = { x: b.x + b.width / 2, y: b.y + b.height - 8 };
      const direction = Math.sign((await group.boundingBox()).x - (await maria.boundingBox()).x);
      for (let i = 0; i < 10 && await group.count(); i++) await drag(tab, from, { x: direction * 90, y: 0 });
      await group.waitFor({ state: 'detached' });
      await tab.evaluate(() => globalThis.releaseOrders());
      await idle(tab);
      assert.equal(await group.count(), 0);
    }
    const tabbing = scenario === 'Tab' || scenario === 'Shift+Tab';
    const paused = tabbing || scenario === 'keys' || scenario === 'drag';
    if (paused) {
      await tab.clock.install();
      await tab.clock.pauseAt(new Date(Date.now() + 1000));
    }
    await trackCardMeasurements(tab);
    if (scenario === 'neighborhood') await maria.getByRole('button', { name: 'Focus neighborhood' }).click();
    else if (scenario === 'keyboard neighborhood') await maria.getByRole('button', { name: 'Focus neighborhood' }).press('Enter');
    else if (scenario === 'keys') {
      await tab.keyboard.down('f');
      await tab.keyboard.down('f'); // Holding F sends a repeat before the group remounts.
      await tab.keyboard.up('f');
      await tab.keyboard.press('Shift');
      await tab.keyboard.press('z');
    } else await tab.keyboard.press('f');
    if (tabbing) {
      await tab.clock.runFor(40);
      assert.ok(await tab.evaluate(() => globalThis.graphView.camera().isAnimated()));
      await tab.keyboard.press(scenario);
    }
    if (paused && scenario !== 'drag') {
      await tab.clock.runFor(500);
      await tab.clock.resume();
    }
    if (scenario === 'drag') {
      // Stop after layout has mounted and measured the populated group, while the corrected Fit is moving.
      for (let i = 0; i < 18 && !await group.locator('.group-row').count(); i++) await tab.clock.runFor(16);
      assert.equal(await group.locator('.group-row').count(), 25);
      assert.ok(await tab.evaluate(() => globalThis.graphView.camera().isAnimated()));
      await tab.mouse.move(b.x + 8, b.y + b.height - 8);
      await tab.mouse.down();
      const state = () => tab.evaluate(() => globalThis.graphView.camera().getState());
      const before = await state();
      await tab.mouse.move(b.x + 68, b.y + b.height - 48);
      const moved = await state();
      assert.notDeepEqual(moved, before);
      await tab.clock.runFor(500);
      assert.deepEqual(await state(), moved, 'A corrected Fit moved the camera after a drag');
      await tab.mouse.up();
      await tab.clock.resume();
    } else {
      await idle(tab);
      const failed = scenario === 'error';
      assert.equal(await group.locator('.group-row').count(), failed ? 0 : 25);
      if (failed) await group.getByRole('alert').waitFor();
      if (tabbing) assert.deepEqual(await focusedInView(tab),
        { inside: true, hit: true, label: scenario === 'Tab' ? 'María García' : 'Clear' });
      const buttons = await group.locator('.group-foot button, .row-actions button').evaluateAll(nodes => nodes.map(node => {
        const b = node.getBoundingClientRect();
        const x = b.x + b.width / 2, y = b.y + b.height / 2;
        return { x, y, hit: node.contains(globalThis.document.elementFromPoint(x, y)) };
      }));
      const reads = await tab.evaluate(() => globalThis.finishReads());
      assert.equal(new Set(reads).size, reads.length, 'Correcting Fit must reuse the committed measurements');
      assert.equal(buttons.length, 4);
      if (scenario === 'keyboard neighborhood') assert.deepEqual(await focusedInView(tab), { inside: true, hit: true, label: 'Focus neighborhood' });
      if (height < 900) {
        assert.equal(await tab.locator('.card-layer').getAttribute('data-compact'), 'true');
        assert.deepEqual(await cardsOutside(tab), [], 'The compact layout must show both cards');
        assert.deepEqual(await controlsOutOfReach(tab, ['María García', '300 orders']), [], 'Compact cards must keep every control within pointer reach');
      }
      assert.ok(buttons.every(button => button.hit), 'The first framing command must put the pager and all actions within pointer reach');
      if (failed) {
        const first = await group.boundingBox();
        await tab.keyboard.press('f');
        await idle(tab);
        const second = await group.boundingBox();
        assert.ok(Math.abs(first.y - second.y) < 1 && Math.abs(first.x - second.x) < 1,
          `Fit moved the error card from ${JSON.stringify(first)} to ${JSON.stringify(second)}`);
      }
      await tab.mouse.click(buttons[0].x, buttons[0].y);
      await group.getByText(failed ? 'Showing 25 of 300' : 'Showing 50 of 300', { exact: true }).waitFor();
    }
  });
}

async function checkDragDuringFit(page, url) {
  await inOwnPage(page, { width: 1440, height: 900 }, async tab => {
    await openMaria(tab, url);
    const canvas = await tab.getByTestId('graph-canvas').boundingBox();
    const x = canvas.x + 8, y = canvas.y + canvas.height - 8;
    await tab.mouse.move(x, y);
    await tab.clock.install();
    await tab.clock.pauseAt(new Date(Date.now() + 1000));
    await tab.keyboard.press('f');
    await tab.clock.runFor(64);
    assert.ok(await tab.evaluate(() => globalThis.graphView.camera().isAnimated()));
    await tab.mouse.down();
    const state = () => tab.evaluate(() => globalThis.graphView.camera().getState());
    const before = await state();
    await tab.mouse.move(x + 70, y - 45);
    const moved = await state();
    assert.notEqual(moved.x, before.x);
    assert.notEqual(moved.y, before.y);
    assert.equal(moved.ratio, before.ratio);
    await tab.clock.runFor(500);
    assert.deepEqual(await state(), moved, 'Fit continued moving the camera during the drag');
    await tab.mouse.up();
    await tab.clock.resume();
  });
}

// F pressed while a relation opened by click or Enter from María's card is still loading: the fit is the newest camera move,
// so the rows that arrive after it stay where they open, and neither the camera nor the selection moves to them. The
// mock answers on a timer, so the paused page clock holds the response.
async function checkFitDuringOpen(page, url, relation, byPointer) {
  await inOwnPage(page, { width: 1440, height: 900 }, async (tab) => {
    const { maria } = await openMaria(tab, url);
    await maria.getByRole('button', { name: 'María García', exact: true }).click();
    await idle(tab);
    const opener = maria.getByRole('region', { name: 'Relations' }).getByRole('button', { name: relation });
    await opener.focus();
    const nodes = await tab.evaluate(() => globalThis.graphView.nodes());
    await tab.evaluate((nodes) => {
      // The target of each camera move, and whether one started once the rows were added.
      const camera = globalThis.graphView.camera();
      const animate = camera.animate.bind(camera);
      globalThis.moves = [];
      globalThis.late = false;
      camera.animate = (...args) => {
        globalThis.moves.push(args[0]);
        if (globalThis.graphView.nodes() > nodes) globalThis.late = true;
        return animate(...args);
      };
    }, nodes);
    const box = await opener.boundingBox();
    const fitButton = await tab.getByRole('group', { name: 'Graph controls' }).getByRole('button', { name: 'Fit' }).boundingBox();
    await tab.clock.install();
    await tab.clock.pauseAt(new Date(Date.now() + 1000));
    try {
      if (byPointer) await tab.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      else await tab.keyboard.press('Enter');
      assert.equal(await tab.evaluate(() => globalThis.graphView.nodes()), nodes, `${relation}: the response was not held`);
      if (byPointer) await tab.mouse.click(fitButton.x + fitButton.width / 2, fitButton.y + fitButton.height / 2);
      else await tab.keyboard.press('f');
      await tab.clock.runFor(3000);
    } finally {
      await tab.clock.resume();
    }
    await idle(tab);
    const [moves, late, count, selected] = await tab.evaluate(() => [globalThis.moves, globalThis.late, globalThis.graphView.nodes(), globalThis.graphView.selected()]);
    assert.ok(count > nodes, `${relation}: no rows opened`);
    assert.equal(late, false, `${relation}: the camera moved to the rows after F`);
    assert.equal(selected, 'María García', `${relation}: the selection moved to the rows after F`);
    const fit = moves.at(-1), state = await tab.evaluate(() => globalThis.graphView.camera().getState());
    assert.ok(Math.abs(state.x - fit.x) < 1e-9 && Math.abs(state.y - fit.y) < 1e-9 && Math.abs(state.ratio - fit.ratio) < 1e-9, `${relation}: the camera is not where F took it`);
  });
}

// Delete with focus on "← Results" in the details of a row opened from search closes the card and leaves focus on a card title.
async function checkDeleteFromDetails(page, url) {
  await inOwnPage(page, { width: 1440, height: 900 }, async (tab) => {
    const { account } = await openMaria(tab, url);
    await account.getByRole('button', { name: 'maria.garcia@example.com', exact: true }).click();
    const back = tab.getByTestId('row-details').getByRole('button', { name: '← Results' });
    await back.focus();
    await tab.keyboard.press('Delete');
    await idle(tab);
    assert.equal(await account.count(), 0, 'Delete from the details left the card');
    const focus = await focusedInView(tab);
    assert.deepEqual(focus, { inside: true, hit: true, label: 'María García' }, `Delete from the details left focus on ${JSON.stringify(focus)}`);
  });
}

// F frames each of María's opened relations in full between the canvas edges and below the controls.
async function checkFitCrowd(page, url) {
  await inOwnPage(page, { width: 1440, height: 900 }, async (tab) => {
    const { maria } = await openMaria(tab, url);
    const relations = maria.getByRole('region', { name: 'Relations' }).getByRole('button');
    const select = async () => {
      await maria.getByRole('button', { name: 'María García', exact: true }).focus();
      await tab.keyboard.press('Enter');
      await idle(tab);
    };
    await select();
    await relations.first().waitFor();
    const count = await relations.count();
    for (let i = 0; i < count; i++) {
      await select();
      await relations.nth(i).focus();
      await tab.keyboard.press('Enter');
      await idle(tab);
    }
    await tab.locator('body').focus();
    await tab.keyboard.press('f');
    await idle(tab);
    const shown = await cards(tab);
    assert.ok(shown.shown.length >= 5, `Only ${shown.shown.length} cards opened`);
    assert.equal(await tab.locator('.card-layer').getAttribute('data-tier'), 'card');
    assert.equal(shown.shown.length, await tab.evaluate(() => globalThis.graphView.nodes()));
    assert.equal(await roomAtCardSize(tab, shown.shown), true, 'María\'s relations had no room for whole cards');
    assert.deepEqual(await cardsOutside(tab), [], 'Cards are clipped or covered after F');
  });
}

// On a phone the canvas is too short for a whole card: F plots every node inside the canvas; Back and Forward from
// there show the selected card in full with its title in reach; the neighbourhood from the keyboard keeps full cards
// and focus on its control.
async function checkPhone(page, url) {
  await inOwnPage(page, { width: 390, height: 844 }, async (tab) => {
    const { account, maria } = await openMaria(tab, url);
    await maria.getByRole('button', { name: 'María García', exact: true }).focus();
    await tab.keyboard.press('Enter');
    await idle(tab);
    const tools = tab.getByRole('group', { name: 'Graph controls' });
    const fit = async () => {
      await tools.getByRole('button', { name: 'Fit' }).click();
      await idle(tab);
      assert.deepEqual(await nodesPlottedOutside(tab), [], 'F left nodes outside the phone canvas');
    };
    // Fit shows dots here, so history steps start with no card to show.
    await fit();
    assert.equal(await tab.locator('.card-layer').getAttribute('data-tier'), 'dot');
    for (const [button, name] of [['Back', 'maria.garcia@example.com'], ['Forward', 'María García']]) {
      await tools.getByRole('button', { name: button }).click();
      await idle(tab);
      const card = name === 'María García' ? maria : account;
      assert.equal(await tab.evaluate(() => globalThis.graphView.selected()), name, `${button} selected another card`);
      assert.equal(await tab.locator('.card-layer').getAttribute('data-tier'), 'card', `${button} on a phone did not show a full card`);
      const title = await card.getByRole('button', { name, exact: true }).evaluate((el) => {
        const canvas = globalThis.document.querySelector('[data-testid=graph-canvas]').getBoundingClientRect();
        const box = el.getBoundingClientRect(), x = box.left + box.width / 2, y = box.top + box.height / 2;
        return x > canvas.left && x < canvas.right && y > canvas.top && y < canvas.bottom && el.contains(globalThis.document.elementFromPoint(x, y));
      });
      assert.ok(title, `${button} on a phone left ${name}'s title out of reach`);
    }
    const neighborhood = maria.getByRole('button', { name: 'Focus neighborhood' });
    for (const collapsed of [false, true]) {
      if (collapsed) {
        await tools.getByRole('button', { name: 'Back' }).click();
        await idle(tab);
        await account.getByRole('button', { name: 'Collapse' }).click();
        await tools.getByRole('button', { name: 'Forward' }).click();
        await idle(tab);
      }
      for (const key of [false, true]) {
        if (key) {
          await tools.getByRole('button', { name: 'Back' }).click();
          await idle(tab);
          await tools.getByRole('button', { name: 'Forward' }).click();
          await idle(tab);
          await neighborhood.press('Enter');
        } else await neighborhood.click();
        await idle(tab);
        for (const card of [account, maria]) {
          const hit = await card.locator('.row-title').evaluate(el => {
            const b = el.getBoundingClientRect();
            return el.contains(globalThis.document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
          });
          assert.ok(hit, `Phone neighborhood title missed (collapsed=${collapsed}, keyboard=${key})`);
        }
        if (key) assert.deepEqual(await focusedInView(tab), { inside: true, hit: true, label: 'Focus neighborhood' });
      }
    }
    await idle(tab);
    assert.equal((await cards(tab)).selected, 'María García');
    const kept = await focusedInView(tab);
    assert.deepEqual({ ...kept, label: await tab.evaluate(() => globalThis.document.activeElement?.getAttribute('aria-label')) },
      { inside: true, hit: true, label: 'Focus neighborhood' }, `Keyboard neighbourhood focus on a phone moved focus: ${JSON.stringify(kept)}`);
    await fit();
  });
}
