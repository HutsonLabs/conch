#!/usr/bin/env bash
# CI (release job): bundle_dmg.sh lays out the installer window over Finder
# Apple events. Without Automation access the dmg build times out with -1712,
# so probe Finder first and, if it doesn't answer, set CI=true for the rest of
# the job, which only skips the cosmetic layout pass (release.sh says more).
# The spacer runner already sets CI=true; this keeps the job right if it
# stops doing so.
set -euo pipefail
: "${GITHUB_ENV:?not in a workflow step}"

if osascript -e 'with timeout of 20 seconds' \
     -e 'tell application "Finder" to return name of startup disk' \
     -e 'end timeout' >/dev/null 2>&1; then
  echo "Finder answers Apple events${CI:+ (CI=$CI is set anyway)}"
else
  echo "::warning::Finder didn't answer Apple events; building the dmg without its window layout (CI=true)"
  echo "CI=true" >> "$GITHUB_ENV"
fi
