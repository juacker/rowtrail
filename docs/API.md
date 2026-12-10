# Rowtrail — API contract (MVP, JSON over HTTP)

All routes live under `/api` and require `Authorization: Bearer <token>` (401 if missing/wrong), except `/api/health`.
Errors: status 4xx/5xx with body `{"error": {"code": string, "message": string}}`.
Error codes: `bad_request` (400, malformed body or invalid value), `invalid_key` (400), `unsupported_url` (400),
`unauthorized` (401), `forbidden` (403), `not_found` (404, unknown route, connection, entity, relation or row),
`method_not_allowed` (405), `navigation_unavailable` (422), `connect_failed` (502), `cannot_open_readonly` (502),
`query_failed` (502), `picker_busy` (409), `picker_unavailable` (503), `picker_timeout` (504), `timeout` (504) and `internal` (500). Error messages do not repeat the connection URL.
Ordinary numeric cells serialize as JSON numbers. Integers with magnitude greater than 2^53 serialize
as decimal strings. JSON cells contain parsed JSON values. The same integer rule applies to
integer literals anywhere in parsed JSON cells, including nested objects and arrays. Fractional and
exponential JSON numbers remain numbers when representable. If the JSON is invalid or contains an
unrepresentable number such as `1e400`, the entire document is returned as stored text.

Text serializes as a string, NULL as `null`, and binary values as `{"$bytes": <base64 preview>, "len": n}`.
The preview contains at most 64 bytes, and `n` is the full byte length. A longer binary component disqualifies
a candidate row key. Stored text that is not valid UTF-8 serializes like a binary value.
Finite decimal values serialize as strings. Stored REAL infinities in float and decimal columns serialize
as `"Infinity"` or `"-Infinity"`. In other column families they serialize as `null`.

In datetime columns, a valid Gregorian `YYYY-MM-DD HH:MM:SS` with hours 00–23 and minutes and seconds
00–59 displays with `T` in place of the space. All other text, including fractional seconds and zone
suffixes, and numeric Unix or Julian times are returned as stored. Keys retain the stored separator.

## Identifiers
- `connection_id`: short server-generated string (e.g. "c1").
- `entity_id`: `"<connection_id>:<schema>.<table>"` (for SQLite, schema = "main").
- `relation_id`: stable server-generated string, e.g. `"c1:fk:orders.user_id->users.id"`.
- Entity and relation IDs are opaque strings. Clients must use the returned IDs without building or parsing them.
  Within each component, `%`, `:`, `.`, `,`, `-`, and `>` are encoded as `%25`, `%3A`, `%2E`, `%2C`, `%2D`, and `%3E`, respectively.
  For example, the table `we.ird-na,me>` has entity ID `c1:main.we%2Eird%2Dna%2Cme%3E` on SQLite connection `c1`.
- `RowKey`: object `{ <pk_col>: value, ... }` with the primary key values (or the columns of a unique
  constraint used as key; if the table has no usable key, `null` and the row is not expandable).
  A row whose key holds text that is not valid UTF-8 gets `key: null`; the rest of the row is still returned.
  In a SQLite database that stores text as UTF-16, a key text value with a character above U+FFFF (an emoji,
  for example) also gets `key: null`, because SQLite can read a malformed value as that same text.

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
  navigable: boolean;               // false disables both directions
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
→ `201 ConnectionInfo`. Errors: `400 unsupported_url`, `502 connect_failed`, `502 cannot_open_readonly`.
Only SQLite connects in this version; other supported schemes return `unsupported_url`.

`cannot_open_readonly` means SQLite could not open the file read-only: the file or its folder is not
readable, or a WAL database's `-wal` or `-shm` file is missing and its folder is not writable. Opening
can succeed and the first read fail, so `POST /api/connections/{id}/refresh` and the row endpoints can
also return it, and a search reports it per column as `database could not be opened read-only`.

### `POST /api/connections/pick-sqlite`

Body `{ "name"?: string }`. Opens a single-file chooser on the Linux desktop running Rowtrail. Selecting Open connects to the original database using the same read-only settings and schema introspection as manual entry. Returns `201 ConnectionInfo` on success or `204` with no body on Cancel. Rowtrail also returns `204` for portal response 2 with an empty file list, which can mean either Escape or a backend failure. The file path stays between the desktop portal and Rowtrail. The connection metadata includes the database basename.

A second request while a chooser is active returns `409 picker_busy`. An unavailable desktop chooser returns `503 picker_unavailable`. An expired dialog returns `504 picker_timeout`. The manual connection route remains available in each case.

### `GET /api/connections` → `ConnectionInfo[]`
### `DELETE /api/connections/{id}` → `204`
### `POST /api/connections/{id}/refresh` → `ConnectionInfo` (re-introspects)

### `GET /api/schema` → `Schema` (all connections combined)

For SQLite, the schema omits tables with invalid UTF-8 table or column names and foreign keys
that reference those tables. Invalid UTF-8 in a declared column type appears as `�` (U+FFFD).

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
| Search input | Columns and matching behaviour |
|---|---|
| Digits only (`0`–`9`) | Exact text equality in declared text-family columns preserves leading zeros. Numeric matching keeps the parsed value and untyped columns keep the classified binding. |
| Integer or number | Exact equality in compatible numeric columns. Boolean columns are excluded. |
| Date | Exact equality in date-only and datetime columns first. Datetime columns then also match stored text beginning with `YYYY-MM-DD` for the whole day. Numeric Unix and Julian times and binary values are excluded. |
| Other text | Exact equality in compatible columns, then an escaped prefix match on columns with name/email/text/status/other semantics. |

Email and UUID queries use equality on compatible columns.

### `POST /api/row`
Body `{ "entity": string, "key": object }` → `RowRef` (404 if not found).

### `POST /api/neighbors`
Body `{ "entity": string, "key": object }` → for each navigable relation touching the entity:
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

SQLite compares declared references using the stored columns and the parent column's collation. Each component of a composite reference must have the same SQLite affinity on both sides. A mismatch, or an empty catalog type whose affinity is ambiguous, sets `navigable` to `false`. The relation remains in the schema, `/api/neighbors` omits it, and a direct `/api/related` request returns `422 navigation_unavailable`. A supported reference with a NULL component or no matching row has count zero. Inferred text links require an exact, case-sensitive match in both directions. An inferred link is navigable only when its column has the same SQLite affinity as the target key; otherwise, for example `SERIAL` (NUMERIC) against `INTEGER`, it has `navigable: false` and behaves like an unavailable declared reference.

Counts and pages are separate live reads and may differ during concurrent edits. SQLite query-width limits on wide keys and page ordering surface as query errors.

## Server security
- Bind `127.0.0.1`. Validate `Host` ∈ {`127.0.0.1:PORT`, `localhost:PORT`} → otherwise 403.
- If an `Origin` header is present, it must be `http://127.0.0.1:PORT` or `http://localhost:PORT` → otherwise 403.
- Token: 32 random bytes, hex-encoded. Startup URL is `http://127.0.0.1:PORT/#token=<token>`
  (in the fragment, so it never reaches logs or the Referer header).
- Static assets (`/`, `/assets/*`) need no auth; `/api/*` (except health) requires auth.
- Dev only: env `ROWTRAIL_DEV_TOKEN` fixes the token; flag `--dev-cors` allows Origin
  `http://localhost:5173` / `http://127.0.0.1:5173` (Vite dev server).
