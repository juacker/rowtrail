# Contributing to Rowtrail

## Build and test

The Rust toolchain is pinned in `rust-toolchain.toml`. From the repository root:

```sh
rustup toolchain install
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
cargo deny --locked check   # dependency advisories and licenses (cargo-deny)
```

On Linux, the picker lifecycle test requires `dbus-run-session` on `PATH`. It starts a private session bus and runs without a desktop.

CI uses the Node.js version in [`web/.nvmrc`](web/.nvmrc). From `web/`, `nvm install` selects the same version.
Run the web checks from that directory:

```sh
npm ci
npm run lint
npm run build
npm test
```

CI runs these checks on every pull request, and they must pass before it merges.

Sample databases for local testing are described in [`dev/README.md`](dev/README.md).

## Web development

From `web/`, run `npm ci` to install the locked dependencies, then `npm run dev`. To work without a backend,
put `VITE_MOCK=1` in `web/.env.local`. For a local backend, omit `VITE_MOCK`, set `VITE_API_BASE` to the
server's loopback URL, and set `VITE_DEV_TOKEN` in `web/.env.local` to match the server's `ROWTRAIL_DEV_TOKEN`.
Start the backend with `--dev-cors`. The Vite dev server restarts automatically when you edit `web/.env.local`.

The mock API is for local development only. With `VITE_MOCK=1`, the Vite dev server works in any mode.
The mock accepts `VITE_DEV_TOKEN`, or `rowtrail-browser-mock` by default. To replace a stale token in an
open mock tab, open `/#token=<configured-token>` on the same origin. A different token returns 401.
To bundle the mock locally, run `npm run build -- --mode development`. Every other build mode rejects the mock,
including the default production mode and custom modes. Use `VITE_MOCK=0 npm run build` to build the real
client while a local env file enables the mock.

Use npm 11 or newer when updating `web/package-lock.json`. npm 10 strips the `libc` fields that select native
packages for glibc or musl when it rewrites the lockfile.

## Branches and pull requests

- Work on a branch named after its issue, for example `12-graph-canvas`, and open a pull request against `main`.
- Link the issue in the pull request and describe what changed and how you tested it.
- Keep each pull request to one change. Bring the branch up to date with `main` before it merges.
- Write in English: code, comments, commit messages, issues and pull requests.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/): `feat:`, `fix:`, `docs:`, `test:`, `chore:`, `ci:`…

## Licensing

By submitting a contribution to Rowtrail, you agree to license it under the [MIT License](LICENSE-MIT).

New dependencies must use a license on the allow-list in `deny.toml`. Copyleft licenses (MPL, LGPL, GPL, AGPL…)
need maintainer approval.

## Read-only guarantees

Rowtrail must never modify a user's data. Changes that touch the read-only guarantees described in
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) need maintainer approval.

## Release

Run `make release VERSION=0.1.2` with an authenticated GitHub CLI. Follow **Release Rowtrail** in Actions. The workflow pins the selected `main` commit and creates a direct child with the requested Cargo version. It runs the required CI jobs and Linux packaging against that child, including checking the archived executable’s version. The stable tag points to the tested child. Development on `main` continues at its existing version. After verifying the GitHub release assets, the workflow sends the original archive digest to AUR.

All stable GitHub releases, including interrupted draft promotions, go through **Release Rowtrail** on `main`. Its repository-wide Actions concurrency group `release-rowtrail` covers the check, build and promotion. Each admitted run checks the existing stable tags, so an older version stops even if GitHub schedules it after a newer version. A successful promotion sets GitHub Latest automatically. Publishing from the Releases UI, `gh release`, a direct API call or an independent workflow bypasses the lock. Repository administrators and other write-capable publishers must follow the same entry point.

### Recover an interrupted publication

Identify the original **Release Rowtrail** run and attempt. Verify its `headBranch` is `main`, its full `headSha` is the intended main parent and the requested version matches the prepare job summary. Use an account with push access so GitHub includes drafts. Set `RUN_ID` and `TAG` from that run. Set `SHA` to the versioned child SHA recorded in its prepare job summary. The original source bundle and binary artifact names both include this child SHA.

```sh
gh run view "$RUN_ID" -R juacker/rowtrail --json workflowName,headBranch,headSha,attempt,url
repo=repos/juacker/rowtrail
gh api --paginate --slurp "$repo/releases?per_page=100" > pages.json &&
  jq --arg tag "$TAG" '[.[][] | select(.tag_name == $tag) | {id,name,tag_name,target_commitish,draft,prerelease,assets}]' pages.json
```

Continue only after both commands succeed. Stop on ambiguous matches, a different commit, a prerelease, an unavailable original artifact or a newer stable tag.

- **No release or an interrupted draft.** In the original run choose **Re-run failed jobs**. This reuses the successful binary job's artifact and reacquires the same workflow lock. A retry accepts a draft only when its name identifies the same run and checksum, its target matches the original commit, and every uploaded asset matches the original artifact. It removes an incomplete `starter` by asset ID and uploads missing original files. An existing tag must point directly to the intended commit and its draft must already contain both verified files. A stray tag, a foreign draft or conflicting assets stop the run. The publisher may leave `release-staging/RUN_ID` pointing at the child after an interruption. The retry verifies its identity and removes it once the stable tag exists.
- **Release already public, including a lost successful publication response.** Verify the single release by ID, its tag, non-draft/non-prerelease state, original `target_commitish`, and `git/ref/tags/$TAG` with type `commit` and SHA `$SHA`. Download the original binary job artifact into a fresh directory. Require exactly the original archive and checksum as uploaded assets. Download each by its asset ID and compare the bytes with the corresponding original file. Stop on a missing or ambiguous artifact or any difference. Keep the public release intact.

  ```sh
  gh run download "$RUN_ID" -R juacker/rowtrail -n "rowtrail-linux-x86_64-$SHA" -D dist
  gh api "$repo/releases/$ID"
  gh api "$repo/git/ref/tags/$TAG"
  # For each expected FILE and its ASSET_ID on this release
  gh api "$repo/releases/assets/$ASSET_ID" -H 'Accept: application/octet-stream' > recovered-asset &&
    cmp "dist/$FILE" recovered-asset
  ```

### Retry AUR only

After verifying a public release, or if only AUR failed, start a fresh AUR preparation from `main`. Set `ARCHIVE_DIGEST` to the original archive's `sha256:…` value from the release run summary or the verified original artifact. The run downloads and checks those bytes again. The AUR publish job serializes pushes and refuses a package version below the current AUR version. This workflow only updates AUR. See the [AUR maintenance notes](packaging/aur/README.md).

```sh
gh workflow run aur.yml -R juacker/rowtrail --ref main -f "tag=$TAG" -f "archive_digest=$ARCHIVE_DIGEST"
```
