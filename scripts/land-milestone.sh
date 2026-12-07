#!/usr/bin/env bash
# Land a Spaces milestone: merge its agent branches onto origin/main, gate,
# push main, close the milestone's issues, and cut the release.
#
#   scripts/land-milestone.sh "<milestone title>" <branch>...
#   scripts/land-milestone.sh --no-release "<milestone title>" <branch>...
#
# Branches are merged (--no-ff) in the order given on a fresh `land/<slug>`
# branch from origin/main; a conflict stops here with the merge in progress so
# it can be resolved by hand, then rerun with the remaining branches. The gate
# is scripts/check.sh (cargo too when src-tauri/ changed). The release is
# .workflows/release.yml with dry_run=false (scripts/spaces-dispatch.sh),
# which builds on the runners, tags, publishes and ships TestFlight.
set -euo pipefail
cd "$(dirname "$0")/.."

release=1
[[ "${1:-}" == --no-release ]] && { release=0; shift; }
M="${1:?usage: scripts/land-milestone.sh [--no-release] <milestone> <branch>...}"; shift
[[ -z "$(git status --porcelain --untracked-files=no)" ]] || { echo "working tree has tracked changes; commit or stash first" >&2; exit 1; }

slug=$(tr -cs 'a-zA-Z0-9' '-' <<<"$M" | tr 'A-Z' 'a-z' | sed 's/^-//;s/-$//')
git fetch -q origin
if [[ "$(git branch --show-current)" != "land/$slug" ]]; then git checkout -q -B "land/$slug" origin/main; fi
for b in "$@"; do
  if git merge-base --is-ancestor "$b" HEAD; then echo "already merged: $b"; continue; fi
  git merge -q --no-ff -m "Merge branch '$b' ($M)" "$b" || { echo "conflict merging $b — resolve, commit, rerun with the remaining branches" >&2; exit 1; }
  echo "merged: $b"
done

scripts/check.sh  # CHECK_SKIP_E2E passes through from the environment

git checkout -q main
git merge -q --ff-only origin/main
git merge -q --ff-only "land/$slug"
git push -q origin main
echo "pushed main $(git rev-parse --short HEAD)"

for n in $(scripts/spaces-issues.sh list "$M" | awk -F'\t' '$2 == "open" {sub("#", "", $1); print $1}'); do
  scripts/spaces-issues.sh close "$n" "Landed on main in $(git rev-parse --short HEAD)."
done
scripts/spaces-issues.sh close-milestone "$M"

[[ $release == 1 ]] || exit 0
scripts/spaces-dispatch.sh release.yml dry_run=false --wait
# The release commit and tag are made on the runner: fetch both before naming it.
git fetch -q --tags origin && git merge -q --ff-only origin/main
echo "released $(git describe --tags --abbrev=0 --match 'v*' origin/main)"
