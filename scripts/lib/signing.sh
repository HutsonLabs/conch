# shellcheck shell=bash
# Sourced by the scripts that sign on macOS (release.sh, testflight.sh).
# Apple signing lives in one shared keychain, used by every repo on both Macs
# (this workstation and the M4 mini runner): apple-signing.keychain-db, whose
# password is the kit secret `apple-signing`. devkit owns it: `kit sign unlock`
# unlocks it and puts it on the keychain search list, `kit sign identity
# developer-id|distribution|development` prints an identity's SHA-1, and
# `kit sign status` / `kit sign path` describe it. It holds the Developer ID
# Application identity release.sh signs with, the Apple Distribution identity
# testflight.sh's export signs with, Apple Development, and (on the mini) the
# updater key, generic password term.hut-updater-key. Once it is on the search
# list, plain `security find-identity` / `find-generic-password` and xcodebuild
# reach all of them; no script names the keychain to find a secret.
#
#   signing_unlock   unlock it; sets SIGNING_KEYCHAIN to its path (exported,
#                    for `codesign --keychain` / OTHER_CODE_SIGN_FLAGS). Returns
#                    non-zero, with the reason on stderr, if kit is missing,
#                    has no `kit sign`, or can't unlock the keychain. There is
#                    no other keychain to fall back to.
#
# The spacer runner's PATH may lack ~/.local/bin, so kit is also looked for
# there.

SIGNING_KEYCHAIN="${SIGNING_KEYCHAIN:-}"

signing_kit() {
  local k
  k="$(type -P kit || true)"
  [[ -n "$k" ]] || { [[ -x "$HOME/.local/bin/kit" ]] && k="$HOME/.local/bin/kit"; }
  [[ -n "$k" ]] && printf '%s\n' "$k"
}

signing_unlock() {
  local kit
  kit="$(signing_kit || true)"
  if [[ -z "$kit" ]]; then
    echo "error: devkit's kit is not on PATH or in ~/.local/bin on $(hostname -s), and it is what" >&2
    echo "       unlocks the shared apple-signing keychain. Install devkit, then check \`kit sign status\`." >&2
    return 1
  fi
  # An older kit exits 2 on an unknown subcommand.
  if ! "$kit" sign path >/dev/null 2>&1; then
    echo "error: $kit has no working \`kit sign\`, which unlocks the shared apple-signing keychain." >&2
    echo "       Update devkit on $(hostname -s), then check \`kit sign status\`." >&2
    return 1
  fi
  if ! "$kit" sign unlock --quiet; then
    echo "error: kit sign unlock failed: the shared apple-signing keychain is locked." >&2
    echo "       Check \`kit sign status\` and the kit secret apple-signing on $(hostname -s)." >&2
    return 1
  fi
  SIGNING_KEYCHAIN="$("$kit" sign path)"
  export SIGNING_KEYCHAIN
  echo "==> unlocked the apple-signing keychain"
}
