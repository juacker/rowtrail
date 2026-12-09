import { useId, useSyncExternalStore, type CSSProperties } from 'react';
import type { SearchHit, SearchResponse } from '../api';
import { entityColor, type GraphStore } from '../graph/store';
import { strings } from '../i18n/strings';
import { formatCell } from './format';

interface Props {
  results: SearchResponse;
  store: GraphStore;
  entityNames: Map<string, string>;
  entityConnections: Map<string, string>;
  onOpen: (hit: SearchHit, index: number) => void;
}

interface Group { entity: string; hits: { hit: SearchHit; index: number }[] }

// Hits arrive ordered by search pass and column; groups keep the order of each entity's first hit.
function groupByEntity(hits: SearchHit[]): Group[] {
  const groups = new Map<string, Group>();
  hits.forEach((hit, index) => {
    const group = groups.get(hit.entity) ?? { entity: hit.entity, hits: [] };
    group.hits.push({ hit, index });
    groups.set(hit.entity, group);
  });
  return [...groups.values()];
}

export function SearchResults({ results, store, entityNames, entityConnections, onOpen }: Props) {
  const s = strings.details;
  useSyncExternalStore(store.subscribe, () => store.version);
  const name = (entity: string) => entityNames.get(entity) ?? entity;
  return (
    <section data-testid="search-results">
      <h2 className="panel-title" tabIndex={-1}>{s.results(results.hits.length, results.truncated)}</h2>
      <p className="muted small">{s.searchSummary(results.query_kind, results.searched, results.elapsed_ms)}</p>
      {results.errors.length > 0 && (
        <div className="notice" data-testid="search-errors">
          <strong>{s.partialFailures(results.errors.length)}</strong>
          <ul>
            {results.errors.map((e, i) => <li key={i}>{s.columnFailure(name(e.entity), e.column, e.message)}</li>)}
          </ul>
          {results.hits.length > 0 && <p>{s.otherMatchesShown}</p>}
        </div>
      )}
      {results.hits.length === 0 && <p className="muted">{s.noResults}</p>}
      {groupByEntity(results.hits).map((group) => (
        <HitGroup key={group.entity} group={group} name={name(group.entity)} connection={entityConnections.get(group.entity)}
          store={store} onOpen={onOpen} />
      ))}
      {results.hits.some((hit) => hit.row.key === null) && <p className="muted small">{s.keylessNote}</p>}
    </section>
  );
}

function HitGroup({ group, name, connection, store, onOpen }: { group: Group; name: string; connection?: string } & Pick<Props, 'store' | 'onOpen'>) {
  const s = strings.details;
  const headingId = useId();
  return (
    <section className="hit-group" aria-labelledby={headingId}>
      <h3 id={headingId} className="hit-group-title" style={{ '--entity-color': entityColor(group.entity) } as CSSProperties}>
        <span>{name}</span>
        <span className="muted small">{s.groupMeta(group.hits.length, connection)}</span>
      </h3>
      <ul className="hit-list">
        {group.hits.map(({ hit, index }) => {
          const open = store.hitNode(hit) !== null;
          const value = formatCell(hit.row.row[hit.column]);
          return (
            <li key={index}>
              <button type="button" className="hit" data-hit-index={index} data-open={open} onClick={() => onOpen(hit, index)}>
                <span className="hit-label">{hit.row.label}</span>
                <span className="hit-match" title={value}><mark>{hit.column}</mark> <span className="muted">{value}</span></span>
                <span className="muted small">{[open ? s.hitOnCanvas : s.hitOpen, ...(hit.row.key === null ? [s.noKey] : [])].join(' · ')}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
