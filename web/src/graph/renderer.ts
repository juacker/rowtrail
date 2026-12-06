import Sigma from 'sigma';
import { NodePointProgram } from 'sigma/rendering';
import { createNormalizationFunction, cubicOut } from 'sigma/utils';
import { cardRatio, focusRatio } from './focus-ratio';
import { minimumSpacing, type GraphStore, type Point, type RelationEdge, type RowNode } from './store';

// A constant frame keeps Sigma from rescaling existing nodes after each insertion.
const frame = { x: [-4, 4], y: [-4, 4] } satisfies { x: [number, number]; y: [number, number] };
const normalize = createNormalizationFunction(frame);
const duration = 320;

export function mountGraph(container: HTMLElement, store: GraphStore) {
  const { graph } = store;
  const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const renderer = new Sigma<RowNode, RelationEdge>(graph, container, {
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
  function move({ key, attributes }: { key: string; attributes: RowNode }) {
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

  const camera = renderer.getCamera();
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
  // The camera framing a search hit's card, until the selection changes or the user zooms or drags the camera.
  let cardTarget: { x: number; y: number; ratio: number } | null = null;
  // The camera animation this module started, until it ends or another animation replaces it.
  let framing: object | null = null;
  const animateTo = (target: { x: number; y: number; ratio: number }) => {
    const token = {};
    framing = token;
    void camera.animate(target, { duration: motion.matches ? 1 : duration, easing: 'cubicOut' })
      .then(() => { if (framing === token) framing = null; });
  };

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
    if (event.showCard) ratio = Math.min(ratio, cardLimit());
    const target = { x: (left + right) / 2, y: (bottom + top) / 2, ratio };
    cardTarget = event.showCard ? target : null;
    animateTo(target);
  });
  // Opening a hit can change the panels, and with them the canvas size, after the camera was framed.
  const resized = new ResizeObserver(() => {
    if (cardTarget === null || !store.selectedAsCard) return;
    const limit = cardLimit();
    if (limit >= cardTarget.ratio) return;
    cardTarget = { ...cardTarget, ratio: limit };
    animateTo(cardTarget);
  });
  resized.observe(container);
  // Zooming or dragging the camera takes it over from a search hit's framing; a click or tap on the empty canvas
  // does not.
  const mouse = renderer.getMouseCaptor(), touch = renderer.getTouchCaptor();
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
    if (framing === null) return;
    framing = null;
    void camera.animate({}, { duration: 0 });
  };
  camera.on('updated', dragged);
  if (store.selected) store.focus(store.selected, { showCard: store.selectedAsCard });
  let alive = true;
  let stopStress: (() => void) | undefined;
  let probeOnly = false;
  if (import.meta.env.MODE === 'development' && import.meta.env.VITE_MOCK === '1' && new URLSearchParams(location.search).has('graph-stress')) {
    probeOnly = new URLSearchParams(location.search).has('cards');
    void import('../mock/graph-stress').then(({ stressGraph }) => { if (alive) stopStress = stressGraph(store, renderer); });
  }
  function dispose() {
    alive = false;
    stopStress?.();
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
  return { renderer, moving, dispose, probeOnly };
}
