import type Sigma from 'sigma';
import type { GraphStore, RowNode, RelationEdge } from '../graph/store';
import type { RowRef } from '../api';

export function stressGraph(store: GraphStore, renderer: Sigma<RowNode, RelationEdge>) {
  const rows: RowRef[] = Array.from({ length: 10_000 }, (_, i) => ({
    entity: `stress-${i % 5}`, key: { id: i }, label: String(i), row: {},
  }));
  const start = performance.now();
  const root = store.addRow(rows[0]!);
  const relation = { id: 'stress-relation', kind: 'fk' } as const;
  const parents = store.addRelated(root, relation, 'incoming', rows.slice(1, 101));
  for (const [i, parent] of parents.entries()) {
    const offset = 101 + i * 99;
    store.addRelated(parent, relation, 'incoming', rows.slice(offset, offset + 99));
  }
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
    renderer.getContainer().dataset.focusRatio = String(camera.ratio);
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
    const intervals = boundaries.slice(1).map((t, i) => t - boundaries[i]!).sort((a, b) => a - b);
    renderer.getContainer().dataset.stressResult = JSON.stringify({ nodes: store.graph.order, edges: store.graph.size, addMs, fitRatio: camera.ratio,
      frames: inWindow.length, medianFrameMs: intervals[Math.floor(intervals.length / 2)], p95FrameMs: intervals[Math.floor(intervals.length * 0.95)] });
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
