#!/usr/bin/env bash
# CI (release job): bump every manifest to the next version (release.sh
# --step version) and hand that version to the later steps and jobs as the
# step's `version` output.
set -euo pipefail
: "${GITHUB_OUTPUT:?not in a workflow step}"

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
"$ROOT/scripts/release.sh" --step version
VERSION="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$ROOT/src-tauri/tauri.conf.json")"
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "::error::no version in tauri.conf.json after the bump"; exit 1; }
echo "version=$VERSION" >> "$GITHUB_OUTPUT"
echo "releasing $VERSION"
