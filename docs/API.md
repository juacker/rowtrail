# Rowtrail — API contract (MVP, JSON over HTTP)

All routes live under `/api` and require `Authorization: Bearer <token>` (401 if missing/wrong), except `/api/health`.
Errors: status 4xx/5xx with body `{"error": {"code": string, "message": string}}`.
Cell values are serialized to JSON as: numbers → number (integers > 2^53 → string), text → string,
binary → `{"$bytes": <base64, truncated to 64 bytes>, "len": n}`, dates/times → ISO-8601 string, NULL → null,
decimals → string, native JSON → JSON value.

## Identifiers
- `connection_id`: short server-generated string (e.g. "c1").
- `entity_id`: `"<connection_id>:<schema>.<table>"` (for SQLite, schema = "main").
- `relation_id`: stable server-generated string, e.g. `"c1:fk:orders.user_id->users.id"`.
- Entity and relation IDs are opaque strings. Clients must use the returned IDs without building or parsing them.
  Within each component, `%`, `:`, `.`, `,`, `-`, and `>` are encoded as `%25`, `%3A`, `%2E`, `%2C`, `%2D`, and `%3E`, respectively.
  For example, the table `we.ird-na,me>` has entity ID `c1:main.we%2Eird%2Dna%2Cme%3E` on SQLite connection `c1`.
- `RowKey`: object `{ <pk_col>: value, ... }` with the primary key values (or the columns of a unique
  constraint used as key; if the table has no usable key, `null` and the row is not expandable).

## Types (TypeScript)
```ts
type Engine = "postgres" | "mysql" | "sqlite" | "mssql";
type Semantic = "id" | "email" | "url" | "uuid" | "datetime" | "date" | "money" | "latitude" | "longitude"
  | "phone" | "boolean" | "status" | "name" | "text" | "number" | "json" | "binary" | "other";

interface ConnectionInfo {
  id: string; name: string; engine: Engine;
  database: string;                 // database name or file name
  readonly: {
    session_enforced: boolean;      // session is in read-only mode (or always rolled back)
    user_can_write: boolean | null; // null = could not be determined
    notes: string[];                // human-readable notices for the UI
  };
  entity_count: number;
}

interface Column {
  name: string; sql_type: string; nullable: boolean;
  is_pk: boolean; semantic: Semantic;
}

interface Entity {
  id: string; connection_id: string; schema: string; table: string;
  display_name: string;             // e.g. "Orders" (humanized)
  columns: Column[];
  primary_key: string[];            // empty if none
  label_column: string | null;      // column that best represents a row
  row_estimate: number | null;
}

interface RelationEnd { entity: string; columns: string[] }
interface Relation {
  id: string;
  from: RelationEnd;                // "many" side (holds the FK), e.g. orders.user_id
  to: RelationEnd;                  // "one" side (referenced), e.g. users.id
  kind: "fk" | "inferred";
  confidence: number;               // 1.0 for fk
  name: string;                     // readable, e.g. "orders.user_id → users"
}

interface Schema { entities: Entity[]; relations: Relation[] }

interface RowRef { entity: string; key: Record<string, unknown> | null; label: string; row: Record<string, unknown> }
```

## Endpoints

### `GET /api/health` → `{ "ok": true, "version": string }` (no auth)

### `POST /api/connections`
Body `{ "name"?: string, "url": string }`. Supported URLs:
`postgres://…`, `postgresql://…`, `mysql://…`, `mariadb://…`, `sqlite:///abs/path.db` or `sqlite://relative.db`,
`mssql://user:pass@host:1433/db` or `sqlserver://…`. Connects, applies read-only mode, introspects.
→ `201 ConnectionInfo`. Errors: `400 unsupported_url`, `502 connect_failed`.

### `GET /api/connections` → `ConnectionInfo[]`
### `DELETE /api/connections/{id}` → `204`
### `POST /api/connections/{id}/refresh` → `ConnectionInfo` (re-introspects)

### `GET /api/schema` → `Schema` (all connections combined)

### `POST /api/search`
Body `{ "q": string, "limit"?: number (minimum 1, default 50, values above 500 clamp to 500, 0 is invalid), "connections"?: string[] }`
→
```ts
{
  query_kind: "email"|"uuid"|"integer"|"number"|"date"|"text";
  hits: { entity: string; column: string; row: RowRef }[];
  searched: number;         // number of columns queried
  truncated: boolean;       // completed queries found more hits than returned. See errors for failed column queries.
  elapsed_ms: number;
  errors: { entity: string; column: string; message: string }[];  // partial failures (e.g. timeout)
}
```
Strategy: exact equality on compatible columns; for `text`, additionally a prefix match `LIKE 'q%'`
(case-insensitive where the engine allows) only on text columns with semantic name/email/text/status/other.

### `POST /api/row`
Body `{ "entity": string, "key": object }` → `RowRef` (404 if not found).

### `POST /api/neighbors`
Body `{ "entity": string, "key": object }` → for each relation touching the entity:
```ts
{
  groups: {
    relation: string;              // relation_id
    direction: "outgoing" | "incoming";
      // outgoing: this row points to another (this row is on the `from` side) → 0..1 rows
      // incoming: other rows point to this one (this row is on the `to` side) → 0..N rows
    target_entity: string;
    count: number;                 // exact COUNT(*) (with timeout; -1 if it expires)
  }[]
}
```

### `POST /api/related`
Body `{ "entity": string, "key": object, "relation": string, "direction": "outgoing"|"incoming",
        "limit"?: number (default 25, max 1000), "offset"?: number }`
→ `{ "rows": RowRef[], "total": number }` (total = -1 if unknown).

## Server security
- Bind `127.0.0.1`. Validate `Host` ∈ {`127.0.0.1:PORT`, `localhost:PORT`} → otherwise 403.
- If an `Origin` header is present, it must be `http://127.0.0.1:PORT` or `http://localhost:PORT` → otherwise 403.
- Token: 32 random bytes, hex-encoded. Startup URL is `http://127.0.0.1:PORT/#token=<token>`
  (in the fragment, so it never reaches logs or the Referer header).
- Static assets (`/`, `/assets/*`) need no auth; `/api/*` (except health) requires auth.
- Dev only: env `ROWTRAIL_DEV_TOKEN` fixes the token; flag `--dev-cors` allows Origin
  `http://localhost:5173` / `http://127.0.0.1:5173` (Vite dev server).
