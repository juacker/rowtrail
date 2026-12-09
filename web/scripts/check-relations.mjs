import assert from 'node:assert/strict';

// Mock mode: open relations from cards, page a large relation and one with an unknown count.
// Waits until the camera and every node have finished moving and the cards have been redrawn: a reveal moves the
// camera one frame after its card changes and Sigma redraws the next, so the cards must hold still for three frames.
export async function idle(page) {
  for (let i = 0; i < 20; i++) {
    await page.waitForFunction(() => globalThis.graphView?.idle());
    const still = await page.evaluate(() => new Promise(done => {
      const layer = () => globalThis.document.querySelector('.card-layer')?.style.transform;
      const before = layer();
      const frame = n => globalThis.requestAnimationFrame(() => n > 1 ? frame(n - 1) : done(layer() === before));
      frame(3);
    }));
    if (still && await page.evaluate(() => globalThis.graphView.idle())) return;
  }
  throw new Error('Camera did not settle');
}

async function settled(locator) {
  await idle(locator.page());
  return locator.boundingBox();
}

function near(actual, expected, message) {
  for (const key of ['x', 'y', 'width', 'height']) {
    assert.ok(Math.abs(actual[key] - expected[key]) <= 0.5, `${message}: ${JSON.stringify(actual)} vs ${JSON.stringify(expected)}`);
  }
}

// Where the focused control is: inside the canvas, and receiving the pointer there.
export function focusedInView(page) {
  return page.evaluate(() => {
    const focused = globalThis.document.activeElement;
    const box = focused.getBoundingClientRect();
    const canvas = globalThis.document.querySelector('[data-testid=graph-canvas]').getBoundingClientRect();
    const inside = box.left >= canvas.left - 0.5 && box.right <= canvas.right + 0.5 && box.top >= canvas.top - 0.5 && box.bottom <= canvas.bottom + 0.5;
    const hit = globalThis.document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return { inside, hit: focused.contains(hit), label: focused.getAttribute('aria-label') ?? focused.textContent };
  });
}

// A control activated in place keeps focus while its card changes around it; it must stay in view within a few
// frames of the change, and once everything has settled, without tabbing away.
async function staysInView(page, name, label) {
  await page.waitForFunction(text => globalThis.document.activeElement?.textContent === text, label);
  let result;
  for (let frame = 0; frame < 8; frame++) {
    await page.evaluate(() => new Promise(done => globalThis.requestAnimationFrame(done)));
    result = await focusedInView(page);
    if (result.inside && result.hit) break;
  }
  assert.deepEqual(result, { inside: true, hit: true, label }, `${name}: "${label}" left the canvas when activated`);
  await idle(page);
  assert.deepEqual(await focusedInView(page), { inside: true, hit: true, label }, `${name}: "${label}" left the canvas once settled`);
}

// Tabs through every control of a card; each must be brought inside the canvas and receive the pointer there.
async function tabThrough(page, card, name) {
  await card.getByRole('button', { name, exact: true }).focus();
  let visited = 0;
  for (; visited < 120; visited++) {
    await page.keyboard.press('Tab');
    if (!await card.evaluate(el => el.contains(globalThis.document.activeElement))) break;
    await idle(page);
    const result = await focusedInView(page);
    assert.ok(result.inside, `${name}: "${result.label}" is focused outside the canvas`);
    assert.ok(result.hit, `${name}: "${result.label}" is covered where it is shown`);
  }
  assert.ok(visited > 3 && visited < 120, `${name}: tabbed through ${visited} controls`);
  return visited;
}

// Moves keyboard focus from a card's title to the control whose text matches.
async function tabTo(page, card, name, pattern) {
  await card.getByRole('button', { name, exact: true }).focus();
  for (let i = 0; i < 120; i++) {
    await page.keyboard.press('Tab');
    if (!await card.evaluate(el => el.contains(globalThis.document.activeElement))) break;
    const text = await page.evaluate(() => globalThis.document.activeElement?.textContent ?? '');
    if (pattern.test(text)) {
      await idle(page);
      return;
    }
  }
  throw new Error(`${name}: no control matches ${pattern}`);
}

// Moves keyboard focus to the control whose text matches, then activates it.
async function activate(page, card, name, pattern) {
  await tabTo(page, card, name, pattern);
  await page.keyboard.press('Enter');
}

// A small canvas can show a card as a chip; zoom in on its title with the wheel, as a user would.
async function zoomTo(page, card, name) {
  await idle(page);
  for (let i = 0; i < 12 && !await card.and(page.locator('.row-card')).count(); i++) {
    // Over the title, or the canvas centre when a small canvas does not show the title.
    const box = await card.getByRole('button', { name, exact: true }).boundingBox({ timeout: 5000 }).catch(() => null);
    const canvas = await page.getByTestId('graph-canvas').boundingBox();
    const x = box ? box.x + box.width / 2 : canvas.x + canvas.width / 2, y = box ? box.y + box.height / 2 : canvas.y + canvas.height / 2;
    await page.mouse.move(Math.min(Math.max(x, canvas.x + 4), canvas.x + canvas.width - 4), Math.min(Math.max(y, canvas.y + 4), canvas.y + canvas.height - 4));
    await page.mouse.wheel(0, -240);
    await idle(page);
  }
  assert.equal(await card.and(page.locator('.row-card')).count(), 1, `${name} did not show as a card`);
}

// Keyboard only: every control of a full card, and a group card down to its footer, is brought into view.
async function checkKeyboardReach(page, url, small) {
  await page.goto(url);
  if (small) await page.addStyleTag({ content: '.graph-canvas { width: 320px; height: 320px; flex: none }' });
  await page.getByRole('searchbox').fill('maria.garcia@example.com');
  await page.getByRole('searchbox').press('Enter');
  await page.getByTestId('search-results').getByRole('region', { name: /^accounts/i }).getByRole('button').first().click();
  const account = page.getByRole('article', { name: 'maria.garcia@example.com', exact: true });
  await zoomTo(page, account, 'maria.garcia@example.com');
  await account.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Users/ }).waitFor();
  const controls = [await tabThrough(page, account, 'maria.garcia@example.com')];
  await activate(page, account, 'maria.garcia@example.com', /^Users/);
  const maria = page.getByRole('article', { name: 'María García', exact: true });
  await maria.waitFor();
  await zoomTo(page, maria, 'María García');
  await activate(page, maria, 'María García', /more$/);
  await maria.locator('.field-list').waitFor();
  await maria.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Orders/ }).waitFor();
  await staysInView(page, 'María García', 'Show fewer fields');
  await activate(page, maria, 'María García', /^Collapse$/);
  await staysInView(page, 'María García', 'Expand');
  await page.keyboard.press('Enter');
  await staysInView(page, 'María García', 'Collapse');
  controls.push(await tabThrough(page, maria, 'María García'));
  await activate(page, maria, 'María García', /^Orders/);
  const group = page.getByRole('article', { name: '300 orders', exact: true });
  await group.waitFor();
  await zoomTo(page, group, '300 orders');
  await group.getByRole('status').filter({ hasText: 'Showing 25 of 300' }).waitFor();
  controls.push(await tabThrough(page, group, '300 orders'));
  await activate(page, group, '300 orders', /^Load 25 more$/);
  await group.getByRole('status').filter({ hasText: 'Showing 50 of 300' }).waitFor();
  // Page to the end from the keyboard, with the list scrolled back to its top before the last page.
  for (let shown = 75; shown <= 300; shown += 25) {
    if (shown === 300) await group.locator('.group-rows').evaluate(list => { list.scrollTop = 0; });
    await page.keyboard.press('Enter');
    await group.getByRole('status').filter({ hasText: `Showing ${shown} of 300` }).waitFor();
  }
  await idle(page);
  assert.equal(await group.count(), 1, 'the group card stays on screen after its last page');
  const last = await page.evaluate(() => {
    const focused = globalThis.document.activeElement;
    const box = focused.getBoundingClientRect();
    const canvas = globalThis.document.querySelector('[data-testid=graph-canvas]').getBoundingClientRect();
    const hit = globalThis.document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return { label: focused.textContent, inGroup: focused.closest('article')?.getAttribute('aria-label') ?? null, hit: focused.contains(hit),
      inside: box.left >= canvas.left - 0.5 && box.right <= canvas.right + 0.5 && box.top >= canvas.top - 0.5 && box.bottom <= canvas.bottom + 0.5 };
  });
  assert.deepEqual({ ...last, label: undefined }, { label: undefined, inGroup: '300 orders', hit: true, inside: true }, `after the last page focus is on "${last.label}"`);
  const size = await page.getByTestId('graph-canvas').boundingBox();
  console.log(`Keyboard reach in a ${Math.round(size.width)}×${Math.round(size.height)} canvas: ${controls.join(', ')} controls inside the canvas, paged to 300 of 300 with focus on "${last.label}"`);
}

// Waits for the app to move focus to the title of the card labelled `label`, then checks it is in view once settled.
// Nothing here focuses an element: the handoff from the activated control is what is under test.
async function focusFollows(page, name, label) {
  await page.waitForFunction(text => {
    const focused = globalThis.document.activeElement;
    return focused?.classList.contains('row-title') && focused.closest('article')?.getAttribute('aria-label') === text;
  }, label, { timeout: 5000 }).catch(async () => {
    const focused = await page.evaluate(() => {
      const el = globalThis.document.activeElement;
      return `${el?.tagName.toLowerCase()}.${el?.className} ${(el?.getAttribute('aria-label') ?? el?.textContent ?? '').slice(0, 40)}`;
    });
    assert.fail(`${name}: focus stayed on "${focused}" instead of moving to the title of ${label}`);
  });
  await idle(page);
  assert.deepEqual(await focusedInView(page), { inside: true, hit: true, label }, `${name}: the title of ${label} is not in view`);
  assert.ok(await page.evaluate(() => globalThis.document.activeElement.matches(':focus-visible')), `${name}: ${label} shows no focus ring`);
}

// Opening relations from the keyboard. A relation of one row opens in place and leaves a focused control inside a card,
// in view, even on a phone-sized canvas. A relation opened as a group card, and a row of that group, select the new
// card and move the camera to it; focus follows to that card's title. A pointer click on a control focused with Tab
// leaves focus on it.
async function checkOpenMovesFocus(page, url, { viewport = [1440, 900], small = false, reduced = false }) {
  await page.setViewportSize({ width: viewport[0], height: viewport[1] });
  await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
  const name = `${small ? '320×320 canvas' : viewport.join('×')}${reduced ? ', reduced motion' : ''}`;
  try {
    await page.goto(url);
    if (small) await page.addStyleTag({ content: '.graph-canvas { width: 320px; height: 320px; flex: none }' });
    await page.getByRole('searchbox').fill('maria.garcia@example.com');
    await page.getByRole('searchbox').press('Enter');
    await page.getByTestId('search-results').getByRole('region', { name: /^accounts/i }).getByRole('button').first().click();
    const account = page.getByRole('article', { name: 'maria.garcia@example.com', exact: true });
    await zoomTo(page, account, 'maria.garcia@example.com');
    await account.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Users/ }).waitFor();
    await activate(page, account, 'maria.garcia@example.com', /^Users/);
    const maria = page.getByRole('article', { name: 'María García', exact: true });
    await maria.waitFor({ state: 'attached', timeout: 5000 }).catch(() => undefined);
    await idle(page);
    const target = await page.evaluate(() => globalThis.document.activeElement?.closest('article')?.getAttribute('aria-label') ?? null);
    assert.ok(target, `${name}, Users: focus left every card after the relation opened in place`);
    assert.deepEqual({ ...await focusedInView(page), label: undefined }, { inside: true, hit: true, label: undefined },
      `${name}, Users: the focused control in ${target} is not in view`);
    await zoomTo(page, maria, 'María García');
    // Showing all fields loads the card's relations.
    await activate(page, maria, 'María García', /more$/);
    const orders = maria.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Orders/ });
    await orders.waitFor();
    const group = page.getByRole('article', { name: '300 orders', exact: true });
    if (!small && viewport[0] > 800) {
      // Reached with Tab, then clicked: a pointer activation, though the control shows a focus ring.
      await tabTo(page, maria, 'María García', /^Orders/);
      await orders.click();
      await group.waitFor();
      await idle(page);
      assert.match(await page.evaluate(() => globalThis.document.activeElement?.textContent ?? ''), /^Orders/,
        `${name}: a pointer click on Orders moved focus away from it`);
    }
    await activate(page, maria, 'María García', /^Orders/);
    await focusFollows(page, `${name}, Orders`, '300 orders');
    await zoomTo(page, group, '300 orders');
    await group.getByRole('status').filter({ hasText: 'Showing 25 of 300' }).waitFor();
    await activate(page, group, '300 orders', /^ORD-000001/);
    await focusFollows(page, `${name}, ORD-000001`, 'ORD-000001');
  } finally {
    await page.emulateMedia({ reducedMotion: null });
    await page.setViewportSize({ width: 1440, height: 900 });
  }
}

// The labels of the cards on the canvas.
function cardLabels(page) {
  return page.locator('.card-layer article').evaluateAll(cards => cards.map(card => card.getAttribute('aria-label')));
}

// Opens Juan Pérez from his account by keyboard and shows all his fields, which loads his relations.
async function openJuan(page, url) {
  await page.goto(url);
  await page.getByRole('searchbox').fill('juan.perez@example.com');
  await page.getByRole('searchbox').press('Enter');
  await page.getByTestId('search-results').getByRole('region', { name: /^accounts/i }).getByRole('button').first().click();
  const account = page.getByRole('article', { name: 'juan.perez@example.com', exact: true });
  await zoomTo(page, account, 'juan.perez@example.com');
  await account.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Users/ }).waitFor();
  await activate(page, account, 'juan.perez@example.com', /^Users/);
  const juan = page.getByRole('article', { name: 'Juan Pérez', exact: true });
  await juan.waitFor({ state: 'attached', timeout: 5000 });
  await zoomTo(page, juan, 'Juan Pérez');
  await activate(page, juan, 'Juan Pérez', /more$/);
  await juan.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Orders/ }).waitFor();
  await idle(page);
  return juan;
}

// Rows opened in place from the keyboard, one relation after another, on Juan Pérez's expanded card: once the camera
// has fitted each, focus is on the opener, or on Juan's title when the opener went away, inside the canvas and
// receiving the pointer there. With a `gesture` made while the camera fits the last relation, the gesture wins: nothing
// moves the camera after a wheel zoom, and a drag by mouse or touch keeps the camera where it took it. `start` varies
// the drag's controls, as `dragDuringFit` describes.
async function checkInPlaceOpen(page, url, { viewport, relations, gesture, start = 'keyboard' }) {
  await page.setViewportSize({ width: viewport[0], height: viewport[1] });
  try {
    const juan = await openJuan(page, url);
    for (const [index, relation] of relations.entries()) {
      const during = index === relations.length - 1 ? gesture : undefined;
      const zooming = during === 'wheel';
      const name = `${viewport.join('×')}, Juan Pérez → ${relations.slice(0, index + 1).join(' → ')}${during ? ` with a ${during} ${zooming ? 'zoom' : 'drag'} during the fit` : ''}${during && start !== 'keyboard' ? ` (${start})` : ''}`;
      if (!await juan.and(page.locator('.row-card')).count()) await zoomTo(page, juan, 'Juan Pérez');
      if (!await juan.locator('.relation-button').count()) {
        await activate(page, juan, 'Juan Pérez', /more$/);
        await juan.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Orders/ }).waitFor();
      }
      await tabTo(page, juan, 'Juan Pérez', new RegExp(`^${relation}`));
      const count = Number((await page.evaluate(() => globalThis.document.activeElement.textContent)).match(/(\d+)$/)[1]);
      assert.ok(count > 0 && count <= 25, `${name}: ${count} rows do not open in place`);
      const before = await cardLabels(page);
      if (zooming) {
        const canvas = await page.getByTestId('graph-canvas').boundingBox();
        await page.evaluate(({ x, y }) => {
          const camera = globalThis.graphView.camera();
          // At the wheel, whether the camera was still fitting the opened rows; from then on, camera moves made outside
          // an animation, as a reveal is: Sigma animates a wheel zoom.
          globalThis.document.addEventListener('wheel', () => {
            globalThis.fitting = !globalThis.graphView.idle();
            globalThis.jumps = 0;
            camera.on('updated', () => { if (camera.animationCallback === undefined) globalThis.jumps++; });
          }, { capture: true, once: true });
          // Zooms in at the canvas's top left corner, away from the opener, a frame after the camera starts fitting the
          // rows: dispatched in the page, as a round trip from the test can outlast the fit on a loaded machine.
          globalThis.document.addEventListener('keydown', () => {
            const started = () => {
              if (!camera.isAnimated()) return;
              camera.off('updated', started);
              globalThis.requestAnimationFrame(() => {
                globalThis.document.elementFromPoint(x, y).dispatchEvent(new globalThis.WheelEvent('wheel',
                  { bubbles: true, cancelable: true, clientX: x, clientY: y, deltaY: -240 }));
              });
            };
            camera.on('updated', started);
          }, { capture: true, once: true });
        }, { x: canvas.x + 20, y: canvas.y + 20 });
      }
      if (during === 'mouse' || during === 'touch') {
        await dragDuringFit(page, name, during, count, start);
        return;
      }
      await page.keyboard.press('Enter');
      if (zooming) {
        await page.waitForFunction(() => globalThis.fitting !== undefined, null, { timeout: 5000 });
        assert.ok(await page.evaluate(() => globalThis.fitting), `${name}: the wheel came after the fit`);
      }
      // The relation opens: its rows are added as new cards.
      await page.waitForFunction(({ before, count }) => Array.from(globalThis.document.querySelectorAll('.card-layer article'))
        .filter(card => !before.includes(card.getAttribute('aria-label'))).length >= count, { before, count }, { timeout: 5000 })
        .catch(() => assert.fail(`${name}: the ${count} rows did not open as cards`));
      if (zooming) {
        await idle(page);
        for (let i = 0; i < 30; i++) await page.evaluate(() => new Promise(done => globalThis.requestAnimationFrame(done)));
        assert.equal(await page.evaluate(() => globalThis.jumps), 0, `${name}: the camera moved after the zoom, over the user's input`);
        return;
      }
      await idle(page);
      const opener = juan.getByRole('region', { name: 'Relations' }).getByRole('button', { name: new RegExp(`^${relation}`) });
      const expected = await opener.count() ? new RegExp(`^${relation}`) : /^Juan Pérez$/;
      const focus = await page.evaluate(() => {
        const el = globalThis.document.activeElement;
        return { card: el.closest('article')?.getAttribute('aria-label') ?? null, text: el.textContent ?? '', className: el.className };
      });
      assert.ok(focus.card === 'Juan Pérez' && expected.test(focus.text),
        `${name}: focus is on "${focus.className} ${focus.text.slice(0, 30)}" in ${focus.card}, not on ${expected}`);
      const result = await focusedInView(page);
      assert.deepEqual({ inside: result.inside, hit: result.hit }, { inside: true, hit: true }, `${name}: "${result.label}" is not in view`);
    }
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 });
  }
}

// Opens the focused relation and, with the page clock paused while a camera animation runs, drags bare canvas by
// `pointer`: trusted input, as Sigma pans on it. `start` decides what runs when the drag starts:
// - 'keyboard': the fit of rows opened with Enter, which the drag ends: the camera stays where the drag took it, past
//   the end of the fit and after release;
// - 'pointer': the fit of rows opened by a click or tap on the same control, which the drag leaves as Sigma does: the
//   fit puts the camera back at its end;
// - 'replaced': a wheel zoom that replaced the keyboard fit, and 'finished': a wheel zoom made once the keyboard fit
//   ended; the zoom keeps running as Sigma's does, so the press ends only a keyboard fit while it runs.
async function dragDuringFit(page, name, pointer, count, start) {
  const nodes = await page.evaluate(() => globalThis.graphView.nodes());
  const opener = await page.evaluate(() => {
    const box = globalThis.document.activeElement.getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  });
  await page.evaluate(() => {
    // Records where the latest camera animation goes; a press that ends one animates to an empty target.
    const camera = globalThis.graphView.camera();
    const animate = camera.animate.bind(camera);
    camera.animate = (state, ...rest) => {
      if (Object.keys(state).length) globalThis.target = { ...state };
      return animate(state, ...rest);
    };
  });
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  const camera = () => page.evaluate(() => globalThis.graphView.camera().getState());
  const animating = async (what) => {
    for (let i = 0; !await page.evaluate(() => globalThis.graphView.camera().isAnimated()); i++) {
      assert.ok(i < 200, `${name}: ${what} never started`);
      await page.clock.runFor(16);
    }
  };
  const touch = pointer === 'touch' ? await page.context().newCDPSession(page) : null;
  const wheel = async () => {
    const point = await emptyPoint(page);
    assert.ok(point, `${name}: no bare canvas to zoom`);
    const fit = await page.evaluate(() => globalThis.target);
    await page.mouse.move(point.x, point.y);
    await page.mouse.wheel(0, -240);
    assert.notDeepEqual(await page.evaluate(() => globalThis.target), fit, `${name}: the wheel did not zoom`);
  };
  try {
    if (start === 'pointer') {
      if (touch) {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [opener] });
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      } else {
        await page.mouse.click(opener.x, opener.y);
      }
    } else {
      await page.keyboard.press('Enter');
    }
    await animating('the fit of the rows');
    await page.clock.runFor(64);
    if (start === 'replaced') await wheel();
    if (start === 'finished') {
      await page.clock.runFor(2000);
      assert.ok(await page.evaluate(() => globalThis.graphView.idle()), `${name}: the fit did not end`);
      await wheel();
      await animating('the wheel zoom');
    }
    if (start === 'replaced' || start === 'finished') await page.clock.runFor(16);
    const point = await emptyPoint(page);
    assert.ok(point, `${name}: no bare canvas to drag`);
    const canvas = await page.getByTestId('graph-canvas').boundingBox();
    const to = { x: point.x + (point.x < canvas.x + canvas.width / 2 ? 100 : -100), y: point.y + (point.y < canvas.y + canvas.height / 2 ? 100 : -100) };
    await page.evaluate(() => globalThis.document.addEventListener('pointerdown', (event) => {
      globalThis.press = { fitting: !globalThis.graphView.idle(), trusted: event.isTrusted };
    }, { capture: true, once: true }));
    const before = await camera();
    const steps = Array.from({ length: 4 }, (_, i) => ({ x: point.x + (to.x - point.x) * (i + 1) / 4, y: point.y + (to.y - point.y) * (i + 1) / 4 }));
    if (touch) {
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      for (const step of steps) await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [step] });
    } else {
      await page.mouse.move(point.x, point.y);
      await page.mouse.down();
      for (const step of steps) await page.mouse.move(step.x, step.y);
    }
    assert.deepEqual(await page.evaluate(() => globalThis.press), { fitting: true, trusted: true }, `${name}: the drag did not start during the animation`);
    const dragged = await camera();
    assert.ok(Math.hypot(dragged.x - before.x, dragged.y - before.y) > 0.01, `${name}: the drag did not move the camera`);
    const at = (state, expected, what) => assert.ok(Math.abs(state.x - expected.x) < 1e-9 && Math.abs(state.y - expected.y) < 1e-9 && Math.abs(state.ratio - expected.ratio) < 1e-9,
      `${name}: the camera is not ${what}: ${JSON.stringify(state)}, expected ${JSON.stringify(expected)}`);
    // Held past the animation's end, then released with the pointer at rest.
    await page.clock.runFor(1000);
    if (start === 'keyboard') {
      at(await camera(), dragged, 'where the drag took it by the end of the fit');
    } else {
      at(await camera(), await page.evaluate(() => globalThis.target), 'where the animation took it, over the drag');
    }
    if (touch) await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    else await page.mouse.up();
    await page.clock.runFor(1000);
    if (start === 'keyboard') at(await camera(), dragged, 'where the drag took it after release');
  } finally {
    await page.clock.resume();
  }
  // The rows opened, though the camera may not show them.
  assert.equal(await page.evaluate(() => globalThis.graphView.nodes()), nodes + count, `${name}: the ${count} rows did not open`);
  await idle(page);
}

// Runs `fn` on a page of its own browser context: the page clock stays installed across navigations.
async function inOwnContext(page, viewport, touch, fn) {
  const context = await page.context().browser().newContext({ viewport: { width: viewport[0], height: viewport[1] }, ...touch ? { hasTouch: true, isMobile: true } : {} });
  try {
    const tab = await context.newPage();
    tab.setDefaultTimeout(15000);
    await fn(tab);
  } finally {
    await context.close();
  }
}

// Runs `checkInPlaceOpen` with a drag.
async function checkDragDuringFit(page, url, { viewport, relations, gesture, start }) {
  await inOwnContext(page, viewport, gesture === 'touch', tab => checkInPlaceOpen(tab, url, { viewport, relations, gesture, start }));
}

// A keyboard-opened relation whose rows arrive after a click selected another card: the rows open, and neither the
// camera nor the selection moves to them. The mock answers on a timer, so the paused page clock holds the response.
async function checkLateResponse(page, url) {
  await inOwnContext(page, [1440, 900], false, async (tab) => {
    const name = '1440×900, Juan Pérez → Orders answered after a click on an address';
    const juan = await openJuan(tab, url);
    const before = await cardLabels(tab);
    await tabTo(tab, juan, 'Juan Pérez', /^Addresses/);
    await tab.keyboard.press('Enter');
    await tab.waitForFunction(before => globalThis.document.querySelectorAll('.card-layer article').length > before.length, before);
    await idle(tab);
    const address = tab.locator('.card-layer article').filter({ hasNot: tab.locator('.relation-button') }).locator('.row-title');
    let target = null;
    for (const title of await address.all()) {
      target = await title.evaluate((el, before) => {
        const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
        return el.contains(globalThis.document.elementFromPoint(x, y)) && !before.includes(el.closest('article').getAttribute('aria-label'))
          ? { x, y, label: el.closest('article').getAttribute('aria-label') } : null;
      }, before);
      if (target) break;
    }
    assert.ok(target, `${name}: no address card to click`);
    await tabTo(tab, juan, 'Juan Pérez', /^Orders/);
    const count = Number((await tab.evaluate(() => globalThis.document.activeElement.textContent)).match(/(\d+)$/)[1]);
    assert.ok(count > 0 && count <= 25, `${name}: ${count} rows do not open in place`);
    const nodes = await tab.evaluate(() => globalThis.graphView.nodes());
    await tab.evaluate((nodes) => {
      // Whether the camera started moving once the rows were added.
      const camera = globalThis.graphView.camera();
      const animate = camera.animate.bind(camera);
      globalThis.late = false;
      camera.animate = (...args) => {
        if (globalThis.graphView.nodes() > nodes) globalThis.late = true;
        return animate(...args);
      };
    }, nodes);
    await tab.clock.install();
    await tab.clock.pauseAt(new Date(Date.now() + 1000));
    try {
      await tab.keyboard.press('Enter');
      assert.equal(await tab.evaluate(() => globalThis.graphView.nodes()), nodes, `${name}: the response was not held`);
      await tab.mouse.click(target.x, target.y);
      await tab.clock.runFor(3000);
    } finally {
      await tab.clock.resume();
    }
    await idle(tab);
    assert.equal(await tab.evaluate(() => globalThis.graphView.nodes()), nodes + count, `${name}: the ${count} rows did not open`);
    assert.equal(await tab.locator('article[data-selected=true]').getAttribute('aria-label'), target.label, `${name}: ${target.label} is no longer selected`);
    assert.equal(await tab.evaluate(() => globalThis.document.activeElement.closest('article')?.getAttribute('aria-label')), target.label, `${name}: focus left ${target.label}`);
    assert.equal(await tab.evaluate(() => globalThis.late), false, `${name}: the camera moved to the rows`);
  });
}

// Keys pressed while a relation opened with Enter on Juan Pérez's expanded card is loading ('request'), as the camera
// starts fitting its rows ('fit'), or once the fit has turned the card into a chip and focus fell from the opener to
// Juan's title ('title'), or two frames into the fit ('mid'), with the page clock paused so they land there. A key that leaves focus in Juan's
// card, such as Shift, Enter on the busy opener or Tab to another of its controls, keeps the open under way: the camera
// fits the rows, then focus is on the control the keys reached, or on Juan's title when that control went away, in view
// and receiving the pointer there. Tab out of Juan's card during the request wins: focus stays where Tab took it, and
// the rows open without moving the camera.
async function checkKeysDuringOpen(page, url, { viewport, relation, keys, when }) {
  const name = `${viewport.join('×')}, Juan Pérez → ${relation} with ${keys.join('+')} during the ${when}`;
  await inOwnContext(page, viewport, false, async (tab) => {
    const juan = await openJuan(tab, url);
    if (!await juan.and(tab.locator('.row-card')).count()) await zoomTo(tab, juan, 'Juan Pérez');
    await tabTo(tab, juan, 'Juan Pérez', new RegExp(`^${relation}`));
    const count = Number((await tab.evaluate(() => globalThis.document.activeElement.textContent)).match(/(\d+)$/)[1]);
    const nodes = await tab.evaluate(() => globalThis.graphView.nodes());
    await tab.evaluate((nodes) => {
      // Whether the camera started moving once the rows were added.
      const camera = globalThis.graphView.camera();
      const animate = camera.animate.bind(camera);
      globalThis.fitted = false;
      camera.animate = (...args) => {
        if (globalThis.graphView.nodes() > nodes) globalThis.fitted = true;
        return animate(...args);
      };
    }, nodes);
    await tab.clock.install();
    await tab.clock.pauseAt(new Date(Date.now() + 1000));
    let reached;
    try {
      await tab.keyboard.press('Enter');
      if (when !== 'request') {
        for (let i = 0; !await tab.evaluate(() => globalThis.graphView.camera().isAnimated()); i++) {
          assert.ok(i < 200, `${name}: the camera never started fitting the rows`);
          await tab.clock.runFor(16);
        }
      }
      if (when === 'title') {
        for (let i = 0; !await tab.evaluate(() => globalThis.document.activeElement.matches('.row-title')); i++) {
          assert.ok(i < 40 && await tab.evaluate(() => globalThis.graphView.camera().isAnimated()), `${name}: focus did not fall to Juan's title during the fit`);
          await tab.clock.runFor(8);
        }
      } else if (when === 'mid') {
        await tab.clock.runFor(32);
        assert.ok(await tab.evaluate(() => globalThis.document.activeElement.matches('.relation-button')), `${name}: the opener went away before the keys`);
      } else if (when === 'request') {
        assert.equal(await tab.evaluate(() => globalThis.graphView.nodes()), nodes, `${name}: the response was not held`);
      }
      for (const key of keys) await tab.keyboard.press(key);
      reached = await tab.evaluate(() => {
        const el = globalThis.document.activeElement;
        el.dataset.reached = '';
        return { card: el.closest('article')?.getAttribute('aria-label') ?? null, text: el.textContent.slice(0, 30) };
      });
      await tab.clock.runFor(3000);
    } finally {
      await tab.clock.resume();
    }
    await idle(tab);
    assert.equal(await tab.evaluate(() => globalThis.graphView.nodes()), nodes + count, `${name}: the ${count} rows did not open`);
    const focus = await tab.evaluate(() => {
      const el = globalThis.document.activeElement;
      return { card: el.closest('article')?.getAttribute('aria-label') ?? null, reached: el.dataset.reached !== undefined,
        title: el.classList.contains('row-title'), gone: !globalThis.document.querySelector('[data-reached]'), text: el.textContent.slice(0, 30) };
    });
    assert.equal(await tab.evaluate(() => globalThis.fitted), reached.card === 'Juan Pérez' || when !== 'request',
      `${name}: the camera ${reached.card === 'Juan Pérez' ? 'did not fit' : 'fitted'} the rows`);
    if (reached.card === 'Juan Pérez') {
      assert.ok(focus.card === 'Juan Pérez' && (focus.reached || (focus.gone && focus.title)),
        `${name}: focus is on "${focus.text}" in ${focus.card}, not on "${reached.text}" or Juan's title`);
      const result = await focusedInView(tab);
      assert.deepEqual({ inside: result.inside, hit: result.hit }, { inside: true, hit: true }, `${name}: "${result.label}" is not in view`);
      // The cards are drawn at the camera's grid spacing, 4 graph units of 64 px each; a keyboard fit keeps chips.
      const spacing = await tab.evaluate(() => new globalThis.DOMMatrix(globalThis.document.querySelector('.card-layer').style.transform).a * 256);
      assert.ok(spacing >= 88 - 1e-6, `${name}: the fit zoomed out to a ${spacing.toFixed(2)} px grid, past the chips' 88 px`);
    } else {
      assert.ok(focus.reached, `${name}: focus moved from "${reached.text}" in ${reached.card} to "${focus.text}" in ${focus.card}`);
    }
  });
}

// Opens María García from her account by keyboard and shows all her fields, which loads her relations; with `group`,
// also opens her 300 orders as a group card by keyboard and waits for its first page.
async function openMaria(page, url, group = false) {
  await page.goto(url);
  await page.getByRole('searchbox').fill('maria.garcia@example.com');
  await page.getByRole('searchbox').press('Enter');
  await page.getByTestId('search-results').getByRole('region', { name: /^accounts/i }).getByRole('button').first().click();
  const account = page.getByRole('article', { name: 'maria.garcia@example.com', exact: true });
  await zoomTo(page, account, 'maria.garcia@example.com');
  await account.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Users/ }).waitFor();
  await activate(page, account, 'maria.garcia@example.com', /^Users/);
  const maria = page.getByRole('article', { name: 'María García', exact: true });
  await maria.waitFor({ state: 'attached', timeout: 5000 });
  await zoomTo(page, maria, 'María García');
  await activate(page, maria, 'María García', /more$/);
  await maria.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Orders/ }).waitFor();
  await idle(page);
  if (!group) return { card: maria, name: 'María García', opener: /^Orders/ };
  await activate(page, maria, 'María García', /^Orders/);
  await focusFollows(page, 'opening 300 orders', '300 orders');
  const orders = page.getByRole('article', { name: '300 orders', exact: true });
  await zoomTo(page, orders, '300 orders');
  await orders.getByRole('status').filter({ hasText: 'Showing 25 of 300' }).waitFor();
  return { card: orders, name: '300 orders', opener: /^ORD-000001/ };
}

// A drag during the camera move to the group card that Orders on María García's card opens, or to the row ORD-000001
// of that group opens (`target`), as `dragDuringFit` describes: from the keyboard, the drag wins; from a click or tap,
// the move keeps running as Sigma's does.
async function checkDragDuringHandoff(page, url, { viewport, target, gesture, start = 'keyboard' }) {
  await inOwnContext(page, viewport, gesture === 'touch', async (tab) => {
    const name = `${viewport.join('×')}, ${target === 'row' ? '300 orders → ORD-000001' : 'María García → Orders'} with a ${gesture} drag during the move${start === 'keyboard' ? '' : ` (${start})`}`;
    const { card, name: label, opener } = await openMaria(tab, url, target === 'row');
    await tabTo(tab, card, label, opener);
    await dragDuringFit(tab, name, gesture, 1, start);
  });
}

// Keys pressed in the source card while the camera moves to the card a keyboard action selected, before focus has
// followed there: the group card of María García's Orders, or the row ORD-000001 of that group (`target`). A key that
// leaves focus on the opener, such as Shift, keeps the handoff: focus follows to the selected card's title. Tab to
// another control of the source card keeps that control focused. Either way focus ends in view and receiving the
// pointer, and the selected card stays selected.
async function checkKeysDuringHandoff(page, url, { viewport, target, keys }) {
  const destination = target === 'row' ? 'ORD-000001' : '300 orders';
  const name = `${viewport.join('×')}, ${target === 'row' ? '300 orders → ORD-000001' : 'María García → Orders'} with ${keys.join('+')} during the move`;
  await inOwnContext(page, viewport, false, async (tab) => {
    const { card, name: label, opener } = await openMaria(tab, url, target === 'row');
    await tabTo(tab, card, label, opener);
    await tab.clock.install();
    await tab.clock.pauseAt(new Date(Date.now() + 1000));
    let reached;
    try {
      await tab.keyboard.press('Enter');
      for (let i = 0; !await tab.evaluate(() => globalThis.graphView.camera().isAnimated()); i++) {
        assert.ok(i < 200, `${name}: the camera never moved to ${destination}`);
        await tab.clock.runFor(16);
      }
      for (const key of keys) await tab.keyboard.press(key);
      reached = await tab.evaluate(() => {
        const el = globalThis.document.activeElement;
        el.dataset.reached = '';
        return { card: el.closest('article')?.getAttribute('aria-label') ?? null, text: el.textContent.slice(0, 30), title: el.matches('.row-title') };
      });
      assert.equal(reached.card, label, `${name}: focus left ${label} before the keys ended`);
      await tab.clock.runFor(3000);
    } finally {
      await tab.clock.resume();
    }
    if (keys.every(key => key === 'Shift')) {
      await focusFollows(tab, name, destination);
    } else {
      await idle(tab);
      const focus = await tab.evaluate(() => {
        const el = globalThis.document.activeElement;
        return { card: el.closest('article')?.getAttribute('aria-label') ?? null, reached: el.dataset.reached !== undefined, text: el.textContent.slice(0, 30) };
      });
      assert.ok(focus.reached, `${name}: focus moved from "${reached.text}" in ${reached.card} to "${focus.text}" in ${focus.card}`);
      const result = await focusedInView(tab);
      assert.deepEqual({ inside: result.inside, hit: result.hit }, { inside: true, hit: true }, `${name}: "${result.label}" is not in view`);
    }
    assert.equal(await tab.evaluate(() => globalThis.graphView.selected()), destination, `${name}: ${destination} is not selected`);
  });
}

// Juan Pérez's Orders, advertised with 2 rows, answers with 25 of 40 while the paused page clock holds the response:
// the relation opens as a group card. With focus still on the opener, the group is selected and focus follows to its
// title. After Tab to another control of Juan's card while the request ran, that control keeps focus in view and the
// group is added without selecting it or moving the camera.
async function checkGrownResponse(page, url, { viewport, tab: tabbed }) {
  const name = `${viewport.join('×')}, Juan Pérez → Orders growing to 40 rows${tabbed ? ' after Tab during the request' : ''}`;
  await inOwnContext(page, viewport, false, async (tab) => {
    const juan = await openJuan(tab, url);
    if (!await juan.and(tab.locator('.row-card')).count()) await zoomTo(tab, juan, 'Juan Pérez');
    await tabTo(tab, juan, 'Juan Pérez', /^Orders/);
    const count = Number((await tab.evaluate(() => globalThis.document.activeElement.textContent)).match(/(\d+)$/)[1]);
    assert.ok(count <= 25, `${name}: Orders advertises ${count} rows`);
    const nodes = await tab.evaluate(() => globalThis.graphView.nodes());
    const selected = await tab.evaluate(() => globalThis.graphView.selected());
    await tab.evaluate((nodes) => {
      // The next related rows answer with 25 rows of 40, copies of the first; the camera records moves made after.
      const text = globalThis.Response.prototype.text;
      globalThis.Response.prototype.text = async function () {
        const body = await text.call(this);
        const parsed = JSON.parse(body || 'null');
        if (!globalThis.grow || !Array.isArray(parsed?.rows) || !parsed.rows.length) return body;
        globalThis.grow = false;
        const [first] = parsed.rows;
        const rows = Array.from({ length: 25 }, (_, i) => ({ ...first, label: `${first.label} ${i + 1}`,
          key: Object.fromEntries(Object.entries(first.key).map(([k, v]) => [k, typeof v === 'number' ? v + 100000 + i : `${v}-${i}`])) }));
        return JSON.stringify({ ...parsed, rows, total: 40 });
      };
      globalThis.grow = true;
      const camera = globalThis.graphView.camera();
      const animate = camera.animate.bind(camera);
      globalThis.moved = false;
      camera.animate = (...args) => {
        if (globalThis.graphView.nodes() > nodes) globalThis.moved = true;
        return animate(...args);
      };
    }, nodes);
    await tab.clock.install();
    await tab.clock.pauseAt(new Date(Date.now() + 1000));
    let reached;
    try {
      await tab.keyboard.press('Enter');
      assert.equal(await tab.evaluate(() => globalThis.graphView.nodes()), nodes, `${name}: the response was not held`);
      if (tabbed) await tab.keyboard.press('Tab');
      reached = await tab.evaluate(() => {
        const el = globalThis.document.activeElement;
        el.dataset.reached = '';
        return { card: el.closest('article')?.getAttribute('aria-label') ?? null, text: el.textContent.slice(0, 30) };
      });
      assert.equal(reached.card, 'Juan Pérez', `${name}: Tab left Juan's card`);
      await tab.clock.runFor(3000);
    } finally {
      await tab.clock.resume();
    }
    await tab.waitForFunction(nodes => globalThis.graphView.nodes() === nodes + 1, nodes, { timeout: 5000 })
      .catch(() => assert.fail(`${name}: the group card was not added`));
    if (!tabbed) {
      await focusFollows(tab, name, '40 orders');
      return;
    }
    await idle(tab);
    const focus = await tab.evaluate(() => {
      const el = globalThis.document.activeElement;
      return { card: el.closest('article')?.getAttribute('aria-label') ?? null, reached: el.dataset.reached !== undefined, text: el.textContent.slice(0, 30) };
    });
    assert.ok(focus.reached, `${name}: focus moved from "${reached.text}" to "${focus.text}" in ${focus.card}`);
    const result = await focusedInView(tab);
    assert.deepEqual({ inside: result.inside, hit: result.hit }, { inside: true, hit: true }, `${name}: "${result.label}" is not in view`);
    assert.equal(await tab.evaluate(() => globalThis.moved), false, `${name}: the camera moved to the group`);
    assert.equal(await tab.evaluate(() => globalThis.graphView.selected()), selected, `${name}: the selection changed`);
  });
}

// Enter on Juan Pérez's title after Addresses opened in place from the keyboard, once it settled ('settled') or while
// its rows were loading ('request'): selecting Juan changes the details panel, which on a phone shrinks the canvas, and
// focus stays on his title, on a card, in view and receiving the pointer. A mouse click or a tap on the title instead,
// once Addresses settled, with the title focused from the keyboard or with nothing focused, leaves the zoom as it is.
async function checkSelectSourceAfterOpen(page, url, { viewport, when, activation = 'Enter', focused = true }) {
  const how = activation === 'Enter' ? 'Enter on' : `a ${activation} on`;
  const title = activation === 'Enter' ? 'title' : focused ? 'keyboard-focused title' : 'unfocused title';
  const name = `${viewport.join('×')}, ${how} Juan Pérez's ${title} ${when === 'settled' ? 'after' : 'while loading'} Addresses`;
  await inOwnContext(page, viewport, activation === 'tap', async (tab) => {
    const juan = await openJuan(tab, url);
    if (!await juan.and(tab.locator('.row-card')).count()) await zoomTo(tab, juan, 'Juan Pérez');
    await tabTo(tab, juan, 'Juan Pérez', /^Addresses/);
    const toTitle = async () => {
      for (let i = 0; !await tab.evaluate(() => globalThis.document.activeElement.matches('.row-title')); i++) {
        assert.ok(i < 60 && await juan.evaluate(el => el.contains(globalThis.document.activeElement)), `${name}: Shift+Tab did not reach Juan's title`);
        await tab.keyboard.press('Shift+Tab');
      }
    };
    const height = () => tab.getByTestId('graph-canvas').evaluate(el => el.getBoundingClientRect().height);
    let before;
    if (when === 'settled') {
      const nodes = await tab.evaluate(() => globalThis.graphView.nodes());
      await tab.keyboard.press('Enter');
      await tab.waitForFunction(nodes => globalThis.graphView.nodes() > nodes, nodes);
      await idle(tab);
      await toTitle();
      before = await height();
      if (activation !== 'Enter') {
        if (!focused) await tab.evaluate(() => globalThis.document.activeElement.blur());
        const ratio = await tab.evaluate(() => globalThis.graphView.camera().ratio);
        const title = juan.getByRole('button', { name: 'Juan Pérez', exact: true });
        await (activation === 'tap' ? title.tap() : title.click());
        await idle(tab);
        console.log(`${name}: canvas ${Math.round(before)} → ${Math.round(await height())} px high`);
        assert.equal(await tab.evaluate(() => globalThis.graphView.selected()), 'Juan Pérez', `${name}: Juan is not selected`);
        assert.equal(await tab.evaluate(() => globalThis.graphView.camera().ratio), ratio, `${name}: the zoom changed`);
        return;
      }
      await tab.keyboard.press('Enter');
    } else {
      await tab.clock.install();
      await tab.clock.pauseAt(new Date(Date.now() + 1000));
      try {
        await tab.keyboard.press('Enter');
        await toTitle();
        before = await height();
        await tab.keyboard.press('Enter');
        await tab.clock.runFor(3000);
      } finally {
        await tab.clock.resume();
      }
    }
    await idle(tab);
    const after = await height();
    console.log(`${name}: canvas ${Math.round(before)} → ${Math.round(after)} px high`);
    assert.equal(await tab.evaluate(() => globalThis.graphView.selected()), 'Juan Pérez', `${name}: Juan is not selected`);
    const focus = await tab.evaluate(() => {
      const el = globalThis.document.activeElement;
      return { card: el.closest('article')?.getAttribute('aria-label') ?? null, title: el.matches('.row-title'), tier: globalThis.document.querySelector('.card-layer').dataset.tier };
    });
    assert.ok(focus.card === 'Juan Pérez' && focus.title && focus.tier !== 'dot', `${name}: focus is not on Juan's title on a card: ${JSON.stringify(focus)}`);
    const result = await focusedInView(tab);
    assert.deepEqual({ inside: result.inside, hit: result.hit }, { inside: true, hit: true }, `${name}: "${result.label}" is not in view`);
  });
}

// With a control on Juan Pérez's card focused from the keyboard, Orders unless `control` says otherwise, a wheel zoom,
// a pinch, a mouse drag or a press of another mouse `button` over bare canvas, then a smaller window: the camera keeps
// where the pointer took it, through the resize and, for a pinch or drag held through it, after release, though the
// cards may then show smaller. With no `gesture`, the resize alone zooms in to keep the card tier, or with `zoom` false
// leaves the zoom as the tier holds anyway, and brings the focused control back into view. A `key` that is no keyboard action, Shift alone
// or `q`, changes nothing. Tab, or Enter on Juan's title, hands the camera back to the keyboard, and the smaller
// canvas zooms in to keep the focused card's tier, which shows the resize would have changed the zoom; a held gesture
// is released before the key. With
// `then`, the newer input after the key: 'move' continues the held pinch or drag, which takes the camera back, and
// 'hover' moves the mouse over the canvas with no button down, which does not. A press on the canvas takes focus out
// of the cards, so a drag or press is checked only with a Tab that focuses a card control again.
async function checkResizeAfterZoom(page, url, { viewport, resized, gesture, button, key, then, control = /^Orders/, zoom = true }) {
  const held = (gesture === 'pinch' || gesture === 'drag') && (!key || then === 'move');
  const what = { wheel: 'a settled wheel zoom', pinch: 'pinch', drag: 'mouse drag', press: `${button} press` }[gesture];
  const name = `${viewport.join('×')} → ${resized.join('×')}, ${!gesture ? `keyboard focus on ${control.source.slice(1)}` : gesture === 'wheel' ? what : `a ${held ? 'held ' : ''}${what}`}${key ? ` then ${key}` : ''}${then ? ` then ${then === 'move' ? 'more of it' : 'a hover'}` : ''}`;
  const keyboard = !gesture || ((key === 'Tab' || key === 'Enter') && then !== 'move');
  const context = await page.context().browser().newContext({ viewport: { width: viewport[0], height: viewport[1] }, hasTouch: gesture === 'pinch' });
  try {
    const tab = await context.newPage();
    tab.setDefaultTimeout(15000);
    const juan = await openJuan(tab, url);
    await tabTo(tab, juan, 'Juan Pérez', control);
    const state = () => tab.evaluate(() => {
      const { x, y, ratio } = globalThis.graphView.camera().getState();
      const el = globalThis.document.activeElement;
      return { x, y, ratio, tier: globalThis.document.querySelector('.card-layer').dataset.tier, card: el.closest('.card-layer') !== null && el.matches(':focus-visible'),
        focus: el.closest('article')?.getAttribute('aria-label') === 'Juan Pérez' && el.matches(':focus-visible') };
    });
    const camera = ({ x, y, ratio }) => ({ x, y, ratio });
    const start = await state();
    // Two points on bare canvas on one line, 160 px apart.
    const [a, b] = await tab.evaluate(() => {
      const doc = globalThis.document;
      const canvas = doc.querySelector('[data-testid=graph-canvas]').getBoundingClientRect();
      const bare = (x, y) => doc.elementFromPoint(x, y)?.tagName === 'CANVAS';
      for (let y = canvas.bottom - 12; y > canvas.top + 12; y -= 12) {
        for (let x = canvas.left + 12; x < canvas.right - 172; x += 12) {
          if ([0, 40, 80, 120, 160].every(dx => bare(x + dx, y))) return [{ x, y }, { x: x + 160, y }];
        }
      }
      return [];
    });
    assert.ok(a && b, `${name}: no bare canvas for the gesture`);
    const touch = gesture === 'pinch' ? await tab.context().newCDPSession(tab) : null;
    // Steps `from` to `to` of the gesture: fingers 5 px closer each, or the mouse 10 px further right.
    const steps = async (from, to) => {
      for (let i = from; i <= to; i++) {
        if (touch) await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: a.x + 5 * i, y: a.y }, { x: b.x - 5 * i, y: b.y }] });
        else await tab.mouse.move(a.x + 10 * i, a.y);
      }
    };
    const release = async () => {
      if (touch) await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      else await tab.mouse.up();
    };
    if (gesture === 'wheel') {
      await tab.mouse.move(a.x, a.y);
      await tab.mouse.wheel(0, 240);
    } else if (gesture === 'press') {
      // Sigma drags only with the primary button, so this press and release leaves the camera be.
      await tab.mouse.move(a.x, a.y);
      await tab.mouse.down({ button });
      await tab.mouse.up({ button });
    } else if (gesture) {
      if (touch) await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [a, b] });
      else {
        await tab.mouse.move(a.x, a.y);
        await tab.mouse.down();
      }
      await steps(1, 4);
    }
    await idle(tab);
    const moved = await state();
    const pressed = gesture === 'drag' || gesture === 'press';
    const changed = !gesture || gesture === 'press' || (gesture === 'drag' ? moved.x !== start.x || moved.y !== start.y : moved.ratio > start.ratio);
    // A press on the canvas takes focus out of the card; Tab brings it back to a card.
    assert.ok(changed && moved.tier !== 'dot' && (moved.focus || pressed), `${name}: the ${gesture} did not move the camera with the control focused on a card: ${JSON.stringify({ start, moved })}`);
    if (key) {
      if (!held && gesture !== 'wheel' && gesture !== 'press') await release();
      // Enter activates Juan's title, focused without a key so that only the activation is a keyboard action.
      if (key === 'Enter') await juan.getByRole('button', { name: 'Juan Pérez', exact: true }).focus();
      await tab.keyboard.press(key);
      await idle(tab);
      if (then === 'move') {
        const keyed = await state();
        assert.ok(keyed.card, `${name}: ${key} did not focus a card control`);
        // A pinch goes on only as far as still shows cards, where a resize would change the zoom.
        await steps(5, touch ? 6 : 8);
        await idle(tab);
        assert.notDeepEqual(camera(await state()), camera(keyed), `${name}: the ${gesture} did not move the camera after ${key}`);
      } else if (then === 'hover') {
        await tab.mouse.move(b.x, b.y, { steps: 4 });
        await idle(tab);
      }
    }
    const before = await state();
    const size = () => tab.evaluate(() => {
      const { width, height } = globalThis.document.querySelector('[data-testid=graph-canvas]').getBoundingClientRect();
      return `${Math.round(width)}×${Math.round(height)}`;
    });
    const from = await size();
    await tab.setViewportSize({ width: resized[0], height: resized[1] });
    await tab.waitForFunction(from => {
      const { width, height } = globalThis.document.querySelector('[data-testid=graph-canvas]').getBoundingClientRect();
      return `${Math.round(width)}×${Math.round(height)}` !== from;
    }, from);
    await idle(tab);
    const after = await state();
    console.log(`${name}: canvas ${from} → ${await size()} px, zoom ratio ${before.ratio.toFixed(3)} → ${after.ratio.toFixed(3)}, ${before.tier} → ${after.tier}`);
    if (held) {
      await release();
      await idle(tab);
      assert.deepEqual(camera(await state()), camera(after), `${name}: the camera moved on release`);
    }
    if (keyboard) {
      assert.ok(pressed ? after.card : after.focus, `${name}: focus left ${pressed ? 'the cards' : "Juan's card"}`);
      if (zoom) assert.ok(after.ratio < before.ratio && after.tier === before.tier, `${name}: the camera did not zoom in to keep the ${before.tier} tier: ${JSON.stringify({ before, after })}`);
      else assert.ok(after.ratio === before.ratio && after.tier === before.tier, `${name}: the zoom or the tier changed: ${JSON.stringify({ before, after })}`);
      const view = await focusedInView(tab);
      assert.deepEqual({ inside: view.inside, hit: view.hit }, { inside: true, hit: true }, `${name}: "${view.label}" is not in view after the resize`);
    } else {
      assert.deepEqual(camera(after), camera(before), `${name}: the resize moved the camera`);
    }
  } finally {
    await context.close();
  }
}

// Enter on Addresses on Juan Pérez's card on a phone, then a smaller canvas while the fit is under way and showing
// chips, once its zoom ratio passes `from`: the fit still ends in a tier that shows the cards, with focus on the opener
// or Juan's title, in view and receiving the pointer. `branch` says how the resize meets the fit at that moment:
// 'same', the cards would still show as chips at the new size; 'rescale', the camera zooms in at once to keep them.
async function checkResizeDuringFit(page, url, { viewport, resized, from, branch }) {
  const name = `${viewport.join('×')} → ${resized.join('×')} during the keyboard fit of Addresses, past ratio ${from}`;
  await inOwnContext(page, viewport, false, async (tab) => {
    const juan = await openJuan(tab, url);
    await tabTo(tab, juan, 'Juan Pérez', /^Addresses/);
    const camera = () => tab.evaluate(() => ({ ratio: globalThis.graphView.camera().ratio, animated: globalThis.graphView.camera().isAnimated(),
      tier: globalThis.document.querySelector('.card-layer').dataset.tier }));
    await tab.clock.install();
    await tab.clock.pauseAt(new Date(Date.now() + 1000));
    let at;
    try {
      await tab.keyboard.press('Enter');
      at = await camera();
      for (let i = 0; i < 200 && !(at.animated && at.ratio > from); i++) {
        await tab.clock.runFor(16);
        at = await camera();
      }
      assert.ok(at.animated && at.tier === 'chip', `${name}: the fit is not under way in chip tier: ${JSON.stringify(at)}`);
      await tab.setViewportSize({ width: resized[0], height: resized[1] });
      await tab.clock.runFor(16);
      // The fit zooms out, so only the resize can lower the ratio.
      const next = await camera();
      assert.equal(next.ratio < at.ratio ? 'rescale' : 'same', branch, `${name}: ${JSON.stringify({ at, next })}`);
      await tab.clock.runFor(3000);
    } finally {
      await tab.clock.resume();
    }
    await idle(tab);
    const after = await tab.evaluate(() => {
      const el = globalThis.document.activeElement;
      return { card: el.closest('article')?.getAttribute('aria-label') ?? null, control: el.matches('.row-title') || /^Addresses/.test(el.textContent),
        tier: globalThis.document.querySelector('.card-layer').dataset.tier, ratio: globalThis.graphView.camera().ratio };
    });
    console.log(`${name}: ${at.ratio.toFixed(3)} at the resize, ${branch}, settled at ${after.ratio.toFixed(3)} in ${after.tier} tier`);
    assert.ok(after.card === 'Juan Pérez' && after.control && after.tier !== 'dot', `${name}: focus is not on the opener or Juan's title on a card: ${JSON.stringify(after)}`);
    const view = await focusedInView(tab);
    assert.deepEqual({ inside: view.inside, hit: view.hit }, { inside: true, hit: true }, `${name}: "${view.label}" is not in view`);
  });
}

// A relation whose row is already plotted far away opens in place from the keyboard in a 320×320 canvas with reduced
// motion: fitting both ends cannot keep the opener in view, so focus is on the opener or the source title in view.
async function checkDistantInPlaceOpen(page, url) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const name = '320×320 canvas, reduced motion, distant row';
  try {
    await narrowFixture(page, url);
    const plot = async (text, type) => {
      await page.getByRole('searchbox').fill(text);
      await page.getByRole('searchbox').press('Enter');
      await page.getByTestId('search-results').getByRole('region', { name: type }).getByRole('button').first().click();
      await idle(page);
      return page.evaluate(() => globalThis.cardFixture.store.selected);
    };
    const source = await plot('maria.garcia@example.com', /^accounts/i);
    // Fills the cells around the account, so María García's row is placed far from it.
    await page.evaluate(source => {
      const { store } = globalThis.cardFixture;
      for (let i = 0; i < 200; i++) store.addRelated(source, { id: 'seed', kind: 'fk' }, 'outgoing', [{ entity: 'seed', key: { id: i }, label: `Seed ${i}`, row: {} }], false);
    }, source);
    await idle(page);
    const target = await plot('María García', /^users/i);
    await page.evaluate(source => globalThis.cardFixture.store.select(source, { preserveZoom: true }), source);
    const account = page.getByRole('article', { name: 'maria.garcia@example.com', exact: true });
    await zoomTo(page, account, 'maria.garcia@example.com');
    await account.getByRole('button', { name: /^Users/ }).waitFor();
    await tabTo(page, account, 'maria.garcia@example.com', /^Users/);
    assert.deepEqual(await focusedInView(page), { inside: true, hit: true, label: 'UsersIncoming · Foreign key · account_id1' },
      `${name}: Users is not in view before it is opened`);
    await page.keyboard.press('Enter');
    await page.waitForFunction(({ source, target }) => globalThis.cardFixture.store.graph.areNeighbors(source, target), { source, target });
    await idle(page);
    const far = await page.evaluate(({ source, target }) => {
      const { store, renderer } = globalThis.cardFixture;
      const a = renderer.graphToViewport(store.graph.getNodeAttributes(source)), b = renderer.graphToViewport(store.graph.getNodeAttributes(target));
      return Math.hypot(a.x - b.x, a.y - b.y);
    }, { source, target });
    assert.ok(far > 400, `${name}: the rows are ${Math.round(far)} px apart, too close to test`);
    const focus = await page.evaluate(() => {
      const el = globalThis.document.activeElement;
      return { card: el.closest('article')?.getAttribute('aria-label') ?? null, text: el.textContent ?? '', className: el.className };
    });
    assert.ok(focus.card === 'maria.garcia@example.com' && /^Users|^maria\.garcia@example\.com$/.test(focus.text),
      `${name}: focus is on "${focus.className} ${focus.text.slice(0, 30)}" in ${focus.card}`);
    const result = await focusedInView(page);
    assert.deepEqual({ inside: result.inside, hit: result.hit }, { inside: true, hit: true }, `${name}: "${result.label}" is not in view`);
  } finally {
    await page.emulateMedia({ reducedMotion: null });
  }
}

// A mouse click and a touch tap open a relation with the fit they had before: on a phone the camera zooms out to fit
// both rows, past the zoom that shows cards, and focus is not moved.
async function checkPointerOpenFit(page, url) {
  const viewport = { width: 390, height: 844 };
  for (const touch of [false, true]) {
    const context = touch ? await page.context().browser().newContext({ viewport, hasTouch: true, isMobile: true }) : null;
    const tab = context ? await context.newPage() : page;
    const name = `390×844, Users by ${touch ? 'touch' : 'mouse'}`;
    try {
      await tab.setViewportSize(viewport);
      await tab.goto(url);
      await tab.getByRole('searchbox').fill('maria.garcia@example.com');
      await tab.getByRole('searchbox').press('Enter');
      await tab.getByTestId('search-results').getByRole('region', { name: /^accounts/i }).getByRole('button').first().click();
      const account = tab.getByRole('article', { name: 'maria.garcia@example.com', exact: true });
      await zoomTo(tab, account, 'maria.garcia@example.com');
      const users = account.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Users/ });
      await users.waitFor();
      // Brings Users into reach by dragging bare canvas, without the keyboard.
      for (let i = 0; ; i++) {
        assert.ok(i < 30, `${name}: Users never came within reach`);
        const box = await users.boundingBox(), canvas = await tab.getByTestId('graph-canvas').boundingBox();
        const hit = await users.evaluate(el => {
          const r = el.getBoundingClientRect();
          return el.contains(globalThis.document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
        });
        if (box.y >= canvas.y && box.y + box.height <= canvas.y + canvas.height && hit) break;
        const point = await emptyPoint(tab);
        const dy = Math.max(-canvas.height / 3, Math.min(canvas.height / 3, canvas.y + canvas.height / 2 - (box.y + box.height / 2)));
        await tab.mouse.move(point.x, point.y);
        await tab.mouse.down();
        await tab.mouse.move(point.x, point.y + dy, { steps: 4 });
        await tab.mouse.up();
        await idle(tab);
      }
      await (touch ? users.tap() : users.click());
      await tab.getByRole('article', { name: 'María García', exact: true }).waitFor({ state: 'attached', timeout: 5000 }).catch(() => undefined);
      await idle(tab);
      assert.equal(await tab.locator('.card-layer').getAttribute('data-tier'), 'dot', `${name}: the fit kept cards`);
      assert.ok(!await tab.evaluate(() => globalThis.document.activeElement?.classList.contains('row-title')), `${name}: focus moved to a title`);
    } finally {
      await context?.close();
    }
  }
}

// A camera move made after a control gains keyboard focus wins over bringing that control into view.
async function checkRevealYieldsToCamera(page, url) {
  const { row } = await narrowFixture(page, url);
  await row.getByRole('button', { name: '0', exact: true }).press('Enter');
  await idle(page);
  const close = row.getByRole('button', { name: 'Close' });
  // A jump, then an animation like the app's own camera moves, each started right after focus; and a jump made as an
  // animation under way at focus completes.
  const cases = [[{ x: 0.75, y: 0.5, ratio: 0.5 }, 'jump'], [{ x: 0.5, y: 0.75, ratio: 0.5 }, 'animate'], [{ x: 0.5, y: 0.75, ratio: 0.5 }, 'after']];
  for (const [target, kind] of cases) {
    await close.evaluate(el => el.blur());
    await page.evaluate(() => globalThis.cardFixture.renderer.getCamera().setState({ x: 0.5, y: 0.5, ratio: 0.5 }));
    await idle(page);
    const after = await close.evaluate(async (el, { target, kind }) => {
      const camera = globalThis.cardFixture.renderer.getCamera();
      if (kind === 'after') {
        const done = camera.animate({ x: 0.52, y: 0.5, ratio: 0.5 }, { duration: 1 });
        el.focus();
        await done;
        camera.setState(target);
      } else {
        el.focus();
        if (kind === 'animate') await camera.animate(target, { duration: 300 });
        else camera.setState(target);
      }
      for (let i = 0; i < 6; i++) await new Promise(done => globalThis.requestAnimationFrame(done));
      const { x, y, ratio } = camera.getState();
      return { visible: el.matches(':focus-visible'), x, y, ratio };
    }, { target, kind });
    assert.deepEqual(after, { visible: true, ...target }, `the reveal overwrote a camera move (${kind})`);
  }
}

// Opens the narrow fixture with row "0" as a full card in a 320×320 canvas, nothing selected.
async function narrowFixture(page, url) {
  await page.goto(`${url}?graph-stress&tiers=narrow`);
  await page.addStyleTag({ content: '.graph-canvas { width: 320px; height: 320px; flex: none }' });
  await page.waitForFunction(() => globalThis.cardFixture?.renderer.getDimensions().width === 320);
  await idle(page);
  await page.evaluate(() => globalThis.cardFixture.store.select(null));
  await page.evaluate(() => globalThis.cardFixture.renderer.getCamera().setState({ x: 0.5, y: 0.55, ratio: 0.5 }));
  const row = page.getByRole('article', { name: '0', exact: true });
  await row.getByRole('button', { name: 'Collapse' }).waitFor();
  const id = await row.evaluate(el => el.closest('[data-card-id]').dataset.cardId);
  return { row, id };
}

// A focused control stays in view when its card grows around it without a focus change, as when an answer arrives,
// when a key activates it after the user moved the camera, and when a key activates a control the pointer focused;
// a camera move made after the last key wins.
async function checkRevealFollowsResize(page, url) {
  for (const variant of ['answer', 'user moved', 'key after user move', 'pointer then key']) {
    const { row, id } = await narrowFixture(page, url);
    const pointer = variant === 'pointer then key';
    if (pointer) await row.getByRole('button', { name: 'Collapse' }).click();
    else await page.evaluate(cardId => globalThis.cardFixture.store.toggleCollapsed(cardId), id);
    await row.getByRole('button', { name: 'Expand' }).waitFor();
    await idle(page);
    // Put the collapsed card's actions just above the canvas bottom; reach one from the keyboard unless the pointer did.
    const name = variant === 'answer' ? 'Close' : 'Expand';
    const [box, canvas] = [await row.getByRole('button', { name }).boundingBox(), await page.getByTestId('graph-canvas').boundingBox()];
    await page.evaluate(dy => {
      const { renderer } = globalThis.cardFixture;
      const { width, height } = renderer.getDimensions();
      renderer.getCamera().setState(renderer.viewportToFramedGraph({ x: width / 2, y: height / 2 - dy }));
    }, canvas.y + canvas.height - 12 - (box.y + box.height));
    await idle(page);
    if (!pointer) {
      // The collapsed card's controls, in Tab order from its title.
      const order = ['Expand', 'Focus neighborhood', 'Close'];
      await row.getByRole('button', { name: '0', exact: true }).focus();
      for (const control of order.slice(0, order.indexOf(name) + 1)) {
        await page.keyboard.press('Tab');
        assert.equal(await page.evaluate(() => globalThis.document.activeElement?.getAttribute('aria-label') ?? globalThis.document.activeElement?.textContent), control, `${variant}: Tab order`);
      }
      await idle(page);
    }
    assert.deepEqual(await focusedInView(page), { inside: true, hit: true, label: name }, `${variant}: ${name} before the card grew`);
    if (variant === 'user moved' || variant === 'key after user move') await page.evaluate(() => {
      const camera = globalThis.cardFixture.renderer.getCamera();
      camera.setState({ ...camera.getState(), x: camera.getState().x + 0.01 });
    });
    const before = await page.evaluate(() => globalThis.cardFixture.renderer.getCamera().getState());
    if (variant === 'key after user move' || pointer) await page.keyboard.press('Enter');
    else await page.evaluate(cardId => globalThis.cardFixture.store.toggleCollapsed(cardId), id);
    await row.getByRole('button', { name: 'Collapse' }).waitFor();
    await idle(page);
    const after = await page.evaluate(() => globalThis.cardFixture.renderer.getCamera().getState());
    if (variant === 'user moved') {
      assert.deepEqual(after, before, 'a resize overwrote the camera move the user made');
      continue;
    }
    const label = name === 'Close' ? 'Close' : 'Collapse';
    assert.deepEqual(await focusedInView(page), { inside: true, hit: true, label }, `${variant}: ${label} after the card grew around it`);
    assert.notEqual(after.y, before.y, `${variant}: the card grew without moving ${label} past the canvas edge, so this proves nothing`);
  }
}

// Where a card is on the canvas, and where the card layer's origin is: a pan moves every card with that origin.
function cardBox(page, name) {
  return page.evaluate(name => {
    const doc = globalThis.document;
    const canvas = doc.querySelector('[data-testid=graph-canvas]').getBoundingClientRect();
    const originY = new globalThis.DOMMatrix(doc.querySelector('.card-layer').style.transform).m42;
    const card = Array.from(doc.querySelectorAll('article')).find(el => el.getAttribute('aria-label') === name);
    if (!card) return { mounted: false, originY };
    const box = card.getBoundingClientRect();
    return { mounted: true, originY, top: box.top - canvas.top, bottom: box.bottom - canvas.top };
  }, name);
}

// A point on the bare graph canvas, where a drag pans the camera.
function emptyPoint(page) {
  return page.evaluate(() => {
    const canvas = globalThis.document.querySelector('[data-testid=graph-canvas]').getBoundingClientRect();
    for (let y = canvas.bottom - 12; y > canvas.top + 12; y -= 12) {
      for (let x = canvas.left + 12; x < canvas.right - 12; x += 12) {
        if (globalThis.document.elementFromPoint(x, y)?.tagName === 'CANVAS') return { x, y };
      }
    }
    return null;
  });
}

// With nothing in the card focused, drags the canvas up in steps: the card stays while any of it is on the canvas,
// the control at its bottom comes within reach of the pointer, and the card is culled once it is off the canvas.
async function panPastByPointer(page, name, control, step) {
  await page.evaluate(() => globalThis.document.activeElement?.blur());
  await idle(page);
  let before = await cardBox(page, name);
  assert.ok(before.mounted, `${name} is not on the canvas before the pan`);
  let reached = false;
  for (let i = 0; ; i++) {
    assert.ok(i < 200, `${name} was still mounted after 200 drags`);
    const point = await emptyPoint(page);
    assert.ok(point, `${name}: no bare canvas to drag`);
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    await page.mouse.move(point.x, point.y - step, { steps: 3 });
    await page.mouse.up();
    await idle(page);
    const after = await cardBox(page, name);
    if (!after.mounted) {
      const left = before.bottom + after.originY - before.originY;
      assert.ok(left <= 0.5, `${name} was culled with ${Math.round(left)} px of it still on the canvas`);
      break;
    }
    reached ||= await page.evaluate(({ name, control }) => {
      const doc = globalThis.document;
      const card = Array.from(doc.querySelectorAll('article')).find(el => el.getAttribute('aria-label') === name);
      const button = Array.from(card.querySelectorAll('button')).find(el => el.textContent === control);
      const box = button.getBoundingClientRect(), canvas = doc.querySelector('[data-testid=graph-canvas]').getBoundingClientRect();
      const inside = box.top >= canvas.top && box.bottom <= canvas.bottom && box.left >= canvas.left && box.right <= canvas.right;
      return inside && button.contains(doc.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    }, { name, control });
    before = after;
  }
  assert.ok(reached, `${name}: "${control}" never came within reach of the pointer`);
}

// A card with many relations: every one is reachable from the keyboard in a 320×320 canvas. Once focus leaves it, the
// card stays while it covers the canvas, its bottom controls can be reached by panning with the pointer, and it is
// culled once it is off the canvas.
async function checkLongRelationList(page, url) {
  const { row, id } = await narrowFixture(page, url);
  const count = 60;
  await page.evaluate(({ cardId, count }) => globalThis.cardFixture.store.update(cardId, 'row', { relations: { status: 'ready',
    groups: Array.from({ length: count }, (_, i) => ({ relation: `r${i}`, direction: 'outgoing', target_entity: `Target ${i}`, count: 5 })) } }),
    { cardId: id, count });
  await row.getByRole('button', { name: /^Target 59/ }).waitFor();
  const visited = await tabThrough(page, row, '0');
  assert.ok(visited >= count + 3, `tabbed through ${visited} controls of a card with ${count} relations`);
  await page.evaluate(() => globalThis.document.activeElement?.blur());
  await page.evaluate(() => {
    const camera = globalThis.cardFixture.renderer.getCamera();
    camera.setState({ ...camera.getState(), x: camera.getState().x + 0.001 });
  });
  await idle(page);
  const box = await cardBox(page, '0');
  assert.ok(box.mounted, 'the tall card was culled while it covered the canvas');
  assert.ok(box.top < -480 && box.bottom > 0, `the card is not a tall one hanging into the canvas: ${JSON.stringify(box)}`);
  await page.evaluate(() => globalThis.cardFixture.renderer.getCamera().setState({ x: 0.5, y: 0.55, ratio: 0.5 }));
  await panPastByPointer(page, '0', 'Close', 90);
  console.log(`Long relation list: ${visited} controls reached in a 320×320 canvas; panned past by pointer with Close in reach`);
}

// María García's card with all fields and relations is taller than small canvases. A control clicked with the mouse,
// then activated from the keyboard, stays in view; panning by pointer keeps the card while any of it is shown.
async function checkTallCardByPointer(page, url) {
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await page.goto(url);
    await page.getByRole('searchbox').fill('maria.garcia@example.com');
    await page.getByRole('searchbox').press('Enter');
    await page.getByTestId('search-results').getByRole('region', { name: /^accounts/i }).getByRole('button').first().click();
    const account = page.getByRole('article', { name: 'maria.garcia@example.com', exact: true });
    await zoomTo(page, account, 'maria.garcia@example.com');
    await account.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Users/ }).press('Enter');
    const maria = page.getByRole('article', { name: 'María García', exact: true });
    await maria.waitFor();
    await zoomTo(page, maria, 'María García');
    const name = `María García at ${width}×${height}`;
    const more = maria.getByRole('button', { name: /more$/ });
    // The small canvas cannot show the toggle before the card grows, so only the desktop run clicks it.
    if (width > 400) await more.click();
    else await more.press('Enter');
    await maria.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Orders/ }).waitFor();
    await idle(page);
    await page.keyboard.press('Enter');
    await staysInView(page, name, '+3 more');
    await page.keyboard.press('Enter');
    await staysInView(page, name, 'Show fewer fields');
    await panPastByPointer(page, 'María García', 'Close', 30);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  console.log('Tall cards by pointer: María García at 1440×900 and 390×844 kept while shown, Close in reach, then culled');
}

export async function checkRelations(page, url, shots) {
  const shot = async (name) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png` }); };
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url);
  await page.getByRole('searchbox').fill('maria.garcia@example.com');
  await page.getByRole('searchbox').press('Enter');
  const results = page.getByTestId('search-results');
  await results.getByRole('region', { name: /^accounts/i }).getByRole('button').first().click();
  const account = page.getByRole('article', { name: 'maria.garcia@example.com', exact: true });
  const users = account.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Users/ });
  await users.waitFor();
  assert.equal(await users.textContent(), 'UsersIncoming · Foreign key · account_id1');
  await shot('01-account-relations');

  // A relation with up to 25 rows opens them as connected cards.
  await users.click();
  const maria = page.getByRole('article', { name: 'María García', exact: true });
  await settled(maria);
  await shot('02-related-card');

  // Selecting a card centres its title; the card hangs below it.
  const mariaTitle = maria.getByRole('button', { name: 'María García', exact: true });
  await mariaTitle.click();
  const titleBefore = await settled(mariaTitle);
  const accountBefore = await account.boundingBox();
  await maria.getByRole('button', { name: /more$|Show all/ }).click();
  const fields = maria.locator('.field-list');
  await fields.waitFor();
  assert.ok(await maria.getByRole('button', { name: 'Copy created_at' }).isVisible());
  // Focusing a control that hangs past the canvas edge must not scroll the canvas.
  const canvas = await page.getByTestId('graph-canvas').boundingBox();
  await maria.getByRole('button', { name: 'Close' }).focus();
  assert.deepEqual(await page.getByTestId('graph-canvas').boundingBox(), canvas);
  await mariaTitle.focus();
  // Expanding keeps the card's title and its neighbour where they were.
  near(await mariaTitle.boundingBox(), titleBefore, 'Expanding moved the card title');
  near(await account.boundingBox(), accountBefore, 'Expanding moved the neighbouring card');
  const orders = maria.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Orders/ });
  await orders.waitFor();
  assert.match(await orders.textContent(), /^OrdersIncoming · Foreign key · user_id300$/);
  await shot('03-all-fields');

  // More than 25 rows: a group card with the first page, then 25 more.
  await orders.click();
  const group = page.getByRole('article', { name: '300 orders', exact: true });
  await group.getByRole('status').filter({ hasText: 'Showing 25 of 300' }).waitFor();
  assert.equal(await group.locator('.group-row').count(), 25);
  await settled(group);
  await shot('04-group-first-page');
  // The wheel scrolls the list, not the canvas, until the list reaches its end.
  const list = group.locator('.group-rows');
  const groupTitle = await group.getByRole('button', { name: '300 orders' }).boundingBox();
  await list.hover();
  await page.mouse.wheel(0, 200);
  await page.waitForFunction(el => el.scrollTop > 0, await list.elementHandle());
  near(await group.getByRole('button', { name: '300 orders' }).boundingBox(), groupTitle, 'Scrolling the list moved the group card');
  await group.getByRole('button', { name: 'Load 25 more' }).click();
  await group.getByRole('status').filter({ hasText: 'Showing 50 of 300' }).waitFor();
  assert.equal(await group.locator('.group-row').count(), 50);
  const row = group.locator('.group-row').nth(30);
  const label = (await row.locator('span').textContent()).trim();
  await row.click();
  const opened = page.getByRole('article', { name: label, exact: true }).first();
  await opened.waitFor();
  await group.locator('.group-row[aria-current=true]').filter({ hasText: label }).waitFor();
  await settled(opened);
  await shot('05-group-second-page-row-open');

  // An unknown count (-1) also opens a group card.
  await page.getByRole('button', { name: '← Results' }).click().catch(() => {});
  await page.getByRole('searchbox').fill('maria.garcia@example.com');
  await page.getByRole('searchbox').press('Enter');
  await results.getByRole('region', { name: /^customers/i }).getByRole('button').first().click();
  const customer = page.locator('article[data-selected=true]');
  const events = customer.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Web events/ });
  await events.waitFor();
  assert.equal(await events.textContent(), 'Web eventsIncoming · Inferred · customer_id?count unavailable');
  await events.click();
  const unknown = page.getByRole('article', { name: 'web events · count unavailable', exact: true });
  await unknown.getByRole('status').filter({ hasText: /^Showing \d+$/ }).waitFor();
  await settled(unknown);
  await shot('06-unknown-count-group');

  // A NULL field copies its displayed representation.
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(url).origin });
  await page.getByRole('button', { name: '← Results' }).click().catch(() => {});
  await page.getByRole('searchbox').fill('Electronics');
  await page.getByRole('searchbox').press('Enter');
  await results.getByRole('region', { name: /^categories/i }).getByRole('button').first().click();
  const category = page.locator('article[data-selected=true]');
  await category.getByRole('button', { name: /more$|Show all/ }).click();
  const parent = category.locator('.field-list > div').filter({ has: page.getByRole('term').filter({ hasText: /^parent_id$/ }) });
  assert.equal(await parent.locator('dd').textContent(), 'NULL');
  await page.evaluate(() => navigator.clipboard.writeText('sentinel'));
  await parent.getByRole('button', { name: 'Copy parent_id' }).click();
  await category.getByRole('status').filter({ hasText: 'Copied parent_id' }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'NULL');

  await checkKeyboardReach(page, url, false);
  await checkKeyboardReach(page, url, true);
  for (const small of [false, true]) {
    for (const reduced of [false, true]) await checkOpenMovesFocus(page, url, { small, reduced });
  }
  for (const viewport of [[390, 844], [414, 896]]) await checkOpenMovesFocus(page, url, { viewport });
  for (const viewport of [[390, 844], [414, 896]]) await checkInPlaceOpen(page, url, { viewport, relations: ['Addresses'] });
  await checkInPlaceOpen(page, url, { viewport: [1440, 900], relations: ['Addresses', 'Orders', 'Event log'] });
  await checkInPlaceOpen(page, url, { viewport: [1440, 900], relations: ['Addresses', 'Orders'], gesture: 'wheel' });
  await checkDragDuringFit(page, url, { viewport: [1440, 900], relations: ['Addresses', 'Orders'], gesture: 'mouse' });
  for (const gesture of ['mouse', 'touch']) await checkDragDuringFit(page, url, { viewport: [390, 844], relations: ['Addresses'], gesture });
  // The same press, on fits and zooms that a keyboard open did not start or no longer runs.
  await checkDragDuringFit(page, url, { viewport: [1440, 900], relations: ['Addresses'], gesture: 'mouse', start: 'pointer' });
  await checkDragDuringFit(page, url, { viewport: [390, 844], relations: ['Addresses'], gesture: 'touch', start: 'pointer' });
  for (const start of ['replaced', 'finished']) await checkDragDuringFit(page, url, { viewport: [1440, 900], relations: ['Addresses'], gesture: 'mouse', start });
  await checkLateResponse(page, url);
  // Keys that act on nothing, or that move focus within or out of the card, while the open is under way.
  for (const viewport of [[390, 844], [414, 896]]) await checkKeysDuringOpen(page, url, { viewport, relation: 'Addresses', keys: ['Tab'], when: 'fit' });
  await checkKeysDuringOpen(page, url, { viewport: [414, 896], relation: 'Addresses', keys: ['Shift'], when: 'fit' });
  for (const keys of [['Shift'], ['Enter'], ['Tab']]) await checkKeysDuringOpen(page, url, { viewport: [390, 844], relation: 'Addresses', keys, when: 'request' });
  await checkKeysDuringOpen(page, url, { viewport: [1440, 900], relation: 'Event log', keys: ['Tab', 'Tab', 'Tab'], when: 'request' });
  for (const viewport of [[390, 844], [414, 896]]) await checkKeysDuringOpen(page, url, { viewport, relation: 'Addresses', keys: ['Enter'], when: 'title' });
  await checkKeysDuringOpen(page, url, { viewport: [414, 896], relation: 'Addresses', keys: ['Enter'], when: 'mid' });
  for (const when of ['settled', 'request']) await checkSelectSourceAfterOpen(page, url, { viewport: [414, 896], when });
  for (const activation of ['click', 'tap']) {
    for (const focused of [true, false]) await checkSelectSourceAfterOpen(page, url, { viewport: [414, 896], when: 'settled', activation, focused });
  }
  for (const target of ['group', 'row']) {
    for (const start of ['keyboard', 'pointer']) await checkDragDuringHandoff(page, url, { viewport: [1440, 900], target, gesture: 'mouse', start });
  }
  await checkDragDuringHandoff(page, url, { viewport: [390, 844], target: 'group', gesture: 'touch' });
  for (const viewport of [[390, 844], [414, 896]]) {
    for (const keys of [['Shift'], ['Tab']]) await checkKeysDuringHandoff(page, url, { viewport, target: 'group', keys });
  }
  await checkKeysDuringHandoff(page, url, { viewport: [1440, 900], target: 'group', keys: ['Shift'] });
  for (const keys of [['Shift'], ['Tab']]) await checkKeysDuringHandoff(page, url, { viewport: [414, 896], target: 'row', keys });
  for (const tabbed of [false, true]) await checkGrownResponse(page, url, { viewport: [1440, 900], tab: tabbed });
  await checkGrownResponse(page, url, { viewport: [390, 844], tab: true });
  for (const key of [undefined, 'Tab']) {
    for (const gesture of ['wheel', 'pinch']) await checkResizeAfterZoom(page, url, { viewport: [1440, 900], resized: [1050, 900], gesture, key });
    await checkResizeAfterZoom(page, url, { viewport: [1440, 900], resized: [390, 600], gesture: 'wheel', key });
  }
  for (const key of ['Shift', 'q', 'Enter']) await checkResizeAfterZoom(page, url, { viewport: [1440, 900], resized: [1050, 900], gesture: 'wheel', key });
  // Mixed order: the newer of a key and pointer input owns the camera.
  for (const gesture of ['pinch', 'drag']) await checkResizeAfterZoom(page, url, { viewport: [1440, 900], resized: [1050, 900], gesture, key: 'Tab', then: 'move' });
  for (const gesture of ['wheel', 'drag']) await checkResizeAfterZoom(page, url, { viewport: [1440, 900], resized: [1050, 900], gesture, key: 'Tab', then: 'hover' });
  for (const button of ['right', 'middle']) await checkResizeAfterZoom(page, url, { viewport: [1440, 900], resized: [1440, 500], gesture: 'press', button, key: 'Tab', then: 'hover' });
  await checkResizeAfterZoom(page, url, { viewport: [1440, 900], resized: [1050, 900], gesture: 'drag' });
  // Keyboard focus only: the zoomed-in camera brings the focused control back into view.
  for (const control of [/^Addresses/, /^Event log/]) await checkResizeAfterZoom(page, url, { viewport: [1440, 900], resized: [1440, 500], control });
  // A smaller shrink keeps the tier but still clips the control.
  await checkResizeAfterZoom(page, url, { viewport: [1440, 900], resized: [1440, 850], control: /^Event log/, zoom: false });
  await checkResizeAfterZoom(page, url, { viewport: [1440, 900], resized: [1440, 850], control: /^Event log/, gesture: 'wheel' });
  await checkResizeDuringFit(page, url, { viewport: [414, 896], resized: [414, 846], from: 0.4, branch: 'same' });
  await checkResizeDuringFit(page, url, { viewport: [414, 896], resized: [896, 414], from: 0.52, branch: 'rescale' });
  await checkDistantInPlaceOpen(page, url);
  await checkPointerOpenFit(page, url);
  await checkRevealYieldsToCamera(page, url);
  await checkRevealFollowsResize(page, url);
  await checkLongRelationList(page, url);
  await checkTallCardByPointer(page, url);
  console.log('Relations: related cards, 300-row group paged to 50 with a row opened, unknown-count group, NULL copy, in-place keyboard activation, a keyboard target kept after opening a relation in place on phone-sized layouts, focus on the opener or the source title in view once rows opened in place settle (expanded card on phones, several relations on desktop, a distant row under reduced motion), a wheel zoom and a mouse or touch drag during the fit left alone, the mouse and touch fit unchanged, focus following a group and a group row opened from the keyboard but not a pointer click, a wheel, pinch or drag kept through a window resize unless a newer Tab or keyboard activation followed it, reveal on card resize, a 60-relation card, tall cards panned by pointer, mouse then keyboard activation and reveal yielding to camera moves passed');
}
