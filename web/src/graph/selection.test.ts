import { expect, it, vi } from 'vitest';
import type { NeighborGroup, RowRef } from '../api';
import { createExplorer } from './explore';
import { selectionReader } from './selection';
import { GraphStore } from './store';

const row: RowRef = { entity: 'users', key: { id: 2 }, label: 'María', row: { id: 2 } };
const groups: NeighborGroup[] = [{ relation: 'orders.user_id', direction: 'incoming', target_entity: 'orders', count: 3 }];

it('follows the selected card when its relations are retried from the card', async () => {
  const store = new GraphStore();
  const neighbors = vi.fn().mockRejectedValueOnce('down').mockResolvedValueOnce({ groups });
  const explorer = createExplorer({ neighbors, related: vi.fn() }, store, String);
  const read = selectionReader(store, true);
  const id = store.addRow(row);
  expect(read()).toEqual({ row, status: 'loading' });
  await explorer.relations(id).catch(() => undefined);
  expect(read()).toEqual({ row, status: 'error', message: 'down' });
  expect(read()).toBe(read());
  await explorer.relations(id);
  expect(read()).toEqual({ row, status: 'ready', groups });
  store.select(null);
  expect(read()).toBeNull();
});

it('shows no relations for a row without a key', () => {
  const store = new GraphStore();
  store.addRow({ ...row, key: null });
  expect(selectionReader(store, true)()).toEqual({ row: { ...row, key: null }, status: 'ready', groups: [] });
});
