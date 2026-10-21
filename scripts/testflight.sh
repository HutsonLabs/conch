#!/usr/bin/env bash
# ============================================================================
# testflight.sh — term.hut for iPhone → App Store Connect / TestFlight.
# ----------------------------------------------------------------------------
# Archive the iOS app (src-tauri/gen/apple, `cargo tauri ios init`'s Xcode
# project) for generic/platform=iOS, sign it in the cloud with the App Store
# Connect API key (automatic signing, -allowProvisioningUpdates), and upload
# it — or, with --dry-run, export the signed .ipa without uploading.
# Quiet by design: only error lines surface; full logs land in
# build/tf/ios/logs/ (git-ignored).
#
# USAGE
#   scripts/testflight.sh [--dry-run] [--build N]
#                         [--external [G]] [--notes "…"] [--no-submit]
#   scripts/testflight.sh -h | --help
#
#   --dry-run   Do everything EXCEPT upload: export a signed .ipa to
#               build/tf/ios/export (ExportOptions destination=export).
#   --build N   CFBundleVersion to use instead of the computed one.
#   --external [G]  After the upload, put the build in front of EXTERNAL
#               TestFlight testers (scripts/asc_beta.py): wait for App Store
#               Connect processing, add the build to group G (default
#               "public beta", or $TERMHUT_TF_EXTERNAL_GROUP) and submit it
#               for Beta App Review. The upload alone reaches only internal
#               testers. Idempotent; re-runnable on its own if processing
#               outlasts the wait.
#   --notes "…" "What to Test" shown to testers (with --external).
#   --no-submit Add to the external group but don't submit for Beta App
#               Review (with --external).
#
# VERSIONS
#   Marketing version (CFBundleShortVersionString) = tauri.conf.json's
#   "version" (26.10.N, bumped by scripts/release.sh).
#   Build number (CFBundleVersion) = the UTC time of the build as
#   `YYMMDD.HHMM` with the leading zero dropped from the second part
#   (2026-10-10 04:30 UTC → 261010.430, 13:05 → 261010.1305). App Store
#   Connect rejects a build number it has seen before for the same version;
#   this one is unique per minute, compares numerically in time order
#   (430 < 1305), stays within the two-integer form Apple accepts, and needs
#   no tracked file edited. Builds are therefore reproducible only with
#   --build.
#
# HOW THE BUILD RUNS
#   `cargo tauri ios build --archive-only` drives xcodebuild archive: the
#   project's "Build Rust Code" phase calls back into the running tauri CLI
#   to compile src-tauri as a static library for aarch64-apple-ios, which is
#   why the archive can't be a bare `xcodebuild archive`. With the API key in
#   the environment tauri archives unsigned and leaves signing to the export,
#   exactly as below: the .app is ad-hoc signed with its entitlements (so
#   the export keeps them), then `xcodebuild -exportArchive` signs it with the
#   team's Apple Distribution identity — created and provisioned through the
#   API key if the account has none yet — and uploads or exports it.
#
# CREDENTIALS (none in this script), from .env at the repo root:
#   APPLE_TEAM_ID                 developer team
#   APP_STORE_CONNECT_ISSUER_ID   App Store Connect API issuer id
#   APPLE_KEY_ID                  API key id
#   APPLE_API_KEY_PATH            optional; else
#                                 ~/.appstoreconnect/private_keys/AuthKey_<APPLE_KEY_ID>.p8
#   SIGNING_KEYCHAIN_PASSWORD     unlocks term-hut-signing.keychain-db for a
#                                 headless (SSH) codesign, as release.sh does
#
# GOTCHAS
#   * productName "term.hut" has a dot; tauri-cli's own export step names
#     the .app "term.app" and fails to find it, which is another reason the
#     export is done here, not by `cargo tauri ios build`.
#   * tauri merges the macOS Info.plist into the iOS one on every build;
#     src-tauri/Info.ios.plist overrides what must not carry over. The
#     version strings tauri writes into gen/apple/term-hut_iOS/Info.plist are
#     put back after the archive (the archive itself is checked for them).
# ============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "$ROOT/scripts/lib/runner-only.sh"
cd "$ROOT"

DRY_RUN=0
BUILD=""
EXTERNAL=0
EXTERNAL_GROUP="${TERMHUT_TF_EXTERNAL_GROUP:-public beta}"
NOTES=""
NO_SUBMIT=0
usage() { sed -n '/^# USAGE/,/^#               Review (with --external)/p' "$0" | sed 's/^# \{0,1\}//'; }
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --build) BUILD="${2:?--build needs a value}"; shift ;;
    --build=*) BUILD="${1#*=}" ;;
    # --external takes an optional group name: the next word unless it is a flag.
    --external) EXTERNAL=1; case "${2:-}" in ""|-*) ;; *) EXTERNAL_GROUP="$2"; shift ;; esac ;;
    --external=*) EXTERNAL=1; EXTERNAL_GROUP="${1#*=}" ;;
    --notes) NOTES="${2?--notes needs a value}"; shift ;;
    --notes=*) NOTES="${1#*=}" ;;
    --no-submit) NO_SUBMIT=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "testflight: unknown flag '$1'" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

fail() { echo "testflight: $*" >&2; exit 1; }

# --- config (no hardcoded secrets) ------------------------------------------
[ -f .env ] || fail "no .env at $ROOT"
set -a; . ./.env; set +a
TEAM_ID="${APPLE_TEAM_ID:-}";                [ -n "$TEAM_ID" ]   || fail "APPLE_TEAM_ID is not set in .env"
ISSUER_ID="${APP_STORE_CONNECT_ISSUER_ID:-}"; [ -n "$ISSUER_ID" ] || fail "APP_STORE_CONNECT_ISSUER_ID is not set in .env"
KEY_ID="${APPLE_KEY_ID:-}";                  [ -n "$KEY_ID" ]    || fail "APPLE_KEY_ID is not set in .env"
KEY_PATH="${APPLE_API_KEY_PATH:-$HOME/.appstoreconnect/private_keys/AuthKey_${KEY_ID}.p8}"
[ -f "$KEY_PATH" ] || fail "ASC API key not found at $KEY_PATH"

MARKETING="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' src-tauri/tauri.conf.json)"
if [ -z "$BUILD" ]; then
  # One clock read, so an hour or day rollover can't mix two timestamps.
  read -r D H M < <(date -u '+%y%m%d %H %M')
  BUILD="$D.$(( 10#$H * 100 + 10#$M ))"
fi
[[ "$BUILD" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]] || fail "build number '$BUILD' must be 1-3 period-separated integers"

BUILDDIR="$ROOT/build/tf/ios"
LOGDIR="$BUILDDIR/logs"
ARCHIVE="$BUILDDIR/term.hut.xcarchive"
EXPORTDIR="$BUILDDIR/export"
PLIST="$BUILDDIR/ExportOptions.plist"
APPLE_DIR="$ROOT/src-tauri/gen/apple"
mkdir -p "$LOGDIR"

AUTH=(-allowProvisioningUpdates
      -authenticationKeyPath "$KEY_PATH"
      -authenticationKeyID "$KEY_ID"
      -authenticationKeyIssuerID "$ISSUER_ID")

export PATH="$HOME/.cargo/bin:$PATH:/opt/homebrew/bin"
# Headless codesign (SSH): the dedicated signing keychain, as release.sh.
SIGNING_KEYCHAIN="$HOME/Library/Keychains/term-hut-signing.keychain-db"
if [[ -f "$SIGNING_KEYCHAIN" && -n "${SIGNING_KEYCHAIN_PASSWORD:-}" ]]; then
  security unlock-keychain -p "$SIGNING_KEYCHAIN_PASSWORD" "$SIGNING_KEYCHAIN"
fi

echo "> term.hut $MARKETING (build $BUILD) for iOS"

# --- fonts --------------------------------------------------------------------
# A phone has no font directory to index: Maple Mono ships inside ui/fonts/
# (gitignored), fetched once.
if [ ! -f ui/fonts/fonts.json ]; then
  echo "> fetch Maple Mono into ui/fonts"
  scripts/mobile-fonts.sh >"$LOGDIR/fonts.log" 2>&1 \
    || { tail -20 "$LOGDIR/fonts.log"; fail "scripts/mobile-fonts.sh failed — see $LOGDIR/fonts.log"; }
fi

# --- archive ----------------------------------------------------------------
# tauri reads the API key as APPLE_API_KEY / APPLE_API_ISSUER /
# APPLE_API_KEY_PATH and the team as APPLE_DEVELOPMENT_TEAM.
echo "> archive (cargo tauri ios build --archive-only)"
# tauri writes the per-build CFBundleVersion into the tracked Info.plist;
# put the committed file back afterwards so a run leaves no diff.
INFO="$APPLE_DIR/term-hut_iOS/Info.plist"
cp "$INFO" "$BUILDDIR/Info.plist.orig"
trap 'cp "$BUILDDIR/Info.plist.orig" "$INFO"' EXIT
rm -rf "$APPLE_DIR/build/term-hut_iOS.xcarchive" "$ARCHIVE"
# Release-profile overrides for the iOS static library:
# - DEBUG=line-tables-only: swift-rs builds tauri's Swift packages with
#   `swift build -c release` unless cargo's DEBUG is true, and with Xcode 27's
#   Swift a release build leaves SwiftRs's @_cdecl shims (_retain_object,
#   _release_object, _string_from_bytes) as local symbols, so the app's link
#   fails with them undefined. Any debuginfo flips swift-rs to `-c debug`,
#   where they're exported; line tables are the cheapest, and the archive
#   strips the app binary anyway (its dSYM keeps them).
# - LTO off: the desktop's `lto = true` is for the dmg; for a static library
#   Xcode links it buys little and costs minutes.
# CARGO_TARGET_DIR is honoured if set (a worktree sharing the main target).
if ! (cd src-tauri && CARGO_PROFILE_RELEASE_DEBUG=line-tables-only CARGO_PROFILE_RELEASE_LTO=false \
      CI=true APPLE_DEVELOPMENT_TEAM="$TEAM_ID" APPLE_API_KEY="$KEY_ID" \
      APPLE_API_ISSUER="$ISSUER_ID" APPLE_API_KEY_PATH="$KEY_PATH" \
      cargo tauri ios build --ci --target aarch64 --archive-only \
        --config "{\"bundle\":{\"iOS\":{\"bundleVersion\":\"$BUILD\"}}}") >"$LOGDIR/archive.log" 2>&1; then
  grep -E 'error(\[|:)|Error ' "$LOGDIR/archive.log" | grep -v prebuilt-modules | head -30 || true
  fail "archive failed — see $LOGDIR/archive.log"
fi
[ -d "$APPLE_DIR/build/term-hut_iOS.xcarchive" ] || fail "no archive at $APPLE_DIR/build/term-hut_iOS.xcarchive"
mv "$APPLE_DIR/build/term-hut_iOS.xcarchive" "$ARCHIVE"
APP="$ARCHIVE/Products/Applications/term.hut.app"
[ -d "$APP" ] || fail "no app in the archive ($APP)"
GOT_BUILD="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$APP/Info.plist")"
GOT_MKT="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Info.plist")"
[ "$GOT_BUILD" = "$BUILD" ] && [ "$GOT_MKT" = "$MARKETING" ] \
  || fail "archive says $GOT_MKT ($GOT_BUILD), expected $MARKETING ($BUILD)"

# The archive is unsigned (tauri leaves signing to the export when the API key
# is set); an ad-hoc signature carries the entitlements into the export.
codesign --force --sign - --entitlements "$APPLE_DIR/term-hut_iOS/term-hut_iOS.entitlements" \
  "$APP" >"$LOGDIR/adhoc-sign.log" 2>&1 || fail "ad-hoc sign failed — see $LOGDIR/adhoc-sign.log"

# --- ExportOptions.plist ------------------------------------------------------
if [ "$DRY_RUN" -eq 1 ]; then DESTINATION=export; else DESTINATION=upload; fi
cat >"$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>method</key>
	<string>app-store-connect</string>
	<key>destination</key>
	<string>$DESTINATION</string>
	<key>teamID</key>
	<string>$TEAM_ID</string>
	<key>signingStyle</key>
	<string>automatic</string>
	<key>manageAppVersionAndBuildNumber</key>
	<false/>
	<key>uploadSymbols</key>
	<true/>
</dict>
</plist>
PLIST_EOF

# --- export / upload ------------------------------------------------------------
rm -rf "$EXPORTDIR"
if [ "$DRY_RUN" -eq 1 ]; then echo "> export signed .ipa (dry run, no upload)"; else echo "> upload to App Store Connect"; fi
if ! xcodebuild -exportArchive -archivePath "$ARCHIVE" -exportOptionsPlist "$PLIST" \
      -exportPath "$EXPORTDIR" "${AUTH[@]}" >"$LOGDIR/export.log" 2>&1; then
  grep -E 'error:' "$LOGDIR/export.log" | head -30 || true
  fail "$([ "$DRY_RUN" -eq 1 ] && echo export || echo upload) failed — see $LOGDIR/export.log"
fi

if [ "$DRY_RUN" -eq 1 ]; then
  IPA="$(find "$EXPORTDIR" -name '*.ipa' -print -quit)"
  [ -n "$IPA" ] || fail "export produced no .ipa — see $LOGDIR/export.log"
  echo "dry-run OK — signed .ipa: $IPA (NOT uploaded)"
else
  echo "Uploaded term.hut $MARKETING (build $BUILD) — processing; it appears in TestFlight shortly."
fi

# --- external testers ---------------------------------------------------------
# The upload reaches internal testers only. --external waits for processing and
# puts the build in the named external group + Beta App Review (asc_beta.py is
# idempotent, so a re-run after a long processing wait picks up where it left).
if [ "$EXTERNAL" -eq 1 ] && [ "$DRY_RUN" -eq 0 ]; then
  echo "> external TestFlight group \"$EXTERNAL_GROUP\""
  if ! python3 -I scripts/asc_beta.py --version "$MARKETING" --build "$BUILD" \
        --group "$EXTERNAL_GROUP" ${NOTES:+--notes "$NOTES"} \
        $([ "$NO_SUBMIT" -eq 1 ] && echo --no-submit) \
        --issuer "$ISSUER_ID" --key-id "$KEY_ID" --key-path "$KEY_PATH"; then
    fail "external distribution failed — the upload itself succeeded; re-run: python3 scripts/asc_beta.py --version $MARKETING --build $BUILD --group \"$EXTERNAL_GROUP\""
  fi
fi
