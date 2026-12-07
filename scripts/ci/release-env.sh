#!/usr/bin/env bash
# CI (.workflows/release.yml, finish-release.yml): put the release .env at the
# repo root, where release.sh and testflight.sh read signing, notarization and
# App Store Connect creds from.
#
#   RELEASE_ENV=... scripts/ci/release-env.sh          write or link .env
#   RELEASE_ENV=... scripts/ci/release-env.sh --check  only say which it would use
#
# RELEASE_ENV is the TERMHUT_RELEASE_ENV secret. Unset, the runner clone's
# ~/runners/term.hut/.env on the mini is linked instead (with a warning); with
# neither, it fails.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
FALLBACK="$HOME/runners/term.hut/.env"
CHECK=0
[[ "${1:-}" == --check ]] && CHECK=1

if [[ -n "${RELEASE_ENV:-}" ]]; then
  if [[ $CHECK == 1 ]]; then echo "ok: TERMHUT_RELEASE_ENV secret set"; exit 0; fi
  umask 077
  printf '%s\n' "$RELEASE_ENV" > "$ROOT/.env"
  echo "wrote .env from the TERMHUT_RELEASE_ENV secret"
elif [[ -f "$FALLBACK" ]]; then
  echo "::warning::TERMHUT_RELEASE_ENV secret not set; $([[ $CHECK == 1 ]] && echo "a release would link" || echo linking) $FALLBACK"
  [[ $CHECK == 1 ]] || ln -sf "$FALLBACK" "$ROOT/.env"
else
  echo "::error::no TERMHUT_RELEASE_ENV secret and no $FALLBACK"
  exit 1
fi
