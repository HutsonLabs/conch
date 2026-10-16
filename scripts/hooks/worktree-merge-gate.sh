#!/bin/bash
# Stop gate. Every worktree branch ends up merged into local main: the session
# can't finish while a .claude/worktrees/* branch has commits main lacks.
# Fires once per stop (stop_hook_active lets the retry through, so agents that
# are still running don't loop it); the leftover is then shown to the owner.
input=$(cat)
repo=/Users/hutson/code/term.hut
active=$(jq -r '.stop_hook_active // false' <<<"$input")

unmerged=()
while read -r path branch; do
  [[ "$path" == "$repo"/.claude/worktrees/* ]] || continue
  [ -n "$branch" ] || continue
  n=$(git -C "$repo" rev-list --count "main..$branch" 2>/dev/null) || continue
  [ "$n" -gt 0 ] && unmerged+=("$branch ($n commit(s), $path)")
done < <(git -C "$repo" worktree list --porcelain | awk '
  /^worktree /{p=substr($0,10)} /^branch /{sub("refs/heads/","",$2); print p, $2}')

[ ${#unmerged[@]} -eq 0 ] && exit 0
list=$(printf '  %s\n' "${unmerged[@]}")
if [ "$active" = true ]; then
  jq -n --arg m "Worktree branches not merged into local main:
$list" '{systemMessage: $m}'
else
  jq -n --arg r "scripts/hooks/worktree-merge-gate.sh: these worktree branches have commits not in local main. Merge them into local main (in $repo) before finishing — or, if their agents are still running, say so and stop:
$list" '{decision: "block", reason: $r}'
fi
exit 0
