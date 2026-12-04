# M0 Foundations — status and evidence

Owner: Principal Engineer. Issues: #1, #2, #3 (independent, worked in parallel on separate branches).

| Issue | Branch | PR | Status | Notes |
|---|---|---|---|---|
| #1 Cargo workspace, pinned toolchain and CI | `1-cargo-workspace-ci` | #28 | Done | Merged as `e6e9098` after review round 3 (3 approvals) and QA pass on k11 |
| #2 Deterministic sample databases | `2-sample-databases` | #29 | Done | Merged as `2fe0dfa` after three approvals at `da9791a`, QA pass on k11 (comment 7420573636), and Codex and Claude approvals of the final update at `75d1088` |
| #3 Web app scaffold | `3-web-scaffold` | #30 | Done | Merged as `e7d08fd` after three approvals and QA pass on k11; review follow-ups tracked in #33 |

## #1 — Cargo workspace, pinned toolchain and CI

Delivered:
- `Cargo.toml` workspace (resolver 3, edition 2024, `rust-version = 1.100.1`, shared package metadata,
  `unsafe_code = "forbid"`), `Cargo.lock` committed (binary project; CI uses `--locked`).
- `crates/core` (lib `rowtrail-core`) and `crates/server` (package `rowtrail-server`, bin `rowtrail`):
  compiling skeletons with one unit test each; `rowtrail --version` works. Real logic lands in M1.
- `rust-toolchain.toml` pinned to `1.100.1` (latest patch; fixes a library `Iterator` inference regression) with `rustfmt` + `clippy`; MSRV `rust-version = 1.100.1` (the toolchain CI tests; 1.100.0 has rust-lang/rust#166229). Both crates `publish = false`
  (Project Owner: no crates.io publishing, binaries only).
- `.github/workflows/ci.yml`: jobs `Rust (fmt, clippy, test)`, `Rust dependencies (cargo-deny)`, `Web (lint, build, test)`
  and the aggregate `CI result` (the required check on `main`). Actions pinned to commit SHAs, `persist-credentials: false`,
  rust-cache saved only on `main`, `cancel-in-progress` only for PRs (push runs get their own group), explicit
  `rustup toolchain install`. `CI result` uses `always()` and fails unless every needed job succeeded.
  Since #30 the web job runs unconditionally: `npm ci`, `npm audit --audit-level=high`, lint, build, test and
  `check:no-mock`.
- `deny.toml` (cargo-deny 0.22.3): advisories denied, unmaintained/unsound at any depth, yanked denied; permissive license allow-list; duplicate versions,
  wildcards, unknown registries and git sources denied.
- `.github/dependabot.yml`: weekly updates for GitHub Actions, cargo and npm (`/web`); cargo and npm group minor/patch
  (Dependabot classifies Cargo `0.y -> 0.(y+1)` bumps as major, so they arrive as separate PRs).
  The `cargo-deny` version in `ci.yml` is not covered by Dependabot and is bumped by hand.

Local evidence, round 1 (toolchain 1.100.0): fmt clean, clippy no warnings, 2 tests passed, `rowtrail --version` → `rowtrail 0.1.0`,
`actionlint` v1.7.12 no findings.

Local evidence, review round 2 (toolchain 1.100.0 via `RUSTUP_TOOLCHAIN`; 1.100.1 could not be installed locally because the
host disk is full — CI runs 1.100.1):
- `cargo fmt --all -- --check` → clean; `cargo clippy --workspace --all-targets --locked -- -D warnings` → no warnings;
  `cargo test --workspace --locked` → 2 passed, 0 failed
- `cargo deny --locked --all-features check` (0.22.3) → `advisories ok, bans ok, licenses ok, sources ok`, no warnings
- Not run locally: actionlint (not installed); CI on #28 is the evidence for the workflow.
- After disk space was freed, 1.100.1 was installed locally: clippy clean, 2 tests passed.

Review round 2 (Codex, Claude: changes requested; GLM: approve): `CI result` gate `always()`; unmaintained/unsound
scope `all`; MSRV raised to 1.100.1; per-run concurrency group for push runs; cargo Dependabot updates grouped;
`all-features` kept only in `deny.toml`; README installs the toolchain explicitly; no-publishing decision recorded.
Expect `multiple-versions = "deny"` to need `skip` entries (with reasons) once M1 adds sqlx/tiberius/axum.

Required check: done by the Project Owner — ruleset "Protect main" (id 28745454) requires `CI result`, PR-only, no force-push/deletion, no bypass (`docs/DECISIONS.md`).
Since 2026-12-04 the ruleset also requires branches to be up to date with `main` and accepts `CI result` only from GitHub Actions (app id 15368).

Follow-ups for #3's PR: the web skip step and `--if-present` were removed in #30. Still open: take the Node version from `web/`
(`node-version-file`) instead of `node-version: 22` in `ci.yml` — tracked in #38.

Post-merge follow-ups (round 3, non-blocking): manual-bump note on the `cargo-deny` pin; this file's MSRV line,
Dependabot line and #1 row corrected.

Cancellation path of the `CI result` gate: not reproduced on this repo. In aio-libs/aiohttp's concurrency-cancelled PR
runs 47249334917, 47248078925 and 47188180307, an `always()` + `needs` aggregate job (`check`, decision step
`re-actors/alls-green`) ran after the cancellation and completed with `failure`. That shows an `always()` gate runs and
sees `cancelled` needs; here the decision is made by the `test "<result>" = success` lines in `ci.yml`, which exit 1 on
`cancelled`.

## #2 — Deterministic sample databases

- `dev/make_sample.py` generates `dev/sample.db` and the PostgreSQL, MySQL and SQL Server dumps under `dev/sql/`. `dev/docker-compose.yml`
  loads them into PostgreSQL 16.6, MySQL 8.4.4 and SQL Server 2022, with ports bound to `127.0.0.1`. `dev/check.sql` is the
  shared data check.
- Accounts follow the Project Owner's decisions on locking down the sample accounts and on PostgreSQL large objects and
  maintenance-database access (`docs/DECISIONS.md`). The reader is read-only by privilege, and on a fresh
  PostgreSQL cluster `rowtrail` is the only database it can reach. A dev-only `sample_writer` exists per server engine and is
  not used yet. Residuals: the SQL Server reader can create `#temp` tables, and the PostgreSQL reader can persist its own
  role settings (`dev/README.md`).
- Reviews: all three reviewers approved `da9791a` (Codex 7418105315, Claude 7418402446, GLM 7418707208).
  Codex (7421169246) and Claude (7421141628) approved the final update at `75d1088`.
- QA on k11 at `da9791a` (comment 7420573636): PASS. It covered the five hashes, determinism across hash seeds, the
  missing-dump precondition, startup of all three engines, the SQL Server import failure and skip-on-restart paths,
  `check.sql` on all four engines, and every README account check. No large objects were left behind.
- Follow-up: CI check that `dev/sample_schema.sql` has not drifted from the generator, #31 (M2).
