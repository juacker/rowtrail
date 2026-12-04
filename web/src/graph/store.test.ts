import { expect, it } from 'vitest';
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
