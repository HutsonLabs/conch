#!/usr/bin/env bash
# CI (release.yml's preflight job, dispatched with dry_run=true): one
# prerequisite of a release per call, so each is its own step and reports its
# own status. Builds, signs and publishes nothing.
#
#   scripts/ci/preflight.sh delta         CHANGED, LAST: what a release would cover
#   scripts/ci/preflight.sh env           RELEASE_ENV: the release .env (scripts/ci/release-env.sh)
#   scripts/ci/preflight.sh identity      the Developer ID identity, or its keychain
#   scripts/ci/preflight.sh updater-key   term.hut-updater-key in the keychain
#   scripts/ci/preflight.sh secrets       UPDATER_KEY: the linux jobs' signing secret
#   scripts/ci/preflight.sh push          the job token can push (git auth from scripts/ci/git-auth.sh)
#   scripts/ci/preflight.sh mirror        RELEASES_TOKEN reaches the GitHub release mirror
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
IDENTITY="FE9B9ADD91CB67176BFE80FF725F77539D75BD96"
MIRROR="HutsonLabs/termhut.hutsonlabs.com"
err() { echo "::error::$*"; exit 1; }

case "${1:-}" in
  delta)
    if [[ "${CHANGED:-}" == true ]]; then echo "main has moved since ${LAST:-<no tag>}: a release would build"
    else echo "main has not moved since ${LAST:-<no tag>}: a release would skip"; fi ;;
  env)
    "$ROOT/scripts/ci/release-env.sh" --check ;;
  identity)
    if grep -qF "$IDENTITY" <<<"$(security find-identity -v -p codesigning 2>&1 || true)"; then
      echo "ok: Developer ID identity visible"
    else
      echo "::warning::Developer ID identity not in the search list yet (release.sh unlocks term-hut-signing first)"
      [[ -f "$HOME/Library/Keychains/term-hut-signing.keychain-db" ]] || err "no term-hut-signing keychain"
      echo "ok: term-hut-signing keychain present"
    fi ;;
  updater-key)
    security find-generic-password -s term.hut-updater-key -a hutson >/dev/null 2>&1 \
      || err "term.hut-updater-key not in the keychain"
    echo "ok: updater key in keychain" ;;
  secrets)
    [[ -n "${UPDATER_KEY:-}" ]] || err "TAURI_SIGNING_PRIVATE_KEY secret not set; the linux jobs can't sign their packages"
    echo "ok: TAURI_SIGNING_PRIVATE_KEY secret set (linux jobs)" ;;
  push)
    # Create and delete a scratch branch.
    B="release-preflight-${GITHUB_RUN_ID:-$$}"
    git push -q origin "HEAD:refs/heads/$B" || err "the job token cannot push to origin"
    git push -q origin --delete "$B" || err "pushed $B but couldn't delete it; delete it by hand"
    echo "ok: job token can push" ;;
  mirror)
    if [[ -z "${RELEASES_TOKEN:-}" ]]; then
      echo "::warning::RELEASES_TOKEN not set; publish would use the runner user's git credentials"
      exit 0
    fi
    curl -sf -o /dev/null -H "Authorization: token $RELEASES_TOKEN" "https://api.github.com/repos/$MIRROR" \
      || err "RELEASES_TOKEN can't read $MIRROR"
    echo "ok: RELEASES_TOKEN reaches the release mirror" ;;
  *)
    sed -n 's/^#   scripts/scripts/p' "$0" >&2
    exit 2 ;;
esac
