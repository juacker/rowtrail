import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ApiError, createApi, MOCK_MODE, type AddConnectionRequest, type ApiClient, type ConnectionInfo, type Schema, type SearchResponse } from './api';
import { consumeTokenFragment } from './api/token';
import { ConnectionForm } from './components/ConnectionForm';
import { DetailsPanel } from './components/DetailsPanel';
import { GraphCanvas } from './components/GraphCanvas';
import { LeftPanel } from './components/LeftPanel';
import { PanelToggle } from './components/PanelToggle';
import { TopBar } from './components/TopBar';
import { createExplorer, type Explorer as RowExplorer } from './graph/explore';
import { selectionReader } from './graph/selection';
import { GraphStore, nodeEntity } from './graph/store';
import { strings } from './i18n/strings';

type LoadState = { status: 'loading' } | { status: 'ready' } | { status: 'error'; message: string };


function errorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 401) return e.tokenSent ? strings.errors.rejectedToken : strings.errors.noToken;
    return `${e.message} (${e.code})`;
  }
  return e instanceof Error ? e.message : String(e);
}

function pickerError(e: unknown): string {
  const s = strings.connections;
  if (!(e instanceof ApiError)) return s.pickerFailed;
  if (e.status === 401) return errorMessage(e);
  switch (e.code) {
    case 'cannot_open_readonly': return s.pickerReadOnly;
    case 'unsupported_url': return s.pickerUnsupported;
    case 'picker_busy': return s.pickerBusy;
    case 'picker_unavailable': return s.pickerUnavailable;
    case 'picker_timeout': return s.pickerTimeout;
    default: return s.pickerFailed;
  }
}

function redactConnectionError(message: string, url: string): string {
  let redacted = message.replaceAll(url, '•••');
  try {
    let parsed: URL | undefined;
    try {
      parsed = new URL(url);
    } catch {
      if (url.includes('@')) return strings.connections.hiddenAddError;
    }
    const passwords = new Set<string>();
    if (parsed?.password) {
      passwords.add(parsed.password);
      passwords.add(decodeURIComponent(parsed.password));
    }
    for (const [key, value] of parsed?.searchParams ?? []) {
      if (value && /^(password|pwd)$/i.test(key)) passwords.add(value);
    }
    for (const password of passwords) redacted = redacted.replaceAll(password, '•••');
    // Drivers may normalize a URL or use different percent escapes in a password.
    const decoded = redacted.replace(/(?:%[0-9a-f]{2})+/gi, decodeURIComponent);
    if (/\b[a-z][a-z0-9+.-]*:\/\//i.test(decoded)) return strings.connections.hiddenAddError;
    for (const password of passwords) if (decoded.includes(password)) return strings.connections.hiddenAddError;
    return /[\p{L}\p{N}]/u.test(redacted) ? redacted : strings.connections.hiddenAddError;
  } catch {
    return strings.connections.hiddenAddError;
  }
}

export function App() {
  const [session, setSession] = useState(0);
  useEffect(() => {
    function changeSession() {
      if (consumeTokenFragment({ location, history, storage: sessionStorage })) setSession((current) => current + 1);
    }
    window.addEventListener('hashchange', changeSession);
    return () => window.removeEventListener('hashchange', changeSession);
  }, []);
  return <Explorer key={session} />;
}

function Explorer() {
  const [graph] = useState(() => new GraphStore());
  const [api, setApi] = useState<ApiClient | null>(null);
  const [load, setLoad] = useState<LoadState>({ status: 'loading' });
  const [version, setVersion] = useState<string | null>(null);
  const [connections, setConnections] = useState<ConnectionInfo[]>([]);
  const [schema, setSchema] = useState<Schema>({ entities: [], relations: [] });
  const owners = useRef(new Map<string, string>());
  const deleting = useRef(false);
  const [editing, setEditing] = useState(false);
  const [pickerUncertain, setPickerUncertain] = useState(false);
  const [saving, setSaving] = useState(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const activeSearch = useRef<AbortController | null>(null);
  const searchGeneration = useRef(0);
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<SearchResponse | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [explorer, setExplorer] = useState<RowExplorer | null>(null);
  const [leftOpen, setLeftOpen] = useState(true);
  const leftPanelId = useId();
  const leftToggle = useRef<HTMLButtonElement>(null);

  const updateSchema = useCallback((next: Schema) => {
    const nextOwners = new Map(next.entities.map((entity) => [entity.id, entity.connection_id]));
    // A table can disappear on re-introspection while its rows are still plotted.
    graph.graph.forEachNode((_, node) => {
      const entity = nodeEntity(node);
      const owner = owners.current.get(entity);
      if (owner !== undefined && !nextOwners.has(entity)) nextOwners.set(entity, owner);
    });
    owners.current = nextOwners;
    setSchema(next);
  }, [graph]);

  // While a connection is being removed, only rows of a known connection may be plotted, so removal can find its own.
  const admit = useCallback((entity: string, refusal: string) => {
    if (!deleting.current || owners.current.has(entity)) return true;
    setActionError(refusal);
    return false;
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const client = await createApi();
        const [health, conns, sch] = await Promise.all([client.health(), client.listConnections(), client.schema()]);
        if (cancelled) return;
        setApi(client);
        setExplorer(createExplorer(client, graph, errorMessage, (entity) => admit(entity, strings.connections.waitToOpenRelation)));
        setVersion(health.version);
        setConnections(conns);
        updateSchema(sch);
        setLoad({ status: 'ready' });
      } catch (e) {
        if (!cancelled) setLoad({ status: 'error', message: errorMessage(e) });
      }
    })();
    return () => {
      cancelled = true;
      activeSearch.current?.abort();
    };
  }, [updateSchema, graph, admit]);

  async function refreshCatalog(mode: 'together' | 'list-first' = 'together') {
    if (!api) return;
    try {
      if (mode === 'list-first') {
        setConnections(await api.listConnections());
        updateSchema(await api.schema());
      } else {
        const [conns, sch] = await Promise.all([api.listConnections(), api.schema()]);
        setConnections(conns);
        updateSchema(sch);
      }
      setCatalogError(null);
    } catch (e) {
      setCatalogError(errorMessage(e));
    }
  }

  async function retryCatalog() {
    if (saving) return;
    setSaving(true);
    try {
      await refreshCatalog(pickerUncertain ? 'list-first' : 'together');
    } finally {
      setSaving(false);
    }
  }

  async function finishAdd(added: ConnectionInfo) {
    setConnections((current) => [...current, added]);
    setConnectionError(null);
    await refreshCatalog();
    setEditing(false);
  }

  async function addConnection(body: AddConnectionRequest) {
    if (!api || saving) return;
    setSaving(true);
    setConnectionError(null);
    try {
      await finishAdd(await api.addConnection(body));
    } catch (e) {
      const message = e instanceof ApiError && (['unsupported_url', 'connect_failed', 'cannot_open_readonly'].includes(e.code)) ? e.message : errorMessage(e);
      setConnectionError(redactConnectionError(message, body.url));
    } finally {
      setSaving(false);
    }
  }

  async function pickSqlite(name?: string) {
    if (!api || saving) return;
    setSaving(true);
    try {
      const added = await api.pickSqlite(name);
      if (added) await finishAdd(added);
    } catch (e) {
      if (e instanceof ApiError && (e.code === 'network_error' || e.code === 'bad_response')) {
        setEditing(true);
        setPickerUncertain(true);
        setConnectionError(strings.connections.pickerUnconfirmed);
        await refreshCatalog('list-first');
      } else {
        setConnectionError(pickerError(e));
      }
    } finally {
      setSaving(false);
    }
  }

  async function removeConnection(id: string) {
    if (!api || saving) return;
    setSaving(true);
    setActionError(null);
    try {
      const hasUnknownRows = () => graph.graph.someNode((_, node) => !owners.current.has(nodeEntity(node)));
      if (catalogError !== null || hasUnknownRows()) {
        const fresh = await api.schema().catch((error: unknown) => {
          if (hasUnknownRows()) throw error;
          return null;
        });
        if (fresh) updateSchema(fresh);
        if (hasUnknownRows()) throw new Error(strings.connections.unknownRowOwner);
      }
      deleting.current = true;
      await api.deleteConnection(id);
      setConnections((current) => current.filter((connection) => connection.id !== id));
      for (const node of graph.graph.filterNodes((_, node) => owners.current.get(nodeEntity(node)) === id)) graph.remove(node);
      ++searchGeneration.current;
      activeSearch.current?.abort();
      setSearching(false);
      setResults(null);
      setActionError((error) => error === strings.connections.waitForRemoval || error === strings.connections.waitToOpenRelation ? null : error);
      deleting.current = false;
      await refreshCatalog();
    } catch (e) {
      setActionError(errorMessage(e));
    } finally {
      deleting.current = false;
      setSaving(false);
    }
  }

  const entityNames = useMemo(() => new Map(schema.entities.map((e) => [e.id, e.display_name])), [schema]);
  const relationNames = useMemo(() => new Map(schema.relations.map((r) => [r.id, r.name])), [schema]);
  const entityConnections = useMemo(() => {
    const names = new Map(connections.map((c) => [c.id, c.name]));
    const result = new Map<string, string>();
    for (const e of schema.entities) {
      const name = names.get(e.connection_id);
      if (name !== undefined) result.set(e.id, name);
    }
    return result;
  }, [connections, schema]);

  const runSearch = useCallback(
    async (q: string) => {
      if (!api || q.trim() === '') return;
      const generation = ++searchGeneration.current;
      activeSearch.current?.abort();
      const controller = new AbortController();
      activeSearch.current = controller;
      setSearching(true);
      setResults(null);
      setActionError(null);
      graph.select(null);
      try {
        const response = await api.search({ q }, controller.signal);
        if (generation === searchGeneration.current) setResults(response);
      } catch (e) {
        if (generation === searchGeneration.current) setActionError(errorMessage(e));
      } finally {
        if (generation === searchGeneration.current) {
          activeSearch.current = null;
          setSearching(false);
        }
      }
    },
    [api, graph],
  );

  // The panel shows the selected card's relations as the canvas loaded them, so a retry on the card also updates it.
  const readSelection = useMemo(() => selectionReader(graph, explorer !== null), [graph, explorer]);
  const selection = useSyncExternalStore(graph.subscribe, readSelection);

  useEffect(() => graph.subscribe((event) => {
    if (event.type !== 'selection') return;
    setActionError(null);
    if (graph.selected !== null) explorer?.relations(graph.selected).catch(() => undefined);
  }), [graph, explorer]);

  return (
    <div className="app" data-testid="app-shell" data-ready={load.status === 'ready'} data-left-panel={leftOpen ? 'open' : 'collapsed'}>
      <title>{strings.appName}</title>
      <TopBar mock={MOCK_MODE} version={version} searching={searching} disabled={load.status !== 'ready'} onSearch={(q) => void runSearch(q)}
        leading={<PanelToggle ref={leftToggle} panelId={leftPanelId} expanded={leftOpen} onToggle={() => { setLeftOpen((open) => !open); }} />} />
      <LeftPanel id={leftPanelId} collapsed={!leftOpen} fallbackFocus={leftToggle} connections={connections} schema={schema} busy={saving || load.status !== 'ready'} editing={editing} pickerUncertain={pickerUncertain}
        catalogError={catalogError} onRetry={() => void retryCatalog()}
        onAdd={() => { setEditing(true); setConnectionError(null); }} onRemove={(id) => void removeConnection(id)} />
      <main className="canvas-area">
        {load.status === 'error' ? (
          <div className="banner banner-error" role="alert">
            <strong>{strings.errors.loadFailed}</strong>
            <div>{load.message}</div>
          </div>
        ) : null}
        {load.status === 'ready' && (editing || connections.length === 0) ? (
          <ConnectionForm first={connections.length === 0} busy={saving} error={connectionError}
            onPick={(name) => void pickSqlite(name)} onSubmit={(body) => void addConnection(body)} onCancel={() => { setEditing(false); setConnectionError(null); }} />
        ) : <GraphCanvas store={graph} schema={schema} explorer={explorer} />}
      </main>
      <DetailsPanel
        results={results}
        selection={selection}
        error={actionError}
        store={graph}
        entityNames={entityNames}
        entityConnections={entityConnections}
        relationNames={relationNames}
        onOpen={(hit) => { if (admit(hit.row.entity, strings.connections.waitForRemoval)) graph.openHit(hit); }}
        onBack={() => graph.select(null)}
      />
    </div>
  );
}
