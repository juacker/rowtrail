import type { NeighborGroup, RowRef } from '../api';
import type { GraphStore, RelationsState } from './store';

export type Selection = { row: RowRef } & (
  | { status: 'loading' }
  | { status: 'ready'; groups: NeighborGroup[] }
  | { status: 'error'; message: string }
);

const noRelations: RelationsState = { status: 'ready', groups: [] };
const loadingRelations: RelationsState = { status: 'loading' };

/**
 * Reads the selected row card and its relations as the canvas loaded them, so the details panel
 * and the card never disagree. Returns the same object until the row or its relations change.
 */
export function selectionReader(graph: GraphStore, canLoad: boolean) {
  let shown: { row?: RowRef; relations?: RelationsState; selection: Selection | null } = { selection: null };
  return (): Selection | null => {
    const node = graph.selected === null ? null : graph.graph.getNodeAttributes(graph.selected);
    if (node?.kind !== 'row') return null;
    const relations = node.row.key === null || !canLoad ? noRelations : node.relations ?? loadingRelations;
    if (shown.row !== node.row || shown.relations !== relations) shown = { row: node.row, relations, selection: { row: node.row, ...relations } };
    return shown.selection;
  };
}
