#!/usr/bin/env bash
# The release ID CI just tagged for main, read back from origin: `kit release`'s
# [release] version (.devkit.toml), run after the release step
# (scripts/spaces-dispatch.sh release.yml dry_run=false --wait) has finished.
#
#   scripts/ci/released-version.sh [BASE]     print the ID, e.g. 261218.1530.42
#
# release.yml's release job checks out main's tip M, releases M's ID
# (scripts/version.sh M, via release.sh --step version), and pushes a child of
# M, the commit `release <ID>` (scripts/ci/commit-release.sh), tagged v<ID>. So
# this fetches origin's main and tags, walks origin's main (first parents) from
# BASE (default: local main, which kit release pushed before dispatching) and
# prints the first `release <ID>` commit that carries the tag v<ID> and whose
# parent's ID is <ID>: the tag CI pushed, never a recomputation that could have
# drifted (someone pushing to main between the dispatch and the checkout just
# makes BASE an ancestor of M, which the walk covers). Fails, printing nothing,
# when there is none (the run skipped: main hadn't moved since the last tag).
# Only IDs count (YYMMDD.HHMM.N): the old yy.m.N releases (release 26.12.15)
# are passed over.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
die() { echo "released-version.sh: $*" >&2; exit 1; }
g() { git -C "$ROOT" "$@"; }

BASE="${1:-}"
if [[ -z "$BASE" ]]; then
  BASE="$(g rev-parse -q --verify 'refs/heads/main^{commit}' || g rev-parse HEAD)"
fi
BASE="$(g rev-parse -q --verify "$BASE^{commit}")" || die "no commit $1"

g fetch -q origin main --tags || die "couldn't fetch origin's main and tags"
for c in $(g rev-list --reverse --first-parent "$BASE..refs/remotes/origin/main"); do
  subject="$(g log -1 --format=%s "$c")"
  [[ "$subject" =~ ^release\ ([0-9]{6}\.[0-9]+\.[0-9]+)$ ]] || continue
  id="${BASH_REMATCH[1]}"
  [[ "$(g rev-parse -q --verify "refs/tags/v$id^{commit}" || true)" == "$c" ]] || continue
  released="$("$ROOT/scripts/version.sh" -C "$ROOT" "$c^")"
  [[ "$released" == "$id" ]] || die "$(g rev-parse --short "$c") says release $id, but its parent's ID is $released"
  echo "$id"
  exit 0
done
die "no tagged \`release <ID>\` commit on origin's main after $(g rev-parse --short "$BASE")"
