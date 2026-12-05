# Rowtrail — Architecture

Rowtrail is a **read-only** visual database explorer. A single Rust binary starts a local web server
and opens the user's browser; the web UI renders the entity graph on the GPU (WebGL).

## Key requirements
- **READ-ONLY (critical).** It must be impossible to modify data, enforced by several independent layers.
- Engines: PostgreSQL, MySQL/MariaDB, SQLite, SQL Server.
- Multiple simultaneous connections; value search across all of them.
- Incremental exploration: search → entity → click a relation → new entities appear, with smooth transitions.
- Scale: millions of visual elements (GPU rendering); every query is bounded (LIMIT, timeout).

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
   - SQLite: open with `mode=ro` + `PRAGMA query_only = ON`.
     As part of [normal WAL reader behavior](https://www.sqlite.org/wal.html#read_only_databases), SQLite may create `-wal` and `-shm` files alongside the database and write to `-shm`. Rowtrail leaves these files in place when it closes, preserving the database file and its data. If the side files are missing and the directory is not writable, Rowtrail cannot open the database.
   - SQL Server (no read-only transactions): `ApplicationIntent=ReadOnly` + every query inside
     `BEGIN TRAN` … `ROLLBACK` (any side effect is undone).
4. **Privilege detection.** On connect we check whether the user has write privileges and warn in the UI
   ("this user could write; we recommend a SELECT-only user").
5. **Limits.** Per-query timeout (5 s default), LIMIT always present, small pool per connection.

## Local server — security
- Listens only on `127.0.0.1` (random free port or `--port`).
- A random 32-byte token is generated at startup; the app opens `http://127.0.0.1:PORT/#token=...`.
  The frontend stores it in `sessionStorage` and sends it as `Authorization: Bearer <token>`.
- Any request whose `Host` is not `127.0.0.1:PORT` or `localhost:PORT` is rejected (anti DNS-rebinding),
  as is any request with an `Origin` other than our own.
- Credentials: in memory only for the MVP (OS keychain persistence in a later phase).
- Connection strings are never returned to the frontend nor written to logs (passwords masked).

## Intelligence (MVP)
- **Relations:** real foreign keys (`kind: "fk"`), plus relations inferred from naming conventions
  (`user_id` / `userId` / `UserID` → `users.id`, singular/plural) with compatible types (`kind: "inferred"`, `confidence`).
- **Semantic column types:** by name + SQL type: `email`, `url`, `uuid`, `datetime`, `money`,
  `latitude`, `longitude`, `phone`, `boolean`, `status`, `name`, `id`, `text`, `number`, `json`.
- **Label column:** the column that best represents a row (name/title/email/username/code…), so a node
  shows "juan@…" rather than "id=4821".
- **Search:** the value is classified (email, uuid, integer, date, text) and only compatible columns are
  queried, in parallel (bounded concurrency), exact equality first (index-friendly).
- **Grouping:** when a relation has many rows, the UI shows a group node ("1,243 orders") instead of 1,243 nodes.

## Frontend
- React + TypeScript + Vite. Graph: **sigma.js v3 (WebGL) + graphology**; incremental layout (new nodes
  spawn at the parent's position and animate outward; the camera eases to the selection). Later:
  cosmos.gl for million-node graphs, Glide Data Grid for tables, deck.gl for maps/charts.
- UI language: English; all strings in a single module so other languages can be added.
- Screen layout: search bar on top · left panel (connections and schema) · graph canvas ·
  right panel (selected row details, values formatted by semantic type, plus relations with counts; click = expand).

## Transport
- MVP: JSON over HTTP (see `docs/API.md`). Next phase: WebSocket with binary Apache Arrow for large results.
