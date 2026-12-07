# Rowtrail

**Follow the trail through your data.** Rowtrail is a read-only, visual explorer for relational databases.

Point it at one or more databases (PostgreSQL, MySQL/MariaDB, SQLite, SQL Server). Rowtrail analyzes the
schema, discovers entities and the relations between them, and lets you search for any value — an email,
an id, a name — and then explore outward, click by click, through related records shown as cards, with a
GPU-rendered overview when zoomed out.

> 🚧 Early development.

## Principles
- **Strictly read-only.** Rowtrail cannot modify your data — enforced at several independent layers
  (no free-form SQL, a SQL guard that only allows `SELECT`, read-only database sessions, privilege warnings).
- **Local and private.** A single binary serves the UI on `127.0.0.1` only, protected by a per-session token.
- **Fast at scale.** Rust backend; WebGL rendering designed for very large graphs.
- **Smart by default.** Real and inferred relations, semantic column types, sensible labels and views.

## Building from source
The Rust toolchain is pinned in `rust-toolchain.toml`.
```sh
rustup toolchain install   # installs the pinned toolchain (implicit install is deprecated in rustup)
cargo build            # builds the `rowtrail` binary (crates/server) and rowtrail-core
cargo test --workspace
```

To run it with the web UI, build the UI first; the server embeds `web/dist` when it is compiled and
serves a placeholder page without it:
```sh
(cd web && npm ci && npm run build)
cargo run -p rowtrail-server -- --connect sqlite:///absolute/path/to/file.db
```
Rowtrail prints a `http://127.0.0.1:PORT/#token=…` link and opens it in the browser (`--no-open` skips
that). `rowtrail --help` lists the options. Only SQLite connections work in this version.

## Documentation
- [Architecture](docs/ARCHITECTURE.md)
- [API contract](docs/API.md)
- [Contributing](CONTRIBUTING.md)

## License
Rowtrail is licensed under the [MIT License](LICENSE-MIT).
