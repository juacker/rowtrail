#!/usr/bin/env bash
set -euo pipefail

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir "$work/notices" dist
cp target/THIRD-PARTY-WEB.md "$work/notices/web.md"
cp "$(rustc --print sysroot)/share/doc/rust/COPYRIGHT-library.html" "$work/notices/rust-standard-library.html"

# Use the license choices already reviewed by cargo-deny.
python3 - <<'PYTHON' > "$work/about.toml"
import json, tomllib
with open('deny.toml', 'rb') as policy:
    print('accepted =', json.dumps(tomllib.load(policy)['licenses']['allow']))
print('ignore-dev-dependencies = true')
PYTHON
cargo about generate --locked --fail --target x86_64-unknown-linux-gnu \
  --config "$work/about.toml" --output-file "$work/notices/rust-dependencies.txt" \
  .github/scripts/rust-licenses.hbs
archive=rowtrail-linux-x86_64.tar.gz
tar -czf "dist/$archive" LICENSE-MIT -C "$work" notices -C "$PWD/target/release" rowtrail
(cd dist && sha256sum "$archive" > "$archive.sha256")
