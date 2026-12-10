#!/usr/bin/env bash
set -euo pipefail

manifest=$(realpath Cargo.toml)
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
test -s notices/web.md
test -s notices/vite.md
test -s notices/rolldown.txt
grep -Fq 'The Apache Software Foundation' notices/sqlparser-*/NOTICE*
test -s notices/rust-dependencies.txt
test -s notices/rust-standard-library.html
expected_version=$(python3 -c 'import sys, tomllib; print(tomllib.load(open(sys.argv[1], "rb"))["workspace"]["package"]["version"])' "$manifest")
test "$(./rowtrail --version)" = "rowtrail $expected_version"
getconf GNU_LIBC_VERSION
LC_ALL=C readelf --file-header rowtrail | grep -F 'Advanced Micro Devices X86-64'
glibc_required=$(LC_ALL=C readelf --wide --version-info rowtrail |
  sed -nE 's/.*Name: (GLIBC_[0-9.]+) +Flags: none .*/\1/p' | sort -Vu | tail -1)
: "${glibc_required:?ELF has no required glibc version}"
printf 'Highest required glibc symbol version: %s\n' "$glibc_required"
printf '%s\n' "$glibc_required" GLIBC_2.39 | sort -VC
readelf --dynamic rowtrail
: >server.log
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
