#!/bin/sh
# Stand-in for the term.hut CLI (`th`) on the sshd fixture, installed as
# /usr/local/bin/th. The conformance suite's `new_agent_launch` cases run the
# new-agent dialog's `th agent run …` line on the host, and the app parses what
# the CLI prints. This stub prints exactly what the real `th agent run` prints
# (cli.rs `agent_run`: `spawn_report` on success, `hut: <error>` and exit 1 on
# failure), for the two outcomes the cases pin, without spawning anything:
#
#   --cwd DIR missing        hut: --cwd DIR: No such file or directory (os error 2)
#   --prompt-file F missing  hut: cannot read --prompt-file F: No such file or directory (os error 2)
#   otherwise                <id> · spawned · pid <pid> · ~/.term-hut/agents/<id>/
#                            ✓ detached — it keeps running after this shell exits
#
# Every call is appended to ~/.term-hut/stub-th.log (argv, one per line, then
# TERM), so a case can check that the printed line ran verbatim.
set -u

log="$HOME/.term-hut/stub-th.log"
mkdir -p "$HOME/.term-hut"
{
  echo "--- call"
  for a in "$@"; do printf '%s\n' "$a"; done
  echo "--- TERM=${TERM:-}"
} >> "$log"

if [ "${1:-}" != agent ] || [ "${2:-}" != run ]; then
  echo "hut: the fixture's th stub only knows \`th agent run\`" >&2
  exit 2
fi
shift 2

cwd="" prompt_file=""
while [ $# -gt 0 ]; do
  case "$1" in
    --cwd) cwd="$2"; shift ;;
    --prompt-file) prompt_file="$2"; shift ;;
  esac
  shift
done

if [ -n "$cwd" ] && ! [ -d "$cwd" ]; then
  echo "hut: --cwd $cwd: No such file or directory (os error 2)" >&2
  exit 1
fi
if [ -n "$prompt_file" ] && ! [ -r "$prompt_file" ]; then
  echo "hut: cannot read --prompt-file $prompt_file: No such file or directory (os error 2)" >&2
  exit 1
fi

id="stubagent$$"
echo "$id · spawned · pid $$ · ~/.term-hut/agents/$id/"
echo "✓ detached — it keeps running after this shell exits"
