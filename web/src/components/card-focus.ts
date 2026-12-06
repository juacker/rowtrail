import type { GraphStore } from '../graph/store';

// Moves focus to the card title while a focused part of the card is about to be removed.
export function focusTitleOnRemoval(part: HTMLElement | null) {
  if (!part) return;
  return () => {
    if (part.contains(document.activeElement)) part.closest('article')?.querySelector<HTMLButtonElement>('.row-title')?.focus({ preventScroll: true });
  };
}

/**
 * Keyboard focus follows an action from a card control to the card it selects, such as a relation opening a group
 * card, once that card is rendered: the camera moves to the new card and would leave focus on a control it no longer
 * shows. The user's next key, pointer or wheel input, or a selection of another card, cancels the handoff.
 */
export function createFocusHandoff(store: GraphStore, layer: HTMLElement) {
  interface Pending { opener: HTMLElement; card?: string }
  let pending: Pending | null = null;
  const cancel = () => { pending = null; };
  const unsubscribe = store.subscribe((event) => {
    if (event.type !== 'selection' || !pending) return;
    if (pending.card === undefined && store.selected !== null) pending.card = store.selected;
    else if (pending.card !== store.selected) pending = null;
  });
  const inputs = ['keydown', 'pointerdown', 'wheel'] as const;
  for (const type of inputs) document.addEventListener(type, cancel, true);

  /** Call once the cards are rendered: focuses the selected card's title if it is there. */
  function rendered() {
    if (pending?.card === undefined) return;
    const { opener, card } = pending;
    const anchor = Array.from(layer.querySelectorAll<HTMLElement>('[data-card-id]')).find(el => el.dataset.cardId === card);
    const title = anchor?.querySelector<HTMLElement>('.row-title');
    if (!title) return;
    pending = null;
    // Focus left on the opener, or moved off it because its card was culled, follows; focus moved anywhere else stays.
    if (document.activeElement === opener || !opener.isConnected) title.focus({ preventScroll: true });
  }

  /**
   * Runs an action that may select another card. Unless a pointer click activated it, focus follows from the focused
   * control: how the control was focused does not matter, since a pointer can click a control focused by Tab.
   */
  function run(action: () => unknown, byPointer: boolean) {
    const opener = document.activeElement;
    const armed: Pending | null = !byPointer && opener instanceof HTMLElement && layer.contains(opener) ? { opener } : null;
    pending = armed;
    const settle = () => {
      if (!armed || pending !== armed) return;
      if (armed.card === undefined) pending = null;
      else rendered();
    };
    void Promise.resolve(action()).then(settle, settle);
  }

  function dispose() {
    unsubscribe();
    for (const type of inputs) document.removeEventListener(type, cancel, true);
  }

  return { run, rendered, dispose };
}

export type FocusHandoff = ReturnType<typeof createFocusHandoff>;
