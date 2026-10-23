#!/bin/bash
# PreToolUse gate (Bash + browser navigation). Worktrees under .worktrees/
# exist only to keep parallel agents from colliding: nothing is launched, served,
# opened or screenshotted from one. Merge into local main and show it from the
# main checkout instead. Tests and builds in a worktree are fine.
input=$(cat)
tool=$(jq -r '.tool_name // ""' <<<"$input")
cwd=$(jq -r '.cwd // ""' <<<"$input")

deny() {
  jq -n --arg r "$1" '{hookSpecificOutput: {hookEventName: "PreToolUse",
    permissionDecision: "deny", permissionDecisionReason: $r}}'
  exit 0
}
msg="Blocked by scripts/hooks/worktree-display-gate.sh: never run or display anything from a worktree (.worktrees/*). Commit in the worktree, merge the branch into local main (/Users/hutson/code/term.hut), then launch/serve/screenshot from the main checkout."

if [ "$tool" != Bash ]; then
  url=$(jq -r '.tool_input.url // ""' <<<"$input")
  [[ "$url" == */.worktrees/* || "$url" == *.claude/worktrees/* ]] && deny "$msg"
  exit 0
fi

cmd=$(jq -r '.tool_input.command // ""' <<<"$input")
[[ "$cwd" == */.worktrees/* || "$cmd" == *.worktrees/* || "$cwd" == */.claude/worktrees/* ]] || exit 0

# Launching the app, its daemon, a dev/mockup server, or capturing the screen.
display='(^|[[:space:];&|(`])(open|xdg-open)[[:space:]]'
display+='|(^|[[:space:];&|(/])(th|term\.hut|hut)[[:space:]]+web([[:space:]]|$)'
display+='|\.app/Contents/MacOS/'
display+='|tauri[[:space:]]+dev|cargo[[:space:]]+tauri|cargo[[:space:]]+run'
display+='|serve\.ts|http\.server|npx[[:space:]]+serve'
display+='|vite([[:space:]]+(dev|serve|preview))?([[:space:]]*$|[[:space:]]*[;&|])'
display+='|run[[:space:]]+(dev|preview|serve|start)([[:space:]]|$)'
display+='|screencapture|weston|HUT_HEADED'
grep -Eq "$display" <<<"$cmd" && deny "$msg"
exit 0
