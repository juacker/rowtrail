import Sigma from 'sigma';
import { NodePointProgram } from 'sigma/rendering';
import type { CameraState } from 'sigma/types';
import { createNormalizationFunction, cubicOut } from 'sigma/utils';
import { cardRatio, compactNeighborhood, focusRatio } from './focus-ratio';
import { cardBudget, chipSpacing } from './card-tier';
import { minimumSpacing, type Group, type GraphStore, type Point, type RelationEdge, type CanvasNode } from './store';

// A constant frame keeps Sigma from rescaling existing nodes after each insertion.
const frame = { x: [-4, 4], y: [-4, 4] } satisfies { x: [number, number]; y: [number, number] };
const normalize = createNormalizationFunction(frame);
const duration = 320;
const revealMargin = 8;
interface Target { x: number; y: number; ratio: number }
/**
 * A card's on-screen extent in pixels from its node: `left` and `top` are negative when it reaches past the node, and
 * `title` is where its title ends.
 */
export interface CardBox { left: number; right: number; top: number; bottom: number; title: number; group?: WeakRef<Group> }

/** Pan as little as possible, keeping each successive (higher priority) span visible. */
function revealShift(spans: [number, number][], min: number, max: number) {
  let shift = 0;
  for (const [start, end] of spans) {
    const low = end - max, high = start - min;
    shift = low <= high ? Math.min(high, Math.max(low, shift)) : (low + high) / 2;
  }
  return shift;
}

/** `covered` gives the area of controls laid over the canvas, which a revealed control must clear. */
export function mountGraph(container: HTMLElement, store: GraphStore, covered: () => DOMRect | null = () => null) {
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
  let active: { state: Target; until: number; keyboard: boolean; interruptOnDrag: boolean; correction: boolean; done: () => void } | null = null;
  const camera = renderer.getCamera();
  // Replacing an animation with an empty target cancels its scheduled writes without moving the camera.
  const interrupt = () => { if (active) void camera.animate({}, { duration: 1 }); };
  // Whether the latest camera input came from the pointer: a press, a wheel, a drag or a pinch on the canvas, but not
  // hovering, or a control clicked or tapped, which may change the canvas size. A keyboard action, Tab moving focus or a
  // key activating a control, hands the camera back; other keys leave it. A pinch or a settled wheel zoom leaves no
  // animation to tell by.
  // A group paged offscreen may first remount during Fit. Its committed box can refine that command only.
  let pagedFit: { nodes: string[]; keyboard: boolean; neighborhood: boolean; stale: Set<string>; boxes: ReadonlyMap<string, CardBox> } | null = null;
  const endFit = () => {
    if (pagedFit || active?.correction) interrupt();
    pagedFit = null;
  };
  let pointer = false;
  const point = () => { pointer = true; };
  const press = () => { endFit(); pointer = true; if (active?.keyboard) interrupt(); };
  const key = (event: KeyboardEvent) => {
    if (event.key === 'Tab') pointer = false;
  };
  // A control activated from the keyboard is clicked with no pointer detail.
  const activate = (event: MouseEvent) => { endFit(); pointer = event.detail > 0; };
  let onCameraInput = () => {};
  const mouse = renderer.getMouseCaptor(), touch = renderer.getTouchCaptor();
  // Sigma drags only with the primary button, and tracks that drag itself.
  const pan = () => { endFit(); point(); cardTarget = null; onCameraInput(); if (active?.interruptOnDrag) interrupt(); };
  mouse.on('mousedown', press);
  mouse.on('mousemovebody', () => { if (mouse.isMouseDown) pan(); });
  mouse.on('wheel', point);
  touch.on('touchdown', press);
  touch.on('touchmove', pan);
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
  const forget = ({ key }: { key: string }) => { endFit(); moving.delete(key); };
  const reset = () => { moving.clear(); compact = null; };
  graph.on('nodeAdded', move);
  graph.on('nodeDropped', forget);
  graph.on('cleared', reset);
  graph.forEachNode((key, attributes) => move({ key, attributes }));

  // The camera framing a search hit's card, until the selection changes or the user zooms or drags the camera.
  let cardTarget: Target | null = null;
  let compact: { width: number; height: number; left: Map<string, number> } | null = null;
  const compactLayout = () => compact;
  const unsubscribe = store.subscribe((event) => {
    if (event.type === 'focus' || event.type === 'selection') endFit();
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
    const wasCompact = compact !== null;
    compact = null;
    const boxes = event.command && !event.showCard && event.nodes.length <= cardBudget ? cardBoxes() : null;
    const cards = boxes && frameCards(event.nodes, !!event.keepCards, !!event.neighborhood, boxes);
    let ratio = cards?.ratio ?? (event.preserveZoom ? camera.ratio : event.nodes.length === 1 ? focusRatio(camera.ratio)
      : Math.max(1, (right - left) * 1.15, (top - bottom) * 1.15));
    // On-screen spacing shrinks in proportion as the ratio grows. A command from the keyboard keeps full cards, so the
    // control that ran it stays.
    if (event.keepCards && !compactLayout()) ratio = Math.min(ratio, event.command ? cardLimit() : Math.max(camera.ratio, camera.ratio * spacing(camera.getState()) / chipSpacing));
    if (event.showCard || (wasCompact && event.preserveZoom)) ratio = Math.min(ratio, cardLimit());
    const target = { ...(cards ?? { x: (left + right) / 2, y: (bottom + top) / 2 }), ratio };
    cardTarget = event.showCard ? target : null;
    animate(target, motion.matches ? 1 : duration, event.keepCards === true, !!(event.command || event.keepCards || event.showCard));
    if (boxes && cards && !compactLayout()) {
      const stale = new Set<string>();
      for (const id of event.nodes) {
        const node = graph.getNodeAttributes(id), measured = boxes.get(id)?.group;
        if (node.kind === 'group' && measured !== undefined && measured.deref() !== node.group) stale.add(id);
      }
      if (stale.size) pagedFit = { nodes: event.nodes, keyboard: !!event.keepCards, neighborhood: !!event.neighborhood, stale, boxes };
    }
  });

  // Where each card shows, as the card layer measures it; cards it has not shown are taken to be as large as any it has.
  let cardBoxes: () => ReadonlyMap<string, CardBox> = () => new Map();
  /**
   * A camera that shows the cards in full between the canvas edges and below the overlaid controls: the closest one, no
   * nearer than ratio 1, that shows them whole, or else a compact layout of several cards with every control in view, or
   * else the farthest one that still shows full cards, with every title whole and the cards' tops at the top. Null when
   * the titles have no room there and no compact layout applies, or the cards were never measured.
   * Cards keep their size on screen as the camera zooms, so only the distances between their nodes scale.
   */
  function frameCards(ids: string[], keyboard: boolean, neighborhood: boolean, boxes: ReadonlyMap<string, CardBox>): Target | null {
    const measured = ids.map(id => boxes.get(id));
    const known = measured.filter(box => box !== undefined);
    if (!known.length) return null;
    const largest = { left: Math.min(...known.map(b => b.left)), right: Math.max(...known.map(b => b.right)),
      top: Math.min(...known.map(b => b.top)), bottom: Math.max(...known.map(b => b.bottom)), title: Math.max(...known.map(b => b.title)) };
    const limit = cardLimit();
    const { width, height } = renderer.getDimensions();
    const cover = covered(), bounds = container.getBoundingClientRect();
    const inset = Math.max(0, cover === null ? 0 : cover.bottom - bounds.top) + revealMargin;
    // Pixels per framed graph unit at ratio 1, which a ratio divides.
    const state = { ...camera.getState(), ratio: 1 };
    const at = (x: number, y: number) => renderer.framedGraphToViewport({ x, y }, { cameraState: state });
    const origin = at(0, 0), unitX = at(1, 0).x - origin.x, unitY = at(0, 1).y - origin.y;
    const points = ids.map((id, i) => ({ ...normalize(graph.getNodeAttribute(id, 'target')), box: measured[i] ?? largest }));
    // The cards' extent on screen at 1 / `scale`, relative to the framed origin, down to their bottoms or their titles.
    const extent = (scale: number, whole: boolean) => {
      let l = Infinity, r = -Infinity, t = Infinity, b = -Infinity;
      for (const { x, y, box } of points) {
        l = Math.min(l, x * unitX * scale + box.left); r = Math.max(r, x * unitX * scale + box.right);
        t = Math.min(t, y * unitY * scale + box.top); b = Math.max(b, y * unitY * scale + (whole ? box.bottom : box.title));
      }
      return { l, r, t, b };
    };
    const fits = (scale: number, whole: boolean) => {
      const e = extent(scale, whole);
      return e.r - e.l <= width - 2 * revealMargin && e.b - e.t <= height - inset - revealMargin;
    };
    const target = (scale: number, top: (e: ReturnType<typeof extent>) => number) => {
      const e = extent(scale, true);
      return { x: (e.l + e.r) / 2 / (unitX * scale), y: top(e) / (unitY * scale), ratio: 1 / scale };
    };
    // The extent is convex in the scale, so the scales that fit, from the least that shows full cards, form one range.
    // A camera nearer than ratio 1 only where full cards need it.
    let low = 1 / limit, high = Math.max(1, low);
    if (!fits(low, true)) {
      // On a short canvas several cards keep full controls with a smaller, scrollable card body: whenever their titles
      // fit, and for a neighborhood even when they do not. Fit then shows chips instead.
      // Choose a grid spacing that shows the anchors and keeps the cards from covering one another.
      if (ids.length > 1 && (keyboard || neighborhood || fits(low, false))) {
        const cells = ids.map(id => {
          const { x, y } = graph.getNodeAttribute(id, 'target');
          return { x: x / minimumSpacing, y: y / minimumSpacing };
        });
        const unit = spacing(state);
        const layout = compactNeighborhood(cells, width - 2 * revealMargin, height - inset - revealMargin, unit * low);
        if (layout) {
          const left = new Map<string, number>();
          for (const [i, p] of points.entries()) {
            const offset = layout.outward ? (cells[i]!.x < cells[1 - i]!.x ? -layout.width : 0) : -104;
            left.set(ids[i]!, offset);
            p.box = { ...p.box, left: offset, right: offset + layout.width, top: -18, bottom: -18 + layout.height };
          }
          compact = { left, ...layout };
          return target(layout.spacing / unit, e => (e.t + e.b) / 2 - (inset - revealMargin) / 2);
        }
      }
      if (!fits(low, false)) return null;
      // The tops at the top of the free area, so as much of each card shows below its title as can.
      return target(low, e => e.t - inset + height / 2);
    }
    if (fits(high, true)) low = high;
    for (let i = 0; i < 30 && high - low > 1e-6; i++) {
      const mid = (low + high) / 2;
      if (fits(mid, true)) low = mid; else high = mid;
    }
    // Centred in the free area, which the controls shift down.
    return target(low, e => (e.t + e.b) / 2 - (inset - revealMargin) / 2);
  }
  function cardsMeasured() {
    const fit = pagedFit;
    if (!fit) return;
    const waiting = fit.stale.size;
    for (const id of fit.stale) {
      const node = graph.getNodeAttributes(id);
      if (node.kind === 'group' && fit.boxes.get(id)?.group?.deref() === node.group) fit.stale.delete(id);
    }
    if (fit.stale.size === waiting) return;
    if (!fit.stale.size) pagedFit = null;
    const target = frameCards(fit.nodes, fit.keyboard, fit.neighborhood, fit.boxes);
    if (target) animate(target, Math.max(1, (active?.until ?? 0) - Date.now()), fit.keyboard, true, true);
  }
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
    // Sigma redraws at a new size on a window resize only; showing or hiding a panel resizes the canvas alone.
    const drawn = renderer.getDimensions();
    if (drawn.width !== container.offsetWidth || drawn.height !== container.offsetHeight) renderer.scheduleRender();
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
  const zoom = () => { endFit(); onCameraInput(); compact = null; release(); };
  mouse.on('wheel', zoom).on('doubleClick', zoom);
  touch.on('doubletap', zoom);
  touch.on('touchmove', () => { if (touch.touchMode > 1) compact = null; });
  /** On-screen distance between neighbouring grid cells for a camera state, at the canvas's current size. */
  function spacing(cameraState: CameraState) {
    return renderer.graphToViewport({ x: minimumSpacing, y: 0 }, { cameraState }).x - renderer.graphToViewport({ x: 0, y: 0 }, { cameraState }).x;
  }
  // Sigma calls an animation's callback when it ends or a newer one replaces it, which ends its ownership.
  function animate(state: Target, ms: number, keyboard: boolean, interruptOnDrag: boolean, correction = false) {
    const done = () => { if (active?.done === done) active = null; };
    renderer.getCamera().animate(state, { duration: ms, easing: 'cubicOut' }, done);
    active = { state, until: Date.now() + ms, keyboard, interruptOnDrag, correction, done };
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
    if (running) animate({ ...running.state, ratio: running.state.ratio * ending }, Math.max(1, running.until - Date.now()), running.keyboard, running.interruptOnDrag, running.correction);
    return true;
  }
  if (store.selected) store.focus(store.selected, { showCard: store.selectedAsCard });
  function deferFraming(focused: () => boolean) { cardFocused = focused; }
  function cameraInput(listener: () => void) { onCameraInput = listener; }
  function measureCards(measure: typeof cardBoxes) { cardBoxes = measure; }

  /** Pans just enough to bring a rectangle on screen, such as a focused control of a card that hangs past the edge. */
  function reveal(rect: DOMRect, card?: DOMRect, neighbors: DOMRect[] = []) {
    const bounds = container.getBoundingClientRect();
    const spans = (start: 'left' | 'top', end: 'right' | 'bottom'): [number, number][] => {
      const ranges: [number, number][] = [];
      if (card && neighbors.length) ranges.push([Math.min(card[start], ...neighbors.map(b => b[start])),
        Math.max(card[end], ...neighbors.map(b => b[end]))]);
      if (card) ranges.push([card[start], card[end]]);
      ranges.push([rect[start], rect[end]]);
      return ranges;
    };
    const dx = revealShift(spans('left', 'right'), bounds.left + revealMargin, bounds.right - revealMargin);
    const cover = covered();
    const under = cover && [rect, ...(card ? [card] : []), ...neighbors].some(b => b.left - dx < cover.right && b.right - dx > cover.left);
    const top = (under && cover ? Math.max(bounds.top, cover.bottom) : bounds.top) + revealMargin;
    const dy = revealShift(spans('top', 'bottom'), top, bounds.bottom - revealMargin);
    if (dx === 0 && dy === 0) return;
    const { width, height } = renderer.getDimensions();
    // Instant, like native focus scrolling; an animation would also overwrite any camera move made while it runs.
    renderer.getCamera().setState(renderer.viewportToFramedGraph({ x: width / 2 + dx, y: height / 2 + dy }));
  }
  const idle = () => !renderer.getCamera().isAnimated() && moving.size === 0;
  if (import.meta.env.MODE === 'development' && import.meta.env.VITE_MOCK === '1') Object.assign(window, { graphView: { idle, camera: () => renderer.getCamera(), nodes: () => graph.order,
    selected: () => store.selected === null ? null : graph.getNodeAttribute(store.selected, 'label'),
    // Each node's label, graph position and point in the canvas, where its dot or card title is drawn.
    plotted: () => graph.mapNodes((_, node) => ({ label: node.label, graph: { x: node.x, y: node.y }, view: renderer.graphToViewport(node) })) } });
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
    cancelAnimationFrame(tick);
    graph.off('nodeAdded', move);
    graph.off('nodeDropped', forget);
    graph.off('cleared', reset);
    renderer.kill();
    store.hover(null);
  }
  return { renderer, moving, dispose, probeOnly, compactLayout, reveal, deferFraming, cameraInput, measureCards, cardsMeasured, spacing, keyboard, destination, rescale };
}
