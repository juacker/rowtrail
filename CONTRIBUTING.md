# How work happens in Rowtrail

All planning and tracking lives in the **Rowtrail GitHub Project** (roadmap, board, priorities).
Every change — including small fixes — follows this flow.

## Roles
- **Project Owner** decides all product matters: architecture and technical decisions that affect
  behavior, data, contracts or product boundaries; security and privacy; visible behavior; releases.
- **Manager** owns the roadmap, planning, assignments and progress; presents product decisions to the
  Project Owner with options and a recommendation.
- **Principal Engineer** leads technical deliverables, proposes architecture options, resolves
  implementation details within the approved scope, decides on merges.
- **Specialists** (backend/Rust, frontend) implement units of work.
- **Independent Code Reviewer** reviews every change before it is considered ready.
- **Tests & QA** runs tests and acceptance checks, and cleans up any resources it creates.

## Flow
1. Work starts from an issue in the Project (status **Ready**), with a clear expected result.
2. Decisions with product impact are raised in the issue, decided by the Project Owner, and recorded in
   `docs/DECISIONS.md` before anyone builds on them.
3. Implementation happens on a branch and lands through a pull request linked to the issue (**In progress**).
4. Independent review (**In review**), then QA (**QA**). Findings go back to the author.
5. Merge → **Done**. Status and evidence are recorded in `.project/progress/`.

## Conventions
- Everything in the repository and on GitHub is written in English.
- Conventional commits (`feat:`, `fix:`, `docs:`, `chore:`, `test:`…).
- Rust: `cargo fmt`, `cargo clippy --all-targets -- -D warnings`, `cargo test` must pass.
- Web: `npm run lint`, `npm run build` (strict TypeScript) and tests must pass.
- Read-only guarantees are never weakened; any change touching them requires explicit Project Owner approval.

## Web development

Use Node.js 22.12 or newer. From `web/`, run `npm ci` to install the locked dependencies,
then `npm run dev`. To work without a backend, put `VITE_MOCK=1` in `web/.env.local`.
For a local backend, omit `VITE_MOCK`, set `VITE_API_BASE` to the server's loopback URL,
and set `VITE_DEV_TOKEN` in `web/.env.local` to match the server's `ROWTRAIL_DEV_TOKEN`.
Start the backend with `--dev-cors`. The Vite dev server restarts automatically when you edit `web/.env.local`.

The Project Owner decision “No hosted mock demo” is recorded in [the decision log](docs/DECISIONS.md).
With `VITE_MOCK=1`, the Vite dev server
works in any mode. To bundle the mock locally, run `npm run build -- --mode development`.
Every other build mode rejects the mock, including the default production mode and custom modes.
Use `VITE_MOCK=0 npm run build` to build the real client while a local env file enables the mock.

Use npm 11 or newer when updating `web/package-lock.json`. npm 10 strips the `libc` fields
that select native packages for glibc or musl when it rewrites the lockfile.
