#!/usr/bin/env bash
# CI (release.yml's delta job): has main moved since the last release tag?
# Writes changed=true|false and last=<tag> to $GITHUB_OUTPUT. Needs the full
# history and tags (checkout fetch-depth: 0).
set -euo pipefail
: "${GITHUB_OUTPUT:?not in a workflow step}"

LAST="$(git describe --tags --abbrev=0 --match 'v*' HEAD 2>/dev/null || true)"
if [[ -z "$LAST" ]]; then
  echo "no v* tag reachable from main; building"
  { echo "changed=true"; echo "last="; } >> "$GITHUB_OUTPUT"
  exit 0
fi
N="$(git rev-list "$LAST"..HEAD --count)"
echo "$N commit(s) on main since $LAST"
{ echo "changed=$([[ "$N" -gt 0 ]] && echo true || echo false)"
  echo "last=$LAST"; } >> "$GITHUB_OUTPUT"
