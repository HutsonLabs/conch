# Sourced by every release entry point (release.sh, build-linux.sh,
# publish-release.sh, testflight.sh). Releases are built on the runner
# machines only: on macOS that is the M4 mini (10.0.0.3, `m4mini64-2`), which
# holds the signing keychain, the updater key, Xcode, cargo-zigbuild and
# Apple's `container`; on Linux it is 10.0.0.2 (`dev`) and the runner
# containers, which are the only Linux hosts that run these scripts. Any other
# Mac — the dev laptops — is refused before anything is touched, so a release
# can't half-run where it can't finish (2026-10-21: a release started on the
# M5 Max bumped versions, then died on the missing toolchain).
#
# From another machine: ssh 10.0.0.3 and run the script in ~/runners/conch
# (or ~/runners/term.hut, its name before the rename: the runner clone, with
# the release .env beside it).
#
# macOS renames a host to `<name>-2`, `-3`, … when another device on the
# network claims the same Bonjour name (2026-12-07: the mini came back as
# `m4mini64-2` and the release refused it), so that conflict suffix still
# counts as the mini.
RELEASE_MAC_HOST="m4mini64"

if [[ "$(uname -s)" == "Darwin" && ! "$(hostname -s)" =~ ^${RELEASE_MAC_HOST}(-[0-9]+)?$ ]]; then
  echo "$(basename "$0"): refusing to run on $(hostname -s) — releases run on the runners only." >&2
  echo "  ssh 10.0.0.3 and run it in ~/runners/conch or ~/runners/term.hut (macOS), or 10.0.0.2 (linux, ssh hutsonphd@)." >&2
  exit 1
fi
