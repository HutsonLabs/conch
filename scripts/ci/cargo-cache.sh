#!/usr/bin/env bash
# CI (mac jobs): point CARGO_TARGET_DIR at a cache on the runner for the rest
# of the job. spacer wipes the workspace, so a target/ there is a cold build
# every run; the cache outlives it and is shared by the release and
# testflight jobs (the `release` concurrency group runs them one at a time).
# Past 30 GB it starts over rather than filling the disk. The cache is
# ~/runners/cache/conch-target, or term.hut-target, its name before the
# rename, while that is the one on the runner (scripts/ci/runner-paths.sh).
set -euo pipefail

source "$(dirname "$0")/runner-paths.sh"
CACHE="$(runner_cache)"
LIMIT_KB=$((30 * 1024 * 1024))
: "${GITHUB_ENV:?not in a workflow step}"

if [[ -d "$CACHE" ]]; then
  KB="$(du -sk "$CACHE" | cut -f1)"
  echo "$CACHE: $((KB / 1024 / 1024)) GB"
  if [[ "$KB" -gt "$LIMIT_KB" ]]; then
    echo "::warning::$CACHE is over 30 GB; starting it over"
    rm -rf "$CACHE"
  fi
fi
mkdir -p "$CACHE"
echo "CARGO_TARGET_DIR=$CACHE" >> "$GITHUB_ENV"
