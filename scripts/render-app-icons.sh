#!/bin/bash
# The Conch app icons drawn by Icon Composer's ictool from their documents in
# src-tauri/icons/conch (written by scripts/conch-icons.py):
#
#   - src-tauri/icons/app-icons/<id>-default.png and <id>-dark.png: 512px, the
#     icon 412px on Apple's grid with 50px clear around it as a Mac app icon
#     sits. The macOS app bundles them (tauri.macos.conf.json bundle.resources) and puts
#     the chosen one on the Dock (src/app_icon.rs).
#   - design/assets/conch-appicons/<id>-<Rendition>.png: 256px of every
#     appearance, for design/conch-appicon.html.
#   - ui/icons/app-icons/<id>.png: the Default one at 128px, the settings
#     modal's App icon tiles (ui/src/settingsModal.js).
#
# Committed, so a build doesn't need Icon Composer. Run again when an .icon
# changes:   scripts/render-app-icons.sh
set -euo pipefail
cd "$(dirname "$0")/.."
ICTOOL="$(xcode-select -p)/../Applications/Icon Composer.app/Contents/Executables/ictool"
if [ ! -x "$ICTOOL" ]; then
  echo "render-app-icons: no ictool (Icon Composer comes with Xcode 26+)" >&2
  exit 1
fi
APP=src-tauri/icons/app-icons
DESIGN=design/assets/conch-appicons
THUMBS=ui/icons/app-icons
mkdir -p "$APP" "$DESIGN" "$THUMBS"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
render() { "$ICTOOL" "$PWD/$1" --export-image --output-file "$2" --platform macOS --rendition "$3" --width "$4" --height "$4" --scale 1 > /dev/null; }
for doc in src-tauri/icons/conch/*.icon; do
  id="$(basename "$doc" .icon)"
  for r in Default Dark; do
    lower="$(echo "$r" | tr 'A-Z' 'a-z')"
    render "$doc" "$TMP/$id-$lower.png" "$r" 412
    sips -p 512 512 "$TMP/$id-$lower.png" --out "$APP/$id-$lower.png" > /dev/null
  done
  for r in Default Dark ClearLight ClearDark TintedLight TintedDark; do
    render "$doc" "$DESIGN/$id-$r.png" "$r" 256
  done
  sips -Z 128 "$DESIGN/$id-Default.png" --out "$THUMBS/$id.png" > /dev/null
done
echo "rendered $(ls src-tauri/icons/conch | grep -c '\.icon$') icons"
