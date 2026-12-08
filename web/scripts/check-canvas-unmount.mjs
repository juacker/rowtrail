import assert from 'node:assert/strict';

// Removing the last connection swaps the canvas for the connection form after an await, so React may run passive
// cleanups a frame after it detaches the canvas, and a render Sigma scheduled before then throws "Container has no
// width". Sigma's kill empties its container, so a canvas surface that leaves the page with children still had a live
// renderer; this holds whether or not a frame falls in between.
export async function checkCanvasUnmount(browser, url) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('dialog', (dialog) => void dialog.accept());
    await page.addInitScript(() => {
      const removed = [];
      globalThis.removedSurfaces = removed;
      new globalThis.MutationObserver((records) => {
        for (const record of records) {
          for (const node of record.removedNodes) {
            if (!(node instanceof globalThis.Element)) continue;
            const surface = node.matches('.graph-surface') ? node : node.querySelector('.graph-surface');
            if (surface) removed.push(surface.childElementCount);
          }
        }
      }).observe(globalThis.document, { childList: true, subtree: true });
    });
    await page.goto(url);
    await page.locator('.graph-surface canvas.sigma-nodes').waitFor();
    await page.getByRole('searchbox').fill('juan.perez@example.com');
    await page.getByRole('searchbox').press('Enter');
    await page.getByTestId('search-results').getByRole('button').first().click();
    await page.getByTestId('row-details').waitFor();
    const remove = page.getByRole('button', { name: /^Remove / });
    for (let left = await remove.count(); left > 0; left--) {
      await remove.first().click();
      await page.waitForFunction((n) => globalThis.document.querySelectorAll('button[aria-label^="Remove "]').length === n, left - 1);
    }
    await page.getByLabel('Connection URL').waitFor();
    assert.deepEqual(await page.evaluate(() => globalThis.removedSurfaces), [0], 'The renderer stops before its canvas leaves the page');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
