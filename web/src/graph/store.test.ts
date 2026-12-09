import { expect, it, vi } from 'vitest';
import type { RowRef } from '../api';
import { populateStressGraph } from '../mock/graph-stress';
import { GraphStore, minimumSpacing, type Point } from './store';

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

it('reselects an open keyless hit and gives every other keyless hit its own node', () => {
  const store = new GraphStore();
  const keyless = { entity: 'events', column: 'event', row: { entity: 'events', key: null, label: 'login', row: { event: 'login' } } };
  const focus = vi.fn();
  store.subscribe((event) => { if (event.type === 'focus') focus(event); });
  const id = store.openHit(keyless);
  expect(focus).toHaveBeenLastCalledWith({ type: 'focus', nodes: [id], showCard: true });
  expect(store.selectedAsCard).toBe(true);
  store.select(id);
  expect(store.selectedAsCard).toBe(false);
  const version = store.version;
  expect([store.openHit(keyless), store.version, store.selected]).toEqual([id, version, id]);
  const identical = structuredClone(keyless);
  expect(store.hitNode(identical)).toBeNull();
  const other = store.openHit(identical);
  expect(other).not.toBe(id);
  expect(store.hitNode(keyless)).toBe(id);
  store.remove(id);
  expect(store.hitNode(keyless)).toBeNull();
  expect(store.openHit(keyless)).not.toBe(id);
  expect(store.graph.order).toBe(2);
});

it('reports keyed hits opened by any path and reuses their node from fresh hits', () => {
  const store = new GraphStore();
  const parent = store.addRow(row(1));
  const child = store.addRelated(parent, relation, 'incoming', [row(2)])[0]!;
  const hit = { entity: 'people', column: 'name', row: row(2) };
  expect(store.hitNode(hit)).toBe(child);
  expect(store.openHit(structuredClone(hit))).toBe(child);
  expect(store.hitNode({ ...hit, row: row(3) })).toBeNull();
  const before = store.version;
  store.clear();
  expect([store.hitNode(hit), store.version > before]).toEqual([null, true]);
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

it.each([1_000, 100_000])('bounds placement probes across interior parents among %i nodes', count => {
  const store = new GraphStore();
  const parents = Array.from({ length: 25 }, (_, id) => store.addRow(row(id)));
  for (let id = parents.length; id < count; id++) store.addRow(row(id));
  const index = store['placement'];
  const rectangles = vi.spyOn(index, 'full');
  const cells = vi.spyOn(index['occupied'], 'has');
  // Each lookup bisects radius, column and row. Each rectangle uses at most
  // sixteen Fenwick suffix sums across the four quadrants.
  const r = Math.ceil(Math.sqrt(count + 50) / 2);
  const bound = Math.ceil(Math.log2(r + 1)) + 2 * Math.ceil(Math.log2(2 * r + 1));
  store.addRelated(parents[1]!, relation, 'outgoing', Array.from({ length: 25 }, (_, i) => row(count + i)));
  expect(rectangles.mock.calls.length).toBeLessThanOrEqual(25 * bound);
  expect(cells.mock.calls.length).toBeLessThanOrEqual(25 * bound);
  rectangles.mockClear();
  cells.mockClear();
  for (const [i, parent] of parents.entries()) {
    store.addRelated(parent, relation, 'outgoing', [row(count + 25 + i)]);
  }
  expect(rectangles.mock.calls.length).toBeLessThanOrEqual(25 * bound);
  expect(cells.mock.calls.length).toBeLessThanOrEqual(25 * bound);
}, 60_000);

function checkSpacing(store: GraphStore) {
  const targets = store.graph.mapNodes((_id, node) => node.target);
  const cells = new Set(targets.map(p => `${p.x / minimumSpacing},${p.y / minimumSpacing}`));
  // Distinct integer lattice points are at least one cell apart in Euclidean
  // distance. One horizontally adjacent pair establishes the exact minimum.
  expect(targets.every(p => Number.isInteger(p.x / minimumSpacing) && Number.isInteger(p.y / minimumSpacing))).toBe(true);
  expect(cells.size).toBe(targets.length);
  expect(targets.some(p => cells.has(`${p.x / minimumSpacing + 1},${p.y / minimumSpacing}`))).toBe(true);
}

it('separates all 10k nodes of the browser stress fixture', () => {
  const store = new GraphStore();
  populateStressGraph(store);
  expect(store.graph.order).toBe(10_000);
  checkSpacing(store);
}, 30_000);

it('separates children when 100 nearby parents expand in round-robin order', () => {
  const store = new GraphStore();
  const root = store.addRow(row(0));
  const parents = store.addRelated(root, relation, 'outgoing', Array.from({ length: 100 }, (_, i) => row(i + 1)));
  let id = 101;
  for (let round = 0; round < 100; round++) {
    for (const parent of parents) store.addRelated(parent, relation, 'outgoing', [row(id++)]);
  }
  expect(store.graph.order).toBe(10_101);
  checkSpacing(store);
}, 60_000);

it('matches brute-force nearest free placement through interleaved expansion and removal', () => {
  const store = new GraphStore();
  const root = store.addRow(row(0));
  const active = [root];
  const taken = new Set(['0,0']);
  let seed = 41;
  function pick() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % active.length;
  }
  function reference(center: Point) {
    for (let r = 0; ; r++) {
      for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const x = center.x + dx * minimumSpacing, y = center.y + dy * minimumSpacing;
        if (!taken.has(`${x},${y}`)) return { x, y };
      }
    }
  }
  for (let i = 1; i <= 600; i++) {
    const parent = i % 2 ? active[pick()]! : root;
    const target = reference(store.graph.getNodeAttribute(parent, 'target'));
    const child = store.addRelated(parent, relation, 'outgoing', [row(i)])[0]!;
    expect(store.graph.getNodeAttribute(child, 'target')).toEqual(target);
    active.push(child);
    taken.add(`${target.x},${target.y}`);
    if (i % 7 === 0) {
      const [removed] = active.splice(1 + pick() % (active.length - 1), 1);
      const freed = store.graph.getNodeAttribute(removed!, 'target');
      store.remove(removed!);
      taken.delete(`${freed.x},${freed.y}`);
    }
  }
  checkSpacing(store);
});

it('reuses the nearest cell when removal opens a hole in a full square', () => {
  const store = new GraphStore();
  const ids = Array.from({ length: 81 }, (_, i) => store.addRow(row(i)));
  const freed = store.graph.getNodeAttribute(ids[0]!, 'target');
  store.remove(ids[0]!);
  expect(store.graph.getNodeAttribute(store.addRow(row(82)), 'target')).toEqual(freed);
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

it('keeps connectors while a card is collapsed', () => {
  const store = new GraphStore();
  const parent = store.addRow(row(1));
  const [child] = store.addRelated(parent, relation, 'incoming', [row(2)]);
  store.toggleCollapsed(parent);
  expect(store.graph.getNodeAttribute(parent, 'collapsed')).toBe(true);
  expect(store.graph.areNeighbors(parent, child!)).toBe(true);
  store.toggleCollapsed(parent);
  expect([store.graph.getNodeAttribute(parent, 'collapsed'), store.graph.size]).toEqual([false, 1]);
});

it('selects a card and frames it with its connected cards', () => {
  const store = new GraphStore();
  const a = store.addRow(row(1));
  const [b, c] = store.addRelated(a, relation, 'incoming', [row(2), row(3)]);
  const [d] = store.addRelated(b!, relation, 'incoming', [row(4)]);
  const focus = vi.fn<(event: { nodes: string[] }) => void>();
  store.subscribe((event) => { if (event.type === 'focus') focus(event); });
  store.focusNeighborhood(b!, { keepCards: true });
  expect(store.selected).toBe(b);
  expect(focus).toHaveBeenCalledOnce();
  expect(focus.mock.lastCall![0]).toEqual({ type: 'focus', nodes: [b, expect.anything(), expect.anything()], keepCards: true, neighborhood: true, command: true });
  expect(new Set(focus.mock.lastCall![0].nodes)).toEqual(new Set([a, b, d]));
  expect(focus.mock.lastCall![0].nodes).not.toContain(c);
  store.focusNeighborhood('missing');
  expect([store.selected, focus.mock.calls.length]).toEqual([b, 1]);
});

it('goes back and forward through selected cards, skipping closed ones', () => {
  const store = new GraphStore();
  const [a, b, c] = [1, 2, 3].map(id => store.addRow(row(id)));
  expect([store.canGo(true), store.canGo(false)]).toEqual([true, false]);
  const focus = vi.fn();
  store.subscribe((event) => { if (event.type === 'focus') focus(event); });
  store.go(true);
  expect(store.selected).toBe(b);
  // A step shows its card in full, as opening a search hit does, and supersedes a camera move still to come.
  expect(focus).toHaveBeenLastCalledWith({ type: 'focus', nodes: [b], showCard: true, command: true });
  expect(store.selectedAsCard).toBe(true);
  store.go(true);
  expect([store.selected, store.canGo(true), store.canGo(false)]).toEqual([a, false, true]);
  store.go(false);
  store.go(false);
  expect([store.selected, store.canGo(false)]).toEqual([c, false]);
  // Selecting the current card again adds no step; a new selection drops the steps ahead.
  store.go(true);
  store.select(b!);
  store.select(a!);
  expect(store.canGo(false)).toBe(false);
  store.go(true);
  expect(store.selected).toBe(b);
  store.remove(b!);
  expect(store.selected).toBeNull();
  // With no card selected, back skips the closed card and returns to the one before it; forward skips it too.
  store.go(true);
  expect(store.selected).toBe(a);
  store.go(false);
  expect([store.selected, store.canGo(false)]).toEqual([a, false]);
  store.select(null);
  store.go(true);
  expect(store.selected).toBe(a);
  store.clear();
  expect([store.canGo(true), store.canGo(false)]).toEqual([false, false]);
  // Cards reopened after a clear start a new history.
  store.addRow(row(1));
  store.addRow(row(3));
  store.go(true);
  expect([store.selected, store.canGo(true)]).toEqual([a, false]);
});

it('fits every card as a command, and nothing on an empty canvas', () => {
  const store = new GraphStore();
  const focus = vi.fn();
  store.subscribe((event) => { if (event.type === 'focus') focus(event); });
  store.fit();
  expect(focus).not.toHaveBeenCalled();
  const ids = [store.addRow(row(1)), store.addRow(row(2))];
  focus.mockClear();
  store.fit();
  expect(focus).toHaveBeenCalledExactlyOnceWith({ type: 'focus', nodes: ids, command: true });
});

it('returns to the deselected card first and keeps at most 100 steps', () => {
  const store = new GraphStore();
  const ids = Array.from({ length: 120 }, (_, i) => store.addRow(row(i)));
  store.select(null);
  store.go(true);
  expect(store.selected).toBe(ids[119]);
  while (store.canGo(true)) store.go(true);
  expect(store.selected).toBe(ids[20]);
});
