# Rowtrail

**Follow the trail through your data.** Rowtrail is a read-only, visual explorer for relational databases.

Point it at one or more databases (PostgreSQL, MySQL/MariaDB, SQLite, SQL Server). Rowtrail analyzes the
schema, discovers entities and the relations between them, and lets you search for any value — an email,
an id, a name — and then explore outward, click by click, through related records on a GPU-rendered graph.

> 🚧 Early development. See the [GitHub Project](https://github.com/users/juacker/projects) for the roadmap.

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

## Documentation
- [Architecture](docs/ARCHITECTURE.md)
- [API contract](docs/API.md)
- [Decision log](docs/DECISIONS.md)
- [How we work](CONTRIBUTING.md)

## License
Licensed under either of [Apache License, Version 2.0](LICENSE-APACHE) or [MIT license](LICENSE-MIT) at your option.
