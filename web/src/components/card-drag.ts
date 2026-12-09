// Pixels a press must travel before it pans; a shorter press-and-release on a card control stays a click.
const threshold = 4;

/**
 * Lets a primary-button drag that starts on a card pan the canvas, as one on the bare canvas does. Scrolling regions,
 * such as a card's field or row list, keep their own drags. Once the press travels past `threshold`, it is handed to
 * the canvas from where it started, and the click it ends in is dropped, so the control under it does not run.
 */
export function panFromCards(layer: HTMLElement, canvas: () => HTMLElement | undefined) {
  let press: MouseEvent | null = null;
  let dragged = false;
  const move = (event: MouseEvent) => {
    if (!press) return;
    if (Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) < threshold) return;
    const start = press;
    release();
    dragged = true;
    canvas()?.dispatchEvent(new MouseEvent('mousedown', start));
  };
  const release = () => {
    press = null;
    document.removeEventListener('mousemove', move, true);
    document.removeEventListener('mouseup', release);
  };
  const down = (event: MouseEvent) => {
    dragged = false;
    if (event.button !== 0 || !(event.target instanceof Element) || event.target.closest('[data-scroll]')) return;
    release();
    press = event;
    // Hand off before Sigma handles this same move in the document's bubble phase.
    document.addEventListener('mousemove', move, true);
    document.addEventListener('mouseup', release);
  };
  // Only a click that a press on the layer started can end a drag; a key activating a control has no detail.
  const click = (event: MouseEvent) => {
    if (!dragged || event.detail === 0) return;
    dragged = false;
    event.preventDefault();
    event.stopPropagation();
  };
  layer.addEventListener('mousedown', down);
  layer.addEventListener('click', click, true);
  return () => {
    release();
    layer.removeEventListener('mousedown', down);
    layer.removeEventListener('click', click, true);
  };
}
