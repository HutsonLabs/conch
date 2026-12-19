#!/usr/bin/env bash
# CI (release job): commit the version bump and the conch-server manifest
# release.sh rewrote as `release $VERSION`, with every commit since $LAST as
# its body, tag it v$VERSION, and push both (git auth from scripts/ci/git-auth.sh).
#
#   VERSION=261216.54.3 LAST=v26.12.15 scripts/ci/commit-release.sh
set -euo pipefail

: "${VERSION:?VERSION is not set}"
cd "$(dirname "$0")/../.."
git config user.name "release-ci"
git config user.email "hutson@qflow.com"
git add src-tauri/tauri.conf.json src-tauri/Cargo.toml src-tauri/crates/*/Cargo.toml src-tauri/Cargo.lock \
  src-tauri/conch-server-manifest.json
if [[ -n "${LAST:-}" ]]; then BULLETS="$(git log --format='- %s' "$LAST"..HEAD)"; else BULLETS="- first release from CI"; fi
git commit -q -m "release $VERSION" -m "$BULLETS"
git tag "v$VERSION"
git push origin HEAD:main "v$VERSION"
echo "pushed release $VERSION ($(git rev-parse --short HEAD)) and v$VERSION"
