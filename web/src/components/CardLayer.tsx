import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { CameraState } from 'sigma/types';
import type { Schema } from '../api';
import type { CardBox, mountGraph } from '../graph/renderer';
import { cardBudget, cardSpacing, cardTier, chipSpacing, type Tier } from '../graph/card-tier';
import type { Explorer } from '../graph/explore';
import { minimumSpacing, type CanvasNode, type GraphStore, type RowNode } from '../graph/store';
import { panFromCards } from './card-drag';
import { closeCard, createFocusHandoff, type FocusHandoff } from './card-focus';
import type { SchemaIndex } from './card-relations';
import { GroupCard } from './group-card';
import { RowCard } from './row-card';

/** `open` lists which rows of a group are open as cards, since closing one changes no group attribute. */
interface Card { id: string; node: CanvasNode; open: boolean[]; selected: boolean }
interface Snapshot { tier: Tier; cards: Card[]; compact?: ReturnType<Props['view']['compactLayout']> }
interface Props { view: ReturnType<typeof mountGraph>; store: GraphStore; schema: Schema; explorer: Explorer | null }
const units = 64;
// Cards hang below their node, so a node somewhat above the view can still show its card.
const cardOverhang = 480;

function sameCard(card: Card, other?: Card, ignorePosition = false) {
  if (!other || card.id !== other.id || card.selected !== other.selected || card.open.join() !== other.open.join()) return false;
  const keys = Object.keys(card.node) as (keyof CanvasNode)[];
  return keys.length === Object.keys(other.node).length && keys.every(key => (ignorePosition && (key === 'x' || key === 'y')) || card.node[key] === other.node[key]);
}

// Lets a scrollable list inside a card take the wheel until it reaches its end.
function scrollsInside(target: EventTarget | null, deltaY: number) {
  let el = target instanceof Element ? target.closest<HTMLElement>('[data-scroll], .card-body') : null;
  while (el) {
    if (deltaY < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true;
    el = el.parentElement?.closest<HTMLElement>('[data-scroll], .card-body') ?? null;
  }
  return false;
}

function focusGraphOnRemoval(anchor: HTMLDivElement | null) {
  if (!anchor) return;
  return () => {
    if (anchor.contains(document.activeElement)) anchor.closest<HTMLElement>('.graph-canvas')?.focus({ preventScroll: true });
  };
}

export function CardLayer({ view, store, schema, explorer }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const handoff = useRef<FocusHandoff | null>(null);
  // Each full card's extent from its node, kept once it leaves the screen: a card keeps its size on screen at any zoom.
  const boxes = useRef(new Map<string, CardBox>());
  function measure(anchor: Element, node: CanvasNode) {
    const card = anchor.firstElementChild, title = card?.querySelector('.row-title');
    if (!(anchor instanceof HTMLElement) || !anchor.dataset.cardId || !card || !title) return;
    const at = anchor.getBoundingClientRect(), box = card.getBoundingClientRect();
    boxes.current.set(anchor.dataset.cardId, { left: box.left - at.left, right: box.right - at.left, top: box.top - at.top,
      bottom: box.bottom - at.top, title: title.getBoundingClientRect().bottom - at.top,
      group: node.kind === 'group' ? new WeakRef(node.group) : undefined });
  }
  /** Brings a focused control into view once the camera move under way settles, unless newer input moves the camera. */
  const keepInView = useRef<((target: HTMLElement) => void) | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot>({ tier: 'dot', cards: [] });
  // The snapshot React last committed to the DOM.
  const committed = useRef<Snapshot | null>(null);
  useLayoutEffect(() => {
    const layer = host.current;
    if (!layer) return;
    const { renderer, moving } = view;
    const focus = createFocusHandoff(store, layer, (live, done) => { stay(live, done); });
    handoff.current = focus;
    view.cameraInput(focus.cameraInput);
    const camera = renderer.getCamera();
    // The camera state the cards were last drawn for, and the on-screen grid spacing then.
    let drawn = camera.getState();
    let drawnSpacing = 0;
    let last: Snapshot = { tier: 'dot', cards: [] };
    // The snapshot last sent to React, while it may not be in the DOM yet.
    let sent: Snapshot | null = null;
    const draw = () => {
      drawn = camera.getState();
      const origin = renderer.graphToViewport({ x: 0, y: 0 });
      const spacing = renderer.graphToViewport({ x: minimumSpacing, y: 0 }).x - origin.x;
      drawnSpacing = spacing;
      const compact = view.compactLayout();
      const tier = cardTier(spacing, last.tier);
      if (!compact && !last.compact && tier === 'dot' && last.tier === 'dot') return;
      const cards: Card[] = [];
      if (tier !== 'dot' || compact) {
        const scale = spacing / (minimumSpacing * units);
        layer.style.transform = `matrix(${scale},0,0,${scale},${origin.x},${origin.y})`;
        layer.style.setProperty('--card-inverse', String(1 / scale));
        const { width, height } = renderer.getDimensions();
        const pad = tier === 'card' || compact ? 108 : 40;
        const padTop = tier === 'card' || compact ? cardOverhang : pad;
        const ids = new Set<string>();
        // The card of a control activated from the keyboard stays until the camera settles, so focus is not lost with it.
        const held = focus.holding();
        const add = (id?: string | null, mounted?: Element | null) => {
          if (!id || ids.has(id) || !store.graph.hasNode(id) || cards.length >= cardBudget) return;
          if (tier === 'dot' && !compact?.left.has(id)) return;
          const node = store.graph.getNodeAttributes(id);
          const point = renderer.graphToViewport(node);
          if (compact && !compact.left.has(id) && (point.x < 0 || point.x > width || point.y < 0 || point.y > height) && !onCanvas(mounted)) return;
          const away = point.x < -pad || point.x > width + pad || point.y < -padTop || point.y > height + pad;
          if (away && id !== held && !onCanvas(mounted)) return;
          ids.add(id);
          const open = node.kind === 'group' ? node.group.opened.map(row => row !== undefined && store.graph.hasNode(row)) : [];
          cards.push({ id, node: { ...node }, open, selected: id === store.selected });
        };
        // A card already shown stays while any of it is on the canvas, however far a tall card hangs from its node;
        // only cards whose node is out of range are measured. The one holding focus goes first.
        const active = document.activeElement?.closest<HTMLElement>('[data-card-id]');
        if (active && layer.contains(active)) add(active.dataset.cardId, active.firstElementChild);
        add(store.selected);
        if (compact) for (const id of compact.left.keys()) add(id);
        for (const anchor of layer.children) {
          if (anchor instanceof HTMLElement) add(anchor.dataset.cardId, anchor.firstElementChild);
        }
        const left = Math.ceil((-pad - origin.x) / spacing), right = Math.floor((width + pad - origin.x) / spacing);
        const bottom = Math.ceil((origin.y - height - pad) / spacing), top = Math.floor((origin.y + padTop) / spacing);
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
      if (compact === last.compact && tier === last.tier && cards.length === last.cards.length && cards.every((c, i) => sameCard(c, last.cards[i]))) return;
      const wasDot = last.tier === 'dot';
      last = { tier, cards, compact };
      sent = last;
      setSnapshot(last);
      if (wasDot !== (tier === 'dot')) renderer.setSettings({ hideEdgesOnMove: tier === 'dot', renderLabels: tier === 'dot' });
    };
    const onCanvas = (card?: Element | null) => {
      if (!card) return false;
      const box = card.getBoundingClientRect(), canvas = renderer.getContainer().getBoundingClientRect();
      return box.right > canvas.left && box.left < canvas.right && box.bottom > canvas.top && box.top < canvas.bottom;
    };
    const wheel = (event: WheelEvent) => {
      if (scrollsInside(event.target, event.deltaY)) return;
      event.preventDefault();
      renderer.getCanvases().mouse?.dispatchEvent(new WheelEvent('wheel', event));
    };
    // The canvas clips instead of scrolling, so a keyboard user needs the camera to bring the focused control into view:
    // when it gains focus, and when its card changes size around it while it keeps focus.
    let frame = 0;
    // The camera state that last showed the focused control; once the user moves the camera, a resize leaves it alone.
    let shown: CameraState | null = null;
    const same = (a: CameraState, b: CameraState) => a.x === b.x && a.y === b.y && a.ratio === b.ratio;
    let stop = () => {};
    /**
     * Brings the control `pick` returns into view once the camera and the cards have settled; `after` runs then. With
     * `hold`, a camera move that replaces the one under way is waited for too, and `pick` decides whether to reveal.
     */
    const schedule = (pick: () => HTMLElement | null, after?: () => void, hold = false) => {
      stop();
      // Waits until the browser has scrolled any list inside the card to the control, and until the camera move
      // under way now has ended and the cards are drawn where it ended, in the DOM. Sigma gives each animation its own callback,
      // kept until after its last update, so an update under any other callback is a newer move, animated or not,
      // and wins over the reveal.
      const move = camera.animationCallback;
      let moved = false;
      const watch = () => { if (move === undefined || camera.animationCallback !== move) moved = true; };
      const end = () => {
        cancelAnimationFrame(frame);
        camera.off('updated', watch);
        stop = () => {};
        after?.();
      };
      const reveal = () => {
        const target = moved && !hold ? null : pick();
        const settled = !camera.isAnimated() && moving.size === 0 && same(camera.getState(), drawn)
          && (sent === null || committed.current === sent);
        if (!settled && (target || (!moved && !hold))) {
          frame = requestAnimationFrame(reveal);
          return;
        }
        end();
        if (!target) return;
        const article = target.closest('article');
        const framed = article?.matches('.group-card, [data-compact] article, [data-history] [data-selected=true]')
          || target.matches('.row-actions [aria-label]');
        if (framed) {
          // The details panel can shrink the list after the browser scrolled to the focused row.
          let region = target.parentElement?.closest<HTMLElement>('[data-scroll], .card-body');
          while (region) {
            const item = target.getBoundingClientRect(), box = region.getBoundingClientRect();
            if (item.top < box.top) region.scrollTop -= box.top - item.top;
            else if (item.bottom > box.bottom) region.scrollTop += item.bottom - box.bottom;
            region = region.parentElement?.closest<HTMLElement>('[data-scroll], .card-body');
          }
        }
        const anchor = article?.closest<HTMLElement>('[data-card-id]');
        const id = anchor?.dataset.cardId;
        const neighbors = id && store.graph.hasNode(id) && (article?.matches('.group-card') || target.closest('.row-actions'))
          ? store.graph.neighbors(id) : [];
        const nearby = Array.from(layer.children).filter(el => el instanceof HTMLElement && neighbors.includes(el.dataset.cardId ?? ''))
          .flatMap(el => el.firstElementChild ? [el.firstElementChild.getBoundingClientRect()] : []);
        view.reveal(target.getBoundingClientRect(), framed ? article?.getBoundingClientRect() : undefined, framed ? nearby : []);
        shown = camera.getState();
      };
      camera.on('updated', watch);
      frame = requestAnimationFrame(reveal);
      stop = end;
    };
    const unsubscribe = store.subscribe(event => {
      if (event.type !== 'focus') return;
      layer.toggleAttribute('data-history', !!(event.command && event.showCard));
      if (!event.command || !event.showCard) return;
      const [id] = event.nodes;
      if (id) schedule(() => layer.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(id)}"] .row-title`));
    });
    // Focus in the card of an action under way is brought into view by `stay` once that action settles.
    const waiting = (target: HTMLElement) => {
      const held = focus.holding();
      return held !== undefined && target.closest<HTMLElement>('[data-card-id]')?.dataset.cardId === held;
    };
    const focused = (target: HTMLElement) => () => target.isConnected && target === document.activeElement ? target : null;
    /** The card control with keyboard focus, if any. */
    const keyboardFocus = () => {
      const target = document.activeElement;
      return target instanceof HTMLElement && layer.contains(target) && target.matches(':focus-visible') ? target : null;
    };
    // After an action from the keyboard that left focus in the held card, such as rows opened in place: the control
    // focused there once the camera has settled, the opener or, when the opener went away, the card's title. Input that
    // moves the camera, other than selecting the held card, ends the action and so the reveal.
    const stay = (live: () => boolean, done: () => void) => {
      schedule(() => {
        const target = document.activeElement;
        return live() && target instanceof HTMLElement && waiting(target) ? target : null;
      }, done, true);
    };
    // A canvas that resizes while a card holds keyboard focus, as when a selection changes the details panel on a
    // phone, may clip the focused control, and once smaller may show the cards as chips or dots and remove that card
    // with focus: the camera zooms in only to keep the cards as they were and brings the focused control back into
    // view, unless pointer input, a press, wheel, drag or pinch on the canvas or a click or tap, came after the last
    // keyboard action. A camera move of ours under way, such as a fit, still ends in the tier it was heading for. The
    // card of an action under way is brought into view by `stay`.
    const keepTier = () => {
      const target = keyboardFocus();
      if (!target || last.compact || last.tier === 'dot') return;
      const state = camera.getState();
      const spacing = view.spacing(state);
      const entry = last.tier === 'card' ? cardSpacing : chipSpacing;
      const now = cardTier(spacing, last.tier) !== last.tier && spacing < entry ? spacing / entry : 1;
      let ending = now;
      const destination = view.destination();
      if (destination !== null && drawnSpacing > 0) {
        // On-screen spacing shrinks in proportion as the ratio grows, so the last drawing gives the spacing the move
        // was heading for before the resize.
        const heading = drawnSpacing * drawn.ratio / destination;
        const arriving = view.spacing({ ...state, ratio: destination * now });
        if (arriving < heading && cardTier(arriving, last.tier) !== cardTier(heading, last.tier)) ending = now * arriving / heading;
      }
      if (!(now !== 1 || ending !== now ? view.rescale(now, ending) : view.keyboard())) return;
      if (!waiting(target)) schedule(focused(target));
    };
    let observed: Element | null = null;
    const observe = (target: Element) => {
      const card = target.closest('article');
      if (card === observed) return;
      resized.disconnect();
      observed = card;
      if (card) resized.observe(card);
    };
    const resized = new ResizeObserver(() => {
      const target = keyboardFocus();
      if (!target || waiting(target)) return;
      if (shown && !camera.isAnimated() && same(camera.getState(), shown)) schedule(focused(target));
    });
    const focusin = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) || !target.matches(':focus-visible')) return;
      shown = null;
      observe(target);
      if (!waiting(target)) schedule(focused(target));
    };
    // A key pressed on the focused control may change its card; keep the control in view from where the camera is now.
    // The control may have been focused by the pointer, so its card is observed from here too.
    const keydown = (event: KeyboardEvent) => {
      if (event.target instanceof Element) observe(event.target);
      if (!camera.isAnimated()) shown = camera.getState();
    };
    keepInView.current = (target) => { if (!waiting(target)) schedule(focused(target)); };
    layer.addEventListener('wheel', wheel, { passive: false });
    const stopPanning = panFromCards(layer, () => renderer.getCanvases().mouse);
    layer.addEventListener('focusin', focusin);
    layer.addEventListener('keydown', keydown);
    renderer.on('resize', keepTier);
    renderer.on('afterRender', draw);
    view.deferFraming(() => keyboardFocus() !== null);
    const measureMounted = () => {
      if (committed.current?.tier === 'card' && !committed.current.compact) {
        committed.current.cards.forEach((card, i) => {
          const anchor = layer.children[i];
          // Neighborhood focus selects its source before React commits it. The layout effect measures that change.
          if (anchor && card.selected === (store.selected === card.id)) measure(anchor, card.node);
        });
      }
      return boxes.current;
    };
    view.measureCards(measureMounted);
    renderer.on('resize', measureMounted);
    renderer.scheduleRender();
    return () => {
      layer.removeEventListener('wheel', wheel);
      unsubscribe();
      stopPanning();
      layer.removeEventListener('focusin', focusin);
      layer.removeEventListener('keydown', keydown);
      resized.disconnect();
      stop();
      renderer.off('resize', keepTier);
      renderer.off('resize', measureMounted);
      renderer.off('afterRender', draw);
      view.deferFraming(() => false);
      view.measureCards(() => new Map());
      view.cameraInput(() => {});
      focus.dispose();
      handoff.current = null;
      keepInView.current = null;
    };
  }, [store, view]);
  useLayoutEffect(() => {
    const previous = committed.current;
    committed.current = snapshot;
    if (snapshot.tier === 'card' && !snapshot.compact && host.current) {
      const prior = new Map(previous?.tier === 'card' && !previous.compact ? previous.cards.map(card => [card.id, card]) : []);
      // A newly visible neighbor does not change the extents of the cards already on screen.
      snapshot.cards.forEach((card, i) => {
        const anchor = host.current?.children[i];
        if (anchor && !sameCard(card, prior.get(card.id), true)) measure(anchor, card.node);
      });
      view.cardsMeasured();
    }
    handoff.current?.rendered();
  }, [snapshot, view]);
  function opening(action: (current: () => boolean, follows: () => boolean) => unknown, byPointer: boolean) {
    if (handoff.current) handoff.current.run(action, byPointer);
    else void action(() => true, () => true);
  }
  const index = useMemo<SchemaIndex>(() => ({
    entities: new Map(schema.entities.map(entity => [entity.id, entity])),
    relations: new Map(schema.relations.map(relation => [relation.id, relation])),
  }), [schema]);
  function cardFor({ id, node, open, selected }: Card) {
    const full = snapshot.tier === 'card' || !!snapshot.compact?.left.has(id);
    const common = {
      select: () => store.select(id, { preserveZoom: true }), toggle: () => store.toggleCollapsed(id), close: () => { closeCard(store, host.current, id); },
      // As when opening a relation, a fit from the keyboard keeps a card to focus and the focused control in view.
      focus: (byPointer: boolean) => {
        const target = document.activeElement;
        store.focusNeighborhood(id, byPointer ? {} : { keepCards: true });
        if (!byPointer && target instanceof HTMLElement) keepInView.current?.(target);
      },
    };
    if (node.kind === 'group') {
      return <GroupCard node={node} index={index} open={open} full={full} selected={selected} actions={{
        ...common, more: () => void explorer?.loadMore(id), open: (row, byPointer) => { opening(() => explorer?.openGroupRow(id, row, byPointer ? {} : { keepCards: true }), byPointer); },
      }} />;
    }
    const relations = () => { explorer?.relations(id).catch(() => undefined); };
    return <RowCard node={node} entity={index.entities.get(node.row.entity)} index={index} full={full} selected={selected} actions={{
      ...common,
      details: () => {
        if (store.update<RowNode>(id, 'row', { details: !node.details }) && !node.details) relations();
      },
      retryRelations: relations,
      open: (group, byPointer) => {
        // A card opens one relation at a time; an activation the explorer refuses must not supersede the open under way.
        const card = store.graph.hasNode(id) ? store.graph.getNodeAttributes(id) : undefined;
        if (card?.kind === 'row' && card.opening !== undefined) return;
        const kind = index.relations.get(group.relation)?.kind ?? 'inferred';
        const target = index.entities.get(group.target_entity)?.display_name ?? group.target_entity;
        // Fitting the new rows must not leave a keyboard user with no card to focus.
        opening((current, follows) => explorer?.openRelation(id, { group, kind, entityLabel: target }, byPointer ? {} : { keepCards: true }, current, follows), byPointer);
      },
    }} />;
  }
  return <div ref={host} className="card-layer" data-tier={snapshot.tier} data-compact={snapshot.compact ? true : undefined}
    style={snapshot.compact ? { '--compact-width': `${snapshot.compact.width}px`, '--compact-height': `${snapshot.compact.height}px` } as CSSProperties : undefined}>
    {snapshot.cards.map(card => <div key={card.id} ref={focusGraphOnRemoval} data-card-id={card.id} className="row-anchor"
      style={{ left: card.node.x * units, top: -card.node.y * units, '--entity-color': card.node.color, '--compact-left': `${snapshot.compact?.left.get(card.id) ?? -104}px` } as CSSProperties}>
      {cardFor(card)}
    </div>)}
  </div>;
}
