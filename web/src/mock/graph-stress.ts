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
  setTimeout(() => {
    const times: number[] = [];
    const frame = () => { times.push(performance.now()); };
    renderer.on('afterRender', frame);
    const camera = renderer.getCamera();
    void camera.animate({ x: camera.x + camera.ratio / 4 }, { duration: 2000 }).then(() => {
      renderer.off('afterRender', frame);
      const intervals = times.slice(1).map((t, i) => t - times[i]!).sort((a, b) => a - b);
      renderer.getContainer().dataset.stressResult = JSON.stringify({ nodes: store.graph.order, edges: store.graph.size, addMs,
        frames: times.length, medianFrameMs: intervals[Math.floor(intervals.length / 2)], p95FrameMs: intervals[Math.floor(intervals.length * 0.95)] });
    });
  }, 1000);
}
