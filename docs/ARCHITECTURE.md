# Rowtrail — Architecture

Rowtrail is a **read-only** visual database explorer. A single Rust binary starts a local web server,
prints a private session link, and opens the default browser when supported and enabled. If the browser
doesn't open, use the complete printed link. The web UI shows rows as cards on a canvas, with a
GPU-rendered (WebGL) overview when zoomed out.

## Key requirements
- **READ-ONLY (critical).** It must be impossible to modify data, enforced by several independent layers.
- Engines: PostgreSQL, MySQL/MariaDB, SQLite, SQL Server.
- Multiple simultaneous connections; value search across all of them.
- Incremental exploration: search → a row opens as a card → open a relation → the related rows open as cards,
  with smooth transitions.
- Scale: millions of visual elements in the zoomed-out GPU view; every query is bounded (LIMIT, timeout).

## Repository layout
```
rowtrail/
  rust-toolchain.toml        # pinned Rust toolchain
  Cargo.toml                 # workspace
  crates/core/               # rowtrail-core: pure logic, no HTTP
    src/source/{mod,postgres,mysql,sqlite,mssql}.rs
    src/readonly.rs          # read-only guards (sqlparser)
    src/schema.rs            # model: Entity, Column, Relation
    src/infer.rs             # inferred relations, semantic types, label column
    src/query.rs             # structured ReadQuery -> SQL per dialect
    src/search.rs            # value search
  crates/server/             # `rowtrail` binary: axum, auth, embedded assets
  web/                       # Vite + React + TypeScript + sigma.js/graphology
  dev/                       # sample data (SQLite generator, docker-compose for PG/MySQL/MSSQL)
  docs/                      # architecture, API contract
```

## Read-only — defense in depth
1. **No free-form SQL.** The frontend never sends SQL. It sends intents (search, neighbors, related rows);
   the backend generates SQL from a structured `ReadQuery` with quoted identifiers and values always bound
   as parameters.
2. **SQL guard.** Every generated statement goes through `readonly::assert_select()` (sqlparser): exactly
   one statement, which must be a plain `SELECT` / `WITH … SELECT` with no write clauses. If it fails, it is not executed.
3. **Read-only session at the engine level:**
   - PostgreSQL: `options=-c default_transaction_read_only=on` + every query inside `BEGIN READ ONLY` … `ROLLBACK`.
   - MySQL: `SET SESSION TRANSACTION READ ONLY` on connect + `START TRANSACTION READ ONLY` … `ROLLBACK`.
   - SQLite: open with `mode=ro` + `PRAGMA query_only = ON` and set `SQLITE_LIMIT_ATTACHED` to zero on every connection to block `ATTACH` and `VACUUM INTO`.
     As part of [normal WAL reader behavior](https://www.sqlite.org/wal.html#read_only_databases), SQLite may create `-wal` and `-shm` files alongside the database and write to `-shm`. Rowtrail leaves these files in place when it closes, preserving the database file and its data. If either side file is missing and the directory is not writable, Rowtrail cannot open the database.
   - SQL Server (no read-only transactions): `ApplicationIntent=ReadOnly` + every query inside
     `BEGIN TRAN` … `ROLLBACK` (any side effect is undone).
4. **Privilege detection.** On connect we check whether the user has write privileges and warn in the UI
   ("this user could write; we recommend a SELECT-only user").
5. **Limits.** Per-query timeout (5 s by default, including each catalog statement), 30 s overall for schema introspection, LIMIT always present, small pool per connection.

## Local server — security
- Listens only on `127.0.0.1` (random free port or `--port`).
- At startup, the server generates a random 32-byte token and prints `http://127.0.0.1:PORT/#token=...`.
  When automatic opening is enabled and supported, the launcher opens a private redirect file.
  The frontend stores the token in `sessionStorage` and sends it as `Authorization: Bearer <token>`.
- Any request whose `Host` is not `127.0.0.1:PORT` or `localhost:PORT` is rejected (anti DNS-rebinding),
  as is any request with an `Origin` other than our own.
- Connections: in memory only for the MVP. Later, connections and their sections are saved in a local settings
  file that never contains passwords; passwords are asked for when connecting or kept in the OS keychain.
  A saved connection's URL is never displayed, not even with its password removed; it can only be replaced.
- Connection strings are never returned to the frontend nor written to logs (passwords masked).

## Intelligence (MVP)
- **Entities:** tables only; views are not included in the MVP. Virtual tables that Rowtrail's SQLite build cannot open
  (for example, because their module or tokenizer is unavailable) are omitted, along with foreign keys
  that reference them. SQLite tables with invalid UTF-8 in a table or column name are omitted
  with their incoming foreign keys. Invalid UTF-8 in a declared column type is displayed as `U+FFFD`.
- **Relations:** real foreign keys (`kind: "fk"`), plus relations inferred from naming conventions
  (`user_id` / `userId` / `UserID` → `users.id`, singular/plural) with compatible types (`kind: "inferred"`, `confidence`).
- **Semantic column types:** by name + SQL type: `email`, `url`, `uuid`, `datetime`, `money`,
  `latitude`, `longitude`, `phone`, `boolean`, `status`, `name`, `id`, `text`, `number`, `json`.
- **Label column:** the column that best represents a row (name/title/email/username/code…), so a card's
  title shows "juan@…" rather than "id=4821".
- **Search:** the value is classified (email, uuid, integer, date, text) and only compatible columns are
  queried, in parallel (bounded concurrency), exact equality first (index-friendly).
- **Grouping:** when a relation has more than 25 rows, or an unknown count (counting timed out), the UI shows a
  group card ("1,243 orders", or "count unavailable") that pages through the rows 25 at a time, instead of
  1,243 cards.
- **Link tables.** Follow the ordinary relation to a link row, inspect its fields on the card, then
  follow its relation to the target row. For example, from a product, open a `product_categories`
  row and follow its category relation. The one-step shortcut is deferred beyond the first SQLite MVP.

## Frontend
- React + TypeScript + Vite. Canvas: **graphology** holds the graph state, the placement code computes the
  layout, and **sigma.js v3 (WebGL)** renders it. Zoomed in, each row is an HTML card positioned over the
  canvas (a title from the label column and 2–3 key fields, at most 5), and related cards are joined by
  connectors, with inferred relations drawn differently; at middle zoom levels cards become title chips;
  zoomed out, rows are WebGL dots and relations are edges. Incremental layout: new rows spawn at the
  parent's position and animate outward; the camera eases to the selection. Later: cosmos.gl for
  million-node graphs, Glide Data Grid for tables, deck.gl for maps/charts.
- UI language: English; all strings in a single module so other languages can be added.
- Screen layout: search bar on top · left panel (collapsible connections and their schema) · canvas ·
  right-hand details panel. A card expands in place to show all of the row's fields, formatted by
  semantic type, and its relations with counts (click = open); this is the primary details view. The details
  panel shows the same for the selected row as a fallback.

## Transport
- MVP: JSON over HTTP (see `docs/API.md`). Next phase: WebSocket with binary Apache Arrow for large results.
