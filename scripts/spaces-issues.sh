#!/usr/bin/env bash
# Milestones and issues on Spaces (spaces.hutson.cloud/HutsonLabs/term.hut).
# Every create is get-or-create by title, so a rerun prints the same numbers.
#
#   scripts/spaces-issues.sh milestone <title> [description]          # prints its id
#   scripts/spaces-issues.sh issue <milestone> <title> <body-file> [label,...]   # prints its number
#   scripts/spaces-issues.sh close <number> [comment]
#   scripts/spaces-issues.sh comment <number> <text>
#   scripts/spaces-issues.sh close-milestone <milestone>
#   scripts/spaces-issues.sh list [milestone]                           # number, state, title
#   scripts/spaces-issues.sh show <number>                              # title and body
#   scripts/spaces-issues.sh relabel <number> +label -label...          # add/remove labels
#
# Auth as scripts/spaces-release.sh: SPACES_TOKEN, else ~/code/.spaces-tok.
set -euo pipefail

SPACES="${SPACES_URL:-https://spaces.hutson.cloud}"
SPACES_REPO="${SPACES_REPO:-HutsonLabs/term.hut}"
API="$SPACES/api/v1/repos/$SPACES_REPO"
if [[ -z "${SPACES_TOKEN:-}" && -r "$HOME/code/.spaces-tok" ]]; then
  SPACES_TOKEN="$(tr -d '[:space:]' < "$HOME/code/.spaces-tok")"
fi
[[ -n "${SPACES_TOKEN:-}" ]] || { echo "no SPACES_TOKEN and no ~/code/.spaces-tok" >&2; exit 1; }

api() { # api METHOD PATH [JSON]
  local out code
  out=$(curl -sS -w '\n%{http_code}' -X "$1" -H "Authorization: token $SPACES_TOKEN" \
    -H 'content-type: application/json' ${3:+--data "$3"} "$API$2")
  code=${out##*$'\n'}; out=${out%$'\n'*}
  [[ "$code" == 2* ]] || { echo "$1 $2: HTTP $code ${out:0:300}" >&2; exit 1; }
  printf '%s' "$out"
}
milestone_id() {
  api GET "/milestones?state=all&limit=100" | jq -r --arg t "$1" '.[] | select(.title == $t) | .id' | head -1
}
label_ids() { # csv of names -> json array of ids
  local want="$1"
  api GET "/labels?limit=100" | jq -c --arg w "$want" '[.[] | select(.name as $n | ($w | split(",")) | index($n)) | .id]'
}

cmd="${1:-}"; shift || true
case "$cmd" in
  milestone)
    t="${1:?title}"; id=$(milestone_id "$t")
    [[ -n "$id" ]] || id=$(api POST /milestones "$(jq -nc --arg t "$t" --arg d "${2:-}" '{title:$t, description:$d}')" | jq -r .id)
    echo "$id" ;;
  issue)
    m="${1:?milestone}" t="${2:?title}" body="${3:?body-file}" labels="${4:-}"
    mid=$(milestone_id "$m"); [[ -n "$mid" ]] || { echo "no milestone '$m'" >&2; exit 1; }
    n=$(api GET "/issues?state=all&type=issues&milestones=$(jq -rn --arg m "$m" '$m|@uri')&limit=100" \
      | jq -r --arg t "$t" '.[] | select(.title == $t) | .number' | head -1)
    if [[ -z "$n" ]]; then
      lids='[]'; [[ -z "$labels" ]] || lids=$(label_ids "$labels")
      n=$(api POST /issues "$(jq -nc --arg t "$t" --rawfile b "$body" --argjson m "$mid" --argjson l "$lids" \
        '{title:$t, body:$b, milestone:$m, labels:$l}')" | jq -r .number)
    fi
    echo "$n" ;;
  close)
    n="${1:?number}"
    [[ -z "${2:-}" ]] || api POST "/issues/$n/comments" "$(jq -nc --arg b "$2" '{body:$b}')" >/dev/null
    api PATCH "/issues/$n" '{"state":"closed"}' >/dev/null; echo "closed #$n" ;;
  comment)
    n="${1:?number}"; api POST "/issues/$n/comments" "$(jq -nc --arg b "${2:?text}" '{body:$b}')" >/dev/null; echo "commented on #$n" ;;
  close-milestone)
    mid=$(milestone_id "${1:?milestone}"); [[ -n "$mid" ]] || { echo "no milestone '$1'" >&2; exit 1; }
    api PATCH "/milestones/$mid" '{"state":"closed"}' >/dev/null; echo "closed milestone $1" ;;
  list)
    q="/issues?state=all&type=issues&limit=100"
    [[ -z "${1:-}" ]] || q+="&milestones=$(jq -rn --arg m "$1" '$m|@uri')"
    api GET "$q" | jq -r '.[] | "#\(.number)\t\(.state)\t\(.milestone.title // "-")\t\(.title)"' | sort -t'#' -k2 -n ;;
  show)
    api GET "/issues/${1:?number}" | jq -r '"#\(.number) \(.title)\n[\(.milestone.title // "-")]\n\n\(.body)"' ;;
  relabel)
    n="${1:?number}"; shift
    all=$(api GET "/labels?limit=100")
    for spec in "$@"; do
      name="${spec:1}"; id=$(jq -r --arg n "$name" '.[] | select(.name == $n) | .id' <<<"$all")
      [[ -n "$id" ]] || { echo "no label '$name'" >&2; exit 1; }
      case "$spec" in
        +*) api POST "/issues/$n/labels" "{\"labels\":[$id]}" >/dev/null ;;
        -*) api DELETE "/issues/$n/labels/$id" >/dev/null ;;
        *) echo "label spec must start with + or -: $spec" >&2; exit 2 ;;
      esac
    done
    api GET "/issues/$n" | jq -r '"#\(.number) \([.labels[].name] | join(","))"' ;;
  *) sed -n '2,12p' "$0"; exit 2 ;;
esac
