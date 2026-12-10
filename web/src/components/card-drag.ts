// Pixels a press must travel before it pans. Shorter gestures keep their native click.
const threshold = 4;

/** A card drag pans through Sigma's mouse captor. Touch reserves the headings for panning,
 * leaving native scrolling on the body and the lists. */
export function panFromCards(layer: HTMLElement, canvas: () => HTMLElement | undefined) {
  let press: PointerEvent | null = null;
  let dragged = false;
  const down = (event: PointerEvent) => {
    if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return;
    dragged = false;
    if (event.target.closest('[data-scroll]')) return;
    if (event.pointerType === 'touch' && !event.target.closest('.row-title, .row-entity')) return;
    press = event;
  };
  const move = (event: PointerEvent) => {
    if (!press || event.pointerId !== press.pointerId) return;
    if (!dragged) {
      if (Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) < threshold) return;
      dragged = true;
      canvas()?.dispatchEvent(new MouseEvent('mousedown', press));
    }
    // Mouse pointermoves are followed by native mousemoves that Sigma handles on the document.
    if (press.pointerType === 'touch') document.dispatchEvent(new MouseEvent('mousemove', event));
  };
  const end = (event: PointerEvent) => {
    if (!press || event.pointerId !== press.pointerId) return;
    if (dragged && (press.pointerType === 'touch' || event.type === 'pointercancel')) {
      document.dispatchEvent(new MouseEvent('mouseup', event));
    }
    press = null;
  };
  const click = (event: MouseEvent) => {
    if (!dragged || event.detail === 0) return;
    dragged = false;
    event.preventDefault();
    event.stopPropagation();
  };
  layer.addEventListener('pointerdown', down);
  layer.addEventListener('click', click, true);
  document.addEventListener('pointermove', move, true);
  document.addEventListener('pointerup', end);
  document.addEventListener('pointercancel', end);
  return () => {
    layer.removeEventListener('pointerdown', down);
    layer.removeEventListener('click', click, true);
    document.removeEventListener('pointermove', move, true);
    document.removeEventListener('pointerup', end);
    document.removeEventListener('pointercancel', end);
  };
}
