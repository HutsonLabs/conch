#!/usr/bin/env bash
# Publish the staged dmg to Forgejo (git.hutson.cloud) as a release asset.
# Run after the release commit is tagged and pushed (see .claude/skills/release):
# the release attaches to tag v<version>, which must already exist on origin.
#
# Auth: FORGEJO_TOKEN env var if set, else the git.hutson.cloud keychain entry.
#
# Usage: scripts/publish-release.sh <version>   e.g. scripts/publish-release.sh 26.7.4
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="${1:?usage: scripts/publish-release.sh <version>}"
TAG="v$VERSION"
DMG="$ROOT/releases/term.hut_${VERSION}_aarch64.dmg"
[[ -f "$DMG" ]] || { echo "dmg not found: $DMG" >&2; exit 1; }

API="https://git.hutson.cloud/api/v1/repos/HutsonLabs/term.hut"
TOKEN="${FORGEJO_TOKEN:-$(security find-internet-password -s git.hutson.cloud -a hutson -w)}"
AUTH=(-H "Authorization: token $TOKEN")

git -C "$ROOT" ls-remote --exit-code --tags origin "$TAG" >/dev/null \
  || { echo "tag $TAG not on origin — push before publishing" >&2; exit 1; }

# Find the release for this tag, creating it if it doesn't exist yet.
REL_ID="$(curl -s "${AUTH[@]}" "$API/releases/tags/$TAG" | jq -r '.id // empty')"
if [[ -z "$REL_ID" ]]; then
  REL_ID="$(curl -sf "${AUTH[@]}" -H 'Content-Type: application/json' \
    -d "{\"tag_name\":\"$TAG\",\"name\":\"$TAG\"}" "$API/releases" | jq -r .id)"
  echo "==> created release $TAG (id $REL_ID)"
else
  echo "==> release $TAG exists (id $REL_ID)"
fi

NAME="$(basename "$DMG")"
if curl -s "${AUTH[@]}" "$API/releases/$REL_ID/assets" | jq -e --arg n "$NAME" 'any(.[]; .name == $n)' >/dev/null; then
  echo "==> asset $NAME already uploaded — nothing to do"
else
  curl -sf "${AUTH[@]}" -F "attachment=@$DMG" \
    "$API/releases/$REL_ID/assets?name=$NAME" | jq -r '"==> uploaded \(.name) (\(.size) bytes)"'
fi
echo "==> https://git.hutson.cloud/HutsonLabs/term.hut/releases/tag/$TAG"
