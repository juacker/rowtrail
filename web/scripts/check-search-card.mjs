import assert from 'node:assert/strict';

// Resolves once the selected row, its tier and the canvas size stop changing for 20 frames.
async function settle(page) {
  await page.getByTestId('row-details').waitFor();
  await page.evaluate(() => new Promise((resolve) => {
    let last = '', still = 0;
    const tick = () => {
      const row = globalThis.document.querySelector('article[data-selected=true]');
      const box = row?.getBoundingClientRect();
      const canvas = globalThis.document.querySelector('.graph-canvas');
      const key = [row?.className, box?.x, box?.y, box?.width, canvas?.clientWidth, canvas?.clientHeight].join();
      still = key === last ? still + 1 : 0;
      last = key;
      if (still >= 20) resolve(); else globalThis.requestAnimationFrame(tick);
    };
    tick();
  }));
}

// Bright pixels in a screenshot of the node layer alone; the WebGL framebuffer is not readable.
async function nodePixels(page, nodes) {
  const style = '.graph-canvas { background: black !important } .graph-surface canvas:not(.sigma-nodes), .graph-hint, .card-layer, .canvas-tools { visibility: hidden !important }';
  const png = await nodes.screenshot({ style });
  return page.evaluate(async (data) => {
    const img = await globalThis.createImageBitmap(await (await globalThis.fetch(`data:image/png;base64,${data}`)).blob());
    const ctx = new globalThis.OffscreenCanvas(img.width, img.height).getContext('2d');
    ctx.drawImage(img, 0, 0);
    const pixels = ctx.getImageData(0, 0, img.width, img.height).data;
    let count = 0;
    for (let i = 0; i < pixels.length; i += 4) if (Math.max(pixels[i], pixels[i + 1], pixels[i + 2]) > 120) count++;
    return count;
  }, png.toString('base64'));
}

// Touch points move in ten steps from `from` to `to`, wait for `hold`, then lift.
async function touchGesture(page, from, to, session, hold) {
  const cdp = session ?? await page.context().newCDPSession(page);
  const points = (t) => from.map((p, i) => ({ x: p.x + (to[i].x - p.x) * t, y: p.y + (to[i].y - p.y) * t, id: i }));
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(0) });
  if (to.some((p, i) => p.x !== from[i].x || p.y !== from[i].y)) {
    for (let step = 1; step <= 10; step++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(step / 10) });
  }
  await hold?.();
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  if (session === undefined) await cdp.detach();
}

// Where the node of the card matching `selector` sits from the canvas centre: a card hangs from its
// title, at its zero-size anchor on the node.
function nodeOffset(selector) {
  const node = globalThis.document.querySelector(selector)?.closest('.row-anchor')?.getBoundingClientRect();
  const canvas = globalThis.document.querySelector('.graph-canvas').getBoundingClientRect();
  return node ? { x: node.x - (canvas.x + canvas.width / 2), y: node.y - (canvas.y + canvas.height / 2) } : null;
}

async function selectedKind(page) {
  return page.evaluate(() => globalThis.document.querySelector('article[data-selected=true]')?.className ?? 'dot');
}

async function openFirstHit(browser, url, viewport, query, { editor = false, hasTouch = false } = {}) {
  const page = await browser.newPage({ viewport, hasTouch });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(url);
  await page.locator('[data-ready=true]').waitFor();
  await page.getByRole('searchbox').fill(query);
  await page.getByRole('searchbox').press('Enter');
  const hit = page.getByTestId('search-results').getByRole('button').first();
  await hit.waitFor();
  if (editor) {
    await page.getByRole('button', { name: 'Add connection' }).click();
    await page.getByTestId('graph-canvas').waitFor({ state: 'detached' });
    await hit.click();
    await page.getByRole('button', { name: 'Cancel' }).click();
  } else {
    await hit.click();
  }
  await settle(page);
  return { page, errors };
}

/** A search hit must settle as a full card on its first activation, whatever the layout does. */
export async function checkSearchCard(browser, url) {
  const cases = [
    // The first selection from an empty graph used Sigma's stale projection.
    ...[[768, 800], [390, 844], [390, 667], [1024, 768]].map(([width, height]) => ({ viewport: { width, height }, query: 'juan.perez@example.com' })),
    // A single hit: the details panel is taller than the results, so the canvas shrinks after the click.
    { viewport: { width: 390, height: 844 }, query: 'ORD-000001' },
    // The connection form replaces the canvas while the hit opens.
    { viewport: { width: 1024, height: 768 }, query: 'juan.perez@example.com', editor: true },
    { viewport: { width: 768, height: 800 }, query: 'juan.perez@example.com', editor: true },
  ];
  for (const { viewport, query, editor } of cases) {
    const { page, errors } = await openFirstHit(browser, url, viewport, query, { editor });
    assert.equal(await selectedKind(page), 'row-card', `${viewport.width}×${viewport.height} ${query}${editor ? ' after the connection form' : ''}`);
    assert.deepEqual(errors, []);
    await page.close();
  }

  // A later shrink keeps the card, unless the user has zoomed or dragged the camera since. A click or
  // tap on the empty canvas keeps the framing. Each shrink lowers the canvas height, its
  // shorter side, enough to drop the card tier. The immediate wheel cases wheel and shrink the root
  // to the new viewport height in one task, so the resize always lands during the wheel animation.
  const wide = { width: 1440, height: 900 }, low = { width: 1440, height: 560 };
  // At 768 wide the shrink drops the card tier unless the framing re-zooms, so each gesture pair
  // shows whether the framing survived.
  const tablet = { width: 768, height: 800 }, short = { width: 768, height: 560 };
  const shrinks = [
    { input: 'none', from: wide, to: low },
    { input: 'wheel settled', from: wide, to: low },
    { input: 'wheel immediate', from: wide, to: low },
    { input: 'none', from: tablet, to: short },
    { input: 'wheel immediate', from: tablet, to: short },
    { input: 'click', from: tablet, to: short },
    { input: 'drag', from: tablet, to: short },
    { input: 'tap', from: tablet, to: short },
    { input: 'touch pan', from: tablet, to: short },
    { input: 'pinch', from: tablet, to: short },
    { input: 'double click', from: tablet, to: short },
    { input: 'double tap', from: tablet, to: short },
    // The same gestures while the framing animation that the shrink starts is running: a drag, pan
    // or pinch must stop it for good, and a tap must not.
    { input: 'drag', during: true, from: tablet, to: short },
    { input: 'touch pan', during: true, from: tablet, to: short },
    { input: 'pinch', during: true, from: tablet, to: short },
    { input: 'tap', during: true, from: tablet, to: short },
  ];
  const keepsCard = new Set(['none', 'click', 'tap']);
  for (const { input, during = false, from, to } of shrinks) {
    const name = `Shrink ${from.width}×${from.height} to ${to.width}×${to.height} ${during ? 'during' : 'after'} ${input}`;
    const touch = ['tap', 'touch pan', 'pinch', 'double tap'].includes(input);
    const { page, errors } = await openFirstHit(browser, url, from, 'juan.perez@example.com', { hasTouch: touch });
    assert.equal(await selectedKind(page), 'row-card', `${name}: no card before`);
    const zoomOut = () => {
      const canvas = globalThis.document.querySelector('.graph-surface canvas.sigma-mouse');
      const box = canvas.getBoundingClientRect();
      canvas.dispatchEvent(new globalThis.WheelEvent('wheel', { deltaY: 300, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2, bubbles: true, cancelable: true }));
    };
    // A blank spot near the canvas corner, away from the centred card and just below the controls in that corner.
    const blankPoint = async () => {
      const [box, tools] = await Promise.all(['.graph-surface canvas.sigma-mouse', '.canvas-tools'].map(selector => page.locator(selector).boundingBox()));
      const point = { x: box.x + 30, y: tools.y + tools.height + 8 };
      assert.equal(await page.evaluate(({ x, y }) => globalThis.document.elementFromPoint(x, y)?.classList.contains('sigma-mouse'), point), true, `${name}: the gesture point is not blank canvas`);
      return point;
    };
    let blank = await blankPoint();
    const camera = () => page.evaluate(() => globalThis.document.querySelector('article[data-selected=true]')?.getBoundingClientRect().toJSON() ?? null);
    const before = await camera();
    if (input === 'wheel settled') {
      for (let i = 0; i < 2; i++) {
        await page.evaluate(zoomOut);
        await settle(page);
      }
      assert.notEqual(await selectedKind(page), 'row-card', `${name}: wheel zoom should leave the card tier`);
    }
    if (input === 'wheel immediate') {
      await page.evaluate(`(${zoomOut})(); document.getElementById('root').style.height = '${to.height}px';`);
    }
    const gesture = async (hold) => {
      if (input === 'click') await page.mouse.click(blank.x, blank.y);
      if (input === 'drag') {
        await page.mouse.move(blank.x, blank.y);
        await page.mouse.down();
        await page.mouse.move(blank.x + 80, blank.y + 40, { steps: 8 });
        await hold?.();
        await page.mouse.up();
      }
      if (input === 'double click') await page.mouse.dblclick(blank.x, blank.y);
      if (input === 'tap') await touchGesture(page, [blank], [blank], session);
      if (input === 'double tap') for (let i = 0; i < 2; i++) await touchGesture(page, [blank], [blank]);
      if (input === 'touch pan') await touchGesture(page, [blank], [{ x: blank.x + 80, y: blank.y + 40 }], session, hold);
      if (input === 'pinch') await touchGesture(page, [blank, { x: blank.x + 160, y: blank.y }], [{ x: blank.x + 60, y: blank.y }, { x: blank.x + 100, y: blank.y }], session, hold);
    };
    let session;
    if (during) {
      // Sigma animates on requestAnimationFrame and Date.now. With the page clock paused, the
      // animation that the shrink starts waits at its first frame until the gesture has moved the
      // camera, at any frame rate. A moving gesture then holds still while the clock plays the
      // animation window, as frames would run during a real drag, and the clock runs past whatever
      // the lift starts.
      if (touch) session = await page.context().newCDPSession(page);
      await page.clock.install();
      await page.clock.pauseAt(Date.now() + 1000);
      await page.setViewportSize(to);
      // Real time for the resize observer, which the paused clock does not hold back.
      await page.waitForTimeout(500);
      // The shrink moves the canvas.
      blank = await blankPoint();
      await gesture(() => page.clock.runFor(2000));
      await page.clock.runFor(2000);
      await page.clock.resume();
      await page.evaluate(() => { globalThis.document.getElementById('root').style.height = ''; });
      await settle(page);
      // The camera must keep the whole gesture: a drag or pan leaves the hit's node 80,40 px off
      // centre, and the pinch zooms out four times, past the chip tier that the shrink alone leaves.
      const offset = await page.evaluate(nodeOffset, 'article[data-selected=true]');
      if (['drag', 'touch pan'].includes(input)) {
        assert.ok(offset && Math.abs(offset.x - 80) <= 2 && Math.abs(offset.y - 40) <= 2, `${name}: the hit is ${JSON.stringify(offset)} from the centre, not 80,40`);
      }
      if (input === 'pinch') assert.equal(await selectedKind(page), 'dot', `${name}: the pinch did not zoom out`);
    } else {
      await gesture();
      if (['click', 'tap'].includes(input)) {
        await settle(page);
        assert.deepEqual(await camera(), before, `${name}: the camera moved`);
      }
      if (['drag', 'touch pan', 'pinch', 'double click', 'double tap'].includes(input)) {
        await settle(page);
        assert.notDeepEqual(await camera(), before, `${name}: the camera did not move`);
      }
      await page.setViewportSize(to);
    }
    await page.evaluate(() => { globalThis.document.getElementById('root').style.height = ''; });
    await settle(page);
    // The framing shows the selected hit as a full card with its node in the middle of the canvas.
    const offset = await page.evaluate(nodeOffset, 'article.row-card[data-selected=true]');
    const framed = offset !== null && Math.abs(offset.x) < 2 && Math.abs(offset.y) < 2;
    assert.equal(framed, keepsCard.has(input), name);
    assert.deepEqual(errors, []);
    await page.close();
  }
  // While keyboard focus is in the hit's card, a shrink keeps the focused control whole and under the
  // pointer instead of recentring the hit. The hit opens from the keyboard, leaving focus on Results, or
  // by a click, after which Tab walks the card from its title. Focus that only passed through the card
  // leaves the framing in place: Tab back out, or a click or tap on the empty canvas, then a shrink,
  // keeps the hit a full card. A tap leaves focus in the card. A wheel zoom, a drag or selecting the
  // card from its title still ends the framing.
  const tall = { width: 1440, height: 340 };
  const intoCard = [
    { from: tablet, to: short, open: 'keyboard', control: 'Close' },
    { from: { width: 414, height: 896 }, to: { width: 414, height: 600 }, open: 'keyboard', control: 'Close' },
    { from: wide, to: tall, open: 'pointer', control: /^Users/ },
    { from: tablet, to: short, open: 'keyboard', control: 'Close', then: 'Tab' },
    { from: wide, to: tall, open: 'keyboard', control: 'Close', then: 'Tab' },
    { from: wide, to: tall, open: 'pointer', control: /^Users/, then: 'click' },
    { from: tablet, to: short, open: 'keyboard', control: 'Close', then: 'tap' },
    { from: tablet, to: short, open: 'keyboard', control: 'Close', then: 'wheel' },
    { from: tablet, to: short, open: 'keyboard', control: 'Close', then: 'drag' },
    { from: tablet, to: short, open: 'keyboard', control: 'Close', then: 'title' },
  ];
  for (const { from, to, open, control, then } of intoCard) {
    const name = `${from.width}×${from.height} → ${to.width}×${to.height}, ${open === 'keyboard' ? 'Shift+Tab from Results' : 'Tab from the title'} into the hit's card${then ? `, then ${then}` : ''}`;
    const page = await browser.newPage({ viewport: from, hasTouch: then === 'tap' });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(url);
    await page.locator('[data-ready=true]').waitFor();
    await page.getByRole('searchbox').fill('juan.perez@example.com');
    await page.getByRole('searchbox').press('Enter');
    const hit = page.getByTestId('search-results').getByRole('region', { name: /^accounts/i }).getByRole('button').first();
    if (open === 'keyboard') await hit.press('Enter'); else await hit.click();
    await page.getByRole('region', { name: 'Relations', exact: true }).getByRole('button', { name: /^Users/ }).waitFor();
    await settle(page);
    const focused = () => page.evaluate(() => {
      const target = globalThis.document.activeElement;
      const box = target.getBoundingClientRect(), canvas = globalThis.document.querySelector('.graph-canvas').getBoundingClientRect();
      const hit = globalThis.document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return { label: target.textContent, card: target.closest('.card-layer') !== null,
        inside: box.left >= canvas.left && box.top >= canvas.top && box.right <= canvas.right && box.bottom <= canvas.bottom,
        hit: hit !== null && target.contains(hit) };
    });
    if (open === 'keyboard') {
      assert.equal((await focused()).label, '← Results', `${name}: focus before Shift+Tab`);
      await page.keyboard.press('Shift+Tab');
    } else {
      await page.getByRole('article', { name: 'juan.perez@example.com', exact: true }).getByRole('button', { name: 'juan.perez@example.com', exact: true }).focus();
      for (let i = 0; i < 30 && !control.test((await focused()).label); i++) await page.keyboard.press('Tab');
    }
    await settle(page);
    const before = await focused();
    assert.ok(typeof control === 'string' ? before.label === control : control.test(before.label), `${name}: focus is on ${before.label}`);
    assert.deepEqual({ ...before, label: undefined }, { label: undefined, card: true, inside: true, hit: true }, `${name}: before the shrink`);
    // Near the canvas corner, just below the controls there.
    const [box, tools] = await Promise.all(['.graph-surface canvas.sigma-mouse', '.canvas-tools'].map(selector => page.locator(selector).boundingBox()));
    const blank = { x: box.x + 30, y: tools.y + tools.height + 8 };
    if (['click', 'drag', 'tap'].includes(then)) {
      assert.equal(await page.evaluate(({ x, y }) => globalThis.document.elementFromPoint(x, y)?.classList.contains('sigma-mouse'), blank), true, `${name}: the gesture point is not blank canvas`);
    }
    if (then === 'click' || then === 'drag') {
      await page.mouse.move(blank.x, blank.y);
      await page.mouse.down();
      if (then === 'drag') await page.mouse.move(blank.x + 80, blank.y + 40, { steps: 8 });
      await page.mouse.up();
    }
    if (then === 'tap') {
      await touchGesture(page, [blank], [blank]);
      assert.equal((await focused()).card, true, `${name}: the tap moved focus out of the card`);
    }
    if (then === 'wheel') {
      await page.locator('.graph-surface canvas.sigma-mouse').evaluate((canvas) => {
        const { x, y, width, height } = canvas.getBoundingClientRect();
        canvas.dispatchEvent(new globalThis.WheelEvent('wheel', { deltaY: 300, clientX: x + width / 2, clientY: y + height / 2, bubbles: true, cancelable: true }));
      });
      await settle(page);
    }
    if (then === 'title') {
      for (let i = 0; i < 30 && (await focused()).label !== 'juan.perez@example.com'; i++) await page.keyboard.press('Shift+Tab');
      assert.equal((await focused()).label, 'juan.perez@example.com', `${name}: focus did not reach the card title`);
      await page.keyboard.press('Enter');
      await settle(page);
    }
    if (['Tab', 'wheel', 'title'].includes(then)) {
      for (let i = 0; i < 30 && (await focused()).card; i++) await page.keyboard.press('Tab');
      assert.equal((await focused()).label, '← Results', `${name}: focus did not leave the card for Results`);
    }
    await settle(page);
    await page.setViewportSize(to);
    await settle(page);
    if (then === undefined) {
      assert.deepEqual(await focused(), before, `${name}: after the shrink`);
    } else {
      // The framing shows the selected hit as a full card with its node in the middle of the canvas.
      const offset = await page.evaluate(nodeOffset, 'article.row-card[data-selected=true]');
      const framed = offset !== null && Math.abs(offset.x) < 2 && Math.abs(offset.y) < 2;
      assert.equal(framed, ['Tab', 'click', 'tap'].includes(then), `${name}: framed after the shrink`);
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  // Growing the canvas while the hit is framed must redraw the WebGL layers that the resize cleared.
  // No app flow grows the canvas without a window resize; the probe narrows the side panels instead.
  {
    const { page, errors } = await openFirstHit(browser, url, { width: 1440, height: 900 }, 'juan.perez@example.com');
    const nodes = page.locator('.graph-surface canvas.sigma-nodes');
    assert.ok(await nodePixels(page, nodes) > 0, 'No node pixels before the canvas grew');
    const before = await page.getByTestId('graph-canvas').evaluate((el) => el.clientWidth);
    await page.addStyleTag({ content: '.app { grid-template-columns: 200px 1fr 260px !important }' });
    await settle(page);
    assert.ok(await page.getByTestId('graph-canvas').evaluate((el) => el.clientWidth) > before, 'The canvas did not grow');
    assert.ok(await nodePixels(page, nodes) > 0, 'The node layer was left blank after the canvas grew');
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log(`Search hits open as full cards at first activation, after the connection form and after resizes`);
}
