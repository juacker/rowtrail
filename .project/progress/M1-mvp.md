# M1 MVP (SQLite end-to-end) — status and evidence

Owner: Principal Engineer. Issues: #4–#14, #33 (implementation), #15 (QA acceptance, run by Tests & QA).
Rust units by the Rust Architect, web units by the Frontend Architect; every PR gets independent review,
then QA on k11, before merge.

Build order: #4+#5 → #6 → #7 → #8 → #9 (core, then server) in parallel with #33 → #10 → #11 → #12 → #13 → #14
(web, against the in-browser mock); then a contract test (mock vs real server on `docs/API.md`); then #15.
`dev/sample.db` is on `main` since #29 merged as `2fe0dfa` (M0 issue #2). Core tests so far build their own SQLite
fixtures; a follow-up PR adds integration tests against `dev/sample.db`.

| Issue | Branch | PR | Status | Notes |
|---|---|---|---|---|
| #4 + #5 Source abstraction, SQLite read-only session, SQL guard, query builder | `4-source-sqlite-guard` | [#35](https://github.com/juacker/rowtrail/pull/35) | In review | Rust Architect |
| #6 Schema introspection and inference | `6-schema-inference` | — | In progress | Rust Architect; PR opens after #4+#5 merge |
| #7 Value search | — | — | Ready | |
| #8 Row, neighbors, related rows | — | — | Ready | |
| #9 Server: HTTP API, local security, embedded UI, CLI | — | — | Ready | |
| #33 Web scaffold review follow-ups | `33-web-scaffold-followups` | [#34](https://github.com/juacker/rowtrail/pull/34) | In review | Frontend Architect |
| #10 UI: connections and read-only status | — | — | Ready | |
| #11 UI: search bar and results | — | — | Ready | |
| #12 UI: WebGL graph canvas | `12-graph-canvas` | [#36](https://github.com/juacker/rowtrail/pull/36) | In review | Frontend Architect |
| #13 UI: details panel, relation expansion, group nodes | — | — | Ready | |
| #14 UI: graph management and navigation | — | — | Ready | |
| Contract test (mock vs server) | — | — | Not started | After #9 |
| #15 QA: end-to-end acceptance on SQLite | — | — | Ready | Tests & QA, after the contract test |

Each PR edits only its own section below (delivered, evidence, open items). The table is kept current by the
Principal Engineer.

## #4 + #5 — Source abstraction, SQLite read-only session, SQL guard, query builder

Pending.

## #6 — Schema introspection and inference

Pending.

## #7 — Value search

Pending.

## #8 — Row, neighbors, related rows

Pending.

## #9 — Server: HTTP API, local security, embedded UI, CLI

Pending.

## #33 — Web scaffold review follow-ups

Vitest ignores local env files in test mode. CI runs the suite with mock and development API settings,
and checks the production bundle built with a dummy API base and token for either value. The contributor
guide documents the local web workflow and the npm version needed to preserve lockfile `libc` fields.

All 39 web tests passed with `web/.env.local` present. The same fixture failed eight App tests before
isolation. Comparing row identity instead of request identity failed the two reselect cases (late success
and failure). Removing the abort during unmount failed the pending-search test. Forcing development mode
made the bundle check fail. [Verification commands and results](https://github.com/juacker/rowtrail/pull/34).

Under [“No hosted mock demo”](../../docs/DECISIONS.md), Vite rejects `VITE_MOCK=1` in every build
mode except `development`. The production and staging checks rejected both shell and env-file settings;
removing the config guard caused CI's rejection check to fail. The local development build included
the mock, and Chromium loaded the mock UI from development, staging and production-mode dev servers.
The token policy is recorded under [“The web UI keeps the stored token on a 401”](../../docs/DECISIONS.md).

## #10 — UI: connections and read-only status

Pending.

## #11 — UI: search bar and results

Pending.

## #12 — UI: WebGL graph canvas

Selecting a search result adds or focuses its row on the Sigma canvas. Clicking a node opens row
details. Keyed rows share one node per entity and key. Each keyless hit gets a fresh, non-expandable
node. Related rows animate from their parent to the nearest free grid cells while existing nodes
stay in place. Foreign-key and inferred edges differ in width and colour.

All 53 web tests passed in both CI configurations, and the production bundle passed `check:no-mock`.
The placement tests verified distinct cells for a 10,000-node graph and for 10,101 nodes inserted
across 100 parents. Every placement uses the same nearest-cell search. A 25-row expansion took
350 rectangle probes at 1,000 nodes and 608 at 100,000. A linear scan exceeded the 1,000-node
budget of 425 probes. Five store-only expansions of 25 rows took 1.80–3.98 ms at 10,000 nodes and
3.44–7.30 ms at 300,000 nodes.

Chromium 158 with SwiftShader recorded 48–120 frames per two-second sample while
panning 10,000 nodes and 9,999 edges. The longest intervals were 18.3, 68.4 and 89.8 ms. A single
injected one-second freeze produced a 1,005.1 ms interval and failed the 550 ms limit even though
24 frames rendered and p95 was 109.1 ms. Disabling WebGL showed the fallback.
[Graph canvas implementation and verification](https://github.com/juacker/rowtrail/pull/36).

## #13 — UI: details panel, relation expansion, group nodes

Pending.

## #14 — UI: graph management and navigation

Pending.

## Contract test (mock vs server)

Pending.

## Open items and decisions

The [decision log](../../docs/DECISIONS.md) records six decisions from #37 that affect M1.

- “No hosted mock demo” governs the mock build check in #33.
- “The web UI keeps the stored token on a 401” applies to #10. Preserve the stored token and the
  message directing the user to the server's fresh `#token=` link.
- “The required `CI result` check is accepted only from GitHub Actions” and “Pull-request branches
  must be up to date with `main` before merging” govern the merge flow.
- “Sample-database accounts are locked down” applies to #29 only.
- The PostgreSQL sample reader cannot create large objects, and PUBLIC cannot connect to the
  `postgres` maintenance database or `template1`. This decision also applies only to #29.

Issue #9 must build the UI in the default production mode, run `npm run check:no-mock` on that output,
and embed the checked files. The guard checks Vite's mode name. Even with `NODE_ENV=production`,
`VITE_MOCK=1 vite build --mode development` produces a minified bundle containing the mock.

## Temporary resources

None yet.
