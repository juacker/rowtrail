import assert from 'node:assert/strict';
import { cardBudget } from '../src/graph/card-tier.ts';

// Count the mounted card measurements synchronously inside a real Fit command.
async function fitMeasurements(page, overBudget) {
  const counts = await page.evaluate(() => {
    const { store } = globalThis.cardFixture;
    const anchors = [...globalThis.document.querySelectorAll('.row-anchor')];
    let reads = 0;
    const rect = globalThis.Element.prototype.getBoundingClientRect;
    globalThis.Element.prototype.getBoundingClientRect = function () {
      if (this.matches('.row-anchor')) reads++;
      return rect.call(this);
    };
    try { store.fit(); } finally { globalThis.Element.prototype.getBoundingClientRect = rect; }
    return { reads, mounted: anchors.length, nodes: store.graph.order };
  });
  assert.ok(counts.mounted > 0);
  assert.equal(counts.nodes > cardBudget, overBudget);
  assert.equal(counts.reads, overBudget ? 0 : counts.mounted);
  console.log(`Fit measured ${counts.reads} of ${counts.mounted} mounted cards for ${counts.nodes} graph nodes`);
}

export async function checkNarrowCard(page, url) {
  await page.goto(`${url}?graph-stress&tiers=narrow`);
  await page.addStyleTag({ content: '.graph-canvas { width: 320px; height: 320px; flex: none }' });
  await page.waitForFunction(() => {
    const renderer = globalThis.cardFixture?.renderer;
    return renderer?.getDimensions().width === 320 && renderer.getDimensions().height === 320 && !renderer.getCamera().isAnimated();
  });
  async function setCamera(ratio, x = 0.5) {
    await page.evaluate(async ({ ratio, x }) => {
      const { renderer } = globalThis.cardFixture;
      const rendered = new Promise(resolve => renderer.once('afterRender', resolve));
      renderer.getCamera().setState({ x, y: 0.5, ratio });
      await rendered;
    }, { ratio, x });
  }
  await page.evaluate(() => globalThis.cardFixture.store.select(null));
  await setCamera(0.5, 0.55);
  const row = page.getByRole('article', { name: '0', exact: true });
  const title = row.getByRole('button', { name: '0', exact: true });
  const collapse = row.getByRole('button', { name: 'Collapse' });
  const close = row.getByRole('button', { name: 'Close' });
  await collapse.waitFor();
  await title.press('Enter');
  await page.getByTestId('row-details').waitFor();
  await page.waitForFunction(() => !globalThis.cardFixture.renderer.getCamera().isAnimated());
  const { x, y, ratio } = await page.evaluate(() => globalThis.cardFixture.renderer.getCamera().getState());
  assert.deepEqual({ x, y, ratio }, { x: 0.5, y: 0.5, ratio: 0.5 });
  assert.equal(await title.getAttribute('aria-pressed'), 'true');
  assert.ok(await collapse.isVisible() && await close.isVisible());

  await collapse.focus();
  await setCamera(1);
  await collapse.waitFor({ state: 'detached' });
  assert.ok(await title.evaluate(el => el === globalThis.document.activeElement));
  await setCamera(2);
  await title.waitFor({ state: 'detached' });
  const graph = page.getByTestId('graph-canvas');
  assert.ok(await graph.evaluate(el => el === globalThis.document.activeElement));

  await setCamera(0.5);
  await close.waitFor();
  await fitMeasurements(page, false);
  await page.waitForFunction(() => !globalThis.cardFixture.renderer.getCamera().isAnimated());
  await setCamera(0.5);
  await close.focus();
  await setCamera(0.5, 2);
  await close.waitFor({ state: 'detached' });
  assert.ok(await graph.evaluate(el => el === globalThis.document.activeElement));
  await setCamera(0.5);
  await close.waitFor();
  const search = page.getByRole('searchbox');
  await search.focus();
  await setCamera(2);
  await title.waitFor({ state: 'detached' });
  assert.ok(await search.evaluate(el => el === globalThis.document.activeElement));

  await setCamera(6);
  await page.evaluate(() => globalThis.cardFixture.store.select(null));
  await graph.click({ position: { x: 160, y: 160 } });
  await page.getByTestId('row-details').waitFor();
  await page.waitForFunction(() => !globalThis.cardFixture.renderer.getCamera().isAnimated());
  assert.equal(await page.evaluate(() => globalThis.cardFixture.renderer.getCamera().ratio), 3);
}

export async function checkCardTiers(page, url) {
  await page.setViewportSize({ width: 2200, height: 1450 });
  await page.goto(`${url}?graph-stress&tiers`);
  await page.waitForFunction(() => globalThis.cardFixture && !globalThis.cardFixture.renderer.getCamera().isAnimated());
  async function zoom(spacing, tier) {
    await page.evaluate(spacing => {
      const { renderer } = globalThis.cardFixture;
      const camera = renderer.getCamera();
      const cell = renderer.graphToViewport({ x: 4, y: 0 }).x - renderer.graphToViewport({ x: 0, y: 0 }).x;
      camera.setState({ x: 0.5, y: 0.5, ratio: camera.ratio * cell / spacing });
    }, spacing);
    await page.locator(`.card-layer[data-tier=${tier}]`).waitFor({ state: 'attached' });
  }
  await zoom(260, 'card');
  const card = page.locator('.row-card').first();
  await card.waitFor();
  const id = await card.locator('..').getAttribute('data-card-id');
  const tracked = page.locator('[data-card-id]').filter({ has: page.getByRole('article', { name: await card.getAttribute('aria-label'), exact: true }) });
  async function center() {
    const bounds = await tracked.getByRole('article').boundingBox();
    assert.ok(bounds);
    const point = await page.evaluate(id => {
      const { renderer, store } = globalThis.cardFixture;
      const pos = renderer.graphToViewport(store.graph.getNodeAttributes(id));
      const bounds = renderer.getContainer().getBoundingClientRect();
      return { x: pos.x + bounds.x, y: pos.y + bounds.y };
    }, id);
    // A card is centred on its node horizontally and hangs from its title, 18px below the card's top.
    assert.ok(Math.hypot(bounds.x + bounds.width / 2 - point.x, bounds.y + 18 - point.y) < 1, 'Card drifted from its node');
    return point;
  }
  const before = await center();
  await page.evaluate(async () => {
    const { renderer } = globalThis.cardFixture;
    const camera = renderer.getCamera();
    camera.setState({ x: camera.x - camera.ratio * 0.015 });
    await new Promise(resolve => renderer.once('afterRender', resolve));
  });
  const after = await center();
  assert.ok(Math.abs(after.x - before.x) > 10);
  await zoom(95, 'chip');
  await page.waitForFunction(n => globalThis.document.querySelectorAll('.row-chip').length >= n, cardBudget);
  assert.equal(await page.locator('.row-chip').count(), cardBudget);
  await zoom(60, 'dot');
  assert.equal(await page.locator('[data-card-id]').count(), 0);
  await zoom(95, 'chip');
  await zoom(260, 'card');
  const title = card.getByRole('button').first();
  await title.focus();
  await page.keyboard.press('Enter');
  await page.getByTestId('row-details').waitFor();
  const selected = page.locator('article[data-selected=true]');
  await selected.getByRole('button', { name: 'Collapse' }).click();
  await selected.getByRole('button', { name: 'Expand' }).click();
  await selected.getByRole('button', { name: 'Close' }).click();
  assert.equal(await page.getByTestId('row-details').count(), 0);
  await fitMeasurements(page, true);
  console.log(`Card/chip/dot transitions, camera alignment, ${cardBudget}-element budget and keyboard selection passed`);
}
