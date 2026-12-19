#!/usr/bin/env bash
# CI (release.yml's and finish-release.yml's brew job, after publish) and a
# hand-cut scripts/publish-release.sh (at its end, outside CI): bring
# the Homebrew cask hl-conch in the HutsonLabs tap (hutsonlabs/tap) up to
# the release (hl-termhut, its name before the rename, moves to it through
# the tap's tap_migrations.json). devkit's `kit brew sync` waits until
# https://hutsonlabs.com/conch/download serves VERSION, checks the dmg is notarized
# and signed by team M9Z3N2R97A, rewrites the cask and pushes the tap: it
# clones the tap from Spaces into .scratch/ and pushes back to Spaces, so no
# checkout is needed. With --if-tapped it warns and exits 0 only if the
# tap's GitHub mirror isn't public or the probe fails.
#
#   scripts/ci/brew-cask.sh 26.12.11
#
# By hand: `kit brew sync hl-conch`, or rerun this script. CASK overrides the
# cask's name (CASK=hl-termhut while the tap has no hl-conch yet).
#
# The release is already live when this runs, so a kit too old to have
# `kit brew` (devkit on the runner not updated yet) is a warning, not a
# failure. Anything else that fails (no kit at all, the wait, the signature
# check, the push) fails the step.
set -euo pipefail

VERSION="${1:-}"
VERSION="${VERSION#v}"   # the cask's version is the release's, without the v
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "::error::usage: scripts/ci/brew-cask.sh YYMMDD.HHMM.N (got '${1:-}')"; exit 1; }

# The tap is on GitHub; git-auth.sh's job-token header is for Spaces and must
# not ride along if a step before this one set it.
unset GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0

CASK="${CASK:-hl-conch}"

# The runner's PATH may lack ~/.local/bin (as in scripts/ci/preflight.sh).
KIT="$(type -P kit || echo "$HOME/.local/bin/kit")"
[[ -x "$KIT" ]] || { echo "::error::kit not found (PATH or ~/.local/bin); install devkit on $(hostname -s)"; exit 1; }

# An old kit answers an unknown subcommand with its usage and exit 2, and its
# usage doesn't list `kit brew`: both must say so before the step is skipped.
if ! "$KIT" brew --help >/dev/null 2>&1 && ! grep -Eq '^[[:space:]]*kit brew([[:space:]]|$)' <<<"$("$KIT" --help 2>/dev/null || true)"; then
  echo "::warning::$KIT has no \`kit brew\` (update devkit on $(hostname -s)); the $CASK cask stays behind $VERSION until \`kit brew sync $CASK\` runs"
  exit 0
fi

exec "$KIT" brew sync "$CASK" --expect "$VERSION" --wait 900 --push --if-tapped
