import { useLayoutEffect, useRef, type Ref } from 'react';
import type { Selection } from '../graph/selection';
import type { SearchHit, SearchResponse } from '../api';
import type { GraphStore } from '../graph/store';
import { strings } from '../i18n/strings';
import { formatCell } from './format';
import { SearchResults } from './SearchResults';

interface Props {
  results: SearchResponse | null;
  selection: Selection | null;
  error: string | null;
  store: GraphStore;
  entityNames: Map<string, string>;
  entityConnections: Map<string, string>;
  relationNames: Map<string, string>;
  onOpen: (hit: SearchHit) => void;
  onBack: () => void;
}

type FocusTarget = { to: 'back' } | { to: 'hit'; index: number } | { to: 'results' };

export function DetailsPanel({ results, selection, error, store, entityNames, entityConnections, relationNames, onOpen, onBack }: Props) {
  const s = strings.details;
  const panel = useRef<HTMLElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const openedHit = useRef<{ results: SearchResponse; hit: SearchHit; index: number } | null>(null);
  const pendingFocus = useRef<FocusTarget | null>(null);
  // Opening a hit replaces the list with its details. Back returns to the hit that opened the selected
  // row, or to the results heading when the row came from elsewhere.
  useLayoutEffect(() => {
    const target = pendingFocus.current;
    if (target?.to === 'back' && selection) back.current?.focus();
    else if (target?.to === 'hit' && !selection && results) panel.current?.querySelector<HTMLElement>(`[data-hit-index="${target.index}"]`)?.focus();
    else if (target?.to === 'results' && !selection && results) panel.current?.querySelector<HTMLElement>('[data-testid="search-results"] h2')?.focus();
    else return;
    pendingFocus.current = null;
  }, [selection, results]);
  // A hit stays the origin only while its row stays selected; a later selection came from elsewhere.
  useLayoutEffect(() => {
    const opened = openedHit.current;
    if (opened && store.hitNode(opened.hit) !== store.selected) openedHit.current = null;
  }, [selection, store]);
  return (
    <aside ref={panel} className="panel panel-right" aria-label={s.title} data-testid="details-panel">
      {error ? (
        <div className="banner banner-error" role="alert">
          {strings.errors.generic(error)}
        </div>
      ) : null}
      {selection ? (
        <RowDetails selection={selection} entityNames={entityNames} relationNames={relationNames} backRef={back}
          onBack={results ? () => {
            const opened = openedHit.current;
            pendingFocus.current = opened?.results === results && store.hitNode(opened.hit) === store.selected
              ? { to: 'hit', index: opened.index } : { to: 'results' };
            onBack();
          } : null} />
      ) : results ? (
        <SearchResults results={results} store={store} entityNames={entityNames} entityConnections={entityConnections}
          onOpen={(hit, index) => {
            onOpen(hit);
            // The app may refuse to open a hit, for example while a connection is being removed.
            if (store.selected === null || store.hitNode(hit) !== store.selected) return;
            openedHit.current = { results, hit, index };
            pendingFocus.current = { to: 'back' };
          }} />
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
  backRef,
  onBack,
}: {
  selection: Selection;
  entityNames: Map<string, string>;
  relationNames: Map<string, string>;
  backRef: Ref<HTMLButtonElement>;
  onBack: (() => void) | null;
}) {
  const s = strings.details;
  const { row } = selection;
  return (
    <section data-testid="row-details">
      {onBack ? (
        <button ref={backRef} type="button" className="link" onClick={onBack}>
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
