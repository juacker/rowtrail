import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { GraphStore } from '../graph/store';
import { strings } from '../i18n/strings';

export function GraphCanvas({ store }: { store: GraphStore }) {
  const host = useRef<HTMLDivElement>(null);
  const [unavailable, setUnavailable] = useState(false);
  const empty = useSyncExternalStore(store.subscribe, () => store.graph.order === 0);
  useEffect(() => {
    let disposed = false;
    let cleanup: (() => void) | undefined;
    async function attach() {
      try {
        if (typeof WebGLRenderingContext === 'undefined') throw new Error('WebGL unavailable');
        const { mountGraph } = await import('../graph/renderer');
        if (!disposed && host.current) cleanup = mountGraph(host.current, store);
      } catch {
        if (!disposed) setUnavailable(true);
      }
    }
    void attach();
    return () => { disposed = true; cleanup?.(); };
  }, [store]);
  return (
    <section className="graph-canvas" aria-label={strings.canvas.title} data-testid="graph-canvas">
      <div className="graph-surface" ref={host} />
      {(empty || unavailable) && <p className="graph-hint muted" role="status">{unavailable ? strings.canvas.unavailable : strings.canvas.hint}</p>}
    </section>
  );
}
