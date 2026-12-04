# M0 Foundations — status and evidence

Owner: Principal Engineer. Issues: #1, #2, #3 (independent, worked in parallel on separate branches).

| Issue | Branch | PR | Status | Notes |
|---|---|---|---|---|
| #1 Cargo workspace, pinned toolchain and CI | `1-cargo-workspace-ci` | (this PR) | In review | Required-check setting pending Project Owner (see below) |
| #2 Deterministic sample databases | `2-sample-databases` | — | In progress | Backend/infra specialist |
| #3 Web app scaffold | `3-web-scaffold` | — | In progress | Frontend specialist |

## #1 — Cargo workspace, pinned toolchain and CI

Delivered:
- `Cargo.toml` workspace (resolver 3, edition 2024, `rust-version = 1.100.0`, shared package metadata,
  `unsafe_code = "forbid"`), `Cargo.lock` committed (binary project; CI uses `--locked`).
- `crates/core` (lib `rowtrail-core`) and `crates/server` (package `rowtrail-server`, bin `rowtrail`):
  compiling skeletons with one unit test each; `rowtrail --version` works. Real logic lands in M1.
- `rust-toolchain.toml` pinned to `1.100.0` with `rustfmt` + `clippy`.
- `.github/workflows/ci.yml`: jobs `Rust (fmt, clippy, test)`, `Web (lint, build, test)` and an aggregate
  `CI result`. The web job skips (succeeds) while `web/package.json` does not exist, so the checks are stable
  before and after #3 lands; once `web/` exists it runs `npm ci`, `npm run lint`, `npm run build`, `npm test --if-present` on Node 22.

Local evidence (toolchain 1.100.0 selected by `rust-toolchain.toml`):
- `cargo fmt --all -- --check` → clean
- `cargo clippy --workspace --all-targets --locked -- -D warnings` → no warnings
- `cargo test --workspace --locked` → 2 passed, 0 failed
- `cargo run -q -p rowtrail-server -- --version` → `rowtrail 0.1.0`
- `actionlint` v1.7.12 on `.github/workflows/ci.yml` → no findings

Pending (Project Owner — repository setting): require the `CI result` check on pull requests to `main`
(branch protection / ruleset). Not changed by the team.
