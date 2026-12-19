#!/usr/bin/env bash
# CI (.workflows/release.yml, finish-release.yml): put the release .env at the
# repo root, where release.sh and testflight.sh read signing, notarization and
# App Store Connect creds from.
#
#   RELEASE_ENV=... scripts/ci/release-env.sh          write or link .env
#   RELEASE_ENV=... scripts/ci/release-env.sh --check  only say which it would use
#
# RELEASE_ENV is the CONCH_RELEASE_ENV secret, or TERMHUT_RELEASE_ENV, its
# name before the rename (the workflows pass whichever is set). Unset, the
# runner clone's .env on the mini is linked instead (with a warning):
# ~/runners/conch/.env, or ~/runners/term.hut/.env where the clone hasn't been
# renamed; with none of them, it fails.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
source "$ROOT/scripts/ci/runner-paths.sh"
FALLBACK="$(runner_env)"
CHECK=0
[[ "${1:-}" == --check ]] && CHECK=1

if [[ -n "${RELEASE_ENV:-}" ]]; then
  if [[ $CHECK == 1 ]]; then echo "ok: release .env secret set (CONCH_RELEASE_ENV or TERMHUT_RELEASE_ENV)"; exit 0; fi
  umask 077
  printf '%s\n' "$RELEASE_ENV" > "$ROOT/.env"
  echo "wrote .env from the release .env secret"
elif [[ -f "$FALLBACK" ]]; then
  echo "::warning::no CONCH_RELEASE_ENV (or TERMHUT_RELEASE_ENV) secret; $([[ $CHECK == 1 ]] && echo "a release would link" || echo linking) $FALLBACK"
  [[ $CHECK == 1 ]] || ln -sf "$FALLBACK" "$ROOT/.env"
else
  echo "::error::no CONCH_RELEASE_ENV (or TERMHUT_RELEASE_ENV) secret and no $FALLBACK"
  exit 1
fi
