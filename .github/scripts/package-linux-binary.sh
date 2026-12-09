#!/usr/bin/env bash
set -euo pipefail

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/notices" dist
cp target/THIRD-PARTY-WEB.md "$work/notices/web.md"
# Vite's license report skips virtual modules, including bundler runtime helpers.
cp web/node_modules/vite/LICENSE.md "$work/notices/vite.md"
cp web/node_modules/rolldown/LICENSE "$work/notices/rolldown.txt"
cp "$(rustc --print sysroot)/share/doc/rust/COPYRIGHT-library.html" "$work/notices/rust-standard-library.html"

# Use the license choices already reviewed by cargo-deny.
python3 - <<'PYTHON' > "$work/about.toml"
import json, tomllib
with open('deny.toml', 'rb') as policy:
    print('accepted =', json.dumps(tomllib.load(policy)['licenses']['allow']))
print('ignore-dev-dependencies = true')
print('[private]')
print('ignore = true')
PYTHON
cargo about generate --locked --fail --target x86_64-unknown-linux-gnu \
  --config "$work/about.toml" --output-file "$work/notices/rust-dependencies.txt" \
  .github/scripts/rust-licenses.hbs
# Apache NOTICE files carry attributions separate from the license text.
shopt -s nullglob nocaseglob
cargo metadata --locked --format-version 1 --filter-platform x86_64-unknown-linux-gnu |
  jq -r '.packages[] | select(.source != null) | .manifest_path' |
  while IFS= read -r manifest; do
    crate_dir=${manifest%/*}
    for notice in "$crate_dir"/NOTICE*; do
      [[ -f $notice ]] || continue
      install -Dm644 "$notice" "$work/notices/${crate_dir##*/}/${notice##*/}"
    done
  done
archive=rowtrail-linux-x86_64.tar.gz
tar -czf "dist/$archive" LICENSE-MIT -C "$work" notices -C "$PWD/target/release" rowtrail
(cd dist && sha256sum "$archive" > "$archive.sha256")
