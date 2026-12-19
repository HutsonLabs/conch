#!/usr/bin/env bash
# The release's marketing version (27.1 for every December 2026 build): what
# TestFlight and the website show, while the dmg, the Linux packages, the
# container image and the tag carry the release ID (scripts/version.sh).
# Asked once, in release.yml's release job, and handed on: publish-release.sh
# writes it into latest.json ("marketing") and the release's title, and the
# testflight job passes it to scripts/testflight.sh as $MARKETING, so the
# phone, the site and the release name never disagree.
#
#   scripts/ci/marketing.sh            print it; in a workflow step, also
#                                      marketing=<it> to $GITHUB_OUTPUT
#   scripts/ci/marketing.sh --check    the same, but App Store Connect not
#                                      answering fails (release.yml's preflight)
#
# $MARKETING (the workflows' `marketing` input) wins, checked for shape.
# Otherwise App Store Connect's next (scripts/asc_beta.py --next-marketing
# --platform ios, exactly what testflight.sh asks), with the App Store Connect
# creds from the release .env: the repo root's (scripts/ci/release-env.sh
# writes it), else $RELEASE_ENV's contents, else the mini's runner clone's
# (~/runners/conch/.env, or ~/runners/term.hut/.env). Without --check, no answer is a warning and an
# empty marketing=: the desktop and Linux release goes on, latest.json leaves
# the field out, and testflight.sh asks App Store Connect itself.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
source "$ROOT/scripts/ci/runner-paths.sh"
CHECK=0
[[ "${1:-}" == --check ]] && CHECK=1
SHAPE='^[0-9]+(\.[0-9]+){0,2}$'

out() {
  [[ -z "${GITHUB_OUTPUT:-}" ]] || echo "marketing=$1" >> "$GITHUB_OUTPUT"
  [[ -z "$1" ]] || echo "$1"
}
none() {
  if [[ $CHECK == 1 ]]; then echo "::error::$*" >&2; exit 1; fi
  echo "::warning::$*; latest.json goes out without \"marketing\" and testflight.sh asks App Store Connect itself" >&2
  out ""
  exit 0
}

if [[ -n "${MARKETING:-}" ]]; then
  [[ "$MARKETING" =~ $SHAPE ]] || { echo "::error::MARKETING '$MARKETING' must be 1-3 period-separated integers" >&2; exit 1; }
  echo "marketing version $MARKETING (given)" >&2
  out "$MARKETING"
  exit 0
fi

ENV_FILE=""
if [[ -f "$ROOT/.env" ]]; then ENV_FILE="$ROOT/.env"
elif [[ -n "${RELEASE_ENV:-}" ]]; then
  ENV_FILE="$(mktemp)"
  trap 'rm -f "$ENV_FILE"' EXIT
  printf '%s\n' "$RELEASE_ENV" > "$ENV_FILE"
elif [[ -f "$(runner_env)" ]]; then ENV_FILE="$(runner_env)"
else none "no release .env (repo root, \$RELEASE_ENV or $(runner_env)) to ask App Store Connect with"
fi

# In a subshell, so the .env's variables stay out of this one.
# shellcheck disable=SC1090  # the release .env, found above
if ! GOT="$(set -a; . "$ENV_FILE"; set +a
            cd "$ROOT" && python3 -I -u scripts/asc_beta.py --next-marketing --platform ios)"; then
  none "App Store Connect gave no marketing version (asc_beta.py --next-marketing); dispatch with marketing=<V>"
fi
GOT="$(tail -n 1 <<<"$GOT" | tr -d '[:space:]')"
[[ "$GOT" =~ $SHAPE ]] || none "asc_beta.py --next-marketing printed '$GOT', not a marketing version"
echo "marketing version $GOT (App Store Connect's next)" >&2
out "$GOT"
