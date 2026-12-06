import assert from 'node:assert/strict';

// Mock mode: open relations from cards, page a large relation and one with an unknown count.
// Waits until the camera and every node have finished moving and the cards have been redrawn: a reveal moves the
// camera one frame after its card changes and Sigma redraws the next, so the cards must hold still for three frames.
async function idle(page) {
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
function focusedInView(page) {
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

// Moves keyboard focus from a card's title to the control whose text matches, then activates it.
async function activate(page, card, name, pattern) {
  await card.getByRole('button', { name, exact: true }).focus();
  for (let i = 0; i < 120; i++) {
    await page.keyboard.press('Tab');
    if (!await card.evaluate(el => el.contains(globalThis.document.activeElement))) break;
    const text = await page.evaluate(() => globalThis.document.activeElement?.textContent ?? '');
    if (pattern.test(text)) {
      await idle(page);
      await page.keyboard.press('Enter');
      return;
    }
  }
  throw new Error(`${name}: no control matches ${pattern}`);
}

// A small canvas can show a card as a chip; zoom in on its title with the wheel, as a user would.
async function zoomTo(page, card, name) {
  await idle(page);
  for (let i = 0; i < 12 && !await card.and(page.locator('.row-card')).count(); i++) {
    const box = await card.getByRole('button', { name, exact: true }).boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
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
  await page.getByTestId('search-results').getByRole('button', { name: /accounts/i }).click();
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

// Opening a relation as a group card, and a row of that group, from the keyboard selects the new card and moves the
// camera to it; focus follows to that card's title.
async function checkOpenMovesFocus(page, url, small, reduced) {
  await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' });
  const name = `${small ? '320×320' : 'desktop'}${reduced ? ', reduced motion' : ''}`;
  try {
    await page.goto(url);
    if (small) await page.addStyleTag({ content: '.graph-canvas { width: 320px; height: 320px; flex: none }' });
    await page.getByRole('searchbox').fill('maria.garcia@example.com');
    await page.getByRole('searchbox').press('Enter');
    await page.getByTestId('search-results').getByRole('button', { name: /accounts/i }).click();
    const account = page.getByRole('article', { name: 'maria.garcia@example.com', exact: true });
    await zoomTo(page, account, 'maria.garcia@example.com');
    await account.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Users/ }).waitFor();
    await activate(page, account, 'maria.garcia@example.com', /^Users/);
    const maria = page.getByRole('article', { name: 'María García', exact: true });
    await maria.waitFor();
    await zoomTo(page, maria, 'María García');
    // Showing all fields loads the card's relations.
    await activate(page, maria, 'María García', /more$/);
    await maria.getByRole('region', { name: 'Relations' }).getByRole('button', { name: /^Orders/ }).waitFor();
    await activate(page, maria, 'María García', /^Orders/);
    await focusFollows(page, `${name}, Orders`, '300 orders');
    const group = page.getByRole('article', { name: '300 orders', exact: true });
    await zoomTo(page, group, '300 orders');
    await group.getByRole('status').filter({ hasText: 'Showing 25 of 300' }).waitFor();
    await activate(page, group, '300 orders', /^ORD-000001/);
    await focusFollows(page, `${name}, ORD-000001`, 'ORD-000001');
  } finally {
    await page.emulateMedia({ reducedMotion: null });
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
// and when a key activates it after the user moved the camera; a camera move made after the last key wins.
async function checkRevealFollowsResize(page, url) {
  for (const variant of ['answer', 'user moved', 'key after user move']) {
    const { row, id } = await narrowFixture(page, url);
    await page.evaluate(cardId => globalThis.cardFixture.store.toggleCollapsed(cardId), id);
    await row.getByRole('button', { name: 'Expand' }).waitFor();
    await idle(page);
    // Put the collapsed card's actions just above the canvas bottom, then reach one from the keyboard.
    const name = variant === 'answer' ? 'Close' : 'Expand';
    const [box, canvas] = [await row.getByRole('button', { name }).boundingBox(), await page.getByTestId('graph-canvas').boundingBox()];
    await page.evaluate(dy => {
      const { renderer } = globalThis.cardFixture;
      const { width, height } = renderer.getDimensions();
      renderer.getCamera().setState(renderer.viewportToFramedGraph({ x: width / 2, y: height / 2 - dy }));
    }, canvas.y + canvas.height - 12 - (box.y + box.height));
    await idle(page);
    await row.getByRole('button', { name: '0', exact: true }).focus();
    await page.keyboard.press('Tab');
    if (name === 'Close') await page.keyboard.press('Tab');
    await idle(page);
    assert.deepEqual(await focusedInView(page), { inside: true, hit: true, label: name }, `${variant}: ${name} before the card grew`);
    if (variant !== 'answer') await page.evaluate(() => {
      const camera = globalThis.cardFixture.renderer.getCamera();
      camera.setState({ ...camera.getState(), x: camera.getState().x + 0.01 });
    });
    const before = await page.evaluate(() => globalThis.cardFixture.renderer.getCamera().getState());
    if (variant === 'key after user move') await page.keyboard.press('Enter');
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

// A card with many relations: every one is reachable from the keyboard in a 320×320 canvas, and the card is culled
// as usual once it no longer holds focus.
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
  assert.equal(await row.count(), 0, 'the tall card stayed mounted far past the canvas once it lost focus');
  console.log(`Long relation list: ${visited} controls reached in a 320×320 canvas`);
}

export async function checkRelations(page, url, shots) {
  const shot = async (name) => { if (shots) await page.screenshot({ path: `${shots}/${name}.png` }); };
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url);
  await page.getByRole('searchbox').fill('maria.garcia@example.com');
  await page.getByRole('searchbox').press('Enter');
  const results = page.getByTestId('search-results');
  await results.getByRole('button', { name: /accounts/i }).click();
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
  await results.getByRole('button', { name: /customers/i }).click();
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
  await results.getByRole('button', { name: /categories/i }).first().click();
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
    for (const reduced of [false, true]) await checkOpenMovesFocus(page, url, small, reduced);
  }
  await checkRevealYieldsToCamera(page, url);
  await checkRevealFollowsResize(page, url);
  await checkLongRelationList(page, url);
  console.log('Relations: related cards, 300-row group paged to 50 with a row opened, unknown-count group, NULL copy, in-place keyboard activation, focus following a group and a group row opened from the keyboard, reveal on card resize, a 60-relation card and reveal yielding to camera moves passed');
}
