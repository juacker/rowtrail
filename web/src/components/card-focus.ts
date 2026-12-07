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
 * shows. An action that selects nothing, such as rows opened in place, leaves focus in the opener's card, and `stay`
 * is called to bring it into view once the camera settles. Pointer or wheel input, a selection of another card, or the
 * user moving focus out of the opener's card cancels the handoff. A key pressed in that card cancels it only once the
 * action has chosen a card for focus: until then a key such as Shift, Tab to another of its controls, or Enter on the
 * busy opener leaves the action under way, and the control then focused in the card is the one brought into view.
 */
export function createFocusHandoff(store: GraphStore, layer: HTMLElement, stay: (live: () => boolean, done: () => void) => void = () => undefined) {
  interface Pending { opener: HTMLElement; source?: string; card?: string; staying?: boolean }
  let pending: Pending | null = null;
  const cancel = () => { pending = null; };
  const inSource = (target: EventTarget | null) => pending?.source !== undefined && target instanceof Element
    && layer.contains(target) && target.closest<HTMLElement>('[data-card-id]')?.dataset.cardId === pending.source;
  const key = (event: KeyboardEvent) => { if (pending?.card !== undefined || !inSource(event.target)) cancel(); };
  // Only the user's navigation counts: removing a focused card part moves focus to a control Tab does not reach.
  const focusin = (event: FocusEvent) => {
    if (event.target instanceof HTMLElement && event.target.tabIndex >= 0 && !inSource(event.target)) cancel();
  };
  const unsubscribe = store.subscribe((event) => {
    if (event.type !== 'selection' || !pending) return;
    if (pending.card === undefined && !pending.staying && store.selected !== null) pending.card = store.selected;
    else if (pending.card !== store.selected) pending = null;
  });
  const inputs = ['pointerdown', 'wheel'] as const;
  for (const type of inputs) document.addEventListener(type, cancel, true);
  document.addEventListener('keydown', key, true);
  document.addEventListener('focusin', focusin, true);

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
   * The action is passed `current`, which turns false once newer input or another selection supersedes a keyboard action.
   */
  function run(action: (current: () => boolean) => unknown, byPointer: boolean) {
    const opener = document.activeElement;
    const armed: Pending | null = !byPointer && opener instanceof HTMLElement && layer.contains(opener)
      ? { opener, source: opener.closest<HTMLElement>('[data-card-id]')?.dataset.cardId } : null;
    pending = armed;
    const settle = () => {
      if (!armed || pending !== armed) return;
      if (armed.card !== undefined) {
        rendered();
        return;
      }
      armed.staying = true;
      stay(() => pending === armed, () => { if (pending === armed) pending = null; });
    };
    void Promise.resolve(action(armed ? () => pending === armed : () => true)).then(settle, settle);
  }

  /** The card of a control activated from the keyboard, while focus may still return to it or stay in it. */
  function holding() { return pending?.source; }

  function dispose() {
    unsubscribe();
    for (const type of inputs) document.removeEventListener(type, cancel, true);
    document.removeEventListener('keydown', key, true);
    document.removeEventListener('focusin', focusin, true);
  }

  return { run, rendered, holding, dispose };
}

export type FocusHandoff = ReturnType<typeof createFocusHandoff>;
