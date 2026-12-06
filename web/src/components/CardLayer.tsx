import { useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { Entity, RowRef } from '../api';
import type { mountGraph } from '../graph/renderer';
import { cardBudget, cardTier, type Tier } from '../graph/card-tier';
import { minimumSpacing, type GraphStore } from '../graph/store';
import { RowCard } from './row-card';

interface Card { id: string; row: RowRef; x: number; y: number; color: string; collapsed: boolean; selected: boolean }
interface Snapshot { tier: Tier; cards: Card[] }
interface Props { view: ReturnType<typeof mountGraph>; store: GraphStore; entities: Entity[] }
const units = 64;

function sameCard(card: Card, other?: Card) {
  return other && card.id === other.id && card.row === other.row && card.x === other.x && card.y === other.y &&
    card.collapsed === other.collapsed && card.selected === other.selected && card.color === other.color;
}

function focusGraphOnRemoval(anchor: HTMLDivElement | null) {
  if (!anchor) return;
  return () => {
    if (anchor.contains(document.activeElement)) anchor.closest<HTMLElement>('.graph-canvas')?.focus({ preventScroll: true });
  };
}

export function CardLayer({ view, store, entities }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const [snapshot, setSnapshot] = useState<Snapshot>({ tier: 'dot', cards: [] });
  useLayoutEffect(() => {
    const layer = host.current;
    if (!layer) return;
    const { renderer, moving } = view;
    let last: Snapshot = { tier: 'dot', cards: [] };
    const draw = () => {
      const origin = renderer.graphToViewport({ x: 0, y: 0 });
      const spacing = renderer.graphToViewport({ x: minimumSpacing, y: 0 }).x - origin.x;
      const tier = cardTier(spacing, last.tier);
      if (tier === 'dot' && last.tier === 'dot') return;
      const cards: Card[] = [];
      if (tier !== 'dot') {
        const scale = spacing / (minimumSpacing * units);
        layer.style.transform = `matrix(${scale},0,0,${scale},${origin.x},${origin.y})`;
        layer.style.setProperty('--card-inverse', String(1 / scale));
        const { width, height } = renderer.getDimensions();
        const pad = tier === 'card' ? 108 : 40;
        const ids = new Set<string>();
        const add = (id?: string | null) => {
          if (!id || ids.has(id) || !store.graph.hasNode(id) || cards.length >= cardBudget) return;
          const node = store.graph.getNodeAttributes(id);
          const point = renderer.graphToViewport(node);
          if (point.x < -pad || point.x > width + pad || point.y < -pad || point.y > height + pad) return;
          ids.add(id);
          cards.push({ id, row: node.row, x: node.x, y: node.y, color: node.color, collapsed: !!node.collapsed, selected: id === store.selected });
        };
        const active = document.activeElement?.closest<HTMLElement>('[data-card-id]');
        add(layer.contains(active ?? null) ? active?.dataset.cardId : null);
        add(store.selected);
        const left = Math.ceil((-pad - origin.x) / spacing), right = Math.floor((width + pad - origin.x) / spacing);
        const bottom = Math.ceil((origin.y - height - pad) / spacing), top = Math.floor((origin.y + pad) / spacing);
        for (let y = top; y >= bottom && cards.length < cardBudget; y--) {
          for (let x = left; x <= right && cards.length < cardBudget; x++) add(store.nodeAtCell(x, y));
        }
        for (const id of moving.keys()) {
          if (cards.length >= cardBudget) break;
          add(id);
        }
      }
      // Keep keyed DOM nodes in a stable order when selection or focus changes priority.
      cards.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      if (tier === last.tier && cards.length === last.cards.length && cards.every((c, i) => sameCard(c, last.cards[i]))) return;
      const wasDot = last.tier === 'dot';
      last = { tier, cards };
      setSnapshot(last);
      if (wasDot !== (tier === 'dot')) renderer.setSettings({ hideEdgesOnMove: tier === 'dot', renderLabels: tier === 'dot' });
    };
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      renderer.getCanvases().mouse?.dispatchEvent(new WheelEvent('wheel', event));
    };
    layer.addEventListener('wheel', wheel, { passive: false });
    renderer.on('afterRender', draw);
    renderer.scheduleRender();
    return () => {
      layer.removeEventListener('wheel', wheel);
      renderer.off('afterRender', draw);
    };
  }, [store, view]);
  function close(id: string) {
    const layer = host.current;
    if (layer?.contains(document.activeElement)) {
      const next = Array.from(layer.querySelectorAll<HTMLButtonElement>('.row-title'))
        .find(button => button.closest<HTMLElement>('[data-card-id]')?.dataset.cardId !== id);
      (next ?? layer.parentElement)?.focus({ preventScroll: true });
    }
    store.remove(id);
  }
  const byId = new Map(entities.map(entity => [entity.id, entity]));
  return <div ref={host} className="card-layer" data-tier={snapshot.tier}>
    {snapshot.cards.map(card => <div key={card.id} ref={focusGraphOnRemoval} data-card-id={card.id} className="row-anchor"
      style={{ left: card.x * units, top: -card.y * units, '--entity-color': card.color } as CSSProperties}>
      <RowCard row={card.row} entity={byId.get(card.row.entity)} full={snapshot.tier === 'card'} collapsed={card.collapsed}
        selected={card.selected} onSelect={() => store.select(card.id, { preserveZoom: true })} onToggle={() => store.toggleCollapsed(card.id)}
        onClose={() => close(card.id)} />
    </div>)}
  </div>;
}
