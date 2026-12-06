import type { ApiClient, NeighborGroup, RelationKind } from '../api';
import { relationKey, type GraphStore, type GroupNode, type RowNode } from './store';

export const pageSize = 25;

export interface OpenRelation { group: NeighborGroup; kind: RelationKind; label: string }

/** Loads relations and related rows for cards on the canvas. Responses for closed cards are dropped. */
export function createExplorer(api: Pick<ApiClient, 'neighbors' | 'related'>, store: GraphStore, describe: (error: unknown) => string) {
  const pending = new Map<string, Promise<NeighborGroup[]>>();
  const row = (id: string) => store.graph.hasNode(id) ? store.graph.getNodeAttributes(id) : undefined;

  /** The row's relations, fetched once per card. A failed fetch is retried on the next call. */
  function relations(id: string): Promise<NeighborGroup[]> {
    const node = row(id);
    if (node?.kind !== 'row') return Promise.resolve([]);
    if (node.relations?.status === 'ready') return Promise.resolve(node.relations.groups);
    const { key, entity } = node.row;
    if (key === null) return Promise.resolve([]);
    const inFlight = pending.get(id);
    if (inFlight) return inFlight;
    store.update<RowNode>(id, 'row', { relations: { status: 'loading' } });
    const request = api.neighbors({ entity, key }).then(({ groups }) => {
      store.update<RowNode>(id, 'row', { relations: { status: 'ready', groups } });
      return groups;
    }, (error: unknown) => {
      store.update<RowNode>(id, 'row', { relations: { status: 'error', message: describe(error) } });
      throw error;
    }).finally(() => pending.delete(id));
    pending.set(id, request);
    return request;
  }

  /** Up to 25 rows open as connected cards; more, or an unknown count, open a group card. */
  async function openRelation(id: string, { group, kind, label }: OpenRelation) {
    const node = row(id);
    if (node?.kind !== 'row' || node.row.key === null || node.opening !== undefined) return;
    const { entity, key } = node.row;
    const source = { entity, key, label: node.row.label };
    const common = { source, relation: group.relation, relationKind: kind, direction: group.direction, entity: group.target_entity };
    if (group.count < 0 || group.count > pageSize) {
      const groupId = store.openGroup(id, label, { ...common, total: group.count, rows: [] });
      const opened = groupId === null ? undefined : row(groupId);
      // Reopening keeps the pages already loaded; only an empty group fetches its first page.
      if (groupId !== null && opened?.kind === 'group' && opened.group.rows.length === 0) await loadMore(groupId);
      return;
    }
    store.update<RowNode>(id, 'row', { opening: relationKey(group.relation, group.direction), openError: undefined });
    try {
      const { rows, total } = await api.related({ entity, key, relation: group.relation, direction: group.direction, limit: pageSize });
      if (!store.update<RowNode>(id, 'row', { opening: undefined })) return;
      if (total < 0 || total > pageSize) {
        // The count changed since it was read: page the relation instead of dropping rows.
        store.openGroup(id, label, { ...common, total, rows, done: rows.length < pageSize });
      } else {
        store.addRelated(id, { id: group.relation, kind }, group.direction, rows);
      }
    } catch (error) {
      store.update<RowNode>(id, 'row', { opening: undefined, openError: describe(error) });
    }
  }

  /** Appends the next 25 rows to a group card. */
  async function loadMore(groupId: string) {
    const node = row(groupId);
    if (node?.kind !== 'group' || node.group.status === 'loading' || node.group.done) return;
    const { source, relation, direction } = node.group;
    store.update<GroupNode>(groupId, 'group', { group: { ...node.group, status: 'loading', error: undefined } });
    let patch;
    try {
      const page = await api.related({ entity: source.entity, key: source.key, relation, direction, limit: pageSize, offset: node.group.rows.length });
      const current = row(groupId);
      if (current?.kind !== 'group') return;
      const rows = [...current.group.rows, ...page.rows];
      const total = page.total >= 0 ? page.total : current.group.total;
      patch = { ...current.group, rows, total, status: 'idle' as const, done: page.rows.length < pageSize || (total >= 0 && rows.length >= total) };
    } catch (error) {
      const current = row(groupId);
      if (current?.kind !== 'group') return;
      patch = { ...current.group, status: 'error' as const, error: describe(error) };
    }
    store.update<GroupNode>(groupId, 'group', { group: patch });
  }

  /** Opens one row of a group as its own card, or selects it if it is already open. */
  function openGroupRow(groupId: string, index: number) {
    const node = row(groupId);
    if (node?.kind !== 'group') return;
    const { group } = node;
    const open = group.opened[index];
    if (open !== undefined && store.graph.hasNode(open)) {
      store.select(open, { preserveZoom: true });
      return;
    }
    const target = group.rows[index];
    if (!target) return;
    const [id] = store.addRelated(groupId, { id: group.relation, kind: group.relationKind }, group.direction, [target], false);
    if (id === undefined) return;
    const opened = [...group.opened];
    opened[index] = id;
    store.update<GroupNode>(groupId, 'group', { group: { ...group, opened } });
    store.select(id, { preserveZoom: true });
  }

  return { relations, openRelation, loadMore, openGroupRow };
}

export type Explorer = ReturnType<typeof createExplorer>;
