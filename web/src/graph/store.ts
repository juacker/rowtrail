import { Placement } from './placement.ts';
import { MultiDirectedGraph } from 'graphology';
import { strings } from '../i18n/strings';
import type { Direction, NeighborGroup, Relation, RelationKind, RowKey, RowRef, SearchHit } from '../api';

export interface Point { x: number; y: number }
/** `retry` marks a load started from a failed one, so its retry control stays in place. */
export type RelationsState = { status: 'loading'; retry?: boolean } | { status: 'ready'; groups: NeighborGroup[] } | { status: 'error'; message: string };
interface NodeBase extends Point {
  label: string; target: Point; color: string; size: number; collapsed?: boolean;
  /** Distinguishes a card from an earlier card with the same ID that was closed. */
  instance: number;
}
export interface RowNode extends NodeBase {
  kind: 'row'; row: RowRef; details?: boolean; relations?: RelationsState;
  /** `relationKey` of the relation being opened, and the last failure to open one. */
  opening?: string; openError?: string;
}
/** The rows of one relation from one row, paged into a single card. */
export interface Group {
  source: { entity: string; key: RowKey; label: string };
  relation: string; relationKind: RelationKind; direction: Direction; entity: string;
  /** Display name of `entity`. */
  entityLabel: string;
  /** -1 while the count is unknown. */
  total: number; rows: RowRef[];
  /** Node ID of each row opened as its own card, by index in `rows`. */
  opened: (string | undefined)[];
  status: 'idle' | 'loading' | 'error'; error?: string; done: boolean;
}
export interface GroupNode extends NodeBase { kind: 'group'; group: Group }
export type CanvasNode = RowNode | GroupNode;
/** The entity a node's rows belong to: its own row's, or a group's related rows'. */
export function nodeEntity(node: CanvasNode) { return node.kind === 'row' ? node.row.entity : node.group.entity; }
export interface RelationEdge { relation: string; kind: RelationKind; color: string; size: number }
/**
 * `keepCards` marks a camera move that a keyboard relation open started, which a press on the canvas ends; a fit it
 * marks zooms out no further than cards still show at least as chips, so a keyboard user keeps a target. `showCard`
 * frames a search hit so its full card shows.
 */
export interface FocusOptions { preserveZoom?: boolean; keepCards?: boolean; showCard?: boolean }
/**
 * `command` marks a camera move the user asked for as such (fit, history, neighbourhood): it supersedes a camera move an
 * earlier action still has to make, and, unless `showCard`, frames the cards themselves rather than their nodes.
 */
type ViewEvent = { type: 'selection' | 'hover' | 'content' | 'data' } | ({ type: 'focus'; nodes: string[]; command?: boolean; neighborhood?: boolean } & FocusOptions);
const origin = { x: 0, y: 0 };
const palette = ['#70abff', '#64d5b1', '#eca46d', '#cc91ee', '#e88da5', '#e4ca72'];

export function entityColor(entity: string) {
  let hash = 0;
  for (const char of entity) hash = (Math.imul(31, hash) + char.charCodeAt(0)) >>> 0;
  return palette[hash % palette.length]!;
}

const nodeSize = 8;
// Graph units per cell for an 8px marker at neighbourhood zoom (camera ratios
// 1–3). Fit can zoom farther out, so screen-space separation then decreases.
export const minimumSpacing = nodeSize / 2;
const historyLimit = 100;

export function relationKey(relation: string, direction: Direction) { return JSON.stringify([relation, direction]); }

function edgeStyle(kind: RelationKind) {
  return { kind, color: kind === 'fk' ? '#88a9cf' : '#c89762', size: kind === 'fk' ? 2 : 1 };
}

function canonicalKey(_field: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function keyedId(entity: string, key: object) { return JSON.stringify([entity, key], canonicalKey); }

export class GraphStore {
  readonly graph = new MultiDirectedGraph<CanvasNode, RelationEdge>();
  selected: string | null = null;
  /** Whether the selection asked to show its full card, kept for a canvas that mounts later. */
  selectedAsCard = false;
  hovered: string | null = null;
  /** Changes whenever a node is added or removed. */
  version = 0;
  private anonymous = 0;
  private instances = 0;
  private hits = new WeakMap<SearchHit, string>();
  private placement = new Placement();
  private listeners = new Set<(event: ViewEvent) => void>();
  /** Cards selected in order, oldest first, and the position of the current one. */
  private trail: string[] = [];
  private step = -1;

  subscribe = (listener: (event: ViewEvent) => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private emit(event: ViewEvent) { this.listeners.forEach((listen) => listen(event)); }

  private place(id: string, parent?: string) {
    const anchor = parent === undefined ? undefined : this.graph.getNodeAttributes(parent);
    const center = anchor?.target ?? origin;
    const cell = this.placement.take({ x: center.x / minimumSpacing, y: center.y / minimumSpacing }, id);
    const target = { x: cell.x * minimumSpacing, y: cell.y * minimumSpacing };
    return { x: anchor?.x ?? target.x, y: anchor?.y ?? target.y, target, size: nodeSize };
  }

  private insert(row: RowRef, parent?: string) {
    const id = row.key === null ? `anonymous:${++this.anonymous}` : keyedId(row.entity, row.key);
    if (this.graph.hasNode(id)) {
      this.graph.mergeNodeAttributes(id, { row, label: row.label });
      return id;
    }
    this.graph.addNode(id, { kind: 'row', row, label: row.label, color: entityColor(row.entity), instance: ++this.instances, ...this.place(id, parent) });
    this.version++;
    return id;
  }

  private connect(parent: string, child: string, relation: string, kind: RelationKind, direction: Direction) {
    const [from, to] = direction === 'outgoing' ? [parent, child] : [child, parent];
    const edge = JSON.stringify([relation, from, to]);
    if (!this.graph.hasEdge(edge)) this.graph.addEdgeWithKey(edge, from, to, { relation, ...edgeStyle(kind) });
  }

  addRow(row: RowRef, parent?: string) {
    const id = this.insert(row, parent);
    this.select(id);
    return id;
  }

  /**
   * Opens a search hit and selects its node. A keyless row has no identity beyond the hit object,
   * so the same hit reselects its node while it is open, and every other hit adds a new node.
   */
  openHit(hit: SearchHit) {
    const keyless = hit.row.key === null;
    const id = (keyless ? this.hitNode(hit) : null) ?? this.insert(hit.row);
    if (keyless) this.hits.set(hit, id);
    this.select(id, { showCard: true });
    return id;
  }

  /** The node currently showing a hit's row, if any. */
  hitNode(hit: SearchHit): string | null {
    const { entity, key } = hit.row;
    const id = key === null ? this.hits.get(hit) : keyedId(entity, key);
    return id !== undefined && this.graph.hasNode(id) ? id : null;
  }

  /** Opens rows of one relation as cards connected to `parent`, a keyed row or a group of that relation. */
  addRelated(parent: string, relation: Pick<Relation, 'id' | 'kind'>, direction: Direction, rows: RowRef[], focus: FocusOptions | false = {}) {
    if (!this.graph.hasNode(parent)) return [];
    const node = this.graph.getNodeAttributes(parent);
    if (node.kind === 'row' && node.row.key === null) return [];
    const nodes = rows.map((row) => {
      const id = this.insert(row, parent);
      this.connect(parent, id, relation.id, relation.kind, direction);
      return id;
    });
    this.emit({ type: 'content' });
    if (focus) this.emit({ type: 'focus', nodes: [parent, ...nodes], ...focus });
    return nodes;
  }

  /** Opens the group card for one relation of a keyed row and, unless `focus` is false, selects it with those options. */
  openGroup(parent: string, group: Omit<Group, 'opened' | 'status' | 'done'> & Partial<Pick<Group, 'done'>>, focus: FocusOptions | false = {}) {
    if (!this.graph.hasNode(parent)) return null;
    const id = JSON.stringify(['group', parent, group.relation, group.direction]);
    if (!this.graph.hasNode(id)) {
      this.graph.addNode(id, {
        kind: 'group', label: strings.canvas.groupLabel(group.total, group.entityLabel), color: entityColor(group.entity), instance: ++this.instances, ...this.place(id, parent),
        group: { done: false, ...group, opened: [], status: 'idle' },
      });
      this.version++;
      this.connect(parent, id, group.relation, group.relationKind, group.direction);
      this.emit({ type: 'content' });
    }
    if (focus) this.select(id, { ...focus, preserveZoom: true });
    return id;
  }

  /** Replaces part of a node's state. Nested values are replaced, never mutated, so views can compare them by identity. */
  update<T extends CanvasNode>(id: string, kind: T['kind'], patch: Partial<Omit<T, 'kind'>>) {
    if (!this.graph.hasNode(id) || this.graph.getNodeAttribute(id, 'kind') !== kind) return false;
    this.graph.mergeNodeAttributes(id, patch);
    this.emit({ type: 'data' });
    return true;
  }

  select(id: string | null, options?: FocusOptions) {
    if (id !== null && !this.graph.hasNode(id)) return;
    this.choose(id, !!options?.showCard);
    if (id !== null) this.focus(id, options);
  }

  private choose(id: string | null, asCard = false, record = true) {
    this.selected = id;
    this.selectedAsCard = id !== null && asCard;
    if (id !== null && record && this.trail[this.step] !== id) {
      this.trail = [...this.trail.slice(Math.max(0, this.step + 2 - historyLimit), this.step + 1), id];
      this.step = this.trail.length - 1;
    }
    this.emit({ type: 'selection' });
  }

  /** Selects a card and frames it with the cards it is connected to. */
  focusNeighborhood(id: string, options?: FocusOptions) {
    if (!this.graph.hasNode(id)) return;
    this.choose(id);
    this.emit({ type: 'focus', nodes: [id, ...this.graph.neighbors(id)], ...options, neighborhood: true, command: true });
  }

  /**
   * The selection history step `back` or forward of the current one whose card is still open. With no card selected,
   * or another one than the current step's, the current step itself counts as back.
   */
  private stepTo(back: boolean) {
    const away = this.selected !== this.trail[this.step];
    for (let i = back ? this.step - (away ? 0 : 1) : this.step + 1; i >= 0 && i < this.trail.length; i += back ? -1 : 1) {
      if (this.graph.hasNode(this.trail[i]!)) return i;
    }
    return -1;
  }

  canGo(back: boolean) { return this.stepTo(back) >= 0; }

  /** Selects the previous or next card of the selection history that is still open, and shows it as a full card. */
  go(back: boolean) {
    const step = this.stepTo(back);
    if (step < 0) return;
    this.step = step;
    const id = this.trail[step]!;
    this.choose(id, true, false);
    this.emit({ type: 'focus', nodes: [id], showCard: true, command: true });
  }

  hover(id: string | null) {
    if (id === this.hovered || (id !== null && !this.graph.hasNode(id))) return;
    this.hovered = id;
    this.emit({ type: 'hover' });
  }

  nodeAtCell(x: number, y: number) { return this.placement.at(x, y); }

  toggleCollapsed(id: string) {
    this.graph.updateNodeAttribute(id, 'collapsed', value => !value);
  }

  focus(id: string, options?: FocusOptions) { if (this.graph.hasNode(id)) this.emit({ type: 'focus', nodes: [id], ...options }); }
  fit() { if (this.graph.order > 0) this.emit({ type: 'focus', nodes: this.graph.nodes(), command: true }); }

  remove(id: string) {
    if (!this.graph.hasNode(id)) return;
    const target = this.graph.getNodeAttribute(id, 'target');
    this.graph.dropNode(id);
    this.version++;
    this.placement.release({ x: target.x / minimumSpacing, y: target.y / minimumSpacing });
    if (this.selected === id) this.select(null);
    if (this.hovered === id) this.hover(null);
    this.emit({ type: 'content' });
  }

  clear() {
    this.graph.clear();
    this.version++;
    this.placement = new Placement();
    this.trail = [];
    this.step = -1;
    this.hover(null);
    this.select(null);
  }
}
