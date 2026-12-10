// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import type { RowRef } from '../api';
import { GraphStore } from '../graph/store';
import { createFocusHandoff, focusTitleOnRemoval } from './card-focus';

const row = (id: number): RowRef => ({ entity: 'orders', key: { id }, label: `ORD-${id}`, row: { id } });

/** A layer with the source card mounted and its opener focused, and a destination row not yet selected. */
function setup() {
  const store = new GraphStore();
  const layer = document.createElement('div');
  document.body.append(layer);
  const source = store.addRow(row(1));
  const destination = store.addRow(row(2));
  store.select(source);
  const stays: { live: () => boolean; done: () => void }[] = [];
  const handoff = createFocusHandoff(store, layer, (live, done) => { stays.push({ live, done }); });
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
  return { store, layer, handoff, source, destination, mount, anchor, opener, outside, stays };
}

const tick = () => new Promise(resolve => setTimeout(resolve));

afterEach(() => { document.body.replaceChildren(); });

it('moves focus to the selected card title once that card is rendered', async () => {
  const { store, handoff, destination, mount, opener } = setup();
  handoff.run(() => store.select(destination), false);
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
  handoff.run(() => new Promise<void>(resolve => { answer = () => { store.select(destination); resolve(); }; }), false);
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
  handoff.run(() => new Promise<void>(resolve => { answer = () => { store.select(destination); resolve(); }; }), false);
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

it('leaves focus that moved elsewhere without input', () => {
  const { store, handoff, destination, mount, outside } = setup();
  handoff.run(() => store.select(destination), false);
  outside.focus();
  mount(destination);
  handoff.rendered();
  expect(document.activeElement).toBe(outside);
  handoff.dispose();
});

it('leaves focus on a control a pointer click activated, however it was focused', () => {
  // A control reached with Tab and then clicked looks focus-visible; the click decides.
  const { store, handoff, destination, mount, opener } = setup();
  handoff.run(() => store.select(destination), true);
  mount(destination);
  handoff.rendered();
  expect(document.activeElement).toBe(opener);
  handoff.dispose();
});

it('moves focus when the opener card was culled while the destination was mounting', () => {
  const { store, layer, handoff, destination, mount, anchor } = setup();
  handoff.run(() => store.select(destination), false);
  anchor.remove();
  layer.tabIndex = -1;
  layer.focus();
  const { title } = mount(destination);
  handoff.rendered();
  expect(document.activeElement).toBe(title);
  handoff.dispose();
});

it('stops waiting when the action selects nothing, as when it is refused or opens rows in place', async () => {
  const { store, handoff, destination, mount, opener, stays } = setup();
  handoff.run(() => Promise.resolve(), false);
  await tick();
  expect(stays).toHaveLength(1);
  store.select(destination);
  expect(stays[0]!.live()).toBe(false);
  mount(destination);
  handoff.rendered();
  expect(document.activeElement).toBe(opener);
  handoff.dispose();
});

it('stops waiting when another card is selected before the destination renders', () => {
  const { store, handoff, source, destination, mount, opener } = setup();
  handoff.run(() => store.select(destination), false);
  store.select(source);
  mount(destination);
  handoff.rendered();
  expect(document.activeElement).toBe(opener);
  handoff.dispose();
});

it('holds the opener card from a keyboard activation until the camera has settled after an action that selected nothing', async () => {
  const { handoff, source, stays } = setup();
  let answer!: () => void;
  handoff.run(() => new Promise<void>(resolve => { answer = resolve; }), false);
  expect(handoff.holding()).toBe(source);
  answer();
  await tick();
  expect(stays).toHaveLength(1);
  expect(stays[0]!.live()).toBe(true);
  expect(handoff.holding()).toBe(source);
  stays[0]!.done();
  expect(handoff.holding()).toBeUndefined();
  expect(stays[0]!.live()).toBe(false);
  handoff.dispose();
});

it('holds nothing for a pointer activation', async () => {
  const { handoff, stays } = setup();
  handoff.run(() => Promise.resolve(), true);
  expect(handoff.holding()).toBeUndefined();
  await tick();
  expect(stays).toHaveLength(0);
  handoff.dispose();
});

it.each([
  ['a key', new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })],
  ['the pointer', new MouseEvent('pointerdown', { bubbles: true })],
  ['the wheel', new WheelEvent('wheel', { bubbles: true })],
])('lets go of the opener card when the user acts with %s before the camera settles', async (_, input) => {
  const { layer, handoff, stays } = setup();
  handoff.run(() => Promise.resolve(), false);
  await tick();
  layer.dispatchEvent(input);
  expect(handoff.holding()).toBeUndefined();
  expect(stays[0]!.live()).toBe(false);
  handoff.dispose();
});

it('stops holding when the destination card takes focus', () => {
  const { store, handoff, destination, mount, stays } = setup();
  handoff.run(() => store.select(destination), false);
  mount(destination);
  handoff.rendered();
  expect(handoff.holding()).toBeUndefined();
  expect(stays).toHaveLength(0);
  handoff.dispose();
});

it.each([
  ['a key', (layer: HTMLElement) => { layer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })); }],
  ['the pointer', (layer: HTMLElement) => { layer.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); }],
])('tells a keyboard action it is no longer current after %s', (_, act) => {
  const { layer, handoff } = setup();
  let current!: () => boolean;
  handoff.run((check) => { current = check; return new Promise(() => undefined); }, false);
  expect(current()).toBe(true);
  act(layer);
  expect(current()).toBe(false);
  handoff.dispose();
});

it('keeps a pointer action current', () => {
  const { layer, handoff } = setup();
  let current!: () => boolean;
  handoff.run((check) => { current = check; }, true);
  layer.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
  expect(current()).toBe(true);
  handoff.dispose();
});

it.each([
  ['Shift', (opener: HTMLElement) => { opener.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', shiftKey: true, bubbles: true })); }],
  ['Enter on the busy opener', (opener: HTMLElement) => { opener.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); }],
  ['Tab to another control of the card', (opener: HTMLElement) => {
    opener.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    opener.closest('article')!.querySelector<HTMLElement>('.row-title')!.focus();
  }],
])('keeps the action under way and the opener card held after %s in that card', async (_, act) => {
  const { handoff, source, opener, stays } = setup();
  let current!: () => boolean;
  let answer!: () => void;
  handoff.run((check) => { current = check; return new Promise<void>(resolve => { answer = resolve; }); }, false);
  act(opener);
  expect(current()).toBe(true);
  answer();
  await tick();
  expect(stays).toHaveLength(1);
  act(opener);
  expect(stays[0]!.live()).toBe(true);
  expect(handoff.holding()).toBe(source);
  handoff.dispose();
});

it.each([
  ['a fit', (store: GraphStore) => { store.fit(); }],
  ['a history step', (store: GraphStore) => { store.go(true); }],
])('lets the newest camera move win: %s from a key in the opener card supersedes the action', async (_, command) => {
  const { store, handoff, destination, mount, opener } = setup();
  let current!: () => boolean, follows!: () => boolean;
  let answer!: () => void;
  handoff.run((check, follow) => {
    current = check; follows = follow;
    return new Promise<void>(resolve => { answer = () => { if (follows()) store.select(destination); resolve(); }; });
  }, false);
  opener.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true }));
  command(store);
  expect([current(), follows()]).toEqual([false, false]);
  const selected = store.selected;
  answer();
  await tick();
  mount(destination);
  handoff.rendered();
  expect([store.selected, document.activeElement]).toEqual([selected, opener]);
  expect(handoff.holding()).toBeUndefined();
  handoff.dispose();
});

it('lets go when the user moves focus out of the opener card', async () => {
  const { handoff, outside, stays } = setup();
  let current!: () => boolean;
  handoff.run((check) => { current = check; return Promise.resolve(); }, false);
  await tick();
  outside.focus();
  expect(current()).toBe(false);
  expect(stays[0]!.live()).toBe(false);
  expect(handoff.holding()).toBeUndefined();
  handoff.dispose();
});

it('keeps the action when focus falls back to a control Tab does not reach', () => {
  const { layer, handoff, source } = setup();
  let current!: () => boolean;
  handoff.run((check) => { current = check; return new Promise(() => undefined); }, false);
  layer.tabIndex = -1;
  layer.focus();
  expect(current()).toBe(true);
  expect(handoff.holding()).toBe(source);
  handoff.dispose();
});

it('moves focus from the opener to the chosen card after a key that leaves it there', () => {
  const { store, handoff, destination, mount, opener } = setup();
  handoff.run(() => store.select(destination), false);
  opener.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', shiftKey: true, bubbles: true }));
  const { title } = mount(destination);
  handoff.rendered();
  expect(document.activeElement).toBe(title);
  expect(handoff.holding()).toBeUndefined();
  handoff.dispose();
});

it('keeps focus that Tab moved within the opener card, and holds that card, once the action has chosen another card', () => {
  const { store, handoff, source, destination, mount, anchor, opener, stays } = setup();
  handoff.run(() => store.select(destination), false);
  opener.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
  const reached = anchor.querySelector<HTMLElement>('.row-title')!;
  reached.focus();
  mount(destination);
  handoff.rendered();
  expect(document.activeElement).toBe(reached);
  expect(stays).toHaveLength(1);
  expect(stays[0]!.live()).toBe(true);
  expect(handoff.holding()).toBe(source);
  handoff.dispose();
});

it('keeps holding the opener card when the user selects it once the action stays or has chosen a card', async () => {
  const { store, handoff, source, destination, stays } = setup();
  handoff.run(() => Promise.resolve(), false);
  await tick();
  store.select(source);
  expect(stays).toHaveLength(1);
  expect(stays[0]!.live()).toBe(true);
  expect(handoff.holding()).toBe(source);
  store.select(destination);
  expect(stays[0]!.live()).toBe(false);
  handoff.run(() => store.select(destination), false);
  store.select(source);
  expect(stays).toHaveLength(2);
  expect(stays[1]!.live()).toBe(true);
  expect(handoff.holding()).toBe(source);
  handoff.dispose();
});

it('tells a keyboard action focus would not follow once it moved to another control of the opener card', () => {
  const { handoff, anchor } = setup();
  let current!: () => boolean;
  let follows!: () => boolean;
  handoff.run((check, follow) => { current = check; follows = follow; return new Promise(() => undefined); }, false);
  expect(follows()).toBe(true);
  anchor.querySelector<HTMLElement>('.row-title')!.focus();
  expect(current()).toBe(true);
  expect(follows()).toBe(false);
  handoff.dispose();
});

it.each([['follows to the chosen card', false], ['stays on the title after a Tab in that card', true]])('when the opener goes away and focus falls to its card title, focus %s', (_, tabbed) => {
  const { store, handoff, destination, mount, anchor, opener, stays } = setup();
  handoff.run(() => store.select(destination), false);
  const sourceTitle = anchor.querySelector<HTMLElement>('.row-title')!;
  let part = opener;
  if (tabbed) {
    part = document.createElement('button');
    anchor.querySelector('article')!.append(part);
    part.focus();
  }
  focusTitleOnRemoval(part)!();
  part.remove();
  opener.remove();
  expect(document.activeElement).toBe(sourceTitle);
  const { title } = mount(destination);
  handoff.rendered();
  expect(document.activeElement).toBe(tabbed ? sourceTitle : title);
  expect(stays).toHaveLength(tabbed ? 1 : 0);
  handoff.dispose();
});
