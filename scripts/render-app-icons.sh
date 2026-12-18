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
#   - ui/icons/app-icons/<id>.png: the Default one at 128px, the App icon
#     tiles in Settings (ui/src/settingsModal.js, and the phone's
#     ui/src/mobileSettings.js).
#
# And the default's (Midnight's) masters, src-tauri/icons/conch/masters/, for
# everywhere an .icon doesn't reach:
#
#   - midnight-macos-1024.png: Icon Composer's macOS rendition on Apple's grid
#     (the 824px tile, 100px clear): the legacy macOS icon.icns (macOS before
#     26 can't read the bundle's .icon) and the web UI's rounded icons
#     (icon-192/512, About).
#   - midnight-ios-1024.png: the iOS rendition, full-bleed and opaque (iOS
#     rounds it): tauri.ios.conf.json, the apple-touch and maskable icons. The
#     iOS app itself compiles the .icon documents (gen/apple/project.yml).
#   - midnight-1024.png, -ground-1024.png, -glyph-1024.png: the flat drawings
#     scripts/conch-icons.py writes, no glass: `cargo tauri icon` makes the
#     Linux, Windows and Android icons from them (masters/tauri-icon.json:
#     the tile, and Android's adaptive background and foreground layers).
#
# Then the fallbacks: src-tauri/icons/icon.png, .ico, .icns and the sized
# PNGs, android/, and ui/icons' web set.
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
for tool in magick rsvg-convert iconutil; do
  command -v "$tool" > /dev/null || { echo "render-app-icons: needs $tool" >&2; exit 1; }
done
render() { "$ICTOOL" "$PWD/$1" --export-image --output-file "$2" --platform "${5:-macOS}" --rendition "$3" --width "$4" --height "$4" --scale 1 > /dev/null; }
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

# The default's masters.
CONCH=src-tauri/icons/conch
MASTERS=$CONCH/masters
render "$CONCH/midnight.icon" "$TMP/macos.png" Default 824
sips -p 1024 1024 "$TMP/macos.png" --out "$MASTERS/midnight-macos-1024.png" > /dev/null
render "$CONCH/midnight.icon" "$TMP/ios.png" Default 1024 iOS
for part in flat ground glyph; do
  rsvg-convert -w 1024 -h 1024 "$MASTERS/midnight-$part.svg" -o "$TMP/$part.png"
done
cp "$TMP/flat.png" "$MASTERS/midnight-1024.png"
cp "$TMP/ground.png" "$MASTERS/midnight-ground-1024.png"
cp "$TMP/glyph.png" "$MASTERS/midnight-glyph-1024.png"
# ictool draws the iOS tile with its corners clear; laid on the ground it's
# opaque, as App Store Connect wants (iOS masks the corners anyway). Written
# as PNG32 (RGBA, every pixel opaque): Tauri's iOS icon step refuses RGB.
magick "$TMP/ground.png" "$TMP/ios.png" -composite -alpha off PNG32:"$MASTERS/midnight-ios-1024.png"
case "$(magick identify -format '%[channels] %[opaque]' "$MASTERS/midnight-ios-1024.png")" in
  "srgba "*" True") ;;
  *) echo "render-app-icons: $MASTERS/midnight-ios-1024.png must be opaque RGBA" >&2; exit 1 ;;
esac

# Linux, Windows, Android: `cargo tauri icon`. It also writes iOS PNGs
# (icons/ios, gen/apple's AppIcon.appiconset), which the iOS app doesn't use:
# it compiles the .icon documents itself.
# Midnight's ground, the deep end of its gradient (variants.json), behind
# anything that shows a solid colour: Android's pre-adaptive background.
GROUND="$(python3 -I -c 'import json, sys; print(next(v for v in json.load(open(sys.argv[1])) if v["id"] == "midnight")["ground"][-1])' "$CONCH/variants.json")"
cat > "$MASTERS/tauri-icon.json" <<EOF
{
  "default": "midnight-1024.png",
  "bg_color": "$GROUND",
  "android_bg": "midnight-ground-1024.png",
  "android_fg": "midnight-glyph-1024.png"
}
EOF
cargo tauri icon "$MASTERS/tauri-icon.json" -o src-tauri/icons > /dev/null 2>&1
rm -rf src-tauri/icons/ios src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset
printf '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n  <color name="ic_launcher_background">%s</color>\n</resources>\n' "$GROUND" \
  > src-tauri/icons/android/values/ic_launcher_background.xml
# macOS before 26: icon.icns from the macOS rendition, not the flat tile.
ICONSET="$TMP/icon.iconset"
mkdir -p "$ICONSET"
for px in 16 32 128 256 512; do
  sips -z "$px" "$px" "$MASTERS/midnight-macos-1024.png" --out "$ICONSET/icon_${px}x${px}.png" > /dev/null
  sips -z $((px * 2)) $((px * 2)) "$MASTERS/midnight-macos-1024.png" --out "$ICONSET/icon_${px}x${px}@2x.png" > /dev/null
done
iconutil -c icns "$ICONSET" -o src-tauri/icons/icon.icns

# The web UI (ui/, also served by `th web`): rounded icons from the macOS
# rendition, full-bleed ones (apple-touch, maskable) from the iOS master.
WEB=ui/icons
rsvg-convert -w 32 -h 32 ui/favicon.svg -o "$WEB/favicon-32.png"
for px in 192 512; do
  sips -z "$px" "$px" "$MASTERS/midnight-macos-1024.png" --out "$WEB/icon-$px.png" > /dev/null
  sips -z "$px" "$px" "$MASTERS/midnight-ios-1024.png" --out "$WEB/maskable-$px.png" > /dev/null
done
sips -z 180 180 "$MASTERS/midnight-ios-1024.png" --out "$WEB/apple-touch-icon.png" > /dev/null
echo "rendered $(ls src-tauri/icons/conch | grep -c '\.icon$') icons"
