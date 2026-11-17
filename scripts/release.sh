#!/usr/bin/env bash
# Cut a term.hut release: bump version, build the signed/notarized dmg,
# and stage it in releases/. Does NOT commit, tag, or push — do that after
# verifying the build (see .claude/skills/release).
#
# Versioning is <YY>.<M>.<build>: two-digit year, month (no leading zero),
# and a build count that increments per release and resets each new month.
#
# Usage: scripts/release.sh [version]   e.g. scripts/release.sh 26.7.4
#        With no argument, computes the next version from today's date.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "$ROOT/scripts/lib/runner-only.sh"
CONF="$ROOT/src-tauri/tauri.conf.json"
CARGO="$ROOT/src-tauri/Cargo.toml"
CURRENT="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "$CONF")"

VERSION="${1:-}"
if [[ -z "$VERSION" ]]; then
  BASE="$(date +%y).$(date +%-m)"
  if [[ "$CURRENT" == "$BASE".* ]]; then
    VERSION="$BASE.$(( ${CURRENT##*.} + 1 ))"
  else
    VERSION="$BASE.1"
  fi
fi

if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "usage: scripts/release.sh [YY.M.build]" >&2
  exit 1
fi
echo "==> Releasing $CURRENT -> $VERSION"

# --- bump versions -----------------------------------------------------------
sed -i '' "s/^  \"version\": \"$CURRENT\",\$/  \"version\": \"$VERSION\",/" "$CONF"
sed -i '' "s/^version = \"$CURRENT\"\$/version = \"$VERSION\"/" "$CARGO"
grep -q "\"$VERSION\"" "$CONF" || { echo "version bump failed in tauri.conf.json" >&2; exit 1; }
grep -q "^version = \"$VERSION\"" "$CARGO" || { echo "version bump failed in Cargo.toml" >&2; exit 1; }
# Workspace crates (src-tauri/crates/*) move in lockstep with the app:
# hut-server reports CARGO_PKG_VERSION, and the client only accepts a server
# whose version matches its own exactly.
for CRATE_TOML in "$ROOT"/src-tauri/crates/*/Cargo.toml; do
  sed -i '' "s/^version = \"$CURRENT\"\$/version = \"$VERSION\"/" "$CRATE_TOML"
  grep -q "^version = \"$VERSION\"" "$CRATE_TOML" || { echo "version bump failed in $CRATE_TOML" >&2; exit 1; }
done

# Where cargo builds: CARGO_TARGET_DIR when the caller keeps one (the nightly
# points it at a cache on the runner that outlives the job's wiped
# workspace), else the checkout's own target/.
TARGET="${CARGO_TARGET_DIR:-$ROOT/src-tauri/target}"

# --- hut-server --------------------------------------------------------------
# zig (for cargo zigbuild) comes from Homebrew, which a CI runner's PATH may lack.
export PATH="$HOME/.cargo/bin:$PATH:/opt/homebrew/bin"
# The app embeds src-tauri/hut-server-manifest.json (the hashes of the server
# binaries it will install on remote hosts), so the server is cross-built
# first, at the bumped version. The release commit includes the manifest, and
# the CI debs built at the tag embed it as committed. The .gz assets are staged
# in releases/ for publish-release.sh. HUT_SERVER_CHANNEL=nightly is for a
# separate nightly train; today's nightlies are stable-channel releases.
# Its own dir under $TARGET, never the app's (build-hut-server.sh says why).
CARGO_TARGET_DIR="$TARGET/hut-server-release" \
  "$ROOT/scripts/build-hut-server.sh" --out "$ROOT/releases" --channel "${HUT_SERVER_CHANNEL:-stable}"

# --- build (signing + notarization creds from .env) --------------------------
if [[ -f "$ROOT/.env" ]]; then
  set -a; . "$ROOT/.env"; set +a
else
  echo "warning: .env not found — notarization will likely fail" >&2
fi

# On a machine provisioned by scripts/setup-signing-keychain.sh, the Developer
# ID identity and the updater key live in a dedicated keychain that unlocks
# non-interactively, so a release can be cut over SSH — the login keychain is
# unreachable from an SSH security session even while logged in at the console.
# On the original machine those secrets are in the login keychain and this is a
# no-op.
SIGNING_KEYCHAIN="$HOME/Library/Keychains/term-hut-signing.keychain-db"
if [[ -f "$SIGNING_KEYCHAIN" && -n "${SIGNING_KEYCHAIN_PASSWORD:-}" ]]; then
  security unlock-keychain -p "$SIGNING_KEYCHAIN_PASSWORD" "$SIGNING_KEYCHAIN"
  echo "==> unlocked term-hut-signing keychain"
fi

# The Developer ID identity is not pinned in tauri.conf.json, so a plain
# `cargo tauri build` is an unsigned dev build; the release supplies it here, at
# build time. It must be a valid codesigning identity in the keychain search
# list (after the unlock above): without this check a missing identity would
# fail late in the bundle step, or not at all. APPLE_SIGNING_IDENTITY (from the
# environment or .env) names a different one — Tauri honors that variable too.
SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:-FE9B9ADD91CB67176BFE80FF725F77539D75BD96}"
IDENTITIES="$(security find-identity -v -p codesigning 2>&1 || true)"
if ! grep -qF -- "$SIGNING_IDENTITY" <<<"$IDENTITIES"; then
  echo "error: signing identity $SIGNING_IDENTITY is not a valid codesigning identity" >&2
  echo "       (security find-identity -v -p codesigning lists:" >&2
  echo "       ${IDENTITIES//$'\n'/$'\n'       }" >&2
  echo "       ) Provision it with scripts/setup-signing-keychain.sh and set" >&2
  echo "       SIGNING_KEYCHAIN_PASSWORD in .env, or set APPLE_SIGNING_IDENTITY" >&2
  echo "       to an identity this machine has." >&2
  exit 1
fi
echo "==> signing with $SIGNING_IDENTITY"

# --- the hold helper ---------------------------------------------------------
# Every local shell runs under a holder (src-tauri/src/holders.rs), which is
# the shell's TCC responsible process: Full Disk Access and Local Network are
# granted to it, not to term.hut. So it ships as its own signed helper with
# a fixed identity: the darwin hut-server built above (its `hold` is the
# app's), Developer ID-signed with identifier HOLD_ID, at
# Contents/Helpers/hold. The app copies it as it is to ~/.term-hut/bin/hold,
# and TCC knows it by identifier + team, so a user's grant survives every
# update. Changing HOLD_ID drops those grants once. Signed here, before the
# bundle: Tauri copies bundle.macOS.files without re-signing them and signs
# the app without --deep, so this signature is the one that ships. The
# remote asset itself stays unsigned (the manifest hashes it as built).
HOLD_ID="com.hutsonlabs.termhut.hold"
HOLD_SRC="$TARGET/hut-server-release/aarch64-apple-darwin/release/hut-server"
HOLD="$TARGET/hold-helper/hold"
[[ -f "$HOLD_SRC" ]] || { echo "expected darwin hut-server not found: $HOLD_SRC" >&2; exit 1; }
mkdir -p "$(dirname "$HOLD")"
cp "$HOLD_SRC" "$HOLD"
codesign --force --sign "$SIGNING_IDENTITY" --identifier "$HOLD_ID" \
  --options runtime --timestamp --entitlements "$ROOT/src-tauri/entitlements.plist" "$HOLD"
codesign --verify --strict "$HOLD"
codesign -d -r- "$HOLD" 2>&1 | grep -qF "identifier \"$HOLD_ID\" and anchor apple generic" \
  || { echo "hold helper's designated requirement is not by identifier + Developer ID:" >&2; codesign -d -r- "$HOLD" >&2; exit 1; }
echo "==> signed the hold helper as $HOLD_ID"

# bundle_dmg.sh drives Finder over AppleEvents to lay out the dmg window. An
# SSH session can't reach Finder — the send times out (-1712) and the bundle
# step dies — and TCC can't grant it, so `launchctl asuser` doesn't help either.
# Tauri passes create-dmg's --skip-jenkins when CI is set, which skips only the
# cosmetic pass; the dmg, its /Applications symlink, the signature and the
# notarization ticket are all unaffected. Nothing here configures a custom dmg
# window, so all that's lost over SSH is the default icon arrangement.
if [[ -n "${SSH_CONNECTION:-}" && -z "${CI:-}" ]]; then
  export CI=true
  echo "==> SSH session: skipping the Finder dmg-cosmetics pass"
fi

# Updater artifact signing (minisign, distinct from the Developer ID identity).
# Losing this keychain entry means updates stop verifying — see docs/updates.md.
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
(cd "$ROOT/src-tauri" && CARGO_TARGET_DIR="$TARGET" cargo tauri build --config "{\"bundle\":{\"macOS\":{\"signingIdentity\":\"$SIGNING_IDENTITY\",\"files\":{\"Helpers/hold\":\"$HOLD\"}}}}")

# --- stage the dmg -----------------------------------------------------------
DMG="$TARGET/release/bundle/dmg/term.hut_${VERSION}_aarch64.dmg"
[[ -f "$DMG" ]] || { echo "expected dmg not found: $DMG" >&2; exit 1; }

APP="$TARGET/release/bundle/macos/term.hut.app"
codesign --verify --deep --strict "$APP"
# `codesign -d` prints only Executable=; Identifier= needs -v. Captured first:
# under pipefail, `grep -q` quitting early can SIGPIPE codesign and fail the check.
HOLD_SIG="$(codesign -dv "$APP/Contents/Helpers/hold" 2>&1)"
grep -qx "Identifier=$HOLD_ID" <<<"$HOLD_SIG" \
  || { echo "the bundled hold helper lost its identifier $HOLD_ID:" >&2; echo "$HOLD_SIG" >&2; exit 1; }
echo "==> codesign OK"

# Tauri notarizes the .app but not the dmg itself — submit and staple it here.
xcrun notarytool submit "$DMG" \
  --key "$APPLE_API_KEY_PATH" --key-id "$APPLE_KEY_ID" --issuer "$APPLE_API_ISSUER" \
  --wait
xcrun stapler staple "$DMG"
xcrun stapler validate "$DMG"
echo "==> notarization ticket stapled OK"
spctl -a -t open --context context:primary-signature -v "$DMG"
echo "==> Gatekeeper accepts dmg"

# Staged without tauri's _aarch64 suffix: Apple silicon is the only macOS
# build, so the arch says nothing (the linux packages keep theirs).
mkdir -p "$ROOT/releases"
cp "$DMG" "$ROOT/releases/term.hut_${VERSION}.dmg"
echo "==> staged releases/term.hut_${VERSION}.dmg"

# Stage the in-place-update artifact (the .app tarball + minisign signature
# that tauri-plugin-updater downloads) under a versioned name.
UPDATER="$TARGET/release/bundle/macos/term.hut.app.tar.gz"
[[ -f "$UPDATER" && -f "$UPDATER.sig" ]] || { echo "updater artifact not found: $UPDATER(.sig)" >&2; exit 1; }
cp "$UPDATER" "$ROOT/releases/term.hut_${VERSION}.app.tar.gz"
cp "$UPDATER.sig" "$ROOT/releases/term.hut_${VERSION}.app.tar.gz.sig"
echo "==> staged releases/term.hut_${VERSION}.app.tar.gz (+ .sig)"

# --- linux --------------------------------------------------------------------
# The debs and rpms (amd64 + arm64, signed for the updater) build locally in
# docker from this same tree, so they embed the same hut-server manifest as the
# dmg. HUT_SKIP_LINUX=1 is for .workflows/nightly.yml, whose linux half builds
# natively on the linux-amd64 and linux-arm64 runners.
if [[ -z "${HUT_SKIP_LINUX:-}" ]]; then
  "$ROOT/scripts/build-linux.sh" "$VERSION"
fi

echo "==> Done. Next: commit 'release $VERSION' (including"
echo "    src-tauri/hut-server-manifest.json), tag v$VERSION, push, then"
echo "    scripts/publish-release.sh $VERSION to upload the dmg, the linux"
echo "    packages and hut-server."
