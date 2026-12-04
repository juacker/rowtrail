import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, createApi, MOCK_MODE, type ApiClient, type ConnectionInfo, type NeighborGroup, type RowRef, type Schema, type SearchResponse } from './api';
import { DetailsPanel } from './components/DetailsPanel';
import { GraphCanvas } from './components/GraphCanvas';
import { LeftPanel } from './components/LeftPanel';
import { TopBar } from './components/TopBar';
import { strings } from './i18n/strings';

type LoadState = { status: 'loading' } | { status: 'ready' } | { status: 'error'; message: string };

export interface Selection {
  row: RowRef;
  groups: NeighborGroup[] | null;
}

function errorMessage(e: unknown): string {
  if (e instanceof ApiError) return e.status === 401 ? strings.errors.noToken : `${e.message} (${e.code})`;
  return e instanceof Error ? e.message : String(e);
}

export function App() {
  const [api, setApi] = useState<ApiClient | null>(null);
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [version, setVersion] = useState<string | null>(null);
  const [connections, setConnections] = useState<ConnectionInfo[]>([]);
  const [schema, setSchema] = useState<Schema>({ entities: [], relations: [] });
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<SearchResponse | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const client = await createApi();
        const [health, conns, sch] = await Promise.all([client.health(), client.listConnections(), client.schema()]);
        if (cancelled) return;
        setApi(client);
        setVersion(health.version);
        setConnections(conns);
        setSchema(sch);
        setLoad({ status: 'ready' });
      } catch (e) {
        if (!cancelled) setLoad({ status: 'error', message: errorMessage(e) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const entityNames = useMemo(() => new Map(schema.entities.map((e) => [e.id, e.display_name])), [schema]);
  const relationNames = useMemo(() => new Map(schema.relations.map((r) => [r.id, r.name])), [schema]);

  const runSearch = useCallback(
    async (q: string) => {
      if (!api || q.trim() === '') return;
      setSearching(true);
      setResults(null);
      setActionError(null);
      setSelection(null);
      try {
        setResults(await api.search({ q }));
      } catch (e) {
        setActionError(errorMessage(e));
      } finally {
        setSearching(false);
      }
    },
    [api],
  );

  const select = useCallback(
    async (row: RowRef) => {
      setSelection({ row, groups: null });
      setActionError(null);
      if (!api || !row.key) {
        setSelection({ row, groups: [] });
        return;
      }
      try {
        const { groups } = await api.neighbors({ entity: row.entity, key: row.key });
        setSelection((current) => current?.row === row ? { row, groups } : current);
      } catch (e) {
        setActionError(errorMessage(e));
      }
    },
    [api],
  );

  return (
    <div className="app" data-testid="app-shell" data-ready={load.status === 'ready'}>
      <title>{strings.appName}</title>
      <TopBar mock={MOCK_MODE} version={version} searching={searching} disabled={load.status !== 'ready'} onSearch={(q) => void runSearch(q)} />
      <LeftPanel connections={connections} schema={schema} />
      <main className="canvas-area">
        {load.status === 'error' ? (
          <div className="banner banner-error" role="alert">
            <strong>{strings.errors.loadFailed}</strong>
            <div>{load.message}</div>
          </div>
        ) : null}
        <GraphCanvas selected={selection?.row ?? null} />
      </main>
      <DetailsPanel
        results={results}
        selection={selection}
        error={actionError}
        entityNames={entityNames}
        relationNames={relationNames}
        onSelect={(row) => void select(row)}
        onBack={() => setSelection(null)}
      />
    </div>
  );
}
