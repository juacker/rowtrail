import { Placement } from './placement.ts';
import { MultiDirectedGraph } from 'graphology';
import type { Direction, Relation, RelationKind, RowRef, SearchHit } from '../api';

export interface Point { x: number; y: number }
export interface RowNode extends Point { row: RowRef; label: string; target: Point; color: string; size: number; collapsed?: boolean }
export interface RelationEdge { relation: string; kind: RelationKind; color: string; size: number }
interface FocusOptions { preserveZoom?: boolean; showCard?: boolean }
type ViewEvent = { type: 'selection' | 'hover' | 'content' } | ({ type: 'focus'; nodes: string[] } & FocusOptions);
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

function canonicalKey(_field: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

function keyedId(entity: string, key: object) { return JSON.stringify([entity, key], canonicalKey); }

export class GraphStore {
  readonly graph = new MultiDirectedGraph<RowNode, RelationEdge>();
  selected: string | null = null;
  /** Whether the selection asked to show its full card, kept for a canvas that mounts later. */
  selectedAsCard = false;
  hovered: string | null = null;
  /** Changes whenever a node is added or removed. */
  version = 0;
  private anonymous = 0;
  private hits = new WeakMap<SearchHit, string>();
  private placement = new Placement();
  private listeners = new Set<(event: ViewEvent) => void>();

  subscribe = (listener: (event: ViewEvent) => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private emit(event: ViewEvent) { this.listeners.forEach((listen) => listen(event)); }

  private insert(row: RowRef, parent?: string) {
    const id = row.key === null ? `anonymous:${++this.anonymous}` : keyedId(row.entity, row.key);
    if (this.graph.hasNode(id)) {
      this.graph.mergeNodeAttributes(id, { row, label: row.label });
      return id;
    }
    const anchor = parent === undefined ? undefined : this.graph.getNodeAttributes(parent);
    const center = anchor?.target ?? origin;
    const cell = this.placement.take({ x: center.x / minimumSpacing, y: center.y / minimumSpacing }, id);
    const target = { x: cell.x * minimumSpacing, y: cell.y * minimumSpacing };
    this.graph.addNode(id, { x: anchor?.x ?? target.x, y: anchor?.y ?? target.y, target, row, label: row.label, color: entityColor(row.entity), size: nodeSize });
    this.version++;
    return id;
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

  addRelated(parent: string, relation: Pick<Relation, 'id' | 'kind'>, direction: Direction, rows: RowRef[]) {
    if (!this.graph.hasNode(parent) || this.graph.getNodeAttribute(parent, 'row').key === null) return [];
    const nodes = rows.map((row) => {
      const id = this.insert(row, parent);
      const [from, to] = direction === 'outgoing' ? [parent, id] : [id, parent];
      const edge = JSON.stringify([relation.id, from, to]);
      if (!this.graph.hasEdge(edge)) this.graph.addEdgeWithKey(edge, from, to, {
        relation: relation.id, kind: relation.kind, color: relation.kind === 'fk' ? '#88a9cf' : '#c89762', size: relation.kind === 'fk' ? 2 : 1,
      });
      return id;
    });
    this.emit({ type: 'content' });
    this.emit({ type: 'focus', nodes: [parent, ...nodes] });
    return nodes;
  }

  select(id: string | null, options?: FocusOptions) {
    if (id !== null && !this.graph.hasNode(id)) return;
    this.selected = id;
    this.selectedAsCard = id !== null && !!options?.showCard;
    this.emit({ type: 'selection' });
    if (id !== null) this.focus(id, options);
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
  fit() { this.emit({ type: 'focus', nodes: this.graph.nodes() }); }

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
    this.hover(null);
    this.select(null);
  }
}
