import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Schema } from '../api';
import type { Explorer } from '../graph/explore';
import type { mountGraph } from '../graph/renderer';
import { CanvasControls } from './CanvasControls';
import { CardLayer } from './CardLayer';
import type { GraphStore } from '../graph/store';
import { strings } from '../i18n/strings';

export function GraphCanvas({ store, schema, explorer }: { store: GraphStore; schema: Schema; explorer: Explorer | null }) {
  const host = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);
  const tools = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<ReturnType<typeof mountGraph> | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const empty = useSyncExternalStore(store.subscribe, () => store.graph.order === 0);
  // A layout effect, so the renderer stops while React removes the canvas. A passive cleanup can run a frame later, and
  // a render Sigma scheduled before then measures the detached container and throws "Container has no width".
  useLayoutEffect(() => {
    let disposed = false;
    let cleanup: (() => void) | undefined;
    async function attach() {
      try {
        const { mountGraph } = await import('../graph/renderer');
        if (!disposed && host.current) {
          const mounted = mountGraph(host.current, store, () => tools.current?.getBoundingClientRect() ?? null);
          const controls = tools.current;
          const measure = () => {
            if (controls) section.current?.style.setProperty('--tools-bottom', `${controls.offsetTop + controls.offsetHeight}px`);
          };
          const resized = controls ? new ResizeObserver(measure) : null;
          if (controls) resized?.observe(controls);
          measure();
          cleanup = () => { resized?.disconnect(); mounted.dispose(); };
          setView(mounted);
        }
      } catch {
        if (!disposed) setUnavailable(true);
      }
    }
    void attach();
    return () => { disposed = true; cleanup?.(); };
  }, [store]);
  // The controls lie over the canvas but come before it in focus order, so Tab from a press on the canvas and
  // Shift+Tab from the details panel both reach the cards first.
  return (
    <div className="graph-frame">
      {!view?.probeOnly && <CanvasControls ref={tools} store={store} canvas={section} />}
      <section ref={section} tabIndex={-1} className="graph-canvas" aria-label={strings.canvas.title} data-testid="graph-canvas">
        <div className="graph-surface" ref={host} />
        {view && !view.probeOnly && <CardLayer view={view} store={store} schema={schema} explorer={explorer} />}
        {(empty || unavailable) && <p className="graph-hint muted" role="status">{unavailable ? strings.canvas.unavailable : strings.canvas.hint}</p>}
      </section>
    </div>
  );
}
