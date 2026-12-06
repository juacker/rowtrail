// Types for the Rowtrail HTTP API. Source of truth: docs/API.md — keep in sync.

export type Engine = 'postgres' | 'mysql' | 'sqlite' | 'mssql';

export type Semantic =
  | 'id'
  | 'email'
  | 'url'
  | 'uuid'
  | 'datetime'
  | 'date'
  | 'money'
  | 'latitude'
  | 'longitude'
  | 'phone'
  | 'boolean'
  | 'status'
  | 'name'
  | 'text'
  | 'number'
  | 'json'
  | 'binary'
  | 'other';

export interface ReadonlyInfo {
  /** Session is in read-only mode (or always rolled back). */
  session_enforced: boolean;
  /** null = could not be determined. */
  user_can_write: boolean | null;
  /** Human-readable notices for the UI. */
  notes: string[];
}

export interface ConnectionInfo {
  id: string;
  name: string;
  engine: Engine;
  /** Database name or file name. */
  database: string;
  readonly: ReadonlyInfo;
  entity_count: number;
}

export interface Column {
  name: string;
  sql_type: string;
  nullable: boolean;
  is_pk: boolean;
  semantic: Semantic;
}

export interface Entity {
  /** `"<connection_id>:<schema>.<table>"` */
  id: string;
  connection_id: string;
  schema: string;
  table: string;
  /** Humanized, e.g. "Orders". */
  display_name: string;
  columns: Column[];
  /** Empty if none. */
  primary_key: string[];
  /** Column that best represents a row. */
  label_column: string | null;
  row_estimate: number | null;
}

export interface RelationEnd {
  entity: string;
  columns: string[];
}

export type RelationKind = 'fk' | 'inferred';

export interface Relation {
  id: string;
  /** "many" side (holds the FK), e.g. orders.user_id */
  from: RelationEnd;
  /** "one" side (referenced), e.g. users.id */
  to: RelationEnd;
  kind: RelationKind;
  navigable: boolean;
  /** 1.0 for fk */
  confidence: number;
  /** Readable, e.g. "orders.user_id → users" */
  name: string;
}

export interface Schema {
  entities: Entity[];
  relations: Relation[];
}

/** Primary key values (or unique-constraint columns); null when the row has no usable key. */
export type RowKey = Record<string, unknown>;

/**
 * A JSON-serialized cell value: number, string (big integers, decimals, dates), boolean,
 * null, binary `{ $bytes, len }`, or a native JSON value.
 */
export type CellValue = unknown;

export interface BinaryValue {
  /** Base64, truncated to 64 bytes. */
  $bytes: string;
  len: number;
}

export interface RowRef {
  entity: string;
  key: RowKey | null;
  label: string;
  row: Record<string, CellValue>;
}

// ---- Endpoints ----

export interface HealthResponse {
  ok: true;
  version: string;
}

export interface AddConnectionRequest {
  name?: string;
  url: string;
}

export type QueryKind = 'email' | 'uuid' | 'integer' | 'number' | 'date' | 'text';

export interface SearchRequest {
  q: string;
  /** Default 50, max 500. */
  limit?: number;
  connections?: string[];
}

export interface SearchHit {
  entity: string;
  column: string;
  row: RowRef;
}

export interface SearchError {
  entity: string;
  column: string;
  message: string;
}

export interface SearchResponse {
  query_kind: QueryKind;
  hits: SearchHit[];
  /** Number of columns queried. */
  searched: number;
  /** Limit reached. */
  truncated: boolean;
  elapsed_ms: number;
  /** Partial failures (e.g. timeout). */
  errors: SearchError[];
}

export interface RowRequest {
  entity: string;
  key: RowKey;
}

export interface NeighborsRequest {
  entity: string;
  key: RowKey;
}

export type Direction = 'outgoing' | 'incoming';

export interface NeighborGroup {
  /** relation_id */
  relation: string;
  /**
   * outgoing: this row points to another (this row is on the `from` side) → 0..1 rows.
   * incoming: other rows point to this one (this row is on the `to` side) → 0..N rows.
   */
  direction: Direction;
  target_entity: string;
  /** Exact COUNT(*) (with timeout; -1 if it expires). */
  count: number;
}

export interface NeighborsResponse {
  groups: NeighborGroup[];
}

export interface RelatedRequest {
  entity: string;
  key: RowKey;
  relation: string;
  direction: Direction;
  /** Default 25, max 1000. */
  limit?: number;
  offset?: number;
}

export interface RelatedResponse {
  rows: RowRef[];
  /** -1 if unknown. */
  total: number;
}

/** Error body for every 4xx/5xx response. */
export interface ErrorBody {
  error: {
    code: string;
    message: string;
  };
}
