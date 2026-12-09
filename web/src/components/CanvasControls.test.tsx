// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { RowRef } from '../api';
import { GraphStore } from '../graph/store';
import { CanvasControls } from './CanvasControls';

/** Changes the store as the app does outside React, and lets React render the result. */
function change<T>(update: () => T): T {
  let result!: T;
  act(() => { result = update(); });
  return result;
}

const row = (id: number): RowRef => ({ entity: 'people', key: { id }, label: `Row ${id}`, row: {} });

function setup() {
  const store = new GraphStore();
  const canvas = createRef<HTMLElement>();
  // A stand-in for the card layer: one card with a focusable title per node.
  const cards = (ids: string[]) => <div className="card-layer">
    {ids.map(id => <div key={id} data-card-id={id}><button type="button" className="row-title">{id}</button></div>)}
  </div>;
  const view = (ids: string[]) => <>
    <input aria-label="Search" />
    <section ref={canvas} tabIndex={-1} aria-label="Graph">{cards(ids)}<CanvasControls store={store} canvas={canvas} /></section>
    <aside data-testid="row-details"><button type="button">Details</button></aside>
  </>;
  const { rerender } = render(view([]));
  return { store, user: userEvent.setup(), show: (ids: string[]) => { rerender(view(ids)); } };
}

afterEach(cleanup);

it('enables history, fit and clear as the canvas fills, and keeps focus on a spent button', async () => {
  const { store, user } = setup();
  const back = screen.getByRole('button', { name: 'Back' });
  const fit = screen.getByRole('button', { name: 'Fit' });
  expect([back, screen.getByRole('button', { name: 'Forward' }), fit, screen.getByRole('button', { name: 'Clear' })]
    .map(button => button.getAttribute('aria-disabled'))).toEqual(['true', 'true', 'true', 'true']);
  const [a, b] = change(() => [store.addRow(row(1)), store.addRow(row(2))]);
  expect([back.getAttribute('aria-disabled'), fit.getAttribute('aria-disabled')]).toEqual(['false', 'false']);
  expect(fit.getAttribute('aria-keyshortcuts')).toBe('F');
  await user.click(back);
  expect([store.selected, document.activeElement, back.getAttribute('aria-disabled')]).toEqual([a, back, 'true']);
  await user.click(back);
  expect(store.selected).toBe(a);
  await user.click(screen.getByRole('button', { name: 'Forward' }));
  expect(store.selected).toBe(b);
  await user.click(screen.getByRole('button', { name: 'Clear' }));
  expect([store.graph.order, store.selected, document.activeElement?.textContent]).toEqual([0, null, 'Clear']);
});

it('fits on F, unless typing, repeating or the canvas is empty', async () => {
  const { store, user } = setup();
  const focus = vi.fn();
  store.subscribe((event) => { if (event.type === 'focus') focus(event.nodes); });
  await user.keyboard('f');
  expect(focus).not.toHaveBeenCalled();
  const ids = change(() => [store.addRow(row(1)), store.addRow(row(2))]);
  focus.mockClear();
  await user.keyboard('F');
  expect(focus).toHaveBeenLastCalledWith(ids);
  await user.click(screen.getByRole('textbox', { name: 'Search' }));
  await user.keyboard('f');
  await user.keyboard('{Control>}f{/Control}');
  expect(focus).toHaveBeenCalledOnce();
});

it('closes the card holding focus, or else the selected card, on Delete', async () => {
  const { store, user, show } = setup();
  const [a, b, c] = change(() => [1, 2, 3].map(id => store.addRow(row(id))));
  show([a!, b!, c!]);
  await user.keyboard('{Delete}');
  expect([store.graph.hasNode(c!), store.selected]).toEqual([false, null]);
  show([a!, b!]);
  change(() => { store.select(b!); });
  screen.getByRole('button', { name: a }).focus();
  await user.keyboard('{Delete}');
  expect([store.graph.hasNode(a!), store.graph.hasNode(b!)]).toEqual([false, true]);
  // Focus moves to the title of a card that stays.
  expect(document.activeElement?.textContent).toBe(b);
  show([b!]);
  await user.keyboard('{Delete}');
  expect(store.graph.order).toBe(0);
  await user.keyboard('{Delete}');
  expect(store.graph.order).toBe(0);
});

it('moves focus from the details of the selected card that Delete closes to a card that stays', async () => {
  const { store, user, show } = setup();
  const [a, b] = change(() => [1, 2].map(id => store.addRow(row(id))));
  show([a!, b!]);
  screen.getByRole('button', { name: 'Details' }).focus();
  await user.keyboard('{Delete}');
  expect([store.graph.hasNode(b!), document.activeElement?.textContent]).toEqual([false, a]);
  // With no card left to show, focus goes to the graph.
  show([a!]);
  change(() => { store.select(a!); });
  screen.getByRole('button', { name: 'Details' }).focus();
  await user.keyboard('{Delete}');
  expect([store.graph.order, document.activeElement?.getAttribute('aria-label')]).toEqual([0, 'Graph']);
});

it('clears the selection on Escape and moves focus out of the details it removes', async () => {
  const { store, user } = setup();
  const a = change(() => store.addRow(row(1)));
  screen.getByRole('button', { name: 'Details' }).focus();
  await user.keyboard('{Escape}');
  expect([store.selected, document.activeElement?.getAttribute('aria-label')]).toEqual([null, 'Graph']);
  change(() => { store.select(a); });
  await user.click(screen.getByRole('textbox', { name: 'Search' }));
  await user.keyboard('{Escape}');
  expect(store.selected).toBe(a);
});
