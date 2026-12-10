import { useEffect, useSyncExternalStore, type Ref, type RefObject } from 'react';
import type { GraphStore } from '../graph/store';
import { strings } from '../i18n/strings';
import { closeCard } from './card-focus';
import { shortcutKey } from './keyboard';

interface Props { store: GraphStore; canvas: RefObject<HTMLElement | null>; ref?: Ref<HTMLDivElement> }

/** Selection history, fit and clear for the canvas, and the canvas keys: Esc, Delete and F. */
export function CanvasControls({ store, canvas, ref }: Props) {
  const state = useSyncExternalStore(store.subscribe, () => `${store.canGo(true)}/${store.canGo(false)}/${store.graph.order > 0}`);
  const [back, forward, any] = state.split('/').map(value => value === 'true');
  useEffect(() => {
    const layer = () => canvas.current?.querySelector<HTMLElement>('.card-layer') ?? null;
    function onKey(event: KeyboardEvent) {
      if (!shortcutKey(event)) return;
      const key = event.key;
      if (key === 'Escape') {
        // An explicit deselection also supersedes any relation still opening on an unselected card.
        // The selected row's details go away with the selection.
        if (document.activeElement?.closest('[data-testid=row-details]')) canvas.current?.focus({ preventScroll: true });
        store.select(null);
      } else if (key === 'Delete') {
        const focused = document.activeElement?.closest<HTMLElement>('[data-card-id]')?.dataset.cardId;
        const id = focused !== undefined && layer()?.contains(document.activeElement) ? focused : store.selected;
        if (event.repeat || id === null || id === undefined) return;
        closeCard(store, layer(), id);
      } else if (key === 'f' || key === 'F') {
        if (event.repeat || store.graph.order === 0) return;
        store.fit();
      } else return;
      event.preventDefault();
    }
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); };
  }, [store, canvas]);
  const s = strings.canvas;
  // aria-disabled, not disabled, so a button that runs out of steps keeps focus.
  return <div ref={ref} className="canvas-tools" role="group" aria-label={s.tools}>
    <button type="button" title={s.backHint} aria-disabled={!back} onClick={() => { store.go(true); }}>{s.back}</button>
    <button type="button" title={s.forwardHint} aria-disabled={!forward} onClick={() => { store.go(false); }}>{s.forward}</button>
    <button type="button" title={s.fitHint} aria-keyshortcuts="F" aria-disabled={!any} onClick={() => { store.fit(); }}>{s.fit}</button>
    <button type="button" title={s.clearHint} aria-disabled={!any} onClick={() => { store.clear(); }}>{s.clear}</button>
  </div>;
}
