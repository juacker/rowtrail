import { expect, it, vi } from 'vitest';
import type { RowRef } from '../api';
import { GraphStore } from './store';

const row = (id: number): RowRef => ({ entity: 'people', key: { id }, label: String(id), row: {} });
const relation = { id: 'manager', kind: 'inferred' } as const;

it('reselects canonical composite keys, distinguishing entities, arrays, value types and anonymous rows', () => {
  const store = new GraphStore();
  const a = { ...row(1), key: { b: { x: 1, y: 2 }, a: [1, '2'] } };
  const id = store.addRow(a);
  expect(store.addRow({ ...a, entity: 'other' })).not.toBe(id);
  expect(store.addRow({ ...a, key: { ...a.key, a: ['2', 1] } })).not.toBe(id);
  expect(store.addRow({ ...a, key: { ...a.key, a: [1, 2] } })).not.toBe(id);
  expect(store.addRow({ ...a, key: { a: [1, '2'], b: { y: 2, x: 1 } }, label: 'Updated' })).toBe(id);
  expect(store.selected).toBe(id);
  expect(store.graph.getNodeAttribute(id, 'label')).toBe('Updated');
  const anonymous = store.addRow({ ...a, key: null });
  expect(store.addRow({ ...a, key: null })).not.toBe(anonymous);
  expect(store.addRelated(anonymous, relation, 'incoming', [row(3)])).toEqual([]);
});

it('starts at the parent and reserves distinct final positions across interleaved expansions', () => {
  const store = new GraphStore();
  const root = store.addRow(row(0));
  const parent = store.addRow(row(1));
  const before = [root, parent].map(id => ({ ...store.graph.getNodeAttributes(id) }));
  const children = store.addRelated(parent, relation, 'incoming', Array.from({ length: 40 }, (_, i) => row(2 + i)));
  for (const id of children) {
    const child = store.graph.getNodeAttributes(id);
    expect([child.x, child.y]).toEqual([before[1]!.x, before[1]!.y]);
    expect(child.target).not.toEqual(before[1]!.target);
    expect(store.graph.hasDirectedEdge(id, parent)).toBe(true);
  }
  store.addRelated(root, relation, 'outgoing', [row(2), row(43)]);
  expect([root, parent].map(id => store.graph.getNodeAttributes(id))).toEqual(before);
  const positions = store.graph.mapNodes((_id, data) => JSON.stringify(data.target));
  expect(new Set(positions).size).toBe(positions.length);
  expect(store.addRelated(parent, relation, 'incoming', [row(2)])).toEqual(children.slice(0, 1));
  expect(store.graph.size).toBe(42);
});

it('releases selection, hover, edges and placements during removal and clear', () => {
  const store = new GraphStore();
  const root = store.addRow(row(0));
  const child = store.addRelated(root, relation, 'outgoing', [row(1)])[0]!;
  store.select(child);
  store.hover(child);
  store.remove(child);
  expect([store.selected, store.hovered, store.graph.size]).toEqual([null, null, 0]);
  store.clear();
  expect(store.graph.order).toBe(0);
  expect(store.graph.getNodeAttribute(store.addRow(row(2)), 'target')).toEqual({ x: 0, y: 0 });
});

it.each([1_000, 100_000])('bounds probes and distances for an interior expansion among %i nodes', count => {
  const store = new GraphStore();
  const root = store.addRow(row(0));
  for (let id = 1; id < count; id++) store.addRow(row(id));
  const probes = vi.spyOn(store['occupied'], 'get');
  const children = store.addRelated(root, relation, 'outgoing', Array.from({ length: 25 }, (_, i) => row(count + i)));
  expect(probes).toHaveBeenCalledTimes(25);
  const positions = children.map(id => store.graph.getNodeAttribute(id, 'target'));
  expect(Math.max(...positions.map(({ x, y }) => Math.hypot(x, y)))).toBeLessThan(4);
  const all = store.graph.mapNodes((_id, node) => JSON.stringify(node.target));
  expect(new Set(all).size).toBe(count + children.length);
});

it('reuses freed slots and restarts a reinserted parent’s spiral at its new position', () => {
  const store = new GraphStore();
  const root = store.addRow(row(0));
  const parent = store.addRow(row(1));
  const overlapping = store.addRelated(root, relation, 'outgoing', [row(2)])[0]!;
  const target = (id: string) => store.graph.getNodeAttribute(id, 'target');
  const old = target(parent);
  store.addRelated(parent, relation, 'outgoing', [row(3)]);
  store.remove(parent);
  expect(target(overlapping)).not.toEqual(old);
  // The new parent sits above the root. Its spiral reaches the vacated slot.
  const above = store.addRow(row(4));
  const siblings = store.addRelated(above, relation, 'outgoing', Array.from({ length: 7 }, (_, i) => row(10 + i)));
  expect(siblings.map(target)).toContainEqual(old);
  expect(store.addRow(row(1))).toBe(parent);
  const child = store.addRelated(parent, relation, 'outgoing', [row(5)])[0]!;
  expect(Math.round(target(child).x)).toBe(Math.round(target(parent).x) + 1);
  expect(Math.round(target(child).y)).toBe(Math.round(target(parent).y));
});

it('uses a distinct colour and narrower line for inferred edges', () => {
  const store = new GraphStore();
  const parent = store.addRow(row(1));
  store.addRelated(parent, relation, 'outgoing', [row(2)]);
  store.addRelated(parent, { id: 'foreign', kind: 'fk' }, 'outgoing', [row(2)]);
  const [inferred, fk] = store.graph.mapEdges((_id, edge) => edge);
  expect(inferred!.size).toBeLessThan(fk!.size);
  expect(inferred!.color).not.toBe(fk!.color);
});

it('ignores a related-row response arriving after its parent was removed', () => {
  const store = new GraphStore();
  const parent = store.addRow(row(0));
  store.remove(parent);
  const listener = vi.fn();
  store.subscribe(listener);
  expect(store.addRelated(parent, relation, 'incoming', [row(1)])).toEqual([]);
  expect([store.graph.order, store.graph.size]).toEqual([0, 0]);
  expect(listener).not.toHaveBeenCalled();
});
