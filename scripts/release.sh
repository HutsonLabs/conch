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

# --- build (signing + notarization creds from .env) --------------------------
if [[ -f "$ROOT/.env" ]]; then
  set -a; . "$ROOT/.env"; set +a
else
  echo "warning: .env not found — notarization will likely fail" >&2
fi
export PATH="$HOME/.cargo/bin:$PATH"
# Updater artifact signing (minisign, distinct from the Developer ID identity).
# Losing this keychain entry means updates stop verifying — see docs/updates.md.
export TAURI_SIGNING_PRIVATE_KEY="$(security find-generic-password -s term.hut-updater-key -a hutson -w)"
export TAURI_SIGNING_PRIVATE_KEY_PASSWORD=""
(cd "$ROOT/src-tauri" && cargo tauri build)

# --- stage the dmg -----------------------------------------------------------
DMG="$ROOT/src-tauri/target/release/bundle/dmg/term.hut_${VERSION}_aarch64.dmg"
[[ -f "$DMG" ]] || { echo "expected dmg not found: $DMG" >&2; exit 1; }

APP="$ROOT/src-tauri/target/release/bundle/macos/term.hut.app"
codesign --verify --deep --strict "$APP"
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

mkdir -p "$ROOT/releases"
cp "$DMG" "$ROOT/releases/"
echo "==> staged releases/term.hut_${VERSION}_aarch64.dmg"

# Stage the in-place-update artifact (the .app tarball + minisign signature
# that tauri-plugin-updater downloads) under a versioned name.
UPDATER="$ROOT/src-tauri/target/release/bundle/macos/term.hut.app.tar.gz"
[[ -f "$UPDATER" && -f "$UPDATER.sig" ]] || { echo "updater artifact not found: $UPDATER(.sig)" >&2; exit 1; }
cp "$UPDATER" "$ROOT/releases/term.hut_${VERSION}_aarch64.app.tar.gz"
cp "$UPDATER.sig" "$ROOT/releases/term.hut_${VERSION}_aarch64.app.tar.gz.sig"
echo "==> staged releases/term.hut_${VERSION}_aarch64.app.tar.gz (+ .sig)"

# The linux amd64 deb is NOT built here: pushing the release tag triggers
# .forgejo/workflows/release-linux.yml on the git.hutson.cloud runner, which
# builds the deb and attaches it to the release itself. build-linux.sh remains
# as a manual fallback if the runner is down.

echo "==> Done. Next: commit 'release $VERSION', tag v$VERSION, push (the tag"
echo "    kicks off the linux deb on the Forgejo runner), then"
echo "    scripts/publish-release.sh $VERSION to upload the dmg to Forgejo."
