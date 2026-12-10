import { ApiError, CLIENT_ERROR_CODES, isErrorBody } from './errors';
import type {
  AddConnectionRequest,
  ConnectionInfo,
  HealthResponse,
  NeighborsRequest,
  NeighborsResponse,
  RelatedRequest,
  RelatedResponse,
  RowRef,
  RowRequest,
  Schema,
  SearchRequest,
  SearchResponse,
} from './types';

export type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

export interface ApiClientOptions {
  /** Base URL of the server, e.g. `http://127.0.0.1:7777`. Empty string = same origin. */
  baseUrl: string;
  getToken: () => string | null;
  fetchFn: FetchFn;
}

/** Typed client for every endpoint in docs/API.md. */
export interface ApiClient {
  health(): Promise<HealthResponse>;
  listConnections(): Promise<ConnectionInfo[]>;
  addConnection(body: AddConnectionRequest): Promise<ConnectionInfo>;
  pickSqlite(name?: string): Promise<ConnectionInfo | undefined>;
  deleteConnection(id: string): Promise<void>;
  refreshConnection(id: string): Promise<ConnectionInfo>;
  schema(): Promise<Schema>;
  search(body: SearchRequest, signal?: AbortSignal): Promise<SearchResponse>;
  row(body: RowRequest): Promise<RowRef>;
  neighbors(body: NeighborsRequest): Promise<NeighborsResponse>;
  related(body: RelatedRequest): Promise<RelatedResponse>;
}

type Method = 'GET' | 'POST' | 'DELETE';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPickedConnection(status: number, value: unknown): boolean {
  if (status !== 201 || !isRecord(value) || !isRecord(value.readonly)) return false;
  const { id, name, database, engine, entity_count, readonly } = value;
  return typeof id === 'string' && typeof name === 'string' && typeof database === 'string' && engine === 'sqlite'
    && typeof entity_count === 'number' && Number.isSafeInteger(entity_count) && entity_count >= 0
    && typeof readonly.session_enforced === 'boolean'
    && (readonly.user_can_write === null || typeof readonly.user_can_write === 'boolean')
    && Array.isArray(readonly.notes) && readonly.notes.every((note: unknown) => typeof note === 'string');
}

interface RequestOptions {
  auth?: boolean;
  signal?: AbortSignal;
  validate?: (status: number, body: unknown) => boolean;
}

export function createApiClient(opts: ApiClientOptions): ApiClient {
  const base = opts.baseUrl.replace(/\/+$/, '');

  async function request<T>(method: Method, path: string, body?: unknown, { auth = true, signal, validate }: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (auth) {
      const token = opts.getToken();
      if (token) headers.Authorization = `Bearer ${token}`;
    }
    const init: RequestInit = { method, headers, signal };
    if (body !== undefined) init.body = JSON.stringify(body);

    let res: Response;
    let text: string;
    try {
      res = await opts.fetchFn(`${base}${path}`, init);
      if (res.status === 204) return undefined as T;
      text = await res.text();
    } catch (e) {
      throw new ApiError(0, CLIENT_ERROR_CODES.network, e instanceof Error ? e.message : String(e));
    }

    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = undefined;
    }

    if (!res.ok) {
      const tokenSent = headers.Authorization !== undefined;
      if (isErrorBody(parsed)) throw new ApiError(res.status, parsed.error.code, parsed.error.message, tokenSent);
      throw new ApiError(res.status, CLIENT_ERROR_CODES.badResponse, `HTTP ${res.status} ${res.statusText}`.trim(), tokenSent);
    }
    if (parsed === undefined) {
      throw new ApiError(res.status, CLIENT_ERROR_CODES.badResponse, 'Expected a JSON response body');
    }
    if (validate && !validate(res.status, parsed)) {
      throw new ApiError(res.status, CLIENT_ERROR_CODES.badResponse, 'Unexpected response from the server');
    }
    return parsed as T;
  }

  const conn = (id: string) => `/api/connections/${encodeURIComponent(id)}`;

  return {
    health: () => request<HealthResponse>('GET', '/api/health', undefined, { auth: false }),
    listConnections: () => request<ConnectionInfo[]>('GET', '/api/connections'),
    addConnection: (body) => request<ConnectionInfo>('POST', '/api/connections', body),
    pickSqlite: (name) => request<ConnectionInfo | undefined>('POST', '/api/connections/pick-sqlite', { name }, { validate: isPickedConnection }),
    deleteConnection: (id) => request<void>('DELETE', conn(id)),
    refreshConnection: (id) => request<ConnectionInfo>('POST', `${conn(id)}/refresh`),
    schema: () => request<Schema>('GET', '/api/schema'),
    search: (body, signal) => request<SearchResponse>('POST', '/api/search', body, { signal }),
    row: (body) => request<RowRef>('POST', '/api/row', body),
    neighbors: (body) => request<NeighborsResponse>('POST', '/api/neighbors', body),
    related: (body) => request<RelatedResponse>('POST', '/api/related', body),
  };
}
