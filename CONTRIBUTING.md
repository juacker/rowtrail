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

An existing release, draft or equal/newer stable tag stops a new release. If AUR failed, start a new AUR-only run so preparation downloads and verifies the current release assets again. Copy the `sha256:…` archive digest from the original **Release Rowtrail** run summary into `ARCHIVE_DIGEST`, then run `gh workflow run aur.yml -R juacker/rowtrail --ref main -f tag=v0.1.1 -f "archive_digest=$ARCHIVE_DIGEST"`. This checks the published bytes against the original build. See the [AUR maintenance notes](packaging/aur/README.md).

### Recover an interrupted publication

1. Identify the original **Release Rowtrail** run and attempt. Set `RUN_ID`, `SHA` (the run's full `head_sha`) and `TAG` (the requested `vMAJOR.MINOR.PATCH`). Verify the run used `main` and the workspace version at `SHA` matches `TAG`. Retrieve the **original binary job's artifact** into a fresh directory. If the artifact expired, its identity is ambiguous across attempts, or a recorded digest differs, stop.

   ```sh
   gh run view "$RUN_ID" -R juacker/rowtrail --json workflowName,headBranch,headSha,attempt,url
   gh run download "$RUN_ID" -R juacker/rowtrail -n "rowtrail-linux-x86_64-$SHA" -D dist
   (cd dist && sha256sum rowtrail-linux-x86_64.tar.gz rowtrail-linux-x86_64.tar.gz.sha256)
   ```

   The checksum file must contain the archive's lowercase SHA-256, two spaces, `rowtrail-linux-x86_64.tar.gz` and a newline. Compare both file digests with the original summary when available. Use these original files as the source of expected bytes throughout recovery.

2. With repository write access, list releases across all pages, including drafts. This also works if draft creation succeeded but the response or summary was lost.

   ```sh
   repo=repos/juacker/rowtrail
   gh api --paginate --slurp "$repo/releases?per_page=100" > pages.json &&
     jq --arg tag "$TAG" '[.[][] | select(.tag_name == $tag) | {id,name,tag_name,target_commitish,draft,prerelease,assets}]' pages.json
   ```

   Continue only after both commands succeed. Require exactly one match, its `target_commitish` equal to `SHA`, `prerelease` false and its ID equal to the summary's ID when available. For a draft, require its recorded ID from the attempt’s summary or its complete unique draft name from that attempt’s `Creating draft named` log line, written before the create request. Stop if neither is available or either conflicts. Set `ID` to that release ID. If no release exists and the tag is also absent (authenticated HTTP 404), rerun the failed jobs. Stop on any other ambiguity, including permission errors.

3. Fetch `gh api "$repo/releases/$ID"` and inspect `gh api "$repo/git/ref/tags/$TAG"`. This workflow creates a lightweight tag, so an existing ref must have type `commit` and SHA `SHA`. For each uploaded asset use its ID from this release, set `FILE` to the corresponding expected filename, and compare the bytes in a fresh shell with error handling enabled.

   ```sh
   set -e
   gh api "$repo/releases/assets/$ASSET_ID" -H 'Accept: application/octet-stream' > recovered-asset
   cmp "dist/$FILE" recovered-asset
   ```

   Stop on unexpected filenames, duplicate names, or differing uploaded bytes. **If the release is already public**, require the exact tag ref and both expected uploaded assets. Leave the release, tag and assets intact. This is the recovery path when publication succeeded but its response was lost. Before retrying AUR, confirm this is still the intended current stable release and a newer version has not reached AUR. Use the AUR-only retry above with `ARCHIVE_DIGEST=sha256:<original archive hash>`.

4. **For a draft**, coordinate exclusive recovery with other publishers before making changes. Stop if that is unavailable, the original job is still publishing, or a newer stable tag exists. Re-read the release by ID before each mutation and confirm the same tag, SHA and draft state. For a `starter` asset left by an interrupted upload, confirm its ID, expected name and `starter` state on this draft, then remove only that incomplete asset with `gh api -X DELETE "$repo/releases/assets/$ASSET_ID"`. Upload each missing original file under its exact name.

   ```sh
   gh api -X POST "https://uploads.github.com/$repo/releases/$ID/assets?name=$FILE" \
     -H 'Content-Type: application/octet-stream' --input "dist/$FILE"
   ```

5. Re-fetch the draft by ID and compare both uploaded assets by ID as above. If the exact tag is absent, create it with `gh api "$repo/git/refs" -f "ref=refs/tags/$TAG" -f "sha=$SHA"`. Confirm the ref targets `SHA`. While publication remains exclusive, publish the verified draft by ID with `gh api -X PATCH "$repo/releases/$ID" -F draft=false -f "name=$TAG" -f make_latest=true` and repeat the public-release checks in step 3. A manual publication triggers a separate tag-based AUR run that the main-only `aur` environment refuses. Use the main-branch AUR-only retry after verification. After any lost response, return to step 2 before retrying an operation.
