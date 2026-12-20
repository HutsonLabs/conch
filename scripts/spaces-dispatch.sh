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
#
# Every API read is checked for the shape it should have: the Spaces API can
# answer with an error object ({"message": ..., "url": ".../api/swagger"})
# instead of the run list (release run 1471's image job died on it as
# `jq: Cannot index string with string "title"`). Such an answer, a non-2xx
# status or a failed request prints the API's message and is retried with a
# doubling pause, SPACES_RETRIES tries in all (default 5, pausing
# SPACES_RETRY_DELAY = 5, 10, 20, 40 s); still wrong after that, the script
# fails saying what it was reading and what the API said.
#
# With --wait, a run that ends in anything but success is reported with its
# id, its web URL and each job that didn't succeed (name, job id, result, log
# URL), so `kit release` names the failing job, followed by the ::error:: lines
# of each one's log (release.yml's "release: nothing to release since <ID>"
# when main hasn't moved), so it says why. SPACES_POLL is the pause
# between status reads (default 30 s).
set -euo pipefail

# Repos' own name: spaces.hutson.cloud, its old one, no longer answers HTTPS.
SPACES="${SPACES_URL:-https://repos.hutson.cloud}"
SPACES_REPO="${SPACES_REPO:-HutsonLabs/conch}"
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
RETRIES="${SPACES_RETRIES:-5}"
RETRY_DELAY="${SPACES_RETRY_DELAY:-5}"
POLL="${SPACES_POLL:-30}"

# api METHOD PATH [JSON]: one request; prints the body, then the HTTP status
# on a line of its own (000 when the request itself failed).
api() {
  local args=(-sS -w '\n%{http_code}' "${AUTH[@]}" -X "$1")
  [[ $# -lt 3 ]] || args+=(-H 'content-type: application/json' --data "$3")
  curl "${args[@]}" "$API/$2" 2>/dev/null || printf '\n000\n'
}

# What an API answer says, for a message: its .message, else the start of
# the body.
api_message() {
  local m
  m="$(jq -r 'if type == "object" then (.message // .error // empty) else empty end' <<<"$1" 2>/dev/null || true)"
  [[ -n "$m" ]] || m="$(tr -d '\n' <<<"$1" | cut -c1-300)"
  printf '%s' "${m:-(empty body)}"
}

# get_json PATH SHAPE WHAT: GET PATH until the answer is 2xx JSON for which
# the jq filter SHAPE is true; prints it. Retried RETRIES times with a doubling
# pause; then fails naming WHAT and what the API said.
get_json() {
  local path="$1" shape="$2" what="$3" out code body i delay="$RETRY_DELAY"
  for ((i = 1; ; i++)); do
    out="$(api GET "$path")"
    code="${out##*$'\n'}" body="${out%$'\n'*}"
    if [[ "$code" == 2* ]] && jq -e "$shape" <<<"$body" >/dev/null 2>&1; then
      printf '%s\n' "$body"
      return 0
    fi
    if [[ $i -ge $RETRIES ]]; then
      echo "spaces-dispatch: $what failed after $RETRIES tries — HTTP $code: $(api_message "$body")" >&2
      echo "spaces-dispatch: ($API/$path)" >&2
      return 1
    fi
    echo "spaces-dispatch: $what: HTTP $code, not what was expected: $(api_message "$body") — retrying in ${delay}s (try $i/$RETRIES)" >&2
    sleep "$delay"
    delay=$((delay * 2))
  done
}

# The runs of $NAME, newest first (a JSON array), as the list API gives them:
# {"workflow_runs": [...]} or a bare array.
runs() {
  local body
  body="$(get_json "actions/runs?limit=30" \
    'type == "array" or (type == "object" and (.workflow_runs | type) == "array")' "listing runs")" || return 1
  jq -c --arg n "$NAME" '(if type == "array" then . else .workflow_runs end)
    | [.[] | select(type == "object" and (.title == $n or (.path // "" | endswith($n + ".yml"))))]' <<<"$body"
}

list="$(runs)" || exit 1
before="$(jq '[.[].id] | max // 0' <<<"$list")"

out="$(api POST "actions/workflows/$WF/dispatches" \
  "$(jq -nc --argjson i "$inputs" --arg r "${SPACES_REF:-main}" '{ref:$r, inputs:$i}')")"
code="${out##*$'\n'}"
[[ "$code" == 2* ]] || { echo "dispatch $WF: HTTP $code: $(api_message "${out%$'\n'*}")" >&2; exit 1; }

run="" url=""
for _ in $(seq 60); do
  list="$(runs)" || exit 1
  run="$(jq -r --argjson b "$before" '[.[] | select(.id > $b)] | max_by(.id) | .id // empty' <<<"$list")"
  if [[ -n "$run" ]]; then
    url="$(jq -r --argjson r "$run" '.[] | select(.id == $r) | .html_url // empty' <<<"$list")"
    break
  fi
  sleep 5
done
[[ -n "$run" ]] || { echo "dispatched $WF but no new run appeared" >&2; exit 1; }
url="${url:-$SPACES/$SPACES_REPO/actions/runs/$run}"
echo "run $run: $url"
[[ "$WAIT" == 1 ]] || exit 0

while :; do
  r="$(get_json "actions/runs/$run" 'type == "object" and has("status")' "reading run $run ($url)")" || exit 1
  st="$(jq -r .status <<<"$r")"; con="$(jq -r '.conclusion // ""' <<<"$r")"
  case "$st" in completed|success|failure|cancelled|skipped) break ;; esac
  sleep "$POLL"
done
con="${con:-$st}"
echo "run $run: $con"
[[ "$con" != success ]] || exit 0

# Which jobs didn't succeed, so the failure names them.
echo "$NAME run $run did not succeed ($con): $url" >&2
if jobs="$(get_json "actions/runs/$run/jobs" \
  'type == "array" or (type == "object" and (.jobs | type) == "array")' "listing run $run's jobs")"; then
  failed="$(jq -r '(if type == "array" then . else .jobs end)[]
    | (.conclusion // .status // "") as $c | select($c != "success" and $c != "skipped")
    | "  \(.name // "?"): \($c) (job \(.id // "?")) \(.html_url // "")"' <<<"$jobs")"
  if [[ -n "$failed" ]]; then
    echo "failed jobs:" >&2
    printf '%s\n' "$failed" >&2
    # What each failed job said: the ::error:: lines of its log (release.yml's
    # "nothing to release since <ID>"), so the caller reads the reason here.
    while IFS=$'\t' read -r id name; do
      [[ -n "$id" ]] || continue
      out="$(api GET "actions/jobs/$id/logs")"
      [[ "${out##*$'\n'}" == 2* ]] || continue
      while IFS= read -r line; do
        echo "$name: ${line#::error::}" >&2
      done < <(grep -o '::error::.*' <<<"${out%$'\n'*}" | head -5 || true)
    done < <(jq -r '(if type == "array" then . else .jobs end)[]
      | (.conclusion // .status // "") as $c | select($c != "success" and $c != "skipped" and .id != null)
      | "\(.id)\t\(.name // "?")"' <<<"$jobs")
  else
    echo "no job of run $run reports a failure; see $url" >&2
  fi
else
  echo "see $url for the failing job" >&2
fi
exit 1
