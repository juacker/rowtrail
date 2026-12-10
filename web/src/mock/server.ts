// In-browser implementation of every endpoint in docs/API.md, answering through a `fetch`-compatible
// function so the real HTTP client code path is exercised. Development only (VITE_MOCK=1).

import type { FetchFn } from '../api/client';
import type {
  AddConnectionRequest,
  ConnectionInfo,
  Direction,
  Engine,
  NeighborGroup,
  QueryKind,
  Relation,
  RowRef,
  Schema,
  SearchError,
  SearchHit,
  SearchResponse,
  Semantic,
} from '../api/types';
import { classifyQuery } from './classify';
import { buildDataset, MOCK_DATASET_MARKER, SLOW_ENTITIES, type MockConnection, type MockDataset, type MockRow, type MockTable } from './dataset';

export const MOCK_TOKEN = import.meta.env.VITE_DEV_TOKEN || 'rowtrail-browser-mock';

export interface MockOptions {
  token?: string;
  /** Simulated latency per request in ms: a fixed number or a [min, max] range. Default [40, 160]. */
  latencyMs?: number | [number, number];
  /** Seed or prebuilt dataset. */
  dataset?: MockDataset;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const SEARCH_DEFAULT_LIMIT = 50;
const SEARCH_MAX_LIMIT = 500;
const RELATED_DEFAULT_LIMIT = 25;
const RELATED_MAX_LIMIT = 1000;

const SUPPORTED_SCHEMES: Record<string, Engine> = {
  postgres: 'postgres',
  postgresql: 'postgres',
  mysql: 'mysql',
  mariadb: 'mysql',
  sqlite: 'sqlite',
  mssql: 'mssql',
  sqlserver: 'mssql',
};

const PREFIX_SEMANTICS: ReadonlySet<Semantic> = new Set(['name', 'email', 'text', 'status', 'other']);
const EXACT_TEXT_SEMANTICS: ReadonlySet<Semantic> = new Set(['url', 'phone']);
const COMPATIBLE: Record<Exclude<QueryKind, 'text'>, ReadonlySet<Semantic>> = {
  email: new Set(['email']),
  uuid: new Set(['uuid']),
  integer: new Set(['id', 'number', 'money']),
  number: new Set(['number', 'money', 'latitude', 'longitude']),
  date: new Set(['date', 'datetime']),
};

export class MockServer {
  private connections: MockConnection[];
  private nextConnectionNumber: number;
  readonly marker = MOCK_DATASET_MARKER;

  constructor(dataset: MockDataset = buildDataset()) {
    this.connections = [...dataset.connections];
    this.nextConnectionNumber = this.connections.length + 1;
  }

  // ---- lookup helpers ----

  private tables(): MockTable[] {
    return this.connections.flatMap((c) => c.tables);
  }

  private relations(): Relation[] {
    return this.connections.flatMap((c) => c.relations);
  }

  private table(entityId: unknown): MockTable {
    if (typeof entityId !== 'string') throw new HttpError(400, 'bad_request', '"entity" must be a string');
    const t = this.tables().find((x) => x.entity.id === entityId);
    if (!t) throw new HttpError(404, 'not_found', `Unknown entity: ${entityId}`);
    return t;
  }

  private findByKey(t: MockTable, key: unknown): MockRow {
    const pk = t.entity.primary_key;
    if (pk.length === 0) throw new HttpError(400, 'bad_request', `Entity ${t.entity.id} has no usable key`);
    if (typeof key !== 'object' || key === null) throw new HttpError(400, 'bad_request', '"key" must be an object');
    const k = key as Record<string, unknown>;
    for (const c of pk) if (!(c in k)) throw new HttpError(400, 'bad_request', `"key" is missing column ${c}`);
    const row = t.rows.find((r) => pk.every((c) => sameValue(r[c], k[c])));
    if (!row) throw new HttpError(404, 'not_found', 'Row not found');
    return row;
  }

  private rowRef(t: MockTable, row: MockRow): RowRef {
    const pk = t.entity.primary_key;
    const key = pk.length > 0 ? Object.fromEntries(pk.map((c) => [c, row[c]])) : null;
    const labelValue = t.entity.label_column ? row[t.entity.label_column] : null;
    const label =
      labelValue !== null && labelValue !== undefined
        ? text(labelValue)
        : key
          ? `${t.entity.display_name} ${Object.values(key).map(text).join(' · ')}`
          : t.entity.display_name;
    return { entity: t.entity.id, key, label, row: { ...row } };
  }

  // ---- endpoints ----

  health() {
    return { ok: true as const, version: '0.0.0-mock' };
  }

  listConnections(): ConnectionInfo[] {
    return this.connections.map((c) => c.info);
  }

  addConnection(body: AddConnectionRequest): ConnectionInfo {
    if (typeof body.url !== 'string' || body.url === '') throw new HttpError(400, 'bad_request', '"url" is required');
    const m = /^([a-z]+):\/\/(.*)$/i.exec(body.url);
    const engine = m?.[1] ? SUPPORTED_SCHEMES[m[1].toLowerCase()] : undefined;
    if (!m || !engine) throw new HttpError(400, 'unsupported_url', 'Unsupported connection URL scheme');
    const rest = m[2] ?? '';
    if (/fail|unreachable/i.test(rest)) {
      throw new HttpError(502, 'connect_failed', 'Could not connect: connection refused');
    }
    const path = engine === 'sqlite' ? rest.split(/[?#]/)[0] : new URL(body.url).pathname;
    const database = path?.split('/').filter(Boolean).pop() ?? 'database';
    const id = `c${this.nextConnectionNumber++}`;
    const info: ConnectionInfo = {
      id,
      name: body.name ?? database,
      engine,
      database,
      readonly: { session_enforced: true, user_can_write: null, notes: ['Mock connection: introspection found no tables.'] },
      entity_count: 0,
    };
    this.connections.push({ info, tables: [], relations: [] });
    return info;
  }

  deleteConnection(id: string): void {
    const before = this.connections.length;
    this.connections = this.connections.filter((c) => c.info.id !== id);
    if (this.connections.length === before) throw new HttpError(404, 'not_found', `Unknown connection: ${id}`);
  }

  refreshConnection(id: string): ConnectionInfo {
    const c = this.connections.find((x) => x.info.id === id);
    if (!c) throw new HttpError(404, 'not_found', `Unknown connection: ${id}`);
    return c.info;
  }

  schema(): Schema {
    return { entities: this.tables().map((t) => t.entity), relations: this.relations() };
  }

  search(body: { q?: unknown; limit?: unknown; connections?: unknown }): SearchResponse {
    const started = performance.now();
    if (typeof body.q !== 'string' || body.q.trim() === '') throw new HttpError(400, 'bad_request', '"q" must be a non-empty string');
    const q = body.q.trim();
    const limit = clamp(body.limit, SEARCH_DEFAULT_LIMIT, 1, SEARCH_MAX_LIMIT);
    const only = Array.isArray(body.connections) ? new Set(body.connections.map(String)) : null;
    const kind = classifyQuery(q);

    const exact: SearchHit[] = [];
    const prefix: SearchHit[] = [];
    const errors: SearchError[] = [];
    let searched = 0;
    const qLower = q.toLowerCase();

    for (const conn of this.connections) {
      if (only && !only.has(conn.info.id)) continue;
      for (const t of conn.tables) {
        for (const col of t.entity.columns) {
          let mode: 'exact' | 'prefix' | null = null;
          if (kind === 'text') {
            if (PREFIX_SEMANTICS.has(col.semantic)) mode = 'prefix';
            else if (EXACT_TEXT_SEMANTICS.has(col.semantic)) mode = 'exact';
          } else if (COMPATIBLE[kind].has(col.semantic)) {
            mode = 'exact';
          }
          if (!mode) continue;
          searched++;
          if (kind === 'text' && SLOW_ENTITIES.has(t.entity.id)) {
            errors.push({ entity: t.entity.id, column: col.name, message: 'canceling statement due to statement timeout' });
            continue;
          }
          for (const row of t.rows) {
            const v = row[col.name];
            if (v === null || v === undefined) continue;
            const hit = () => ({ entity: t.entity.id, column: col.name, row: this.rowRef(t, row) });
            if (matchesExact(kind, v, q)) exact.push(hit());
            else if (mode === 'prefix' && typeof v === 'string' && v.toLowerCase().startsWith(qLower)) prefix.push(hit());
          }
        }
      }
    }

    const all = [...exact, ...prefix];
    return {
      query_kind: kind,
      hits: all.slice(0, limit),
      searched,
      truncated: all.length > limit,
      elapsed_ms: Math.max(1, Math.round(performance.now() - started)),
      errors,
    };
  }

  row(body: { entity?: unknown; key?: unknown }): RowRef {
    const t = this.table(body.entity);
    return this.rowRef(t, this.findByKey(t, body.key));
  }

  neighbors(body: { entity?: unknown; key?: unknown }): { groups: NeighborGroup[] } {
    const t = this.table(body.entity);
    const row = this.findByKey(t, body.key);
    const groups: NeighborGroup[] = [];
    for (const rel of this.relations()) {
      if (rel.from.entity === t.entity.id) {
        groups.push({ relation: rel.id, direction: 'outgoing', target_entity: rel.to.entity, count: this.outgoing(rel, row).length });
      }
      if (rel.to.entity === t.entity.id) {
        const count = SLOW_ENTITIES.has(rel.from.entity) ? -1 : this.incoming(rel, row).length;
        groups.push({ relation: rel.id, direction: 'incoming', target_entity: rel.from.entity, count });
      }
    }
    return { groups };
  }

  related(body: { entity?: unknown; key?: unknown; relation?: unknown; direction?: unknown; limit?: unknown; offset?: unknown }) {
    const t = this.table(body.entity);
    const row = this.findByKey(t, body.key);
    const rel = this.relations().find((r) => r.id === body.relation);
    if (!rel) throw new HttpError(404, 'not_found', `Unknown relation: ${String(body.relation)}`);
    const direction = body.direction as Direction;
    if (direction !== 'outgoing' && direction !== 'incoming') {
      throw new HttpError(400, 'bad_request', '"direction" must be "outgoing" or "incoming"');
    }
    const side = direction === 'outgoing' ? rel.from : rel.to;
    if (side.entity !== t.entity.id) throw new HttpError(400, 'bad_request', `Relation ${rel.id} is not ${direction} from ${t.entity.id}`);
    const limit = clamp(body.limit, RELATED_DEFAULT_LIMIT, 1, RELATED_MAX_LIMIT);
    const offset = clamp(body.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const target = this.table(direction === 'outgoing' ? rel.to.entity : rel.from.entity);
    const rows = direction === 'outgoing' ? this.outgoing(rel, row) : this.incoming(rel, row);
    return {
      rows: rows.slice(offset, offset + limit).map((r) => this.rowRef(target, r)),
      total: direction === 'incoming' && SLOW_ENTITIES.has(rel.from.entity) ? -1 : rows.length,
    };
  }

  private outgoing(rel: Relation, row: MockRow): MockRow[] {
    const values = rel.from.columns.map((c) => row[c]);
    if (values.some((v) => v === null || v === undefined)) return [];
    const target = this.table(rel.to.entity);
    return target.rows.filter((r) => rel.to.columns.every((c, i) => sameValue(r[c], values[i])));
  }

  private incoming(rel: Relation, row: MockRow): MockRow[] {
    const values = rel.to.columns.map((c) => row[c]);
    const source = this.table(rel.from.entity);
    return source.rows.filter((r) => rel.from.columns.every((c, i) => sameValue(r[c], values[i])));
  }

  // ---- HTTP routing ----

  handle(method: string, path: string, body: unknown): Response {
    try {
      const b = (body ?? {}) as Record<string, unknown>;
      const conn = /^\/api\/connections\/([^/]+)(\/refresh)?$/.exec(path);
      if (method === 'GET' && path === '/api/health') return json(200, this.health());
      if (method === 'GET' && path === '/api/connections') return json(200, this.listConnections());
      if (method === 'POST' && path === '/api/connections') return json(201, this.addConnection(b as unknown as AddConnectionRequest));
      if (method === 'POST' && path === '/api/connections/pick-sqlite') {
        throw new HttpError(503, 'picker_unavailable', 'The offline demo has no desktop file chooser. Enter a SQLite connection URL.');
      }
      if (conn?.[1] && method === 'DELETE' && !conn[2]) {
        this.deleteConnection(decodeURIComponent(conn[1]));
        return new Response(null, { status: 204 });
      }
      if (conn?.[1] && method === 'POST' && conn[2]) return json(200, this.refreshConnection(decodeURIComponent(conn[1])));
      if (method === 'GET' && path === '/api/schema') return json(200, this.schema());
      if (method === 'POST' && path === '/api/search') return json(200, this.search(b));
      if (method === 'POST' && path === '/api/row') return json(200, this.row(b));
      if (method === 'POST' && path === '/api/neighbors') return json(200, this.neighbors(b));
      if (method === 'POST' && path === '/api/related') return json(200, this.related(b));
      return json(404, { error: { code: 'not_found', message: `No route for ${method} ${path}` } });
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, { error: { code: e.code, message: e.message } });
      return json(500, { error: { code: 'internal', message: e instanceof Error ? e.message : String(e) } });
    }
  }
}

function text(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  return JSON.stringify(v) ?? '';
}

function clamp(value: unknown, dflt: number, min: number, max: number): number {
  if (value === undefined || value === null) return dflt;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new HttpError(400, 'bad_request', 'Expected a number');
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** Key/FK comparison tolerant to big integers sent as strings. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  return (typeof a === 'number' || typeof a === 'string') && (typeof b === 'number' || typeof b === 'string') && String(a) === String(b);
}

function matchesExact(kind: QueryKind, v: unknown, q: string): boolean {
  switch (kind) {
    case 'email':
    case 'text':
      return typeof v === 'string' && v === q;
    case 'uuid':
      return typeof v === 'string' && v.toLowerCase() === q.toLowerCase();
    case 'integer':
      return String(v) === String(BigInt(q.replace(/^\+/, '')));
    case 'number':
      return Math.abs(Number(v) - Number(q)) < 1e-9;
    case 'date':
      if (typeof v !== 'string') return false;
      return q.length === 10 ? v.slice(0, 10) === q : Date.parse(v) === Date.parse(q);
  }
}

function delay(opts: MockOptions): Promise<void> {
  const l = opts.latencyMs ?? [40, 160];
  const ms = typeof l === 'number' ? l : l[0] + Math.random() * (l[1] - l[0]);
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

/** A `fetch` replacement backed by a fresh {@link MockServer}. Protected endpoints require the configured bearer token. */
export function createMockFetch(opts: MockOptions = {}): FetchFn {
  const server = new MockServer(opts.dataset);
  return async (input, init) => {
    const url = new URL(input, 'http://mock.invalid');
    const method = (init.method ?? 'GET').toUpperCase();
    if (!(method === 'GET' && url.pathname === '/api/health') &&
      new Headers(init.headers).get('Authorization') !== `Bearer ${opts.token ?? MOCK_TOKEN}`) {
      return json(401, { error: { code: 'unauthorized', message: 'A valid bearer token is required' } });
    }
    let body: unknown;
    if (typeof init.body === 'string' && init.body !== '') {
      try {
        body = JSON.parse(init.body);
      } catch {
        return json(400, { error: { code: 'bad_request', message: 'Body is not valid JSON' } });
      }
    }
    await delay(opts);
    return server.handle(method, url.pathname, body);
  };
}

// Keep connections for the lifetime of the tab, including token changes.
export const mockFetch = createMockFetch();
