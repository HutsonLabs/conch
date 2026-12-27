#!/usr/bin/env bash
# Cut a Conch release: bump version, build the signed/notarized dmg,
# and stage it in releases/. Does NOT commit, tag, or push — do that after
# verifying the build; then scripts/publish-release.sh (see the end of this
# script).
#
# Versioning is the release ID of the commit being released, YYMMDD.HHMM.N
# (scripts/version.sh: its UTC committer date and time, then its month's
# commit count; the same scheme as Tesser). That ID is the app's version
# everywhere: tauri.conf.json, every Cargo.toml (CARGO_PKG_VERSION,
# the server's version), the updater, About, the packages and the tag,
# v<ID> (the v kept so download URLs keep their shape). The iOS build's
# CFBundleVersion is the ID too; only its marketing version differs
# (scripts/testflight.sh). A commit whose ID is already tagged is refused.
#
# Usage: scripts/release.sh [version]   e.g. scripts/release.sh 261216.54.3
#        With no argument, releases HEAD's ID (scripts/version.sh).
#
#        scripts/release.sh --step STEP [version]
#        Runs one phase only, so CI (.workflows/release.yml) can report each
#        as its own step. In order:
#          version     take HEAD's ID (or [version]) and bump every
#                      manifest to it
#          conch-server  cross-build conch-server and rewrite the manifest the
#                      app embeds (`hut-server`, its name through 26.12.15,
#                      is still accepted for one release; conch-rename D12)
#          sign        unlock the signing keychain, check the identity, sign
#                      the hold helper; build and sign kit
#          app         cargo tauri build (signed .app, dmg, updater tarball)
#          verify      check the bundle's signatures
#          notarize    notarize, staple and Gatekeeper-check the dmg
#          stage       copy the dmg and updater tarball into releases/
#          linux       the debs and rpms (scripts/build-linux.sh)
#        Every step after `version` releases the version tauri.conf.json is
#        at, so they must run in order in one checkout. No --step runs them
#        all, skipping linux when HUT_SKIP_LINUX is set.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "$ROOT/scripts/lib/runner-only.sh"
source "$ROOT/scripts/lib/signing.sh"
CONF="$ROOT/src-tauri/tauri.conf.json"
CARGO="$ROOT/src-tauri/Cargo.toml"
CURRENT="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$CONF")"

usage() { echo "usage: scripts/release.sh [--step version|conch-server|sign|app|verify|notarize|stage|linux] [YYMMDD.HHMM.N]" >&2; exit 1; }

STEP=all
VERSION=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --step) STEP="${2:-}"; [[ -n "$STEP" ]] || usage; shift ;;
    --step=*) STEP="${1#*=}" ;;
    -h|--help) usage ;;
    -*) usage ;;
    *) [[ -z "$VERSION" ]] || usage; VERSION="$1" ;;
  esac
  shift
done
# `hut-server` is the step's old name: a pipeline that still says it runs
# the same step. Kept for one release (conch-rename D12).
[[ "$STEP" != hut-server ]] || { echo "release.sh: --step hut-server is now --step conch-server" >&2; STEP=conch-server; }
case "$STEP" in all|version|conch-server|sign|app|verify|notarize|stage|linux) ;; *) usage ;; esac

if [[ "$STEP" == all || "$STEP" == version ]]; then
  if [[ -z "$VERSION" ]]; then
    # The ID of the commit being released (needs the full history: CI
    # checks out with fetch-depth: 0).
    VERSION="$("$ROOT/scripts/version.sh" -C "$ROOT")"
  fi
  if git -C "$ROOT" rev-parse -q --verify "refs/tags/v$VERSION" >/dev/null; then
    echo "release.sh: tag v$VERSION already exists: $VERSION is released; release a new commit" >&2
    exit 1
  fi
else
  # The version step already bumped tauri.conf.json: that's the release.
  if [[ -n "$VERSION" && "$VERSION" != "$CURRENT" ]]; then
    echo "release.sh: --step $STEP releases $CURRENT (tauri.conf.json), not $VERSION; run --step version first" >&2
    exit 1
  fi
  VERSION="$CURRENT"
fi

if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  usage
fi

# Where cargo builds: CARGO_TARGET_DIR when the caller keeps one (the release
# workflow points it at a cache on the runner that outlives the job's wiped
# workspace), else the checkout's own target/.
TARGET="${CARGO_TARGET_DIR:-$ROOT/src-tauri/target}"
# zig (for cargo zigbuild) comes from Homebrew, which a CI runner's PATH may lack.
export PATH="$HOME/.cargo/bin:$PATH:/opt/homebrew/bin"

# --- bump versions -----------------------------------------------------------
step_version() {
  echo "==> Releasing $CURRENT -> $VERSION"
  sed -i '' "s/^  \"version\": \"$CURRENT\",\$/  \"version\": \"$VERSION\",/" "$CONF"
  sed -i '' "s/^version = \"$CURRENT\"\$/version = \"$VERSION\"/" "$CARGO"
  grep -q "\"$VERSION\"" "$CONF" || { echo "version bump failed in tauri.conf.json" >&2; exit 1; }
  grep -q "^version = \"$VERSION\"" "$CARGO" || { echo "version bump failed in Cargo.toml" >&2; exit 1; }
  # Workspace crates (src-tauri/crates/*) move in lockstep with the app:
  # conch-server reports CARGO_PKG_VERSION, and the client only accepts a server
  # whose version matches its own exactly.
  local CRATE_TOML
  for CRATE_TOML in "$ROOT"/src-tauri/crates/*/Cargo.toml; do
    sed -i '' "s/^version = \"$CURRENT\"\$/version = \"$VERSION\"/" "$CRATE_TOML"
    grep -q "^version = \"$VERSION\"" "$CRATE_TOML" || { echo "version bump failed in $CRATE_TOML" >&2; exit 1; }
  done
}

# --- conch-server ------------------------------------------------------------
# The app embeds src-tauri/conch-server-manifest.json (the hashes of the server
# binaries it will install on remote hosts), so the server is cross-built
# first, at the bumped version. The release commit includes the manifest, and
# the CI debs built at the tag embed it as committed. The .gz assets are staged
# in releases/ for publish-release.sh. CONCH_SERVER_CHANNEL=nightly (or its
# old name, HUT_SERVER_CHANNEL) is the server's nightly channel, for a
# separate train; CI releases ship on stable.
# Its own dir under $TARGET, never the app's (build-conch-server.sh says why).
step_conch_server() {
  CARGO_TARGET_DIR="$TARGET/conch-server-release" \
    "$ROOT/scripts/build-conch-server.sh" --out "$ROOT/releases" --channel "${CONCH_SERVER_CHANNEL:-${HUT_SERVER_CHANNEL:-stable}}"
}

# --- signing + notarization creds from .env ----------------------------------
ENV_LOADED=""
load_env() {
  [[ -z "$ENV_LOADED" ]] || return 0
  ENV_LOADED=1
  if [[ -f "$ROOT/.env" ]]; then
    set -a; . "$ROOT/.env"; set +a
  else
    echo "warning: .env not found — notarization will likely fail" >&2
  fi
}

# The Developer ID identity and the updater key live in the shared
# apple-signing keychain (scripts/lib/signing.sh, devkit's `kit sign`), which
# unlocks non-interactively, so a release can be cut over SSH or from the
# runner — the login keychain is unreachable from an SSH security session even
# while logged in at the console. Unlocking also puts it on the search list,
# which is how the `security find-generic-password -s term.hut-updater-key`
# below finds the updater key.
#
# The Developer ID identity is not pinned in tauri.conf.json, so a plain
# `cargo tauri build` is an unsigned dev build; the release supplies it here, at
# build time. It must be a valid codesigning identity in the keychain search
# list (after the unlock above): without this check a missing identity would
# fail late in the bundle step, or not at all. APPLE_SIGNING_IDENTITY (from the
# environment or .env) names a different one — Tauri honors that variable too.
# The default is the shared keychain's Developer ID Application (team
# M9Z3N2R97A; `kit sign identity developer-id`).
SIGNING_IDENTITY=""
load_signing() {
  [[ -z "$SIGNING_IDENTITY" ]] || return 0
  load_env
  signing_unlock || exit 1
  local ID="${APPLE_SIGNING_IDENTITY:-DABE738AA854E6CE4FA33E69C1F0AFC5830C8646}"
  local IDENTITIES
  IDENTITIES="$(security find-identity -v -p codesigning 2>&1 || true)"
  if ! grep -qF -- "$ID" <<<"$IDENTITIES"; then
    echo "error: signing identity $ID is not a valid codesigning identity" >&2
    echo "       (security find-identity -v -p codesigning lists:" >&2
    echo "       ${IDENTITIES//$'\n'/$'\n'       }" >&2
    echo "       ) It lives in the shared apple-signing keychain: check" >&2
    echo "       \`kit sign status\` (devkit's \`kit sign\` sets it up), or set" >&2
    echo "       APPLE_SIGNING_IDENTITY to an identity this machine has." >&2
    exit 1
  fi
  SIGNING_IDENTITY="$ID"
  echo "==> signing with $SIGNING_IDENTITY"
}

# --- the hold helper ---------------------------------------------------------
# Every local shell runs under a holder (src-tauri/src/holders.rs), which is
# the shell's TCC responsible process: Full Disk Access and Local Network are
# granted to it, not to Conch. So it ships as its own signed helper with
# a fixed identity: the darwin conch-server built above (its `hold` is the
# app's), Developer ID-signed with identifier HOLD_ID, at
# Contents/Helpers/hold. The app copies it as it is to ~/.conch/bin/hold,
# and TCC knows it by identifier + team, so a user's grant survives every
# update. Changing HOLD_ID drops those grants once. Signed here, before the
# bundle: Tauri copies bundle.macOS.files without re-signing them and signs
# the app without --deep, so this signature is the one that ships. The
# remote asset itself stays unsigned (the manifest hashes it as built).
HOLD_ID="com.hutsonlabs.termhut.hold"
HOLD_SRC="$TARGET/conch-server-release/aarch64-apple-darwin/release/conch-server"
HOLD="$TARGET/hold-helper/hold"
step_sign() {
  load_signing
  [[ -f "$HOLD_SRC" ]] || { echo "expected darwin conch-server not found: $HOLD_SRC" >&2; exit 1; }
  mkdir -p "$(dirname "$HOLD")"
  cp "$HOLD_SRC" "$HOLD"
  codesign --force --sign "$SIGNING_IDENTITY" --identifier "$HOLD_ID" \
    --options runtime --timestamp --entitlements "$ROOT/src-tauri/entitlements.plist" "$HOLD"
  codesign --verify --strict "$HOLD"
  # Not `grep -q`: it quits at the match, and codesign's next write then fails the pipe (pipefail).
  codesign -d -r- "$HOLD" 2>&1 | grep -F "identifier \"$HOLD_ID\" and anchor apple generic" >/dev/null \
    || { echo "hold helper's designated requirement is not by identifier + Developer ID:" >&2; codesign -d -r- "$HOLD" >&2; exit 1; }
  echo "==> signed the hold helper as $HOLD_ID"
  sign_kit
}

# --- kit ---------------------------------------------------------------------
# The app ships devkit's `kit` (src-tauri/crates/hut-kit) for Settings › Repo
# standards (src-tauri/src/kit.rs) at Contents/MacOS/kit, beside term-hut,
# where the app looks for it first. Built with the `kit` profile (Cargo.toml:
# stripped, opt-level z; about 4 MB, 2 MB compressed in the dmg) and signed
# here like the hold helper, before the bundle, with its own identifier and
# the hardened runtime: `kit install` copies it as it is to
# ~/.local/libexec/kit/kit, where that signature is what lets it run.
KIT_ID="com.hutsonlabs.termhut.kit"
KIT_SRC="$TARGET/kit/kit"
KIT="$TARGET/kit-helper/kit"
sign_kit() {
  (cd "$ROOT/src-tauri" && CARGO_TARGET_DIR="$TARGET" cargo build --profile kit -p hut-kit)
  [[ -f "$KIT_SRC" ]] || { echo "expected kit not found: $KIT_SRC" >&2; exit 1; }
  mkdir -p "$(dirname "$KIT")"
  cp "$KIT_SRC" "$KIT"
  codesign --force --sign "$SIGNING_IDENTITY" --identifier "$KIT_ID" --options runtime --timestamp "$KIT"
  codesign --verify --strict "$KIT"
  echo "==> built and signed kit as $KIT_ID ($(du -h "$KIT" | cut -f1 | tr -d ' '))"
}

# --- build -------------------------------------------------------------------
step_app() {
  load_signing
  [[ -f "$HOLD" ]] || { echo "signed hold helper not found: $HOLD (run --step sign first)" >&2; exit 1; }
  [[ -f "$KIT" ]] || { echo "signed kit not found: $KIT (run --step sign first)" >&2; exit 1; }
  # bundle_dmg.sh drives Finder over AppleEvents to lay out the dmg window. An
  # SSH session can't reach Finder — the send times out (-1712) and the bundle
  # step dies — and TCC can't grant it, so `launchctl asuser` doesn't help
  # either. Tauri passes create-dmg's --skip-jenkins when CI is set, which
  # skips only the cosmetic pass; the dmg, its /Applications symlink, the
  # signature and the notarization ticket are all unaffected. Nothing here
  # configures a custom dmg window, so all that's lost over SSH is the default
  # icon arrangement.
  if [[ -n "${SSH_CONNECTION:-}" && -z "${CI:-}" ]]; then
    export CI=true
    echo "==> SSH session: skipping the Finder dmg-cosmetics pass"
  fi

  # Updater artifact signing (minisign, distinct from the Developer ID identity).
  # Losing this keychain entry means updates stop verifying — see docs/updates.md.
  # shellcheck disable=SC2155 # as it always has been: a missing key shows up as unsigned updater artifacts at stage
  export TAURI_SIGNING_PRIVATE_KEY="$(security find-generic-password -s term.hut-updater-key -a hutson -w)"
  export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
  # The Command Line Tools linker shipped mid-September 2026 (ld-27037) writes a
  # corrupt proc-macro dylib ("mis-aligned LINKEDIT string pool", then rustc's
  # "can't find crate for `ctor_proc_macro`") whenever MACOSX_DEPLOYMENT_TARGET
  # is above 11.0. The Tauri CLI derives that variable from
  # bundle.macOS.minimumSystemVersion, so tauri.conf.json says 11.0 and the real
  # floor, macOS 26, is declared by LSMinimumSystemVersion in src-tauri/Info.plist
  # (whose keys win over the generated ones). Restore minimumSystemVersion to
  # 26.0 once a fixed linker ships.
  # A cached target dir keeps an earlier release's bundles: none may be staged
  # as this one's.
  rm -rf "$TARGET/release/bundle"
  (cd "$ROOT/src-tauri" && CARGO_TARGET_DIR="$TARGET" cargo tauri build --config "{\"bundle\":{\"macOS\":{\"signingIdentity\":\"$SIGNING_IDENTITY\",\"files\":{\"Helpers/hold\":\"$HOLD\",\"MacOS/kit\":\"$KIT\"}}}}")
}

# tauri names the bundles after productName (Conch); step_stage stages them
# under the release asset names, Conch_<v>.dmg and Conch_<v>.app.tar.gz
# (+ .sig). Releases before the rename named them term.hut_<v>.*; installed
# updaters take the tarball's URL from latest.json, so nothing fetches a new
# release's assets by the old names. The bundle's executable stays
# Contents/MacOS/term-hut (tauri.macos.conf.json mainBinaryName): an app
# updated in place keeps its CLI links, login item and helpers' paths.
PRODUCT="$(sed -n 's/^  "productName": "\(.*\)",$/\1/p' "$CONF")"
[[ -n "$PRODUCT" ]] || { echo "release.sh: no productName in $CONF" >&2; exit 1; }
DMG="$TARGET/release/bundle/dmg/${PRODUCT}_${VERSION}_aarch64.dmg"
APP="$TARGET/release/bundle/macos/${PRODUCT}.app"
UPDATER="$TARGET/release/bundle/macos/${PRODUCT}.app.tar.gz"

# --- verify the bundle -------------------------------------------------------
step_verify() {
  [[ -f "$DMG" ]] || { echo "expected dmg not found: $DMG" >&2; exit 1; }
  codesign --verify --deep --strict "$APP"
  # `codesign -d` prints only Executable=; Identifier= needs -v. Captured first:
  # under pipefail, `grep -q` quitting early can SIGPIPE codesign and fail the check.
  local HOLD_SIG
  HOLD_SIG="$(codesign -dv "$APP/Contents/Helpers/hold" 2>&1)"
  grep -qx "Identifier=$HOLD_ID" <<<"$HOLD_SIG" \
    || { echo "the bundled hold helper lost its identifier $HOLD_ID:" >&2; echo "$HOLD_SIG" >&2; exit 1; }
  local KIT_SIG
  KIT_SIG="$(codesign -dv "$APP/Contents/MacOS/kit" 2>&1)"
  grep -qx "Identifier=$KIT_ID" <<<"$KIT_SIG" \
    || { echo "the bundled kit lost its identifier $KIT_ID:" >&2; echo "$KIT_SIG" >&2; exit 1; }
  echo "==> codesign OK"
}

# --- notarize ----------------------------------------------------------------
# Tauri notarizes the .app but not the dmg itself — submit and staple it here.
step_notarize() {
  load_env
  [[ -f "$DMG" ]] || { echo "expected dmg not found: $DMG" >&2; exit 1; }
  xcrun notarytool submit "$DMG" \
    --key "$APPLE_API_KEY_PATH" --key-id "$APPLE_KEY_ID" --issuer "$APPLE_API_ISSUER" \
    --wait
  xcrun stapler staple "$DMG"
  xcrun stapler validate "$DMG"
  echo "==> notarization ticket stapled OK"
  spctl -a -t open --context context:primary-signature -v "$DMG"
  echo "==> Gatekeeper accepts dmg"
}

# --- stage the dmg -----------------------------------------------------------
step_stage() {
  # Staged without tauri's _aarch64 suffix: Apple silicon is the only macOS
  # build, so the arch says nothing (the linux packages keep theirs).
  [[ -f "$DMG" ]] || { echo "expected dmg not found: $DMG" >&2; exit 1; }
  mkdir -p "$ROOT/releases"
  cp "$DMG" "$ROOT/releases/Conch_${VERSION}.dmg"
  echo "==> staged releases/Conch_${VERSION}.dmg"

  # Stage the in-place-update artifact (the .app tarball + minisign signature
  # that tauri-plugin-updater downloads) under a versioned name.
  [[ -f "$UPDATER" && -f "$UPDATER.sig" ]] || { echo "updater artifact not found: $UPDATER(.sig)" >&2; exit 1; }
  cp "$UPDATER" "$ROOT/releases/Conch_${VERSION}.app.tar.gz"
  cp "$UPDATER.sig" "$ROOT/releases/Conch_${VERSION}.app.tar.gz.sig"
  echo "==> staged releases/Conch_${VERSION}.app.tar.gz (+ .sig)"
}

# --- linux --------------------------------------------------------------------
# The debs and rpms (amd64 + arm64, signed for the updater) build locally in
# docker from this same tree, so they embed the same conch-server manifest as the
# dmg. HUT_SKIP_LINUX=1 is for .workflows/release.yml, whose linux half builds
# natively on the linux-amd64 and linux-arm64 runners.
step_linux() {
  "$ROOT/scripts/build-linux.sh" "$VERSION"
}

if [[ "$STEP" != all ]]; then
  "step_${STEP//-/_}"
  echo "==> $STEP done ($VERSION)"
  exit 0
fi

step_version
step_conch_server
step_sign
step_app
step_verify
step_notarize
step_stage
[[ -n "${HUT_SKIP_LINUX:-}" ]] || step_linux

echo "==> Done. Next: commit 'release $VERSION' (including"
echo "    src-tauri/conch-server-manifest.json), tag v$VERSION, push, then"
echo "    scripts/publish-release.sh $VERSION to upload the dmg, the linux"
echo "    packages and conch-server (it ends by updating the Homebrew cask)."
