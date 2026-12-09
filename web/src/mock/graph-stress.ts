import type Sigma from 'sigma';
import { minimumSpacing, type GraphStore, type CanvasNode, type RelationEdge } from '../graph/store';
import type { RowRef } from '../api';

export function populateStressGraph(store: GraphStore, rowCount = 10_000) {
  const rows: RowRef[] = Array.from({ length: rowCount }, (_, i) => ({
    entity: `stress-${i % 5}`, key: { id: i }, label: String(i), row: {},
  }));
  const root = store.addRow(rows[0]!);
  const relation = { id: 'stress-relation', kind: 'fk' } as const;
  const parents = store.addRelated(root, relation, 'incoming', rows.slice(1, 101));
  for (const [i, parent] of parents.entries()) {
    const offset = 101 + i * 99;
    store.addRelated(parent, relation, 'incoming', rows.slice(offset, offset + 99));
  }
  return root;
}

export function stressGraph(store: GraphStore, renderer: Sigma<CanvasNode, RelationEdge>) {
  const params = new URLSearchParams(location.search);
  if (params.has('tiers')) {
    populateStressGraph(store, params.get('tiers') === 'narrow' ? 2 : 1500);
    store.fit();
    const fixture = { store, renderer };
    Object.assign(window, { cardFixture: fixture });
    return () => { Reflect.deleteProperty(window, 'cardFixture'); };
  }
  const cardCount = params.get('cards');
  if (cardCount !== null) {
    let alive = true;
    void import('./card-probe').then(({ probeCards }) => {
      if (alive) void probeCards(store, renderer, Number(cardCount));
    });
    return () => { alive = false; };
  }
  const start = performance.now();
  const root = populateStressGraph(store);
  store.fit();
  const addMs = performance.now() - start;
  // Measure completed renders during a camera pan, after the initial layout settles.
  let disposed = false;
  const times: number[] = [];
  const frame = () => { times.push(performance.now()); };
  const camera = renderer.getCamera();
  const recordFocus = () => {
    if (camera.isAnimated()) return;
    renderer.off('afterRender', recordFocus);
    const origin = renderer.graphToViewport({ x: 0, y: 0 });
    const adjacent = renderer.graphToViewport({ x: minimumSpacing, y: 0 });
    const host = renderer.getContainer();
    host.dataset.focusSpacing = String(Math.hypot(adjacent.x - origin.x, adjacent.y - origin.y));
    host.dataset.nodeDiameter = String(2 * renderer.scaleSize(store.graph.getNodeAttribute(root, 'size')));
    host.dataset.focusRatio = String(camera.ratio);
  };
  const timer = setTimeout(async () => {
    // Sample the final two seconds of a continuous three-second pan.
    const startPan = performance.now() + 1000;
    renderer.on('afterRender', frame);
    await camera.animate({ x: camera.x + camera.ratio / 2 }, { duration: 3000, easing: 'linear' });
    if (disposed) return;
    renderer.off('afterRender', frame);
    const endPan = startPan + 2000;
    const inWindow = times.filter(t => t >= startPan && t <= endPan);
    const boundaries = [startPan, ...inWindow, endPan];
    const intervals = boundaries.slice(1).map((t, i) => t - boundaries[i]!);
    const origin = renderer.graphToViewport({ x: 0, y: 0 });
    const adjacent = renderer.graphToViewport({ x: minimumSpacing, y: 0 });
    const fitSpacingPx = Math.hypot(adjacent.x - origin.x, adjacent.y - origin.y);
    renderer.getContainer().dataset.stressResult = JSON.stringify({ nodes: store.graph.order, edges: store.graph.size, addMs, fitSpacingPx, fitRatio: camera.ratio,
      intervals });
    store.select(root);
    renderer.on('afterRender', recordFocus);
  }, 1000);
  return () => {
    disposed = true;
    clearTimeout(timer);
    renderer.off('afterRender', recordFocus);
    renderer.off('afterRender', frame);
  };
}
