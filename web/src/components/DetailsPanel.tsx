import type { Selection } from '../graph/selection';
import type { RowRef, SearchResponse } from '../api';
import { strings } from '../i18n/strings';
import { formatCell } from './format';

interface Props {
  results: SearchResponse | null;
  selection: Selection | null;
  error: string | null;
  entityNames: Map<string, string>;
  relationNames: Map<string, string>;
  onSelect: (row: RowRef) => void;
  onBack: () => void;
}

export function DetailsPanel({ results, selection, error, entityNames, relationNames, onSelect, onBack }: Props) {
  const s = strings.details;
  return (
    <aside className="panel panel-right" aria-label={s.title} data-testid="details-panel">
      {error ? (
        <div className="banner banner-error" role="alert">
          {strings.errors.generic(error)}
        </div>
      ) : null}
      {selection ? (
        <RowDetails selection={selection} entityNames={entityNames} relationNames={relationNames} onBack={results ? onBack : null} />
      ) : results ? (
        <section data-testid="search-results">
          <h2 className="panel-title">{s.results(results.hits.length, results.truncated)}</h2>
          <p className="muted small">
            {s.searchSummary(results.query_kind, results.searched, results.elapsed_ms)}
          </p>
          {results.errors.length > 0 ? (
            <p className="flag flag-warn" title={results.errors.map((e) => `${e.entity}.${e.column}: ${e.message}`).join('\n')}>
              {s.partialFailures(results.errors.length)}
            </p>
          ) : null}
          {results.hits.length === 0 ? <p className="muted">{s.noResults}</p> : null}
          <ul className="hit-list">
            {results.hits.map((h, i) => (
              <li key={`${h.entity}|${h.column}|${i}`}>
                <button type="button" className="hit" onClick={() => onSelect(h.row)}>
                  <span className="hit-label">{h.row.label}</span>
                  <span className="muted small">
                    {s.match(entityNames.get(h.entity) ?? h.entity, h.column)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : (
        <>
          <h2 className="panel-title">{s.title}</h2>
          <p className="muted">{s.empty}</p>
        </>
      )}
    </aside>
  );
}

function RowDetails({
  selection,
  entityNames,
  relationNames,
  onBack,
}: {
  selection: Selection;
  entityNames: Map<string, string>;
  relationNames: Map<string, string>;
  onBack: (() => void) | null;
}) {
  const s = strings.details;
  const { row } = selection;
  return (
    <section data-testid="row-details">
      {onBack ? (
        <button type="button" className="link" onClick={onBack}>
          {s.back}
        </button>
      ) : null}
      <h2 className="panel-title">{row.label}</h2>
      <p className="muted small">{entityNames.get(row.entity) ?? row.entity}</p>
      <h3 className="section-title">{s.fields}</h3>
      <dl className="fields">
        {Object.entries(row.row).map(([k, v]) => (
          <div key={k} className="field">
            <dt>{k}</dt>
            <dd className={v === null ? 'muted' : undefined}>{formatCell(v)}</dd>
          </div>
        ))}
      </dl>
      <h3 className="section-title">{s.relations}</h3>
      {selection.status === 'loading' && <p className="muted" role="status">{s.loading}</p>}
      {selection.status === 'error' && <p className="banner banner-error" role="alert">{s.loadFailed(selection.message)}</p>}
      {selection.status === 'ready' && selection.groups.length === 0 && <p className="muted">{s.noRelations}</p>}
      <ul className="relation-list" data-testid="relation-list">
        {selection.status === 'ready' && selection.groups.map((g) => (
          <li key={`${g.relation}|${g.direction}`} className="relation" title={relationNames.get(g.relation) ?? g.relation}>
            <span className="rel-dir">{g.direction === 'outgoing' ? s.outgoing : s.incoming}</span>
            <span className="rel-target">{entityNames.get(g.target_entity) ?? g.target_entity}</span>
            <span className="rel-count">{s.count(g.count)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
