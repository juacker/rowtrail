#!/usr/bin/env bash
set -euo pipefail

package=$(realpath "$1")
ui=$(realpath "$2")
archive=rowtrail-linux-x86_64.tar.gz
(cd "$package" && sha256sum --check "$archive.sha256")
work=$(mktemp -d)
cleanup() {
  if [[ -n ${server:-} ]]; then
    kill "$server" 2>/dev/null || true
    wait "$server" || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT
cd "$work"
tar -xzf "$package/$archive"
./rowtrail --version
getconf GNU_LIBC_VERSION
readelf --wide --version-info rowtrail
readelf --dynamic rowtrail
./rowtrail --no-open >server.log &
server=$!
for ((i = 0; i < 100; i++)); do
  base=$(sed -nE 's|^Open: (http://127\.0\.0\.1:[0-9]+/)#token=.+$|\1|p' server.log)
  [[ -n $base ]] && break
  kill -0 "$server"
  sleep 0.1
done
: "${base:?server did not print a session link}"
check_asset() {
  curl --noproxy '*' --fail --silent --show-error --max-time 10 "$base$1" | cmp - "$2"
}
check_asset '' "$ui/index.html"
for asset in "$ui"/assets/*; do
  check_asset "assets/${asset##*/}" "$asset"
done
