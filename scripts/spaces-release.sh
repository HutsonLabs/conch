#!/usr/bin/env bash
# The Spaces release of record (spaces.hutson.cloud/HutsonLabs/term.hut):
# upload files to a tag's release, or download all of its assets.
#
#   scripts/spaces-release.sh upload [--body-file F] <tag> <file>...
#   scripts/spaces-release.sh download <tag> <dir>
#
# upload gets-or-creates the release for <tag> (named <tag>; --body-file sets
# its notes, on create and on every run). A same-named asset of the same size
# is skipped, one of a different size replaced; latest.json is always
# replaced, since a re-run rewrites its pub_date.
#
# The release workflow's jobs hand their output to each other through the release
# (spacer has no artifact actions and wipes each job's workspace): the mac
# job uploads the dmg half, each linux job its arch's packages, and the
# finishing job downloads the lot and runs publish-release.sh on it.
#
# Auth: SPACES_TOKEN (in CI, the job token, which can write its own repo's
# releases), else ~/code/.spaces-tok (on the M5 Max and the M4 mini).
set -euo pipefail

SPACES="${SPACES_URL:-https://spaces.hutson.cloud}"
SPACES_REPO="${SPACES_REPO:-HutsonLabs/term.hut}"
API="$SPACES/api/v1/repos/$SPACES_REPO"
USAGE="usage: scripts/spaces-release.sh upload [--body-file F] <tag> <file>... | download <tag> <dir>"

if [[ -z "${SPACES_TOKEN:-}" && -r "$HOME/code/.spaces-tok" ]]; then
  SPACES_TOKEN="$(tr -d '[:space:]' < "$HOME/code/.spaces-tok")"
fi
[[ -n "${SPACES_TOKEN:-}" ]] || { echo "no SPACES_TOKEN and no ~/code/.spaces-tok" >&2; exit 1; }
AUTH=(-H "Authorization: token $SPACES_TOKEN")

release_id() { curl -s "${AUTH[@]}" "$API/releases/tags/$1" | jq -r '.id // empty'; }

cmd="${1:-}"; shift || true
case "$cmd" in
  upload)
    BODY_FILE=""
    if [[ "${1:-}" == --body-file ]]; then BODY_FILE="$2"; shift 2; fi
    TAG="${1:?$USAGE}"; shift
    [[ $# -gt 0 ]] || { echo "$USAGE" >&2; exit 1; }
    ID="$(release_id "$TAG")"
    if [[ -z "$ID" ]]; then
      DATA="$(jq -n --arg t "$TAG" '{tag_name: $t, name: $t}')"
      [[ -z "$BODY_FILE" ]] || DATA="$(jq --rawfile b "$BODY_FILE" '. + {body: $b}' <<<"$DATA")"
      ID="$(curl -sf "${AUTH[@]}" -H 'Content-Type: application/json' -d "$DATA" "$API/releases" | jq -r .id)"
      echo "==> spaces: created release $TAG (id $ID)"
    elif [[ -n "$BODY_FILE" ]]; then
      curl -sf "${AUTH[@]}" -X PATCH -H 'Content-Type: application/json' \
        -d "$(jq -n --rawfile b "$BODY_FILE" '{body: $b}')" "$API/releases/$ID" >/dev/null
      echo "==> spaces: release $TAG exists (id $ID); notes written"
    fi
    HAVE="$(curl -sf "${AUTH[@]}" "$API/releases/$ID/assets")"
    for f in "$@"; do
      NAME="$(basename "$f")"
      read -r OLD_ID OLD_SIZE < <(jq -r --arg n "$NAME" '.[] | select(.name == $n) | "\(.id) \(.size)"' <<<"$HAVE" | head -1) || true
      if [[ -n "${OLD_ID:-}" ]]; then
        if [[ "$NAME" != latest.json && "$OLD_SIZE" == "$(wc -c < "$f" | tr -d ' ')" ]]; then
          echo "==> spaces: $NAME already uploaded"
          continue
        fi
        curl -sf "${AUTH[@]}" -X DELETE "$API/releases/$ID/assets/$OLD_ID" >/dev/null
      fi
      curl -sf --retry 3 "${AUTH[@]}" -F "attachment=@$f" "$API/releases/$ID/assets?name=$NAME" \
        | jq -r '"==> spaces: uploaded \(.name) (\(.size) bytes)"'
      OLD_ID="" OLD_SIZE=""
    done
    echo "==> $SPACES/$SPACES_REPO/releases/tag/$TAG"
    ;;
  download)
    TAG="${1:?$USAGE}" DIR="${2:?$USAGE}"
    ID="$(release_id "$TAG")"
    [[ -n "$ID" ]] || { echo "no Spaces release for $TAG" >&2; exit 1; }
    mkdir -p "$DIR"
    curl -sf "${AUTH[@]}" "$API/releases/$ID/assets" | jq -r '.[] | "\(.name)\t\(.browser_download_url)"' |
      while IFS=$'\t' read -r NAME URL; do
        curl -sfL --retry 3 "${AUTH[@]}" -o "$DIR/$NAME" "$URL"
        echo "==> spaces: downloaded $NAME"
      done
    ;;
  *) echo "$USAGE" >&2; exit 1 ;;
esac
