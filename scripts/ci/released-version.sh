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
# this first fetches origin's main and tags (quietly, into
# refs/remotes/origin/main whatever the remote's fetch refspec: the local
# origin/main is only as new as the last fetch, and the release commit lands on
# origin after kit release pushed), then walks origin's main (first parents)
# from BASE (default: local main, which kit release pushed before dispatching)
# and prints the first `release <ID>` commit that carries the tag v<ID> and
# whose parent's ID is <ID>: the tag CI pushed, never a recomputation that
# could have drifted (someone pushing to main between the dispatch and the
# checkout just makes BASE an ancestor of M, which the walk covers).
#
# When nothing on origin's main comes after BASE, the checkout may already have
# moved onto the release commit (a jj main checkout's main and HEAD follow
# origin's main once kit fetches it; run 1494's release 6c95c545 was BASE
# itself, and the walk found nothing): then BASE, else HEAD, if it is such a
# tagged release commit on origin's main, is the answer.
#
# Fails, printing nothing, when there is none (the run released nothing).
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

fetched="$(g fetch -q origin '+refs/heads/main:refs/remotes/origin/main' --tags 2>&1)" \
  || die "couldn't fetch origin's main and tags: $fetched"
ORIGIN="$(g rev-parse -q --verify 'refs/remotes/origin/main^{commit}')" || die "origin has no main"

# release_id C: C's ID when C is a `release <ID>` commit tagged v<ID> whose
# parent's ID is <ID>; status 1 (nothing printed) when it isn't one.
release_id() {
  local c="$1" subject id released
  subject="$(g log -1 --format=%s "$c")"
  [[ "$subject" =~ ^release\ ([0-9]{6}\.[0-9]+\.[0-9]+)$ ]] || return 1
  id="${BASH_REMATCH[1]}"
  [[ "$(g rev-parse -q --verify "refs/tags/v$id^{commit}" || true)" == "$c" ]] || return 1
  released="$("$ROOT/scripts/version.sh" -C "$ROOT" "$c^")"
  [[ "$released" == "$id" ]] || die "$(g rev-parse --short "$c") says release $id, but its parent's ID is $released"
  echo "$id"
}

for c in $(g rev-list --reverse --first-parent "$BASE..$ORIGIN"); do
  release_id "$c" && exit 0
done
if [[ -z "$(g rev-list -1 "$BASE..$ORIGIN")" ]]; then
  for c in "$BASE" "$(g rev-parse -q --verify 'HEAD^{commit}' || true)"; do
    if [[ -n "$c" ]] && g merge-base --is-ancestor "$c" "$ORIGIN"; then
      release_id "$c" && exit 0
    fi
  done
fi
die "no tagged \`release <ID>\` commit on origin's main after $(g rev-parse --short "$BASE")"
