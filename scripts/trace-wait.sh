#!/usr/bin/env bash
# Wait for the next comment left with the mockups trace (docs/mockups/trace/trace.js),
# print it and exit; or exit once the mockups server (docs/mockups/serve.ts) stops.
# An agent runs this in the background beside the server, acts on what it prints,
# and runs it again, so the watch lives exactly as long as the server and the
# session that started it.
#
#   scripts/trace-wait.sh                  # the server on 127.0.0.1:4747
#   PORT=8080 scripts/trace-wait.sh        # HOST and PORT as serve.ts takes them
#
# Prints the comment events (one JSON line each), or "STOPPED: …" when the server
# is gone. A bun --watch reload (a few seconds down) doesn't count as a stop.
set -euo pipefail

cd "$(dirname "$0")/.."
LOG="${TRACE_LOG:-docs/mockups/trace/events.jsonl}"
URL="http://${HOST:-127.0.0.1}:${PORT:-4747}/__trace"

up() { curl -sfI -m 2 "$URL" >/dev/null 2>&1; }
lines() { if [[ -f "$LOG" ]]; then wc -l <"$LOG" | tr -d ' '; else echo 0; fi; }

up || { echo "STOPPED: mockups server not running at $URL"; exit 0; }
seen=$(lines)
down=0
while true; do
  sleep 2
  n=$(lines)
  ((n < seen)) && seen=0 # the log was cleared
  if ((n > seen)); then
    sleep 3 # let a burst of comments land together
    if tail -n +"$((seen + 1))" "$LOG" | grep '"type":"comment"'; then exit 0; fi
    seen=$(lines)
  fi
  if up; then down=0; else down=$((down + 1)); fi
  ((down >= 5)) && { echo "STOPPED: mockups server stopped"; exit 0; }
done
