import assert from 'node:assert/strict';
import { cardBudget } from '../src/graph/card-tier.ts';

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
    assert.ok(Math.hypot(bounds.x + bounds.width / 2 - point.x, bounds.y + bounds.height / 2 - point.y) < 1, 'Card drifted from its node');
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
  console.log(`Card/chip/dot transitions, camera alignment, ${cardBudget}-element budget and keyboard selection passed`);
}
