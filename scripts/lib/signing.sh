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
#                    non-zero, with the reason on stderr, if kit can't unlock it.
#                    Without `kit sign` it falls back to the legacy keychain
#                    below, or does nothing (the caller's identity check then
#                    says what is missing).
#
# The spacer runner's PATH may lack ~/.local/bin, so kit is also looked for
# there.
#
# Legacy, for one release cycle (remove after 26.12): a machine whose kit has
# no `kit sign` yet unlocks the old per-repo term-hut-signing keychain with
# SIGNING_KEYCHAIN_PASSWORD from .env, as release.sh used to. That keychain
# has the old Developer ID identity only (FE9B9ADD…), so a release there must
# set APPLE_SIGNING_IDENTITY to it, and TestFlight can't sign (no Apple
# Distribution).

SIGNING_KEYCHAIN="${SIGNING_KEYCHAIN:-}"

signing_kit() {
  local k
  k="$(type -P kit || true)"
  [[ -n "$k" ]] || { [[ -x "$HOME/.local/bin/kit" ]] && k="$HOME/.local/bin/kit"; }
  [[ -n "$k" ]] && printf '%s\n' "$k"
}

signing_warn() {
  if [[ -n "${GITHUB_ACTIONS:-}${CI:-}" ]]; then echo "::warning::$*"; fi
  echo "warning: $*" >&2
}

signing_unlock() {
  local kit
  kit="$(signing_kit || true)"
  # An older kit exits 2 on an unknown subcommand.
  if [[ -n "$kit" ]] && "$kit" sign path >/dev/null 2>&1; then
    if ! "$kit" sign unlock --quiet; then
      echo "error: kit sign unlock failed: the shared apple-signing keychain is locked." >&2
      echo "       Check \`kit sign status\` and the kit secret apple-signing on $(hostname -s)." >&2
      return 1
    fi
    SIGNING_KEYCHAIN="$("$kit" sign path)"
    export SIGNING_KEYCHAIN
    echo "==> unlocked the apple-signing keychain"
    return 0
  fi

  local legacy="$HOME/Library/Keychains/term-hut-signing.keychain-db"
  if [[ -f "$legacy" && -n "${SIGNING_KEYCHAIN_PASSWORD:-}" ]]; then
    signing_warn "kit sign is unavailable${kit:+ ($kit has no working kit sign)}; unlocking the legacy term-hut-signing keychain. Update devkit: it holds only the old Developer ID identity."
    security unlock-keychain -p "$SIGNING_KEYCHAIN_PASSWORD" "$legacy" || return 1
    SIGNING_KEYCHAIN="$legacy"
    export SIGNING_KEYCHAIN
    echo "==> unlocked the legacy term-hut-signing keychain"
    return 0
  fi

  signing_warn "kit sign is unavailable${kit:+ ($kit has no working kit sign)} and there is no legacy keychain; using the keychain search list as it is."
  return 0
}
