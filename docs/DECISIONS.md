# Decision log

Product decisions are made by the Project Owner (see `CONTRIBUTING.md`). Newest first.

| Date | Decision | Alternatives considered |
|---|---|---|
| 2026-12-04 | **The PostgreSQL sample reader cannot create large objects** (EXECUTE on `lo_create`/`lo_creat`/`lo_from_bytea` revoked from PUBLIC) **and PUBLIC cannot connect to the `postgres` maintenance database or to `template1`**; dev sample setup only. | Document the gap only |
| 2026-12-04 | **The web UI keeps the stored token on a 401**; a fresh `#token=` link always replaces it, and the 401 message tells the user to open the current link. | Delete the stored token on 401 |
| 2026-12-04 | **Sample-database accounts are locked down:** the PostgreSQL reader cannot create temporary tables (TEMPORARY revoked, including the PUBLIC default) and has `default_transaction_read_only = on`; the MySQL reader is granted `SELECT` only, so it has no `CREATE TEMPORARY TABLES`; the SQL Server reader can still create `#temp` tables, which is documented (revoking `CONNECT` on `tempdb` would stop it, but Microsoft advises against that). Each server engine also gets a separate dev-only writer account for future "this account can write" warning tests. | Keep the readers as they were; no writer accounts |
| 2026-12-04 | **No hosted mock demo:** any `vite build` outside development mode with `VITE_MOCK=1` must fail. | Allow a mock production build for a public demo |
| 2026-12-04 | **The required `CI result` check is accepted only from GitHub Actions** (ruleset "Protect main", app id 15368). | Accept the check from any source |
| 2026-12-04 | **Pull-request branches must be up to date with `main` before merging** (ruleset "Protect main", strict required status checks). | Allow merging branches that are behind `main` |
| 2026-12-04 | **No crates.io publishing; binaries only** (`publish = false` in every crate). | Publish the crates |
| 2026-12-04 | **`main` is protected by a ruleset:** changes only via pull request, required status check `CI result`, no force-push, no deletion, no bypass. | Leave unprotected |
| 2026-12-04 | **GitHub Actions pinned to full commit SHAs**; Dependabot keeps actions, npm and cargo dependencies up to date. | Version tags |
| 2026-12-04 | **Rust dependency gate in CI (cargo-deny):** advisories, licenses, bans/duplicates; in place before M1 adds dependencies. | No gate |
| 2026-12-04 | **Every pull request is reviewed by all three independent code reviewers** (Codex, GLM, Claude), then QA. | One or two reviewers |
| 2026-12-04 | **Name: Rowtrail.** | Rowscape, Joinpath, dbgraph |
| 2026-12-04 | **License: MIT OR Apache-2.0** (dual). | AGPL-3.0 |
| 2026-12-04 | **UI language: English**, strings centralized for future i18n. | Spanish only |
| 2026-12-04 | **Connections kept in memory only** for the MVP; OS keychain persistence later. | Keychain from day one |
| 2026-12-04 | **Backend in Rust** (sqlx, tiberius, sqlparser, axum). | Go |
| 2026-12-04 | **Delivery: local web server + user's browser**, single binary with embedded UI. | Tauri 2 (WebKitGTK too slow on Linux), Tauri 3 alpha + CEF, Electron, native wgpu/egui/GPUI |
| 2026-12-04 | **Engines: PostgreSQL, MySQL/MariaDB, SQLite, SQL Server.** | — |
| 2026-12-04 | **Read-only is a hard requirement**, enforced in depth (see ARCHITECTURE.md). | — |
| 2026-12-04 | Architecture (`docs/ARCHITECTURE.md`) and API contract (`docs/API.md`) approved. | — |
