#!/usr/bin/env bash
# Run a Spaces workflow (.workflows/<file>) on main and, with --wait, follow it
# to the end: exit 0 on success, 1 on any other conclusion.
#
#   scripts/spaces-dispatch.sh release.yml dry_run=false --wait   # cut a release
#   scripts/spaces-dispatch.sh ui.yml --wait
#   SPACES_REF=my-branch scripts/spaces-dispatch.sh ui.yml --wait   # another ref (default main)
#   SPACES_REF=refs/tags/v<ID> scripts/spaces-dispatch.sh image.yml version=<ID>   # on a tag
#
# The new run is the newest run of that workflow created after the dispatch.
# Auth as scripts/spaces-release.sh: SPACES_TOKEN, else ~/code/.spaces-tok.
set -euo pipefail

# Repos' own name: spaces.hutson.cloud, its old one, no longer answers HTTPS.
SPACES="${SPACES_URL:-https://repos.hutson.cloud}"
SPACES_REPO="${SPACES_REPO:-HutsonLabs/term.hut}"
API="$SPACES/api/v1/repos/$SPACES_REPO"
if [[ -z "${SPACES_TOKEN:-}" && -r "$HOME/code/.spaces-tok" ]]; then
  SPACES_TOKEN="$(tr -d '[:space:]' < "$HOME/code/.spaces-tok")"
fi
[[ -n "${SPACES_TOKEN:-}" ]] || { echo "no SPACES_TOKEN and no ~/code/.spaces-tok" >&2; exit 1; }
AUTH=(-H "Authorization: token $SPACES_TOKEN")

WF="${1:?usage: scripts/spaces-dispatch.sh <workflow.yml> [key=value...] [--wait]}"; shift
WAIT=0; inputs='{}'
for a in "$@"; do
  case "$a" in
    --wait) WAIT=1 ;;
    *=*) inputs=$(jq -c --arg k "${a%%=*}" --arg v "${a#*=}" '. + {($k): $v}' <<<"$inputs") ;;
    *) echo "bad argument: $a" >&2; exit 2 ;;
  esac
done
NAME="${WF%.yml}"

runs() { curl -sS "${AUTH[@]}" "$API/actions/runs?limit=30" | jq -c '.workflow_runs // .'; }
before=$(runs | jq --arg n "$NAME" '[.[] | select(.title == $n or (.path // "" | endswith($n + ".yml"))) | .id] | max // 0')

code=$(curl -sS -o /dev/stderr -w '%{http_code}' "${AUTH[@]}" -H 'content-type: application/json' \
  -X POST --data "$(jq -nc --argjson i "$inputs" --arg r "${SPACES_REF:-main}" '{ref:$r, inputs:$i}')" \
  "$API/actions/workflows/$WF/dispatches")
[[ "$code" == 2* ]] || { echo "dispatch $WF: HTTP $code" >&2; exit 1; }

run=""
for _ in $(seq 60); do
  run=$(runs | jq -r --arg n "$NAME" --argjson b "$before" \
    '[.[] | select((.title == $n or (.path // "" | endswith($n + ".yml"))) and .id > $b) | .id] | max // empty')
  [[ -n "$run" ]] && break; sleep 5
done
[[ -n "$run" ]] || { echo "dispatched $WF but no new run appeared" >&2; exit 1; }
echo "run $run: $SPACES/$SPACES_REPO/actions/runs/$run"
[[ "$WAIT" == 1 ]] || exit 0

while :; do
  r=$(curl -sS "${AUTH[@]}" "$API/actions/runs/$run")
  st=$(jq -r .status <<<"$r"); con=$(jq -r '.conclusion // ""' <<<"$r")
  case "$st" in completed|success|failure|cancelled|skipped) break ;; esac
  sleep 30
done
con="${con:-$st}"
echo "run $run: $con"
[[ "$con" == success ]]
