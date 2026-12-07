import type { Entity, NeighborGroup, Relation } from '../api';
import { relationKey, type RowNode } from '../graph/store';
import { strings } from '../i18n/strings';
import { focusTitleOnRemoval } from './card-focus';

export interface SchemaIndex { entities: Map<string, Entity>; relations: Map<string, Relation> }

interface Props { node: RowNode; index: SchemaIndex; onRetry: () => void; onOpen: (group: NeighborGroup, byPointer: boolean) => void }

/** The row's relations with direction, kind and count. Each opens related rows or a group card. */
export function RelationList({ node, index, onRetry, onOpen }: Props) {
  const s = strings.canvas;
  const state = node.relations;
  const retrying = state?.status === 'loading' && state.retry === true;
  return <section className="card-relations" aria-label={s.relations}>
    {(!state || state.status === 'loading') && <p className="muted" role="status">{s.loadingRelations}</p>}
    {state?.status === 'error' && <p role="alert">{s.relationsFailed(state.message)}</p>}
    {/* One element from failure through retry, so keyboard focus survives a retry that fails again. */}
    {(state?.status === 'error' || retrying) && <button ref={focusTitleOnRemoval} type="button" className="card-link"
      aria-disabled={retrying} onClick={retrying ? undefined : onRetry}>{s.retry}</button>}
    {state?.status === 'ready' && state.groups.length === 0 && <p className="muted">{s.noRelations}</p>}
    {state?.status === 'ready' && state.groups.length > 0 && <ul className="relation-buttons">
      {state.groups.map(group => {
        const relation = index.relations.get(group.relation);
        const key = relationKey(group.relation, group.direction);
        const meta = [group.direction === 'outgoing' ? s.outgoing : s.incoming,
          relation && (relation.kind === 'fk' ? s.fk : s.inferred), relation?.from.columns.join(', ')].filter(Boolean).join(' · ');
        return <li key={key}>
          <button type="button" className="relation-button" data-kind={relation?.kind} title={relation?.name}
            disabled={group.count === 0} aria-busy={node.opening === key} onClick={(event) => onOpen(group, event.detail > 0)}>
            <span className="relation-name">{index.entities.get(group.target_entity)?.display_name ?? group.target_entity}</span>
            <small>{meta}</small>
            <b className="relation-count">
              {group.count < 0 ? <><span aria-hidden="true">?</span><span className="sr-only">{s.countUnavailable}</span></> : s.count(group.count)}
            </b>
          </button>
        </li>;
      })}
    </ul>}
    {node.openError && <p role="alert">{s.openFailed(node.openError)}</p>}
  </section>;
}
