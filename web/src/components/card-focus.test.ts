// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import type { RowRef } from '../api';
import { GraphStore } from '../graph/store';
import { createFocusHandoff } from './card-focus';

const row = (id: number): RowRef => ({ entity: 'orders', key: { id }, label: `ORD-${id}`, row: { id } });

/** A layer with the source card mounted and its opener focused, and a destination row not yet selected. */
function setup() {
  const store = new GraphStore();
  const layer = document.createElement('div');
  document.body.append(layer);
  const source = store.addRow(row(1));
  const destination = store.addRow(row(2));
  store.select(source);
  const handoff = createFocusHandoff(store, layer);
  const mount = (id: string) => {
    const anchor = document.createElement('div');
    anchor.dataset.cardId = id;
    anchor.innerHTML = '<article><button class="row-title">title</button><button class="opener">open</button></article>';
    layer.append(anchor);
    return { anchor, title: anchor.querySelector<HTMLButtonElement>('.row-title')!, opener: anchor.querySelector<HTMLButtonElement>('.opener')! };
  };
  const { anchor, opener } = mount(source);
  opener.focus();
  const outside = document.createElement('button');
  document.body.append(outside);
  return { store, layer, handoff, source, destination, mount, anchor, opener, outside };
}

const tick = () => new Promise(resolve => setTimeout(resolve));

afterEach(() => { document.body.replaceChildren(); });

it('moves focus to the selected card title once that card is rendered', async () => {
  const { store, handoff, destination, mount, opener } = setup();
  handoff.run(() => store.select(destination));
  handoff.rendered();
  await tick();
  expect(document.activeElement).toBe(opener);
  const { title } = mount(destination);
  handoff.rendered();
  expect(document.activeElement).toBe(title);
  handoff.dispose();
});

it('moves focus when the selection arrives after an asynchronous answer', () => {
  const { store, handoff, destination, mount } = setup();
  let answer!: () => void;
  handoff.run(() => new Promise<void>(resolve => { answer = () => { store.select(destination); resolve(); }; }));
  const { title } = mount(destination);
  handoff.rendered();
  expect(document.activeElement).not.toBe(title);
  answer();
  handoff.rendered();
  expect(document.activeElement).toBe(title);
  handoff.dispose();
});

it.each([
  ['a key', new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })],
  ['the pointer', new MouseEvent('pointerdown', { bubbles: true })],
  ['the wheel', new WheelEvent('wheel', { bubbles: true })],
])('stays where focus is after the user acts with %s while the answer is pending', async (_, input) => {
  // Without that input, focus on the canvas after the opener card was culled would move to the destination.
  const { store, layer, handoff, destination, mount, anchor } = setup();
  let answer!: () => void;
  handoff.run(() => new Promise<void>(resolve => { answer = () => { store.select(destination); resolve(); }; }));
  anchor.remove();
  layer.tabIndex = -1;
  layer.focus();
  layer.dispatchEvent(input);
  answer();
  await tick();
  mount(destination);
  handoff.rendered();
  expect(document.activeElement).toBe(layer);
  handoff.dispose();
});

it('leaves focus that moved elsewhere without input, and focus from a click', () => {
  const { store, handoff, destination, mount, opener, outside } = setup();
  handoff.run(() => store.select(destination));
  outside.focus();
  mount(destination);
  handoff.rendered();
  expect(document.activeElement).toBe(outside);
  // Nothing in the layer had focus: a pointer activation leaves focus alone.
  handoff.run(() => store.select(destination));
  handoff.rendered();
  expect(document.activeElement).toBe(outside);
  opener.blur();
  handoff.dispose();
});

it('moves focus when the opener card was culled while the destination was mounting', () => {
  const { store, layer, handoff, destination, mount, anchor } = setup();
  handoff.run(() => store.select(destination));
  anchor.remove();
  layer.tabIndex = -1;
  layer.focus();
  const { title } = mount(destination);
  handoff.rendered();
  expect(document.activeElement).toBe(title);
  handoff.dispose();
});

it('stops waiting when the action selects nothing, as when it is refused or opens rows in place', async () => {
  const { store, handoff, destination, mount, opener } = setup();
  handoff.run(() => Promise.resolve());
  await tick();
  store.select(destination);
  mount(destination);
  handoff.rendered();
  expect(document.activeElement).toBe(opener);
  handoff.dispose();
});

it('stops waiting when another card is selected before the destination renders', () => {
  const { store, handoff, source, destination, mount, opener } = setup();
  handoff.run(() => store.select(destination));
  store.select(source);
  mount(destination);
  handoff.rendered();
  expect(document.activeElement).toBe(opener);
  handoff.dispose();
});
