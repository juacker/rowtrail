import { expect, it, vi } from 'vitest';
import type { NeighborGroup, RelatedRequest, RowRef } from '../api';
import { createExplorer } from './explore';
import { GraphStore, relationKey, type GroupNode, type RowNode } from './store';

const user: RowRef = { entity: 'users', key: { id: 2 }, label: 'María', row: { id: 2 } };
const orders = (from: number, n: number): RowRef[] =>
  Array.from({ length: n }, (_, i) => ({ entity: 'orders', key: { id: from + i }, label: `ORD-${from + i}`, row: { id: from + i } }));

function setup(totalRows: number, reported = totalRows, admit?: (entity: string) => boolean) {
  const store = new GraphStore();
  const related = vi.fn(({ offset = 0, limit = 25 }: RelatedRequest) =>
    Promise.resolve({ rows: orders(offset + 1, Math.max(0, Math.min(limit, totalRows - offset))), total: reported }));
  const neighbors = vi.fn(() => Promise.resolve({ groups: [] as NeighborGroup[] }));
  const explorer = createExplorer({ related, neighbors }, store, (e) => String(e), admit);
  const id = store.addRow(user);
  const group: NeighborGroup = { relation: 'orders.user_id', direction: 'incoming', target_entity: 'orders', count: reported };
  const open = () => explorer.openRelation(id, { group, kind: 'fk', entityLabel: 'Orders' });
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

it('marks a load that follows a failed one as a retry', async () => {
  const api = { neighbors: vi.fn().mockRejectedValueOnce(new Error('down')).mockReturnValue(new Promise(() => undefined)), related: vi.fn() };
  const store = new GraphStore();
  const id = store.addRow({ entity: 'users', key: { id: 1 }, label: 'Ana', row: {} });
  const explorer = createExplorer(api, store, String);
  await explorer.relations(id).catch(() => undefined);
  void explorer.relations(id);
  expect((store.graph.getNodeAttributes(id) as RowNode).relations).toEqual({ status: 'loading', retry: true });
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
  await explorer.openRelation(id, { group: { relation: 'orders.user_id', direction: 'incoming', target_entity: 'orders', count: 20 }, kind: 'fk', entityLabel: 'Orders' });
  expect(groupOf(store).group).toMatchObject({ total: 40, done: false });
  expect(groupOf(store).group.rows).toHaveLength(25);
});

it.each([['direct rows', 5, 5], ['a count that grew past 25', 20, 40]])('adds a late response superseded by a newer action without moving the camera or selection (%s)', async (_, count, rows) => {
  const { store, related, explorer, id } = setup(rows);
  const other = store.addRow({ ...user, key: { id: 3 }, label: 'Beta', row: { id: 3 } });
  store.select(id);
  let finish!: () => void;
  related.mockImplementationOnce(({ limit = 25 }: RelatedRequest) => new Promise(resolve => { finish = () => resolve({ rows: orders(1, Math.min(limit, rows)), total: rows }); }));
  let current = true;
  const opening = explorer.openRelation(id, { group: { relation: 'orders.user_id', direction: 'incoming', target_entity: 'orders', count }, kind: 'fk', entityLabel: 'Orders' }, { keepCards: true }, () => current);
  store.select(other);
  current = false;
  const focus = vi.fn();
  store.subscribe(event => { if (event.type === 'focus' || event.type === 'selection') focus(event); });
  finish();
  await opening;
  expect(focus).not.toHaveBeenCalled();
  expect(store.selected).toBe(other);
  if (rows <= 25) {
    expect(store.graph.inDegree(id)).toBe(rows);
  } else {
    const { id: groupId, group } = groupOf(store);
    expect(store.graph.hasEdge(groupId, id)).toBe(true);
    expect([group.rows.length, group.total, group.done]).toEqual([25, 40, false]);
    await explorer.loadMore(groupId);
    expect(groupOf(store).group.rows).toHaveLength(40);
    expect(store.selected).toBe(other);
  }
});

it.each([[true, 'selects it with the keyboard mark'], [false, 'adds it unselected without moving the camera']])('when a count grew past 25 and focus can follow is %s, %s', async (follows) => {
  const { store, related, explorer, id } = setup(40);
  store.select(id);
  let finish!: () => void;
  related.mockImplementationOnce(({ limit = 25 }: RelatedRequest) => new Promise(resolve => { finish = () => resolve({ rows: orders(1, limit), total: 40 }); }));
  const opening = explorer.openRelation(id, { group: { relation: 'orders.user_id', direction: 'incoming', target_entity: 'orders', count: 2 }, kind: 'fk', entityLabel: 'Orders' }, { keepCards: true }, () => true, () => follows);
  const events = vi.fn();
  store.subscribe(event => { if (event.type === 'focus' || event.type === 'selection') events(event); });
  finish();
  await opening;
  const { id: groupId, group } = groupOf(store);
  expect([group.rows.length, group.total]).toEqual([25, 40]);
  expect(store.selected).toBe(follows ? groupId : id);
  if (follows) expect(events).toHaveBeenCalledWith({ type: 'focus', nodes: [groupId], keepCards: true, preserveZoom: true });
  else expect(events).not.toHaveBeenCalled();
});

it('marks the move to a group row opened from the keyboard', async () => {
  const { store, explorer, open } = setup(40);
  await open();
  const { id: groupId } = groupOf(store);
  const events = vi.fn();
  store.subscribe(event => { if (event.type === 'focus') events(event); });
  explorer.openGroupRow(groupId, 3, { keepCards: true });
  expect(events).toHaveBeenCalledWith({ type: 'focus', nodes: [groupOf(store).group.opened[3]], keepCards: true, preserveZoom: true });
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

/** A `related` mock whose responses are settled by the test, in any order. */
function deferred(store: GraphStore, total = 300) {
  const calls: { offset: number; resolve: () => void; reject: (error: unknown) => void }[] = [];
  const related = vi.fn(({ offset = 0 }: RelatedRequest) => new Promise<{ rows: RowRef[]; total: number }>((resolve, reject) => {
    calls.push({ offset, resolve: () => resolve({ rows: orders(offset + 1, 25), total }), reject });
  }));
  const neighbors = vi.fn(() => Promise.resolve({ groups: [] as NeighborGroup[] }));
  const explorer = createExplorer({ related, neighbors }, store, (e) => String(e));
  return { calls, related, neighbors, explorer };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const large: NeighborGroup = { relation: 'orders.user_id', direction: 'incoming', target_entity: 'orders', count: 300 };

it.each([['stale first', [0, 1]], ['fresh first', [1, 0]]])(
  'keeps one copy of each page when a group closed during its first page is reopened (%s)', async (_, order) => {
    const store = new GraphStore();
    const { calls, explorer } = deferred(store);
    const id = store.addRow(user);
    const open = () => explorer.openRelation(id, { group: large, kind: 'fk', entityLabel: 'Orders' });
    void open();
    await settle();
    const { id: groupId } = groupOf(store);
    store.remove(groupId);
    void open();
    await settle();
    expect(calls.map(call => call.offset)).toEqual([0, 0]);
    calls[order[0]!]!.resolve();
    await settle();
    if (order[0] === 0) {
      // The stale page neither lands nor ends the reopened group's loading state.
      expect(groupOf(store).group).toMatchObject({ status: 'loading', rows: [] });
      await explorer.loadMore(groupId);
      expect(calls).toHaveLength(2);
    }
    calls[order[1]!]!.resolve();
    await settle();
    expect(groupOf(store).group.rows.map(row => row.label)).toEqual(orders(1, 25).map(row => row.label));
    void explorer.loadMore(groupId);
    expect(calls.at(-1)!.offset).toBe(25);
  });

it('ignores a failure for a group that was closed and reopened', async () => {
  const store = new GraphStore();
  const { calls, explorer } = deferred(store);
  const id = store.addRow(user);
  const open = () => explorer.openRelation(id, { group: large, kind: 'fk', entityLabel: 'Orders' });
  void open();
  await settle();
  store.remove(groupOf(store).id);
  void open();
  await settle();
  calls[0]!.reject('old failure');
  await settle();
  expect(groupOf(store).group).toMatchObject({ status: 'loading', error: undefined });
  calls[1]!.resolve();
  await settle();
  expect(groupOf(store).group).toMatchObject({ status: 'idle', error: undefined });
  expect(groupOf(store).group.rows).toHaveLength(25);
});

it.each(['fails', 'succeeds'])('applies a relation response only to the row card that asked for it (stale request %s)', async (outcome) => {
  const store = new GraphStore();
  const { calls, explorer } = deferred(store, 5);
  const small: NeighborGroup = { ...large, count: 5 };
  const id = store.addRow(user);
  void explorer.openRelation(id, { group: small, kind: 'fk', entityLabel: 'Orders' });
  store.remove(id);
  store.addRow(user);
  void explorer.openRelation(id, { group: small, kind: 'fk', entityLabel: 'Orders' });
  if (outcome === 'fails') calls[0]!.reject('old failure');
  else calls[0]!.resolve();
  await settle();
  const card = () => store.graph.getNodeAttributes(id) as RowNode;
  expect(card()).toMatchObject({ opening: relationKey(small.relation, small.direction), openError: undefined });
  expect(store.graph.order).toBe(1);
  calls[1]!.resolve();
  await settle();
  expect(card().opening).toBeUndefined();
  expect(store.graph.order).toBe(26);
});

it('fetches relations again for a reopened card and ignores the closed card\'s answer', async () => {
  const store = new GraphStore();
  const { neighbors, explorer } = deferred(store);
  const answers: ((value: { groups: NeighborGroup[] } | Promise<never>) => void)[] = [];
  neighbors.mockImplementation(() => new Promise(resolve => answers.push(resolve)));
  const id = store.addRow(user);
  const first = explorer.relations(id).catch(() => undefined);
  store.remove(id);
  store.addRow(user);
  const second = explorer.relations(id);
  expect(neighbors).toHaveBeenCalledTimes(2);
  answers[0]!(Promise.reject(new Error('old failure')));
  await first;
  expect((store.graph.getNodeAttributes(id) as RowNode).relations).toEqual({ status: 'loading' });
  answers[1]!({ groups: [large] });
  await second;
  expect((store.graph.getNodeAttributes(id) as RowNode).relations).toEqual({ status: 'ready', groups: [large] });
});

it('keeps paging past an earlier count while pages report an unknown total', async () => {
  const { store, related, explorer, id } = setup(80, -1);
  await explorer.openRelation(id, { group: { ...large, count: 50 }, kind: 'fk', entityLabel: 'Orders' });
  const { id: groupId } = groupOf(store);
  await explorer.loadMore(groupId);
  expect(groupOf(store).group).toMatchObject({ total: -1, done: false });
  await explorer.loadMore(groupId);
  expect(related.mock.calls.map(([request]) => request.offset)).toEqual([0, 25, 50]);
  expect(groupOf(store).group.rows).toHaveLength(75);
});

it('keeps the canvas label of a group in step with its total', async () => {
  const { store, explorer, id } = setup(76);
  await explorer.openRelation(id, { group: { ...large, count: 50 }, kind: 'fk', entityLabel: 'Orders' });
  expect(store.graph.getNodeAttribute(groupOf(store).id, 'label')).toBe('76 orders');
});

it('adds no card the admission check refuses when it is about to be added, for a group, a late direct answer or a group row', async () => {
  let admitted = true;
  const admit = vi.fn((entity: string) => entity === 'orders' && admitted);
  const large = setup(60, 60, admit);
  await large.open();
  const { id: groupId } = groupOf(large.store);
  admitted = false;
  large.explorer.openGroupRow(groupId, 0);
  expect(large.store.graph.order).toBe(2);
  expect(groupOf(large.store).group.opened).toEqual([]);
  large.store.remove(groupId);
  await large.open();
  expect(large.store.graph.order).toBe(1);

  admitted = true;
  const small = setup(3, 3, admit);
  const pending = small.open();
  admitted = false;
  await pending;
  expect(small.store.graph.order).toBe(1);
  expect(small.store.graph.getNodeAttributes(small.id)).toMatchObject({ opening: undefined });
  expect(admit).toHaveBeenCalledWith('orders');
});
