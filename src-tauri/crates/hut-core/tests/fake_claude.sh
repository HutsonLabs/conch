#!/bin/sh
# A fake `claude` for the Claude mods tests (src/claude_mods.rs, and
# conch-server's tests/claude_mods.rs): `claude plugin …` as Claude Code
# 2.1.353 answers it, its state in files under $FAKE (default: $HOME/.fake-claude),
# every call in $FAKE/calls.log.
F="${FAKE:-$HOME/.fake-claude}"
mkdir -p "$F/inst"
echo "$*" >> "$F/calls.log"
case "$1 $2 $3" in
  "--version  ") echo "2.1.353 (Claude Code)"; exit 0 ;;
  "plugin marketplace list")
    if [ -f "$F/mk" ]; then printf '[{"name":"conch","source":"directory","path":"%s","installLocation":"%s"}]\n' "$(cat "$F/mk")" "$(cat "$F/mk")"; else echo '[]'; fi ;;
  "plugin marketplace add") printf '%s' "$4" > "$F/mk"; echo '{"command":"marketplace-add","outcome":"ok","marketplace":"conch"}' ;;
  "plugin marketplace update") echo '{"command":"marketplace-update","outcome":"ok","marketplace":"conch"}' ;;
  "plugin install "*)
    n="${3%@conch}"; [ -f "$F/fail-$n" ] && { echo '{"command":"install","outcome":"failed","message":"boom"}'; exit 1; }
    echo true > "$F/inst/$n"; echo '{"command":"install","outcome":"ok"}' ;;
  "plugin enable "*|"plugin disable "*)
    n="${3%@conch}"; v=false; [ "$2" = enable ] && v=true
    if [ -f "$F/inst/$n" ] && [ "$(cat "$F/inst/$n")" = "$v" ]; then
      echo "{\"command\":\"$2\",\"outcome\":\"failed\",\"alreadyInGoalState\":true}"; exit 1
    fi
    echo $v > "$F/inst/$n"; echo "{\"command\":\"$2\",\"outcome\":\"ok\"}" ;;
  "plugin list --json")
    printf '['; sep=''
    for p in "$F"/inst/*; do [ -f "$p" ] || continue
      printf '%s{"id":"%s@conch","enabled":%s}' "$sep" "$(basename "$p")" "$(cat "$p")"; sep=','
    done
    printf '%s{"id":"other@elsewhere","enabled":true}]\n' "$sep" ;;
  *) echo "unknown: $*" >&2; exit 2 ;;
esac
