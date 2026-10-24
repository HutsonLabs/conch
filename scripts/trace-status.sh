#!/usr/bin/env bash
# Report progress on a mockups trace comment (docs/mockups/trace/trace.js) to the
# mockups server, so the Comments page (/comments) and its terminal show what happened.
#
#   scripts/trace-status.sh C3 working "Looking at the sidebar's agent rows"
#   scripts/trace-status.sh C3 done "Agent rows share one height" "$(git rev-parse --short HEAD)"
#   scripts/trace-status.sh C3 wontfix "Matches the approved mockup"
#   scripts/trace-status.sh C3 me "Needs your call: two options in the note"   # hand it back
#
# Status is open, working, done or wontfix; "me" or "agent" reassigns it instead.
# HOST and PORT as serve.ts takes them (127.0.0.1:4747).
set -euo pipefail

[[ $# -ge 2 ]] || { sed -n '2,12p' "$0"; exit 2; }
id=$1 what=$2 note=${3:-} commit=${4:-}
URL="http://${HOST:-127.0.0.1}:${PORT:-4747}/__trace"

case "$what" in
  me | agent) field=assignee ;;
  open | working | done | wontfix) field=status ;;
  *) echo "unknown status or assignee: $what" >&2; exit 2 ;;
esac
# bun builds the JSON so a note's quotes and newlines need no escaping here.
body=$(ID="$id" FIELD="$field" WHAT="$what" NOTE="$note" COMMIT="$commit" bun -e '
  const e = process.env;
  console.log(JSON.stringify({ type: "status", id: e.ID, [e.FIELD]: e.WHAT, note: e.NOTE || undefined, commit: e.COMMIT || undefined, by: "agent" }));')
# -f hides the server's reason (e.g. "Unknown comment id"): show it instead.
res=$(curl -s -w '\n%{http_code}' -X POST -H 'content-type: application/json' --data "$body" "$URL") || { echo "mockups server not running at $URL" >&2; exit 1; }
code=${res##*$'\n'}
[[ "$code" == 200 ]] || { echo "$id: ${res%$'\n'*} (HTTP $code)" >&2; exit 1; }
echo "$id: $what"
