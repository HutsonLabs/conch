#!/usr/bin/env bash
# ============================================================================
# testflight.sh — Conch for iPhone → App Store Connect / TestFlight.
# ----------------------------------------------------------------------------
# Archive the iOS app (src-tauri/gen/apple, `cargo tauri ios init`'s Xcode
# project) for generic/platform=iOS, sign it in the cloud with the App Store
# Connect API key (automatic signing, -allowProvisioningUpdates), and upload
# it — or, with --dry-run, export the signed .ipa without uploading.
# Quiet by design: only error lines surface; full logs land in
# build/tf/ios/logs/ (git-ignored).
#
# USAGE
#   scripts/testflight.sh [--dry-run] [--build N] [--marketing V] [--step S]
#                         [--external [G]] [--notes "…"] [--no-submit]
#                         [--wait S] [--interval S]
#   scripts/testflight.sh -h | --help
#
#   --dry-run   Do everything EXCEPT upload: export a signed .ipa to
#               build/tf/ios/export (ExportOptions destination=export).
#   --build N   CFBundleVersion to use instead of the release ID (see
#               VERSIONS).
#   --marketing V  CFBundleShortVersionString to use instead of the one App
#               Store Connect gives (see VERSIONS); also $MARKETING.
#   --external [G]  After the upload, put the build in front of EXTERNAL
#               TestFlight testers (scripts/asc_beta.py): poll App Store
#               Connect until the build is processed (VALID), then add it
#               to group G (default "public beta", or
#               $CONCH_TF_EXTERNAL_GROUP) and submit it for Beta App
#               Review. The upload alone reaches only internal testers.
#               Still processing at the ceiling: a ::warning:: naming the
#               re-run, exit 0 (the upload succeeded). Idempotent.
#   --notes "…" "What to Test" shown to testers (with --external);
#               default "Conch <marketing> (build <ID>)".
#   --no-submit Add to the external group but don't submit for Beta App
#               Review (with --external).
#   --wait S    Ceiling for that poll in seconds (default 1500, or
#               $CONCH_TF_WAIT).
#   --interval S  Seconds between polls (default 30, or $CONCH_TF_POLL).
#   --step S    Run one phase only, so CI can report each as its own step:
#               archive (build/tf/ios/conch.xcarchive), export (sign and
#               upload it, or export the .ipa with --dry-run) or external
#               (the --external hand-off; needs no archive, so
#               .workflows/testflight-distribute.yml runs it on its own).
#               archive and export must run in the same checkout. Default:
#               all three in order.
#
# VERSIONS (the same scheme as Tesser's)
#   CFBundleVersion (the build number) is the release's ID, tauri.conf.json's
#   "version": YYMMDD.HHMM.N (scripts/version.sh, set by scripts/release.sh),
#   the version the app itself carries everywhere (the tauri version, About,
#   the updater), unless --build gives another. It goes in through tauri's
#   bundle.iOS.bundleVersion.
#   CFBundleShortVersionString (the marketing version, what TestFlight and
#   the App Store show) is the number the next App Store version on iOS will
#   have, yy.m, asked of App Store Connect (asc_beta.py --next-marketing,
#   read-only; even for a dry run): the open App Store version's, else the
#   month after the last approved one, else next month's — with nothing on
#   the App Store yet, every December 2026 build is 27.1 — and never lower
#   than a yy.m TestFlight already has. --marketing V (or
#   $MARKETING) overrides it; if App Store Connect can't answer, this stops,
#   never guessing. It is not given to tauri (the app keeps the ID as its
#   version): after the archive it is written into the archived app's
#   Info.plist (PlistBuddy) before the app is signed, and the export re-signs
#   it for App Store Connect. Every step derives both the same way, so
#   archive, export and external agree without reading each other's output.
#   App Store Connect rejects a build number it has already seen, so before
#   archiving the script asks it (asc_beta.py --check, read-only) whether it
#   already has this build of this marketing version (always both: every
#   build of a month shares 27.1). If it does, archive and export are
#   skipped with a note saying so, and the external step distributes the
#   build that is there.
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
#
# The Apple Distribution identity the export signs with is in the shared
# apple-signing keychain, unlocked (and put on the search list) by devkit's
# `kit sign unlock` through scripts/lib/signing.sh, as release.sh does, so a
# headless (SSH, runner) export reaches it. It used to live only in iceberg's
# keychain, which this script never unlocked: every export from 11-23 on
# failed with errSecInternalComponent.
#
# GOTCHAS
#   * The archived app is Conch.app (PRODUCT_NAME, gen/apple/project.yml,
#     since 27.1; term.hut.app before). productName "term.hut" had a dot,
#     which tauri-cli's own export step mangled ("term.app"), the first
#     reason the export is done here, not by `cargo tauri ios build`.
#   * tauri-cli names the Xcode project, its target and scheme after the
#     Cargo package: conch.xcodeproj, conch_iOS (term-hut.xcodeproj and
#     term-hut_iOS while the package was term-hut). Renaming
#     the package means renaming gen/apple with it, or `cargo tauri ios
#     build` finds no project. The bundle ID and PRODUCT_NAME don't follow.
#   * tauri merges the macOS Info.plist into the iOS one on every build;
#     src-tauri/Info.ios.plist overrides what must not carry over. The
#     version strings tauri writes into gen/apple/conch_iOS/Info.plist
#     (both the release's ID) are put back after the archive, so a run
#     leaves no diff; the archived app is checked for the marketing version
#     and the ID after they are set, again before the export.
# ============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "$ROOT/scripts/lib/runner-only.sh"
source "$ROOT/scripts/lib/signing.sh"
cd "$ROOT"

DRY_RUN=0
BUILD=""
MARKETING="${MARKETING:-}"
EXTERNAL=0
# Each CONCH_TF_* is also read as TERMHUT_TF_*, its name before the rename.
EXTERNAL_GROUP="${CONCH_TF_EXTERNAL_GROUP:-${TERMHUT_TF_EXTERNAL_GROUP:-public beta}}"
NOTES=""
NO_SUBMIT=0
WAIT="${CONCH_TF_WAIT:-${TERMHUT_TF_WAIT:-1500}}"
INTERVAL="${CONCH_TF_POLL:-${TERMHUT_TF_POLL:-30}}"
STEP=all
usage() { sed -n '/^# USAGE/,/^#               all three in order/p' "$0" | sed 's/^# \{0,1\}//'; }
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --build) BUILD="${2:?--build needs a value}"; shift ;;
    --build=*) BUILD="${1#*=}" ;;
    --marketing) MARKETING="${2:?--marketing needs a value}"; shift ;;
    --marketing=*) MARKETING="${1#*=}" ;;
    # --external takes an optional group name: the next word unless it is a flag.
    --external) EXTERNAL=1; case "${2:-}" in ""|-*) ;; *) EXTERNAL_GROUP="$2"; shift ;; esac ;;
    --external=*) EXTERNAL=1; EXTERNAL_GROUP="${1#*=}" ;;
    --notes) NOTES="${2?--notes needs a value}"; shift ;;
    --notes=*) NOTES="${1#*=}" ;;
    --no-submit) NO_SUBMIT=1 ;;
    --wait) WAIT="${2:?--wait needs a value}"; shift ;;
    --wait=*) WAIT="${1#*=}" ;;
    --interval) INTERVAL="${2:?--interval needs a value}"; shift ;;
    --interval=*) INTERVAL="${1#*=}" ;;
    --step) STEP="${2:?--step needs a value}"; shift ;;
    --step=*) STEP="${1#*=}" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "testflight: unknown flag '$1'" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

case "$STEP" in all|archive|export|external) ;; *) echo "testflight: unknown step '$STEP' (archive, export, external)" >&2; exit 2 ;; esac
runs() { [ "$STEP" = all ] || [ "$STEP" = "$1" ]; }
[[ "$WAIT" =~ ^[0-9]+$ ]] || { echo "testflight: --wait must be whole seconds" >&2; exit 2; }
[[ "$INTERVAL" =~ ^[1-9][0-9]*$ ]] || { echo "testflight: --interval must be whole seconds, at least 1" >&2; exit 2; }

fail() { echo "testflight: $*" >&2; exit 1; }
# A failure's cause is rarely on its first error: line (an export's codesign
# failure names the real one in the lines around it), and CI wipes the
# workspace after the job, so the log's tail goes to the job output.
tail_log() {
  [ -f "$1" ] || return 0
  echo "----- last ${2:-60} lines of $1 -----" >&2
  tail -n "${2:-60}" "$1" >&2
  echo "----- end of $(basename "$1") -----" >&2
}

# --- config (no hardcoded secrets) ------------------------------------------
[ -f .env ] || fail "no .env at $ROOT"
set -a; . ./.env; set +a
TEAM_ID="${APPLE_TEAM_ID:-}";                [ -n "$TEAM_ID" ]   || fail "APPLE_TEAM_ID is not set in .env"
ISSUER_ID="${APP_STORE_CONNECT_ISSUER_ID:-}"; [ -n "$ISSUER_ID" ] || fail "APP_STORE_CONNECT_ISSUER_ID is not set in .env"
KEY_ID="${APPLE_KEY_ID:-}";                  [ -n "$KEY_ID" ]    || fail "APPLE_KEY_ID is not set in .env"
KEY_PATH="${APPLE_API_KEY_PATH:-$HOME/.appstoreconnect/private_keys/AuthKey_${KEY_ID}.p8}"
[ -f "$KEY_PATH" ] || fail "ASC API key not found at $KEY_PATH"

# The release's ID (scripts/version.sh, written by release.sh): the build number.
RELEASE_ID="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' src-tauri/tauri.conf.json)"

BUILDDIR="$ROOT/build/tf/ios"
LOGDIR="$BUILDDIR/logs"
ARCHIVE="$BUILDDIR/conch.xcarchive"
APP_NAME="Conch.app"   # PRODUCT_NAME in gen/apple/project.yml
APP="$ARCHIVE/Products/Applications/$APP_NAME"
EXPORTDIR="$BUILDDIR/export"
PLIST="$BUILDDIR/ExportOptions.plist"
APPLE_DIR="$ROOT/src-tauri/gen/apple"
# The Xcode target, named for the Cargo package (GOTCHAS): conch_iOS, or
# term-hut_iOS in a tag from before the rename (finish-release.yml runs this
# script over an older tag's tree).
TARGET_IOS=conch_iOS
[ -d "$APPLE_DIR/$TARGET_IOS" ] || TARGET_IOS=term-hut_iOS
mkdir -p "$LOGDIR"

# The build number is the release ID, the marketing version App Store
# Connect's next (VERSIONS), the same in every step.
BUILD_GIVEN="$BUILD"
BUILD="${BUILD:-$RELEASE_ID}"
[[ "$BUILD" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]] || fail "build number '$BUILD' must be 1-3 period-separated integers"
ASC_AUTH=(--issuer "$ISSUER_ID" --key-id "$KEY_ID" --key-path "$KEY_PATH")
if [ -z "$MARKETING" ]; then
  MARKETING="$(python3 -I -u scripts/asc_beta.py --next-marketing --platform ios "${ASC_AUTH[@]}")" \
    || fail "App Store Connect gave no marketing version (asc_beta.py --next-marketing); pass --marketing V"
fi
[[ "$MARKETING" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]] || fail "marketing version '$MARKETING' must be 1-3 period-separated integers"
ASC=(python3 -I -u scripts/asc_beta.py --version "$MARKETING" --build "$BUILD" "${ASC_AUTH[@]}")

AUTH=(-allowProvisioningUpdates
      -authenticationKeyPath "$KEY_PATH"
      -authenticationKeyID "$KEY_ID"
      -authenticationKeyIssuerID "$ISSUER_ID")

export PATH="$HOME/.cargo/bin:$PATH:/opt/homebrew/bin"

echo "> Conch $MARKETING (build $BUILD) for iOS$([ "$STEP" = all ] || echo ", step $STEP")"

# --- already on App Store Connect? ---------------------------------------------
# A re-run after a successful upload (or a version uploaded by hand) must not
# build and upload again: App Store Connect would reject the duplicate build.
ON_ASC=0
if { runs archive || runs export; } && [ "$DRY_RUN" -eq 0 ]; then
  set +e; "${ASC[@]}" --check; rc=$?; set -e
  case "$rc" in
    0) ON_ASC=1
       echo "> App Store Connect already has Conch $MARKETING (build $BUILD) for iOS: skipping archive and export"
       [ "$EXTERNAL" -eq 1 ] && echo "  (the external step distributes the build that is there)" ;;
    3) ;;
    *) fail "couldn't ask App Store Connect whether it has $MARKETING (build $BUILD) (asc_beta.py --check exit $rc)" ;;
  esac
fi

if [ "$ON_ASC" -eq 0 ] && { runs archive || runs export; }; then
  # Headless codesign (SSH, runner): the shared apple-signing keychain holds
  # Apple Distribution, as release.sh (scripts/lib/signing.sh).
  signing_unlock || fail "the apple-signing keychain didn't unlock, so the export can't sign"
fi

# --- archive ----------------------------------------------------------------
if runs archive && [ "$ON_ASC" -eq 0 ]; then
# tauri reads the API key as APPLE_API_KEY / APPLE_API_ISSUER /
# APPLE_API_KEY_PATH and the team as APPLE_DEVELOPMENT_TEAM.
echo "> archive (cargo tauri ios build --archive-only)"
# tauri writes the version into the tracked Info.plist (CFBundleShortVersionString
# and CFBundleVersion); put the committed file back afterwards so a run leaves
# no diff.
INFO="$APPLE_DIR/$TARGET_IOS/Info.plist"
cp "$INFO" "$BUILDDIR/Info.plist.orig"
trap 'cp "$BUILDDIR/Info.plist.orig" "$INFO"' EXIT
rm -rf "$APPLE_DIR/build/$TARGET_IOS.xcarchive" "$ARCHIVE"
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
  tail_log "$LOGDIR/archive.log"
  fail "archive failed — see $LOGDIR/archive.log"
fi
[ -d "$APPLE_DIR/build/$TARGET_IOS.xcarchive" ] || fail "no archive at $APPLE_DIR/build/$TARGET_IOS.xcarchive"
mv "$APPLE_DIR/build/$TARGET_IOS.xcarchive" "$ARCHIVE"
[ -d "$APP" ] || fail "no app in the archive ($APP)"
# tauri archived the app with its version, the ID, in both strings; the
# marketing version (VERSIONS) goes into the app's Info.plist now, before the
# app is signed below, and into the archive's own Info.plist, which Xcode's
# export and Organizer read.
GOT_BUILD="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$APP/Info.plist")"
[ "$GOT_BUILD" = "$BUILD" ] || fail "archive's build number is $GOT_BUILD, expected $BUILD"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $MARKETING" "$APP/Info.plist" \
  || fail "couldn't set CFBundleShortVersionString in $APP/Info.plist"
if /usr/libexec/PlistBuddy -c 'Print :ApplicationProperties:CFBundleShortVersionString' "$ARCHIVE/Info.plist" >/dev/null 2>&1; then
  /usr/libexec/PlistBuddy -c "Set :ApplicationProperties:CFBundleShortVersionString $MARKETING" "$ARCHIVE/Info.plist" \
    || fail "couldn't set CFBundleShortVersionString in $ARCHIVE/Info.plist"
fi
GOT_MKT="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Info.plist")"
[ "$GOT_MKT" = "$MARKETING" ] || fail "archive says $GOT_MKT ($GOT_BUILD), expected $MARKETING ($BUILD)"

# The archive is unsigned (tauri leaves signing to the export when the API key
# is set); an ad-hoc signature carries the entitlements into the export, and
# seals the Info.plist edited above. The export (method app-store-connect)
# re-signs the app with Apple Distribution either way.
codesign --force --sign - --entitlements "$APPLE_DIR/$TARGET_IOS/$TARGET_IOS.entitlements" \
  "$APP" >"$LOGDIR/adhoc-sign.log" 2>&1 || { tail_log "$LOGDIR/adhoc-sign.log"; fail "ad-hoc sign failed — see $LOGDIR/adhoc-sign.log"; }
echo "> archived $ARCHIVE"
fi

# --- ExportOptions.plist ------------------------------------------------------
if runs export && [ "$ON_ASC" -eq 0 ]; then
[ -d "$APP" ] || fail "no archive at $ARCHIVE — run --step archive first"
# A stale archive (another ID, --build or marketing version) must not be uploaded.
GOT_BUILD="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$APP/Info.plist")"
GOT_MKT="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$APP/Info.plist")"
[ "$GOT_BUILD" = "$BUILD" ] && [ "$GOT_MKT" = "$MARKETING" ] \
  || fail "the archive is $GOT_MKT ($GOT_BUILD), expected $MARKETING ($BUILD) — run --step archive again"
if [ "$DRY_RUN" -eq 1 ]; then DESTINATION="export"; else DESTINATION="upload"; fi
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
  tail_log "$LOGDIR/export.log"
  # xcodebuild keeps the export's own account of each signing step in an
  # .xcdistributionlogs bundle under $TMPDIR, which export.log names.
  DISTLOGS="$(grep -oE "/[^' ]*\.xcdistributionlogs" "$LOGDIR/export.log" | tail -1 || true)"
  if [ -n "$DISTLOGS" ] && [ -d "$DISTLOGS" ]; then
    for f in "$DISTLOGS"/IDEDistribution.standard.log "$DISTLOGS"/IDEDistributionPipeline.log; do tail_log "$f"; done
  fi
  tail_log "$LOGDIR/archive.log" 30
  fail "$([ "$DRY_RUN" -eq 1 ] && echo export || echo upload) failed — see $LOGDIR/export.log"
fi

if [ "$DRY_RUN" -eq 1 ]; then
  IPA="$(find "$EXPORTDIR" -name '*.ipa' -print -quit)"
  [ -n "$IPA" ] || fail "export produced no .ipa — see $LOGDIR/export.log"
  # The exported (re-signed) app carries the marketing version and the ID.
  unzip -p "$IPA" "Payload/$APP_NAME/Info.plist" >"$BUILDDIR/export-Info.plist" \
    || fail "no Payload/$APP_NAME/Info.plist in $IPA"
  GOT_BUILD="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$BUILDDIR/export-Info.plist")"
  GOT_MKT="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$BUILDDIR/export-Info.plist")"
  [ "$GOT_BUILD" = "$BUILD" ] && [ "$GOT_MKT" = "$MARKETING" ] \
    || fail "the exported .ipa is $GOT_MKT ($GOT_BUILD), expected $MARKETING ($BUILD)"
  echo "dry-run OK — signed .ipa: $IPA (NOT uploaded)"
else
  echo "Uploaded Conch $MARKETING (build $BUILD) — processing; it appears in TestFlight shortly."
fi
fi

# --- external testers ---------------------------------------------------------
# The upload reaches internal testers only. --external polls App Store Connect
# until the build is processed, then puts it in the named external group + Beta
# App Review (asc_beta.py is idempotent, so a re-run picks up where it left).
# Apple's processing time is not this job's to pass or fail on: a build still
# processing at the ceiling is a warning with the re-run, and exit 0.
if runs external && [ "$EXTERNAL" -eq 1 ] && [ "$DRY_RUN" -eq 0 ]; then
  echo "> external TestFlight group \"$EXTERNAL_GROUP\" (polling every ${INTERVAL}s, up to ${WAIT}s)"
  SUBMIT_FLAG=""; [ "$NO_SUBMIT" -eq 1 ] && SUBMIT_FLAG=--no-submit
  NOTES="${NOTES:-Conch $MARKETING (build $BUILD)}"
  RERUN="scripts/spaces-dispatch.sh testflight-distribute.yml version=$RELEASE_ID marketing=$MARKETING"
  RERUN_LOCAL="scripts/testflight.sh --step external --external \"$EXTERNAL_GROUP\" --marketing $MARKETING${BUILD_GIVEN:+ --build $BUILD_GIVEN}"
  set +e
  "${ASC[@]}" --group "$EXTERNAL_GROUP" ${NOTES:+--notes "$NOTES"} \
    ${SUBMIT_FLAG:+"$SUBMIT_FLAG"} --wait "$WAIT" --interval "$INTERVAL"
  rc=$?
  set -e
  case "$rc" in
    0) ;;
    4) msg="Conch $MARKETING (build $BUILD) is uploaded but App Store Connect was still processing it after ${WAIT}s, so it is not yet in \"$EXTERNAL_GROUP\" or Beta App Review. Re-run: $RERUN (or on the mini: $RERUN_LOCAL)"
       if [ -n "${GITHUB_ACTIONS:-}${CI:-}" ]; then echo "::warning::$msg"; fi
       echo "warning: $msg" >&2 ;;
    *) fail "external distribution failed — the upload itself succeeded; once fixed, re-run: $RERUN (or on the mini: $RERUN_LOCAL)" ;;
  esac
fi
