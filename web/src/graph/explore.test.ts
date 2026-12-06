import { expect, it, vi } from 'vitest';
import type { NeighborGroup, RelatedRequest, RowRef } from '../api';
import { createExplorer } from './explore';
import { GraphStore, type GroupNode, type RowNode } from './store';

const user: RowRef = { entity: 'users', key: { id: 2 }, label: 'María', row: { id: 2 } };
const orders = (from: number, n: number): RowRef[] =>
  Array.from({ length: n }, (_, i) => ({ entity: 'orders', key: { id: from + i }, label: `ORD-${from + i}`, row: { id: from + i } }));

function setup(totalRows: number, reported = totalRows) {
  const store = new GraphStore();
  const related = vi.fn(({ offset = 0, limit = 25 }: RelatedRequest) =>
    Promise.resolve({ rows: orders(offset + 1, Math.max(0, Math.min(limit, totalRows - offset))), total: reported }));
  const neighbors = vi.fn(() => Promise.resolve({ groups: [] as NeighborGroup[] }));
  const explorer = createExplorer({ related, neighbors }, store, (e) => String(e));
  const id = store.addRow(user);
  const group: NeighborGroup = { relation: 'orders.user_id', direction: 'incoming', target_entity: 'orders', count: reported };
  const open = () => explorer.openRelation(id, { group, kind: 'fk', label: 'orders' });
  return { store, related, neighbors, explorer, id, open };
}

const groupOf = (store: GraphStore) => {
  const id = store.graph.findNode((_, node) => node.kind === 'group');
  return { id: id!, group: (store.graph.getNodeAttributes(id!) as GroupNode).group };
};

it('opens a relation of up to 25 rows as cards connected to the source card', async () => {
  const { store, related, id, open } = setup(25);
  await open();
  expect(related).toHaveBeenCalledWith({ entity: 'users', key: { id: 2 }, relation: 'orders.user_id', direction: 'incoming', limit: 25 });
  expect(store.graph.order).toBe(26);
  expect(store.graph.filterNodes((_, node) => node.kind === 'group')).toEqual([]);
  expect(store.graph.inDegree(id)).toBe(25);
  expect(store.graph.getEdgeAttributes(store.graph.inEdges(id)[0]!)).toMatchObject({ relation: 'orders.user_id', kind: 'fk' });
});

it('opens a group card for more than 25 rows and loads 25 more at a time until all are loaded', async () => {
  const { store, related, explorer, id, open } = setup(60);
  await open();
  const { id: groupId } = groupOf(store);
  let { group } = groupOf(store);
  expect(store.selected).toBe(groupId);
  expect(store.graph.hasEdge(groupId, id)).toBe(true);
  expect([group.rows.length, group.total, group.done]).toEqual([25, 60, false]);
  expect(store.graph.order).toBe(2);
  await explorer.loadMore(groupId);
  ({ group } = groupOf(store));
  expect(related).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 25, limit: 25 }));
  expect(group.rows.map(row => row.label).slice(24, 26)).toEqual(['ORD-25', 'ORD-26']);
  await explorer.loadMore(groupId);
  ({ group } = groupOf(store));
  expect([group.rows.length, group.done]).toEqual([60, true]);
  await explorer.loadMore(groupId);
  expect(related).toHaveBeenCalledTimes(3);
  await open();
  expect(related).toHaveBeenCalledTimes(3);
  expect(groupOf(store).group.rows).toHaveLength(60);
});

it('treats an unknown count as large and pages until a short page', async () => {
  const { store, explorer, open } = setup(30, -1);
  await open();
  const { id: groupId, group } = groupOf(store);
  expect([group.total, group.rows.length, group.done]).toEqual([-1, 25, false]);
  await explorer.loadMore(groupId);
  expect(groupOf(store).group).toMatchObject({ total: -1, done: true });
  expect(groupOf(store).group.rows).toHaveLength(30);
});

it('ignores a second page request while one is loading', async () => {
  const { store, related, explorer, open } = setup(80);
  await open();
  const { id: groupId } = groupOf(store);
  await Promise.all([explorer.loadMore(groupId), explorer.loadMore(groupId)]);
  expect(related).toHaveBeenCalledTimes(2);
});

it('keeps loaded rows and allows a retry when a page fails', async () => {
  const { store, related, explorer, open } = setup(80);
  await open();
  const { id: groupId } = groupOf(store);
  related.mockRejectedValueOnce('timeout');
  await explorer.loadMore(groupId);
  expect(groupOf(store).group).toMatchObject({ status: 'error', error: 'timeout', done: false });
  await explorer.loadMore(groupId);
  expect(groupOf(store).group).toMatchObject({ status: 'idle', error: undefined });
  expect(groupOf(store).group.rows).toHaveLength(50);
});

it('opens a group row as a card connected to the group, and reselects it on a second click', async () => {
  const { store, explorer, open } = setup(40);
  await open();
  const { id: groupId } = groupOf(store);
  explorer.openGroupRow(groupId, 3);
  const opened = groupOf(store).group.opened[3]!;
  expect((store.graph.getNodeAttributes(opened) as RowNode).row.label).toBe('ORD-4');
  expect(store.graph.hasEdge(opened, groupId)).toBe(true);
  expect(store.selected).toBe(opened);
  store.select(groupId);
  explorer.openGroupRow(groupId, 3);
  expect(store.selected).toBe(opened);
  expect(store.graph.order).toBe(3);
});

it('pages the relation when its count grew past 25 after it was read', async () => {
  const { store, id, explorer } = setup(40);
  await explorer.openRelation(id, { group: { relation: 'orders.user_id', direction: 'incoming', target_entity: 'orders', count: 20 }, kind: 'fk', label: 'orders' });
  expect(groupOf(store).group).toMatchObject({ total: 40, done: false });
  expect(groupOf(store).group.rows).toHaveLength(25);
});

it('drops responses for a card closed while they load', async () => {
  const { store, related, id, open } = setup(5);
  let finish!: () => void;
  related.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ rows: orders(1, 5), total: 5 }); }));
  const opening = open();
  store.remove(id);
  finish();
  await opening;
  expect(store.graph.order).toBe(0);
});

it('fetches relations once per card and retries after a failure', async () => {
  const { store, neighbors, explorer, id } = setup(1);
  neighbors.mockRejectedValueOnce('down');
  await expect(explorer.relations(id)).rejects.toBe('down');
  expect((store.graph.getNodeAttributes(id) as RowNode).relations).toEqual({ status: 'error', message: 'down' });
  await Promise.all([explorer.relations(id), explorer.relations(id)]);
  await explorer.relations(id);
  expect(neighbors).toHaveBeenCalledTimes(2);
  expect((store.graph.getNodeAttributes(id) as RowNode).relations).toEqual({ status: 'ready', groups: [] });
});
