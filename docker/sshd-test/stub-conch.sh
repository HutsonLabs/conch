#!/bin/sh
# Stand-in for the Conch CLI (`conch`) on the sshd fixture, installed as
# /usr/local/bin/conch. The conformance suite's `new_agent_launch` cases run the
# new-agent dialog's `conch agent run …` line on the host, and the app parses
# what the CLI prints. This stub prints exactly what the real `conch agent run` prints
# (cli.rs `agent_run`: `spawn_report` on success, `hut: <error>` and exit 1 on
# failure), for the two outcomes the cases pin, without spawning anything:
#
#   --cwd DIR missing        hut: --cwd DIR: No such file or directory (os error 2)
#   --prompt-file F missing  hut: cannot read --prompt-file F: No such file or directory (os error 2)
#   otherwise                <id> · spawned · pid <pid> · ~/.term-hut/agents/<id>/
#                            ✓ detached — it keeps running after this shell exits
#
# Every call is appended to ~/.term-hut/stub-conch.log (argv, one per line, then
# TERM), so a case can check that the printed line ran verbatim — and, beside
# stub-th.sh (the pre-27.1 name, kept for the compat cases), which name ran.
set -u

log="$HOME/.term-hut/stub-conch.log"
mkdir -p "$HOME/.term-hut"
{
  echo "--- call"
  for a in "$@"; do printf '%s\n' "$a"; done
  echo "--- TERM=${TERM:-}"
} >> "$log"

if [ "${1:-}" != agent ] || [ "${2:-}" != run ]; then
  echo "hut: the fixture's conch stub only knows \`conch agent run\`" >&2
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
