import type { GraphStore } from '../graph/store';

// The title focus last fell back to, until its focus event is seen: the user did not move focus there.
let fallback: Element | null = null;

// Moves focus to the card title while a focused part of the card is about to be removed.
export function focusTitleOnRemoval(part: HTMLElement | null) {
  if (!part) return;
  return () => {
    if (!part.contains(document.activeElement)) return;
    const title = part.closest('article')?.querySelector<HTMLButtonElement>('.row-title') ?? null;
    fallback = title;
    title?.focus({ preventScroll: true });
  };
}

/**
 * Closes a card. Focus that goes with it, in the card layer or in the details of the selected row, moves to another
 * card's title, or to the graph when no other card shows.
 */
export function closeCard(store: GraphStore, layer: HTMLElement | null, id: string) {
  const active = document.activeElement;
  if (layer?.contains(active) || (id === store.selected && active?.closest('[data-testid=row-details]'))) {
    const next = Array.from(layer?.querySelectorAll<HTMLButtonElement>('.row-title') ?? [])
      .find(button => button.closest<HTMLElement>('[data-card-id]')?.dataset.cardId !== id);
    (next ?? layer?.parentElement)?.focus({ preventScroll: true });
  }
  store.remove(id);
}

/**
 * Keyboard focus follows an action from a card control to the card it selects, such as a relation opening a group
 * card, once that card is rendered: the camera moves to the new card and would leave focus on a control it no longer
 * shows. An action that selects nothing, such as rows opened in place, leaves focus in the opener's card, and `stay`
 * is called to keep that card until the camera settles and then bring its focused control into view. Keys in the
 * opener's card leave the action under way: focus still on the opener follows, and focus moved to another control of
 * the card, as Tab does, stays there and is kept like this. Selecting that card, as Enter on its title does, keeps it
 * too once the action has chosen a card or stays. Pointer or wheel input, a selection of another card, a camera
 * command such as a fit, or the user moving focus out of the opener's card cancels the handoff.
 */
export function createFocusHandoff(store: GraphStore, layer: HTMLElement, stay: (live: () => boolean, done: () => void) => void = () => undefined) {
  /** `moved` records that the user moved focus to another control of the opener's card. */
  interface Pending { opener: HTMLElement; source?: string; card?: string; staying?: boolean; moved?: boolean }
  let pending: Pending | null = null;
  let generation = 0;
  const cancel = () => { pending = null; };
  const inSource = (target: EventTarget | null) => pending?.source !== undefined && target instanceof Element
    && layer.contains(target) && target.closest<HTMLElement>('[data-card-id]')?.dataset.cardId === pending.source;
  const key = (event: KeyboardEvent) => { if (!inSource(event.target)) cancel(); };
  // Only the user's navigation counts: removing a focused card part moves focus to the card's title or to the graph,
  // which Tab does not reach.
  const focusin = (event: FocusEvent) => {
    const fell = event.target === fallback;
    fallback = null;
    if (!pending || fell || !(event.target instanceof HTMLElement) || event.target.tabIndex < 0) return;
    if (!inSource(event.target)) cancel();
    else if (event.target !== pending.opener) pending.moved = true;
  };
  // Focus on the opener, or moved off it only because it or its card went away, can follow.
  const followable = (armed: Pending) => document.activeElement === armed.opener || !armed.moved;
  const keep = (armed: Pending) => {
    if (armed.staying) return;
    armed.card = undefined;
    armed.staying = true;
    stay(() => pending === armed, () => { if (pending === armed) pending = null; });
  };
  const unsubscribe = store.subscribe((event) => {
    // The newest camera move wins: a fit or history step leaves the action to add its rows where they land.
    if (event.type === 'focus' && event.command) {
      generation++;
      cancel();
    }
    if (event.type !== 'selection') return;
    generation++;
    if (!pending) return;
    const chosen = pending.card !== undefined || pending.staying === true;
    if (!chosen && store.selected !== null && store.selected !== pending.source) pending.card = store.selected;
    else if (chosen && store.selected !== null && store.selected === pending.source) keep(pending);
    else if (pending.card !== store.selected) pending = null;
  });
  const cameraInput = () => { generation++; cancel(); };
  const inputs = ['pointerdown', 'wheel'] as const;
  for (const type of inputs) document.addEventListener(type, cancel, true);
  document.addEventListener('keydown', key, true);
  document.addEventListener('focusin', focusin, true);

  /** Call once the cards are rendered: focuses the selected card's title if it is there. */
  function rendered() {
    if (pending?.card === undefined) return;
    const armed = pending;
    const anchor = Array.from(layer.querySelectorAll<HTMLElement>('[data-card-id]')).find(el => el.dataset.cardId === armed.card);
    const title = anchor?.querySelector<HTMLElement>('.row-title');
    if (!title) return;
    if (followable(armed)) {
      pending = null;
      title.focus({ preventScroll: true });
    } else if (inSource(document.activeElement)) keep(armed);
    else pending = null;
  }

  /**
   * Runs an action that may select another card. Unless a pointer click activated it, focus follows from the focused
   * control: how the control was focused does not matter, since a pointer can click a control focused by Tab.
   * The action is passed `current`, which turns false once newer input or another selection supersedes a keyboard
   * action, and `follows`, which is true while `current` is and focus could still follow to a card the action selects.
   */
  function run(action: (current: () => boolean, follows: () => boolean) => unknown, byPointer: boolean) {
    const started = ++generation;
    const opener = document.activeElement;
    const armed: Pending | null = !byPointer && opener instanceof HTMLElement && layer.contains(opener)
      ? { opener, source: opener.closest<HTMLElement>('[data-card-id]')?.dataset.cardId } : null;
    pending = armed;
    const settle = () => {
      if (!armed || pending !== armed || armed.staying) return;
      if (armed.card !== undefined) rendered();
      else keep(armed);
    };
    const current = armed ? () => pending === armed : () => generation === started;
    const follows = armed ? () => current() && followable(armed) : current;
    void Promise.resolve(action(current, follows)).then(settle, settle);
  }

  /** The card of a control activated from the keyboard, while focus may still return to it or stay in it. */
  function holding() { return pending?.source; }

  function dispose() {
    unsubscribe();
    for (const type of inputs) document.removeEventListener(type, cancel, true);
    document.removeEventListener('keydown', key, true);
    document.removeEventListener('focusin', focusin, true);
  }

  return { run, rendered, holding, cameraInput, dispose };
}

export type FocusHandoff = ReturnType<typeof createFocusHandoff>;
