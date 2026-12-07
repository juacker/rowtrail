import type { ApiClient, NeighborGroup, RelationKind } from '../api';
import { strings } from '../i18n/strings';
import { relationKey, type CanvasNode, type FocusOptions, type GraphStore, type Group, type GroupNode, type RowNode } from './store';

export const pageSize = 25;

/** `entityLabel` is the display name of the relation's target entity. */
export interface OpenRelation { group: NeighborGroup; kind: RelationKind; entityLabel: string }

/** The node patch for a group's state, keeping its canvas label in step with its total. */
function groupPatch(group: Group) {
  return { group, label: strings.canvas.groupLabel(group.total, group.entityLabel) };
}

/**
 * Loads relations and related rows for cards on the canvas. A closed card can be reopened under
 * the same ID, so each response is applied only to the card instance that requested it.
 * `admit` decides, when a card is about to be added, whether rows of that entity may be plotted now.
 */
export function createExplorer(api: Pick<ApiClient, 'neighbors' | 'related'>, store: GraphStore, describe: (error: unknown) => string,
  admit: (entity: string) => boolean = () => true) {
  const pending = new Map<string, { instance: number; request: Promise<NeighborGroup[]> }>();
  const node = (id: string) => store.graph.hasNode(id) ? store.graph.getNodeAttributes(id) : undefined;
  /** The card, if it is still the instance that made the request. */
  const live = <K extends CanvasNode['kind']>(id: string, kind: K, instance: number) => {
    const current = node(id);
    return current?.kind === kind && current.instance === instance ? current as Extract<CanvasNode, { kind: K }> : undefined;
  };

  /** The row's relations, fetched once per card. A failed fetch is retried on the next call. */
  function relations(id: string): Promise<NeighborGroup[]> {
    const card = node(id);
    if (card?.kind !== 'row') return Promise.resolve([]);
    if (card.relations?.status === 'ready') return Promise.resolve(card.relations.groups);
    const { key, entity } = card.row;
    if (key === null) return Promise.resolve([]);
    const { instance } = card;
    const inFlight = pending.get(id);
    if (inFlight?.instance === instance) return inFlight.request;
    store.update<RowNode>(id, 'row', { relations: card.relations?.status === 'error' ? { status: 'loading', retry: true } : { status: 'loading' } });
    const request = api.neighbors({ entity, key }).then(({ groups }) => {
      if (live(id, 'row', instance)) store.update<RowNode>(id, 'row', { relations: { status: 'ready', groups } });
      return groups;
    }, (error: unknown) => {
      if (live(id, 'row', instance)) store.update<RowNode>(id, 'row', { relations: { status: 'error', message: describe(error) } });
      throw error;
    }).finally(() => { if (pending.get(id)?.request === request) pending.delete(id); });
    pending.set(id, { instance, request });
    return request;
  }

  /**
   * Up to 25 rows open as connected cards, framed by `view`; more, or an unknown count, open a group card, selected with
   * `view`. A response that arrives once `current` is false, after a newer user action, adds its rows without moving the
   * camera or selection; one that grows into a group selects it only while `follows`, as focus can follow to it.
   */
  async function openRelation(id: string, { group, kind, entityLabel }: OpenRelation, view: FocusOptions = {}, current = () => true, follows = current) {
    const card = node(id);
    if (card?.kind !== 'row' || card.row.key === null || card.opening !== undefined) return;
    const { instance } = card;
    const { entity, key } = card.row;
    const source = { entity, key, label: card.row.label };
    const common = { source, relation: group.relation, relationKind: kind, direction: group.direction, entity: group.target_entity, entityLabel };
    if (group.count < 0 || group.count > pageSize) {
      if (!admit(group.target_entity)) return;
      const groupId = store.openGroup(id, { ...common, total: group.count, rows: [] }, view);
      const opened = groupId === null ? undefined : node(groupId);
      // Reopening keeps the pages already loaded; only an empty group fetches its first page.
      if (groupId !== null && opened?.kind === 'group' && opened.group.rows.length === 0) await loadMore(groupId);
      return;
    }
    store.update<RowNode>(id, 'row', { opening: relationKey(group.relation, group.direction), openError: undefined });
    try {
      const { rows, total } = await api.related({ entity, key, relation: group.relation, direction: group.direction, limit: pageSize });
      if (!live(id, 'row', instance)) return;
      store.update<RowNode>(id, 'row', { opening: undefined });
      if (!admit(group.target_entity)) return;
      if (total < 0 || total > pageSize) {
        // The count changed since it was read: page the relation instead of dropping rows.
        store.openGroup(id, { ...common, total, rows, done: rows.length < pageSize }, follows() && view);
      } else {
        store.addRelated(id, { id: group.relation, kind }, group.direction, rows, current() && view);
      }
    } catch (error) {
      if (live(id, 'row', instance)) store.update<RowNode>(id, 'row', { opening: undefined, openError: describe(error) });
    }
  }

  /** Appends the next 25 rows to a group card. */
  async function loadMore(groupId: string) {
    const card = node(groupId);
    if (card?.kind !== 'group' || card.group.status === 'loading' || card.group.done) return;
    const { instance } = card;
    const { source, relation, direction } = card.group;
    store.update<GroupNode>(groupId, 'group', { group: { ...card.group, status: 'loading', error: undefined } });
    let patch: Group;
    try {
      const page = await api.related({ entity: source.entity, key: source.key, relation, direction, limit: pageSize, offset: card.group.rows.length });
      const current = live(groupId, 'group', instance);
      if (!current) return;
      const rows = [...current.group.rows, ...page.rows];
      // Each page reports the total afresh; an earlier count says nothing about rows added since.
      const done = page.rows.length < pageSize || (page.total >= 0 && rows.length >= page.total);
      patch = { ...current.group, rows, total: page.total, status: 'idle', done };
    } catch (error) {
      const current = live(groupId, 'group', instance);
      if (!current) return;
      patch = { ...current.group, status: 'error', error: describe(error) };
    }
    store.update<GroupNode>(groupId, 'group', groupPatch(patch));
  }

  /** Opens one row of a group as its own card, or selects it if it is already open, with `view`. */
  function openGroupRow(groupId: string, index: number, view: FocusOptions = {}) {
    const card = node(groupId);
    if (card?.kind !== 'group') return;
    const { group } = card;
    const open = group.opened[index];
    if (open !== undefined && store.graph.hasNode(open)) {
      store.select(open, { ...view, preserveZoom: true });
      return;
    }
    const target = group.rows[index];
    if (!target || !admit(group.entity)) return;
    const [id] = store.addRelated(groupId, { id: group.relation, kind: group.relationKind }, group.direction, [target], false);
    if (id === undefined) return;
    const opened = [...group.opened];
    opened[index] = id;
    store.update<GroupNode>(groupId, 'group', { group: { ...group, opened } });
    store.select(id, { ...view, preserveZoom: true });
  }

  return { relations, openRelation, loadMore, openGroupRow };
}

export type Explorer = ReturnType<typeof createExplorer>;
