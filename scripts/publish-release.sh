#!/usr/bin/env bash
# Publish the staged artifacts (macOS dmg + linux deb) to Forgejo
# (git.hutson.cloud) as release assets.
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
# The dmg is built locally and must be staged; the deb normally arrives on the
# release from the Forgejo runner (.forgejo/workflows/release-linux.yml), so it
# is only uploaded from here when a manual build-linux.sh run staged one.
ASSETS=("$ROOT/releases/term.hut_${VERSION}_aarch64.dmg")
[[ -f "${ASSETS[0]}" ]] || { echo "artifact not found: ${ASSETS[0]}" >&2; exit 1; }
DEB="$ROOT/releases/term.hut_${VERSION}_amd64.deb"
if [[ -f "$DEB" ]]; then ASSETS+=("$DEB"); else
  echo "==> no local deb staged — the linux runner attaches it in CI"
fi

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

UPLOADED="$(curl -s "${AUTH[@]}" "$API/releases/$REL_ID/assets" | jq -r '.[].name')"
for f in "${ASSETS[@]}"; do
  NAME="$(basename "$f")"
  if grep -qxF "$NAME" <<<"$UPLOADED"; then
    echo "==> asset $NAME already uploaded — nothing to do"
  else
    curl -sf "${AUTH[@]}" -F "attachment=@$f" \
      "$API/releases/$REL_ID/assets?name=$NAME" | jq -r '"==> uploaded \(.name) (\(.size) bytes)"'
  fi
done
echo "==> https://git.hutson.cloud/HutsonLabs/term.hut/releases/tag/$TAG"
