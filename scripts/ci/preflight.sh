#!/usr/bin/env bash
# CI (release.yml's preflight job, dispatched with dry_run=true): one
# prerequisite of a release per call, so each is its own step and reports its
# own status. Builds, signs and publishes nothing.
#
#   scripts/ci/preflight.sh delta         CHANGED, LAST: what a release would cover
#   scripts/ci/preflight.sh env           RELEASE_ENV: the release .env (scripts/ci/release-env.sh)
#   scripts/ci/preflight.sh identity      the shared apple-signing keychain and its Developer ID identity
#   scripts/ci/preflight.sh updater-key   term.hut-updater-key in the keychain (its name stays)
#   scripts/ci/preflight.sh secrets       UPDATER_KEY: the linux jobs' signing secret
#   scripts/ci/preflight.sh push          the job token can push (git auth from scripts/ci/git-auth.sh)
#   scripts/ci/preflight.sh mirror        RELEASES_TOKEN reaches the GitHub release repo
#   scripts/ci/preflight.sh registry      REGISTRY_TOKEN can push the image here, GHCR_TOKEN
#                                         to ghcr.io (image.yml, scripts/ci/image.sh)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
IDENTITY="DABE738AA854E6CE4FA33E69C1F0AFC5830C8646"   # release.sh's default
MIRROR="HutsonLabs/conch"   # the releases-only GitHub repo (HutsonLabs/term.hut before the rename)
err() { echo "::error::$*"; exit 1; }
# devkit's `kit sign` owns the shared apple-signing keychain
# (scripts/lib/signing.sh); the runner's PATH may lack ~/.local/bin.
kit() {
  local k
  k="$(type -P kit || echo "$HOME/.local/bin/kit")"
  [[ -x "$k" ]] || err "kit not found (PATH or ~/.local/bin); release.sh unlocks the signing keychain with it"
  "$k" "$@"
}
unlock() { kit sign unlock --quiet || err "kit sign unlock failed: the shared apple-signing keychain is locked"; }

case "${1:-}" in
  delta)
    if [[ "${CHANGED:-}" == true ]]; then echo "main has moved since ${LAST:-<no tag>}: a release would build"
    else echo "main has not moved since ${LAST:-<no tag>}: a release would skip"; fi ;;
  env)
    "$ROOT/scripts/ci/release-env.sh" --check ;;
  identity)
    kit sign status || err "kit sign status: the shared apple-signing keychain isn't ready"
    unlock
    echo "ok: apple-signing keychain unlocks"
    grep -qF "$IDENTITY" <<<"$(security find-identity -v -p codesigning 2>&1 || true)" \
      || err "Developer ID identity $IDENTITY not a valid codesigning identity after the unlock"
    echo "ok: Developer ID identity visible"
    KIT_ID="$(kit sign identity developer-id 2>/dev/null || true)"
    [[ -z "$KIT_ID" || "$KIT_ID" == "$IDENTITY" ]] \
      || echo "::warning::kit sign identity developer-id is $KIT_ID, but release.sh pins $IDENTITY" ;;
  updater-key)
    unlock
    security find-generic-password -s term.hut-updater-key -a hutson >/dev/null 2>&1 \
      || err "term.hut-updater-key not in the keychain search list (on the mini it is in apple-signing)"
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
    echo "ok: RELEASES_TOKEN reaches the release repo $MIRROR" ;;
  registry)
    # A push-scoped registry token for the image, from this instance's token
    # endpoint (what docker's login does); then the GitHub token's scopes.
    SERVER="${GITHUB_SERVER_URL:-https://repos.hutson.cloud}"
    # Both of image.sh's packages here: conch, and term.hut, its name
    # before the rename.
    OWNER="$(tr '[:upper:]' '[:lower:]' <<<"${GITHUB_REPOSITORY:-HutsonLabs/conch}")"
    OWNER="${OWNER%%/*}"
    [[ -n "${REGISTRY_TOKEN:-}" ]] || err "REGISTRY_TOKEN secret not set; image.yml can't push $OWNER/conch"
    for IMAGE in "$OWNER/conch" "$OWNER/term.hut"; do
      curl -sf -o /dev/null -u "${REGISTRY_USER:-}:$REGISTRY_TOKEN" \
        "$SERVER/v2/token?service=container_registry&scope=repository:$IMAGE:push,pull" \
        || err "REGISTRY_TOKEN (as ${REGISTRY_USER:-?}) gets no push token for $IMAGE from $SERVER"
      echo "ok: REGISTRY_TOKEN can log in to push ${SERVER#*://}/$IMAGE"
    done
    if [[ -z "${GHCR_TOKEN:-}" ]]; then
      echo "::warning::GHCR_TOKEN not set; image.yml would skip ghcr.io/hutsonlabs/conch and ghcr.io/hutsonlabs/term.hut"
      exit 0
    fi
    SCOPES="$(curl -sf -D - -o /dev/null -H "Authorization: Bearer $GHCR_TOKEN" https://api.github.com/user \
      | tr -d '\r' | sed -n 's/^[Xx]-[Oo][Aa]uth-[Ss]copes: //p')" || err "GHCR_TOKEN is not a valid GitHub token"
    [[ "$SCOPES" == *write:packages* ]] || err "GHCR_TOKEN lacks write:packages (has: ${SCOPES:-none})"
    echo "ok: GHCR_TOKEN can write ghcr.io packages (as ${GHCR_USER:-hutsonphd})" ;;
  *)
    sed -n 's/^#   scripts/scripts/p' "$0" >&2
    exit 2 ;;
esac
