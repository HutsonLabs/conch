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
# In-place-update artifacts (tauri-plugin-updater downloads these; release.sh
# stages them next to the dmg).
UPDATER="$ROOT/releases/term.hut_${VERSION}_aarch64.app.tar.gz"
[[ -f "$UPDATER" && -f "$UPDATER.sig" ]] || { echo "updater artifact not found: $UPDATER(.sig)" >&2; exit 1; }
ASSETS+=("$UPDATER" "$UPDATER.sig")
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

# --- mirror to the public GitHub stub --------------------------------------
# git.hutson.cloud is not reachable from the internet, so the app's updater
# endpoint (https://term-hut.hutsonlabs.com/latest.json, a Cloudflare redirect)
# points at this public mirror instead. The minisign signature inside
# latest.json is what clients trust — GitHub is just dumb hosting.
GH_REPO="hutsonphd/term.hut-releases"
GH_TOKEN="${GITHUB_TOKEN:-$(printf 'protocol=https\nhost=github.com\n' | git credential fill | sed -n 's/^password=//p')}"
GH_AUTH=(-H "Authorization: token $GH_TOKEN")
GH_API="https://api.github.com/repos/$GH_REPO"

LATEST="$ROOT/releases/latest.json"
jq -n \
  --arg version "$VERSION" \
  --arg pub_date "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --arg sig "$(cat "$UPDATER.sig")" \
  --arg url "https://github.com/$GH_REPO/releases/download/$TAG/$(basename "$UPDATER")" \
  '{version: $version, pub_date: $pub_date,
    platforms: {"darwin-aarch64": {signature: $sig, url: $url}}}' > "$LATEST"

GH_REL_ID="$(curl -s "${GH_AUTH[@]}" "$GH_API/releases/tags/$TAG" | jq -r '.id // empty')"
if [[ -z "$GH_REL_ID" ]]; then
  # The stub repo has no matching commit history; GitHub cuts the tag at the
  # default-branch head, which is fine — only the assets matter.
  GH_REL_ID="$(curl -sf "${GH_AUTH[@]}" -H 'Content-Type: application/json' \
    -d "{\"tag_name\":\"$TAG\",\"name\":\"$TAG\"}" "$GH_API/releases" | jq -r .id)"
  echo "==> created github release $TAG (id $GH_REL_ID)"
else
  echo "==> github release $TAG exists (id $GH_REL_ID)"
fi

GH_ASSETS="$(curl -s "${GH_AUTH[@]}" "$GH_API/releases/$GH_REL_ID/assets")"
for f in "${ASSETS[@]}" "$LATEST"; do
  NAME="$(basename "$f")"
  EXISTING_ID="$(jq -r --arg n "$NAME" '.[] | select(.name == $n) | .id' <<<"$GH_ASSETS")"
  if [[ -n "$EXISTING_ID" ]]; then
    # latest.json changes on re-runs (pub_date); replace rather than skip.
    if [[ "$NAME" == "latest.json" ]]; then
      curl -sf "${GH_AUTH[@]}" -X DELETE "$GH_API/releases/assets/$EXISTING_ID"
    else
      echo "==> github asset $NAME already uploaded — nothing to do"
      continue
    fi
  fi
  curl -sf "${GH_AUTH[@]}" -H 'Content-Type: application/octet-stream' \
    --data-binary "@$f" \
    "https://uploads.github.com/repos/$GH_REPO/releases/$GH_REL_ID/assets?name=$NAME" \
    | jq -r '"==> github: uploaded \(.name) (\(.size) bytes)"'
done
echo "==> https://github.com/$GH_REPO/releases/tag/$TAG"
