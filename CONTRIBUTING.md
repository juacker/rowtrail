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

Merge the intended stable version (workspace manifest, dependent crates and lockfile) to `main` and wait for its push CI to pass. With an authenticated GitHub CLI, run `make release VERSION=0.1.1`. Follow **Release Rowtrail** in Actions for the build, GitHub publication and AUR results. The command dispatches on `juacker/rowtrail` main. The run pins that commit, checks the packaged executable's version and publishes `v0.1.1` after GitHub confirms the archive and checksum digests.

An existing release, draft or equal/newer stable tag stops a new release. If only AUR failed, rerun the failed jobs in Actions. To retry separately, copy the `sha256:…` archive digest from the original **Release Rowtrail** run summary into `ARCHIVE_DIGEST`, then run `gh workflow run aur.yml -R juacker/rowtrail --ref main -f tag=v0.1.1 -f "archive_digest=$ARCHIVE_DIGEST"`. This checks the published bytes against the original build. See the [AUR maintenance notes](packaging/aur/README.md).

### Recover an interrupted draft

Use the run ID and the summary’s draft ID, tag, commit SHA and two asset digests. Stop on any conflict or if the original artifact is unavailable. If GitHub has yet to display an asset digest, download that asset by ID and compare its SHA-256 with the run summary.

1. Inspect `gh api "repos/juacker/rowtrail/releases/$DRAFT_ID"`. Confirm it is still a draft for the recorded tag and SHA. Check that the version is newer than every existing stable tag other than its own.
2. If an asset is missing, download the original artifact into a fresh directory and compare both digests with the summary. Set `FILE` to each missing filename and upload it by draft ID.

   ```sh
   gh run download "$RUN_ID" -R juacker/rowtrail -n "rowtrail-linux-x86_64-$SHA" -D dist
   sha256sum dist/*
   gh api -X POST "https://uploads.github.com/repos/juacker/rowtrail/releases/$DRAFT_ID/assets?name=$FILE" \
     -H 'Content-Type: application/octet-stream' --input "dist/$FILE"
   ```

3. Verify both uploaded digests on the draft. Inspect `gh api "repos/juacker/rowtrail/git/ref/tags/$TAG"`. Only if that ref is absent, create it with `gh api repos/juacker/rowtrail/git/refs -f "ref=refs/tags/$TAG" -f "sha=$SHA"`.
4. Confirm the tag points at the recorded SHA and the draft still has both expected digests. Publish the draft in Releases, then use the AUR-only retry above. With a main-only `aur` environment, the separate tag-triggered AUR run will be denied deployment.
