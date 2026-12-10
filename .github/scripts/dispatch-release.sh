#!/usr/bin/env bash
set -euo pipefail
if ! [[ ${ROWTRAIL_VERSION:-} =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  echo 'Usage: make release VERSION=0.1.1' >&2
  exit 2
fi
gh workflow run release.yml --repo github.com/juacker/rowtrail --ref main -f "version=$ROWTRAIL_VERSION"
