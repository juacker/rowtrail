import Sigma from 'sigma';
import { NodePointProgram } from 'sigma/rendering';
import type { CameraState } from 'sigma/types';
import { createNormalizationFunction, cubicOut } from 'sigma/utils';
import { cardRatio, focusRatio } from './focus-ratio';
import { chipSpacing } from './card-tier';
import { minimumSpacing, type GraphStore, type Point, type RelationEdge, type CanvasNode } from './store';

// A constant frame keeps Sigma from rescaling existing nodes after each insertion.
const frame = { x: [-4, 4], y: [-4, 4] } satisfies { x: [number, number]; y: [number, number] };
const normalize = createNormalizationFunction(frame);
const duration = 320;
const revealMargin = 8;
interface Target { x: number; y: number; ratio: number }

/** How far a span must shift to fit between `min` and `max`; a span too long to fit aligns its start. */
function overflow(start: number, end: number, min: number, max: number) {
  if (start < min || end - start > max - min) return start - min;
  return end > max ? end - max : 0;
}

export function mountGraph(container: HTMLElement, store: GraphStore) {
  const { graph } = store;
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const renderer = new Sigma<CanvasNode, RelationEdge>(graph, container, {
    defaultNodeType: 'point', nodeProgramClasses: { point: NodePointProgram },
    labelColor: { color: '#e6e9ef' }, labelFont: 'system-ui', labelSize: 13,
    hideLabelsOnMove: true, hideEdgesOnMove: true, labelRenderedSizeThreshold: 7, enableCameraRotation: false,
    nodeReducer(id, data) {
      const hovered = store.hovered;
      const dim = hovered !== null && hovered !== id && !graph.areNeighbors(hovered, id);
      return { ...data, color: dim ? '#343e50' : data.color, label: dim ? '' : data.label,
        highlighted: store.selected === id, forceLabel: !dim && (hovered === id || store.selected === id) };
    },
    edgeReducer(id, data) {
      const hovered = store.hovered;
      return { ...data, color: hovered !== null && !graph.hasExtremity(id, hovered) ? '#273041' : data.color };
    },
    defaultDrawNodeHover(ctx, node) {
      if (!node.highlighted) return;
      ctx.beginPath();
      ctx.arc(node.x, node.y, node.size + 3, 0, Math.PI * 2);
      ctx.strokeStyle = '#e6e9ef';
      ctx.lineWidth = 2;
      ctx.stroke();
    },
  });
  renderer.setCustomBBox(frame);
  renderer.on('clickNode', ({ node }) => store.select(node));
  renderer.on('enterNode', ({ node }) => store.hover(node));
  renderer.on('leaveNode', () => store.hover(null));
  // Sigma pans a drag with camera updates that a running animation overwrites, so a press on the canvas ends a camera
  // move that a keyboard relation open started (`keepCards`), its fit or the move to the card it selects, replacing it
  // as any newer animation does, and a drag ends the framing of a search hit's card (`card`); other animations keep
  // Sigma's behaviour. No pan boundaries are set, so the empty target leaves the camera be.
  let active: { state: Target; until: number; keyboard: boolean; card: boolean; done: () => void } | null = null;
  const camera = renderer.getCamera();
  const hold = () => { if (active?.keyboard) void camera.animate({}, { duration: 1 }); };
  // Whether the latest camera input came from the pointer: a press, a wheel, a drag or a pinch on the canvas, but not
  // hovering, or a control clicked or tapped, which may change the canvas size. A keyboard action, Tab moving focus or a
  // key activating a control, hands the camera back; other keys leave it. A pinch or a settled wheel zoom leaves no
  // animation to tell by.
  let pointer = false;
  const point = () => { pointer = true; };
  const press = () => { pointer = true; hold(); };
  const key = (event: KeyboardEvent) => { if (event.key === 'Tab') pointer = false; };
  // A control activated from the keyboard is clicked with no pointer detail.
  const activate = (event: MouseEvent) => { pointer = event.detail > 0; };
  const mouse = renderer.getMouseCaptor(), touch = renderer.getTouchCaptor();
  // Sigma drags only with the primary button, and tracks that drag itself.
  const drag = () => { if (mouse.isMouseDown) pointer = true; };
  mouse.on('mousedown', press);
  mouse.on('mousemovebody', drag);
  mouse.on('wheel', point);
  touch.on('touchdown', press);
  touch.on('touchmove', point);
  document.addEventListener('keydown', key, true);
  document.addEventListener('click', activate, true);

  const moving = new Map<string, { start: number; from: Point; target: Point }>();
  let tick = 0;
  function advance(now: number) {
    for (const [id, { from, target, start }] of moving) {
      if (!graph.hasNode(id)) { moving.delete(id); continue; }
      const progress = motion.matches ? 1 : Math.min(1, Math.max(0, now - start) / duration);
      const t = cubicOut(progress);
      graph.mergeNodeAttributes(id, { x: from.x + (target.x - from.x) * t, y: from.y + (target.y - from.y) * t });
      if (progress === 1) moving.delete(id);
    }
    tick = moving.size ? requestAnimationFrame(advance) : 0;
  }
  function move({ key, attributes }: { key: string; attributes: CanvasNode }) {
    const { x, y, target } = attributes;
    if (x === target.x && y === target.y) return;
    moving.set(key, { from: { x, y }, target, start: performance.now() });
    if (!tick) tick = requestAnimationFrame(advance);
  }
  const forget = ({ key }: { key: string }) => { moving.delete(key); };
  const reset = () => moving.clear();
  graph.on('nodeAdded', move);
  graph.on('nodeDropped', forget);
  graph.on('cleared', reset);
  graph.forEachNode((key, attributes) => move({ key, attributes }));

  // The camera framing a search hit's card, until the selection changes or the user zooms or drags the camera.
  let cardTarget: Target | null = null;
  const unsubscribe = store.subscribe((event) => {
    if (event.type !== 'focus') {
      // Sigma already consumes Graphology mutations. Only external display state needs a refresh.
      if (event.type !== 'content' || store.hovered !== null) renderer.scheduleRefresh();
      return;
    }
    if (!event.nodes.length) return;
    let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity;
    for (const id of event.nodes) {
      const { x, y } = normalize(graph.getNodeAttribute(id, 'target'));
      left = Math.min(left, x); right = Math.max(right, x);
      bottom = Math.min(bottom, y); top = Math.max(top, y);
    }
    let ratio = event.preserveZoom ? camera.ratio : event.nodes.length === 1 ? focusRatio(camera.ratio)
      : Math.max(1, (right - left) * 1.15, (top - bottom) * 1.15);
    // On-screen spacing shrinks in proportion as the ratio grows.
    if (event.keepCards) ratio = Math.min(ratio, Math.max(camera.ratio, camera.ratio * spacing(camera.getState()) / chipSpacing));
    if (event.showCard) ratio = Math.min(ratio, cardLimit());
    const target = { x: (left + right) / 2, y: (bottom + top) / 2, ratio };
    cardTarget = event.showCard ? target : null;
    animate(target, motion.matches ? 1 : duration, event.keepCards === true, event.showCard === true);
  });

  /** The largest ratio that shows full cards. */
  function cardLimit() {
    // Sigma refreshes its projection and normalisation only when it renders a non-empty graph, and
    // layout may have resized the container since. Project with the laid-out size and the fixed frame.
    renderer.resize();
    // A changed size clears the canvases; the camera may not move to redraw them.
    renderer.scheduleRender();
    const state = camera.getState();
    const project = (x: number) => renderer.framedGraphToViewport(normalize({ x, y: 0 }), { cameraState: state }).x;
    return cardRatio(project(minimumSpacing) - project(0), state.ratio);
  }
  // Whether a card control has keyboard focus, as the card layer reports it. That layer then keeps the control in view
  // on a resize, so the framing waits until focus leaves the card or pointer input comes after it.
  let cardFocused = () => false;
  // Opening a hit can change the panels, and with them the canvas size, after the camera was framed.
  const resized = new ResizeObserver(() => {
    if (cardTarget === null || !store.selectedAsCard || (!pointer && cardFocused())) return;
    const limit = cardLimit();
    if (limit >= cardTarget.ratio) return;
    cardTarget = { ...cardTarget, ratio: limit };
    animate(cardTarget, motion.matches ? 1 : duration, false, true);
  });
  resized.observe(container);
  // Zooming or dragging the camera takes it over from a search hit's framing; a click or tap on the empty canvas
  // does not.
  const release = () => { cardTarget = null; };
  // The captors emit these before animating the zoom.
  mouse.on('wheel', release).on('doubleClick', release);
  touch.on('doubletap', release);
  // The captors set isMoving just before a drag, pan or pinch moves the camera. The drag also stops
  // a framing animation, which would otherwise keep moving the camera back; an empty animation
  // replaces it without moving the camera. That holds only while cameraPanBoundaries is unset:
  // with it, Sigma 3.0.3 fills the empty target with the full state and a zero-length animation
  // can write NaN into the camera.
  const dragged = () => {
    if (!mouse.isMoving && !touch.isMoving) return;
    release();
    if (!active?.card) return;
    void camera.animate({}, { duration: 0 });
  };
  camera.on('updated', dragged);

  /** On-screen distance between neighbouring grid cells for a camera state, at the canvas's current size. */
  function spacing(cameraState: CameraState) {
    return renderer.graphToViewport({ x: minimumSpacing, y: 0 }, { cameraState }).x - renderer.graphToViewport({ x: 0, y: 0 }, { cameraState }).x;
  }
  // Sigma calls an animation's callback when it ends or a newer one replaces it, which ends its ownership.
  function animate(state: Target, ms: number, keyboard: boolean, card: boolean) {
    const done = () => { if (active?.done === done) active = null; };
    renderer.getCamera().animate(state, { duration: ms, easing: 'cubicOut' }, done);
    active = { state, until: Date.now() + ms, keyboard, card, done };
  }
  /** Whether the keyboard has the camera: not after pointer input, nor during a camera move the app did not start. */
  function keyboard() {
    return !pointer && (!renderer.getCamera().isAnimated() || active !== null);
  }
  /** The zoom ratio a camera move of ours under way ends at, if one is. */
  function destination() {
    return active?.state.ratio ?? null;
  }
  /**
   * Scales the zoom ratio by `factor`, and the target of a camera move of ours under way by `ending`, while the keyboard
   * has the camera; otherwise the camera stays where it is. Returns whether it zoomed.
   */
  function rescale(factor: number, ending = factor) {
    const running = active;
    if (!keyboard()) return false;
    if (factor !== 1) camera.setState({ ratio: camera.ratio * factor });
    if (running) animate({ ...running.state, ratio: running.state.ratio * ending }, Math.max(1, running.until - Date.now()), running.keyboard, running.card);
    return true;
  }
  if (store.selected) store.focus(store.selected, { showCard: store.selectedAsCard });
  function deferFraming(focused: () => boolean) { cardFocused = focused; }

  /** Pans just enough to bring a rectangle on screen, such as a focused control of a card that hangs past the edge. */
  function reveal(rect: DOMRect) {
    const bounds = container.getBoundingClientRect();
    const dx = overflow(rect.left, rect.right, bounds.left + revealMargin, bounds.right - revealMargin);
    const dy = overflow(rect.top, rect.bottom, bounds.top + revealMargin, bounds.bottom - revealMargin);
    if (dx === 0 && dy === 0) return;
    const { width, height } = renderer.getDimensions();
    // Instant, like native focus scrolling; an animation would also overwrite any camera move made while it runs.
    renderer.getCamera().setState(renderer.viewportToFramedGraph({ x: width / 2 + dx, y: height / 2 + dy }));
  }
  const idle = () => !renderer.getCamera().isAnimated() && moving.size === 0;
  if (import.meta.env.MODE === 'development' && import.meta.env.VITE_MOCK === '1') Object.assign(window, { graphView: { idle, camera: () => renderer.getCamera(), nodes: () => graph.order,
    selected: () => store.selected === null ? null : graph.getNodeAttribute(store.selected, 'label') } });
  let alive = true;
  let stopStress: (() => void) | undefined;
  let probeOnly = false;
  if (import.meta.env.MODE === 'development' && import.meta.env.VITE_MOCK === '1' && new URLSearchParams(location.search).has('graph-stress')) {
    probeOnly = new URLSearchParams(location.search).has('cards');
    void import('../mock/graph-stress').then(({ stressGraph }) => { if (alive) stopStress = stressGraph(store, renderer); });
  }
  function dispose() {
    alive = false;
    if (import.meta.env.MODE === 'development' && import.meta.env.VITE_MOCK === '1') Reflect.deleteProperty(window, 'graphView');
    stopStress?.();
    document.removeEventListener('keydown', key, true);
    document.removeEventListener('click', activate, true);
    unsubscribe();
    resized.disconnect();
    camera.off('updated', dragged);
    cancelAnimationFrame(tick);
    graph.off('nodeAdded', move);
    graph.off('nodeDropped', forget);
    graph.off('cleared', reset);
    renderer.kill();
    store.hover(null);
  }
  return { renderer, moving, dispose, probeOnly, reveal, deferFraming, spacing, keyboard, destination, rescale };
}
