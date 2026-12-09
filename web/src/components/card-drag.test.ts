// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { panFromCards } from './card-drag';

// jsdom 26 supplies MouseEvent but lacks PointerEvent.
function pointer(type: string, init: MouseEventInit) {
  return Object.assign(new MouseEvent(type, init), { pointerId: 1, pointerType: 'mouse', isPrimary: true });
}

function setup() {
  const layer = document.createElement('div');
  layer.innerHTML = '<article><button class="row-title">Title</button><div class="row-entity">Accounts · id 1</div>'
    + '<dl class="field-list" data-scroll><dd>value</dd></dl></article>';
  const canvas = document.createElement('canvas');
  document.body.append(layer, canvas);
  const pressed = vi.fn<(event: MouseEvent) => void>();
  canvas.addEventListener('mousedown', pressed);
  const clicked = vi.fn();
  const title = layer.querySelector<HTMLButtonElement>('.row-title')!;
  title.addEventListener('click', clicked);
  const stop = panFromCards(layer, () => canvas);
  /** Presses on `target` and moves the mouse by `distance` pixels, releasing over `release`. */
  const drag = (target: Element, distance: number, release: Element = target) => {
    target.dispatchEvent(pointer('pointerdown', { bubbles: true, button: 0, clientX: 10, clientY: 10 }));
    document.dispatchEvent(pointer('pointermove', { bubbles: true, clientX: 10 + distance, clientY: 10 }));
    release.dispatchEvent(pointer('pointerup', { bubbles: true, clientX: 10 + distance, clientY: 10 }));
    release.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
  };
  return { layer, title, subtitle: layer.querySelector('.row-entity')!, fields: layer.querySelector('dd')!, pressed, clicked, stop, drag };
}

afterEach(() => { document.body.replaceChildren(); });

it('hands a drag from the title or subtitle to the canvas from where it started, and drops the click it ends in', () => {
  const { title, subtitle, pressed, clicked, stop, drag } = setup();
  drag(title, 20);
  expect(pressed).toHaveBeenCalledOnce();
  expect([pressed.mock.lastCall![0].clientX, pressed.mock.lastCall![0].button]).toEqual([10, 0]);
  expect(clicked).not.toHaveBeenCalled();
  drag(subtitle, 20);
  expect(pressed).toHaveBeenCalledTimes(2);
  stop();
});

it('keeps a click on a card control that moved less than the threshold, and a key activation after a drag', () => {
  const { title, pressed, clicked, stop, drag } = setup();
  drag(title, 3);
  expect([pressed.mock.calls.length, clicked.mock.calls.length]).toEqual([0, 1]);
  drag(title, 20, document.body);
  title.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }));
  expect(clicked).toHaveBeenCalledTimes(2);
  stop();
});

it('leaves drags in scrolling regions, and other buttons, to the page', () => {
  const { title, fields, pressed, stop, drag } = setup();
  drag(fields, 20);
  title.dispatchEvent(pointer('pointerdown', { bubbles: true, button: 2 }));
  document.dispatchEvent(pointer('pointermove', { bubbles: true, clientX: 40, clientY: 40 }));
  expect(pressed).not.toHaveBeenCalled();
  stop();
  drag(title, 20);
  expect(pressed).not.toHaveBeenCalled();
});
