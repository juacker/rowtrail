import type Sigma from 'sigma';
import type { GraphStore, RelationEdge, CanvasNode } from '../graph/store';
import { populateStressGraph } from './graph-stress';

const nextFrame = () => new Promise<number>(resolve => requestAnimationFrame(resolve));

function hostCanvasOnly(host: HTMLElement) {
  const canvas = host.closest<HTMLElement>('.canvas-area');
  if (canvas) canvas.style.cssText = 'position:fixed;inset:0;z-index:10';
}

export async function probeCards(store: GraphStore, renderer: Sigma<CanvasNode, RelationEdge>, count: number) {
  const params = new URLSearchParams(location.search);
  const light = params.has('light');
  const lightNodes = Number(params.get('nodes') ?? 500);
  if (light) {
    hostCanvasOnly(renderer.getContainer());
  }
  populateStressGraph(store, light ? lightNodes : 10_000);
  store.fit();
  const camera = renderer.getCamera();
  // Wait for both the 320 ms placement transition and the fit to settle.
  await new Promise(resolve => setTimeout(resolve, 1000));
  while (camera.isAnimated()) await nextFrame();
  // With exactly 300 rows, every row must fit inside the sampled pan path.
  if (light && lightNodes === 300) camera.setState({ ratio: camera.ratio * 2 });
  renderer.refresh();
  const start = camera.getState();
  const host = renderer.getContainer();
  const { width, height } = renderer.getDimensions();
  const layer = document.createElement('div');
  layer.style.cssText = 'position:absolute;inset:0;will-change:transform;transform-origin:0 0;pointer-events:none';
  if (count) host.append(layer);
  const candidates = store.graph.nodes().filter(id => {
    const { x, y } = renderer.graphToViewport(store.graph.getNodeAttributes(id));
    return x > width * 0.18 && x < width * 0.82 && y > height * 0.15 && y < height * 0.85;
  });
  if (candidates.length < count) throw new Error('Insufficient visible graph nodes');
  const cards = Array.from({ length: count }, (_, i) => {
    const node = store.graph.getNodeAttributes(candidates[Math.floor(i * candidates.length / count)]!);
    const origin = renderer.graphToViewport(node);
    const card = document.createElement('article');
    card.style.cssText = `position:absolute;left:${origin.x}px;top:${origin.y}px;transform:translate(-50%,-50%);width:210px;padding:8px;background:#1f2937;color:white;border:1px solid #718096;border-radius:4px;font:14px/1.3 system-ui`;
    for (const [tag, value] of [['strong', `Record ${node.label}`], ['div', node.kind === 'row' ? node.row.entity : node.group.entity], ['div', 'Status · Active'], ['div', 'Updated · 2026-01-01'], ['small', '+1 more']] as const) {
      const field = document.createElement(tag);
      field.textContent = value;
      card.append(field);
    }
    layer.append(card);
    return { card, node, origin };
  });
  const anchor = renderer.graphToViewport({ x: 0, y: 0 });
  const axis = { x: 100, y: 0 };
  const span = renderer.graphToViewport(axis).x - anchor.x;
  const sync = () => {
    const point = renderer.graphToViewport({ x: 0, y: 0 });
    const scale = (renderer.graphToViewport(axis).x - point.x) / span;
    layer.style.transform = `matrix(${scale},0,0,${scale},${point.x - scale * anchor.x},${point.y - scale * anchor.y})`;
  };
  if (count) renderer.on('afterRender', sync);
  let maxDrift = 0, minVisible = count;
  const verify = () => {
    const bounds = host.getBoundingClientRect();
    let visible = 0, maxMotion = 0;
    for (const { card, node, origin } of cards) {
      const rect = card.getBoundingClientRect();
      const x = rect.x + rect.width / 2 - bounds.x, y = rect.y + rect.height / 2 - bounds.y;
      if (rect.width && rect.height && x > 0 && x < width && y > 0 && y < height) visible++;
      const point = renderer.graphToViewport(node);
      maxDrift = Math.max(maxDrift, Math.hypot(x - point.x, y - point.y));
      maxMotion = Math.max(maxMotion, Math.hypot(x - origin.x, y - origin.y));
    }
    minVisible = Math.min(visible, minVisible);
    return maxMotion;
  };
  verify();
  const target = { x: start.x + start.ratio * 0.055, y: start.y - start.ratio * 0.025, ratio: start.ratio * 0.85 };
  await camera.animate(target, { duration: 1200, easing: 'linear' });
  await nextFrame();
  const motion = verify();
  const tasks: PerformanceEntry[] = [];
  const observer = new PerformanceObserver(list => tasks.push(...list.getEntries()));
  observer.observe({ type: 'longtask' });
  const times: number[] = [];
  const record = () => { times.push(performance.now()); };
  renderer.on('afterRender', record);
  await camera.animate(start, { duration: 12000, easing: 'linear' });
  await nextFrame();
  renderer.off('afterRender', record);
  tasks.push(...observer.takeRecords());
  observer.disconnect();
  verify();
  renderer.off('afterRender', sync);
  const overlayMs: number[] = [];
  if (light) {
    // Repeat the path separately so forced layout cannot alter the frame-time sample.
    const sample = () => {
      const begin = performance.now();
      if (count) sync();
      (cards[0]?.card ?? host).getBoundingClientRect();
      overlayMs.push(performance.now() - begin);
    };
    renderer.on('afterRender', sample);
    await camera.animate(target, { duration: 3000, easing: 'linear' });
    await nextFrame();
    renderer.off('afterRender', sample);
    verify();
  }
  host.dataset.cardResult = JSON.stringify({ count, nodes: store.graph.order, edges: store.graph.size, width, height, overlayMs, minVisible, maxDrift, motion,
    intervals: times.slice(1).map((t, i) => t - times[i]!),
    longTasks: tasks.filter(t => t.startTime < times.at(-1)! && t.startTime + t.duration > times[0]!).map(t => t.duration) });
}
