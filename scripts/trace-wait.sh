#!/usr/bin/env bash
# Wait for the next comment assigned to the agent with the mockups trace
# (docs/mockups/trace/trace.js), print it and exit; or exit once the mockups server
# (docs/mockups/serve.ts) stops. An agent runs this in the background beside the
# server, acts on what it prints (scripts/trace-status.sh <id> working, then done
# with the commit), and runs it again, so the watch lives exactly as long as the
# server and the session that started it.
#
#   scripts/trace-wait.sh                  # the server on 127.0.0.1:4747
#   PORT=8080 scripts/trace-wait.sh        # HOST and PORT as serve.ts takes them
#   scripts/trace-wait.sh --open           # print the open agent comments now, then wait
#
# Prints the comment events (one JSON line each), or "STOPPED: …" when the server
# is gone. A bun --watch reload (a few seconds down) doesn't count as a stop.
set -euo pipefail

cd "$(dirname "$0")/.."
LOG="${TRACE_LOG:-docs/mockups/trace/events.jsonl}"
URL="http://${HOST:-127.0.0.1}:${PORT:-4747}/__trace"

up() { curl -sfI -m 2 "$URL" >/dev/null 2>&1; }
lines() { if [[ -f "$LOG" ]]; then wc -l <"$LOG" | tr -d ' '; else echo 0; fi; }
# serve.ts stamps every new comment with its assignee, so the raw line says who it's for.
agent() { grep '"type":"comment"' | grep '"assignee":"agent"' || true; }

up || { echo "STOPPED: mockups server not running at $URL"; exit 0; }
if [[ "${1:-}" == "--open" ]]; then
  # From the server, not the log: it knows each comment's status and its id.
  open=$(curl -sf "$URL/comments" | bun -e 'const a = await Bun.stdin.json(); for (const c of a) if (c.assignee === "agent" && (c.status === "open" || c.status === "working")) console.log(JSON.stringify(c))')
  if [[ -n "$open" ]]; then echo "$open"; exit 0; fi
fi
seen=$(lines)
down=0
while true; do
  sleep 2
  n=$(lines)
  ((n < seen)) && seen=0 # the log was cleared
  if ((n > seen)); then
    sleep 3 # let a burst of comments land together
    out=$(tail -n +"$((seen + 1))" "$LOG" | agent)
    if [[ -n "$out" ]]; then echo "$out"; exit 0; fi
    seen=$(lines)
  fi
  if up; then down=0; else down=$((down + 1)); fi
  ((down >= 5)) && { echo "STOPPED: mockups server stopped"; exit 0; }
done
