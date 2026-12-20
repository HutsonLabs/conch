#!/usr/bin/env bash
# CI (release.yml): has main moved since the last release tag? Needs the full
# history and tags (checkout fetch-depth: 0).
#
#   scripts/ci/delta.sh           the release job's first step: main has moved
#                                 -> last=<tag> to $GITHUB_OUTPUT; it hasn't ->
#                                 fails with "nothing to release since <ID>",
#                                 so the run fails and `kit release` (through
#                                 scripts/spaces-dispatch.sh, which prints a
#                                 failed job's ::error:: lines) says why
#                                 instead of a run that looks successful
#   scripts/ci/delta.sh --check   preflight (dry_run): says what a release
#                                 would do; never fails
#
# The release job runs it itself rather than a `delta` job before it: spacer
# (the Spaces runner) settles a skipped job's dependents five levels deep per
# finished job, and a delta job made release.yml's image job the sixth
# (delta -> release -> linux -> arch -> publish -> image_amd64 -> image), so a
# no-change run 1496 left `image` blocked for good (release_readiness pins the
# depth).
set -euo pipefail

CHECK=0
case "${1:-}" in
  --check) CHECK=1 ;;
  "") ;;
  *) echo "usage: scripts/ci/delta.sh [--check]" >&2; exit 2 ;;
esac
[[ "$CHECK" == 1 ]] || : "${GITHUB_OUTPUT:?not in a workflow step}"
out() { [[ "$CHECK" == 1 ]] || echo "$1" >> "$GITHUB_OUTPUT"; }

LAST="$(git describe --tags --abbrev=0 --match 'v*' HEAD 2>/dev/null || true)"
if [[ -z "$LAST" ]]; then
  echo "no v* tag reachable from main; a release builds"
  out "last="
  exit 0
fi
N="$(git rev-list "$LAST"..HEAD --count)"
if [[ "$N" -gt 0 ]]; then
  echo "$N commit(s) on main since $LAST; a release builds"
  out "last=$LAST"
  exit 0
fi
if [[ "$CHECK" == 1 ]]; then
  echo "nothing to release since ${LAST#v}: main has no commit after $LAST; a release would fail here"
  exit 0
fi
echo "::error::nothing to release since ${LAST#v}: main has no commit after $LAST"
exit 1
