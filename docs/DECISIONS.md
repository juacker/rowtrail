# Decision log

Product decisions are made by the Project Owner (see `CONTRIBUTING.md`). Newest first.

| Date | Decision | Alternatives considered |
|---|---|---|
| 2026-12-04 | **Name: Rowtrail.** | Rowscape, Joinpath, dbgraph |
| 2026-12-04 | **License: MIT OR Apache-2.0** (dual). | AGPL-3.0 |
| 2026-12-04 | **UI language: English**, strings centralized for future i18n. | Spanish only |
| 2026-12-04 | **Connections kept in memory only** for the MVP; OS keychain persistence later. | Keychain from day one |
| 2026-12-04 | **Backend in Rust** (sqlx, tiberius, sqlparser, axum). | Go |
| 2026-12-04 | **Delivery: local web server + user's browser**, single binary with embedded UI. | Tauri 2 (WebKitGTK too slow on Linux), Tauri 3 alpha + CEF, Electron, native wgpu/egui/GPUI |
| 2026-12-04 | **Engines: PostgreSQL, MySQL/MariaDB, SQLite, SQL Server.** | — |
| 2026-12-04 | **Read-only is a hard requirement**, enforced in depth (see ARCHITECTURE.md). | — |
| 2026-12-04 | Architecture (`docs/ARCHITECTURE.md`) and API contract (`docs/API.md`) approved. | — |
