import { MultiDirectedGraph } from 'graphology';
import type { Direction, Relation, RelationKind, RowRef } from '../api';

export interface Point { x: number; y: number }
export interface RowNode extends Point { row: RowRef; label: string; target: Point; color: string; size: number }
export interface RelationEdge { relation: string; kind: RelationKind; color: string; size: number }
type ViewEvent = { type: 'selection' | 'hover' | 'content' } | { type: 'focus'; nodes: string[] };
const origin = { x: 0, y: 0 };
const palette = ['#70abff', '#64d5b1', '#eca46d', '#cc91ee', '#e88da5', '#e4ca72'];

function entityColor(entity: string) {
  let hash = 0;
  for (const char of entity) hash = (Math.imul(31, hash) + char.charCodeAt(0)) >>> 0;
  return palette[hash % palette.length]!;
}

// A square spiral enumerates every lattice point once, nearest rings first.
function* cells(center: Point): Generator<Point> {
  let { x, y } = center;
  let dx = 1, dy = 0;
  yield { x, y };
  for (let length = 1; ; length++) {
    for (let side = 0; side < 2; side++) {
      for (let step = 0; step < length; step++) {
        x += dx;
        y += dy;
        yield { x, y };
      }
      [dx, dy] = [-dy, dx];
    }
  }
}

// Interleave the base-four digits as binary fractions on the two axes. Each
// slot has a unique offset within its cell, including slot zero at the centre.
function slotPosition(cell: Point, slot: number): Point {
  let x = 0, y = 0;
  for (let weight = 0.5; slot > 0; weight /= 2, slot = Math.floor(slot / 4)) {
    x += (slot % 2) * weight;
    y += (Math.floor(slot / 2) % 2) * weight;
  }
  return { x: cell.x + (x >= 0.5 ? x - 1 : x), y: cell.y + (y >= 0.5 ? y - 1 : y) };
}

function canonicalKey(_field: string, value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

export class GraphStore {
  readonly graph = new MultiDirectedGraph<RowNode, RelationEdge>();
  selected: string | null = null;
  hovered: string | null = null;
  private anonymous = 0;
  private occupied = new Map<string, { allocated: number; free: Point[] }>();
  private placements = new Map<string | undefined, Generator<Point>>();
  private listeners = new Set<(event: ViewEvent) => void>();

  subscribe = (listener: (event: ViewEvent) => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private emit(event: ViewEvent) { this.listeners.forEach((listen) => listen(event)); }

  private insert(row: RowRef, parent?: string) {
    const id = row.key === null ? `anonymous:${++this.anonymous}` : JSON.stringify([row.entity, row.key], canonicalKey);
    if (this.graph.hasNode(id)) {
      this.graph.mergeNodeAttributes(id, { row, label: row.label });
      return id;
    }
    const anchor = parent === undefined ? undefined : this.graph.getNodeAttributes(parent);
    let positions = this.placements.get(parent);
    if (!positions) {
      positions = cells(anchor ? { x: Math.round(anchor.target.x), y: Math.round(anchor.target.y) } : origin);
      if (anchor) positions.next(); // Start adjacent to the parent.
      this.placements.set(parent, positions);
    }
    const cell = positions.next().value as Point;
    const key = `${cell.x},${cell.y}`;
    let bucket = this.occupied.get(key);
    if (!bucket) {
      bucket = { allocated: 0, free: [] };
      this.occupied.set(key, bucket);
    }
    const target = bucket.free.pop() ?? slotPosition(cell, bucket.allocated++);
    this.graph.addNode(id, { x: anchor?.x ?? target.x, y: anchor?.y ?? target.y, target, row, label: row.label, color: entityColor(row.entity), size: 8 });
    return id;
  }

  addRow(row: RowRef, parent?: string) {
    const id = this.insert(row, parent);
    this.select(id);
    return id;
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

  select(id: string | null) {
    if (id !== null && !this.graph.hasNode(id)) return;
    this.selected = id;
    this.emit({ type: 'selection' });
    if (id !== null) this.focus(id);
  }

  hover(id: string | null) {
    if (id === this.hovered || (id !== null && !this.graph.hasNode(id))) return;
    this.hovered = id;
    this.emit({ type: 'hover' });
  }

  focus(id: string) { if (this.graph.hasNode(id)) this.emit({ type: 'focus', nodes: [id] }); }
  fit() { this.emit({ type: 'focus', nodes: this.graph.nodes() }); }

  remove(id: string) {
    if (!this.graph.hasNode(id)) return;
    const target = this.graph.getNodeAttribute(id, 'target');
    this.graph.dropNode(id);
    const key = `${Math.round(target.x)},${Math.round(target.y)}`;
    const bucket = this.occupied.get(key)!;
    bucket.free.push(target);
    if (bucket.free.length === bucket.allocated) this.occupied.delete(key);
    this.placements.delete(id);
    if (this.selected === id) this.select(null);
    if (this.hovered === id) this.hover(null);
    this.emit({ type: 'content' });
  }

  clear() {
    this.graph.clear();
    this.placements.clear();
    this.occupied.clear();
    this.hover(null);
    this.select(null);
  }
}
