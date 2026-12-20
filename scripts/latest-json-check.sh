#!/usr/bin/env bash
# Check that every URL a latest.json names answers, before it is published:
# the updater downloads exactly these, so a latest.json that goes up before
# its assets sends every update client to a 404 (261220.1605.231's was
# written at 16:20:46Z, before its linux packages were up at 16:20:49–16:21:12Z).
#
# Each URL gets a one-byte range GET, following the site's redirect to the
# asset itself, retried with a growing pause (the Worker caches a release's
# asset list briefly and a just-uploaded asset can take a moment to appear).
# The first URL that still doesn't answer fails the check, naming it.
#
# Usage: scripts/latest-json-check.sh <latest.json>
#   LATEST_CHECK_TRIES  tries per URL (default 5)
#   LATEST_CHECK_DELAY  seconds before the second try; each later pause adds
#                       as much again (default 3: 3, 6, 9, 12 s)
set -euo pipefail

LATEST="${1:?usage: scripts/latest-json-check.sh <latest.json>}"
TRIES="${LATEST_CHECK_TRIES:-5}"
DELAY="${LATEST_CHECK_DELAY:-3}"

urls="$(jq -r '.platforms // {} | to_entries[] | "\(.key)\t\(.value.url // "")"' "$LATEST")" \
  || { echo "latest-json-check: can't read $LATEST" >&2; exit 1; }
[[ -n "$urls" ]] || { echo "latest-json-check: $LATEST names no platform" >&2; exit 1; }

while IFS=$'\t' read -r key url; do
  [[ -n "$url" ]] || { echo "latest-json-check: $key in $LATEST has no url" >&2; exit 1; }
  ok="" err=""
  for ((i = 1; i <= TRIES; i++)); do
    if err="$(curl -fsSL -r 0-0 -o /dev/null --max-time 60 "$url" 2>&1)"; then ok=1; break; fi
    [[ $i -lt $TRIES ]] || break
    echo "==> $key: $url does not answer yet (try $i/$TRIES${err:+: $err}); retrying in $((DELAY * i))s" >&2
    sleep "$((DELAY * i))"
  done
  if [[ -z "$ok" ]]; then
    echo "latest-json-check: $key's $url does not answer after $TRIES tries${err:+ ($err)} — latest.json not published" >&2
    exit 1
  fi
  echo "==> latest.json: $key answers ($url)"
done <<<"$urls"
