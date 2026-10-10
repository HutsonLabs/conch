#!/usr/bin/env bash
# Put Maple Mono NF into ui/fonts/ for the iOS/Android build (docs/mobile.md
# "Maple Mono bundled"). A phone has no ~/Library/Fonts for fontloader.js to
# index, so the app ships the four faces the terminal renders inside ui/
# itself, with the manifest fontloader.js reads on html.mobile
# (ui/fonts/fonts.json, the same shape as docker/fonts/fonts.json).
#
# Run before `tauri ios build` / `tauri android build`. ui/fonts/ is
# gitignored: the faces come from the upstream release, pinned like the
# Docker image's (docker/Dockerfile MAPLE_VERSION). Avenir Next needs nothing:
# iOS has it.
set -euo pipefail

MAPLE_VERSION="${MAPLE_VERSION:-v7.9}"
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/ui/fonts"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

curl -fsSL -o "$tmp/maple.zip" \
  "https://github.com/subframe7536/maple-font/releases/download/${MAPLE_VERSION}/MapleMono-NF.zip"
mkdir -p "$out"
unzip -j -o -q "$tmp/maple.zip" \
  '*MapleMono-NF-Regular.ttf' '*MapleMono-NF-Bold.ttf' \
  '*MapleMono-NF-Italic.ttf' '*MapleMono-NF-BoldItalic.ttf' \
  -d "$out"
test "$(ls "$out"/MapleMono-NF-*.ttf | wc -l)" -eq 4

cat > "$out/fonts.json" <<'JSON'
[
  { "family": "Maple Mono NF", "file": "MapleMono-NF-Regular.ttf", "weight": 400, "style": "normal" },
  { "family": "Maple Mono NF", "file": "MapleMono-NF-Italic.ttf", "weight": 400, "style": "italic" },
  { "family": "Maple Mono NF", "file": "MapleMono-NF-Bold.ttf", "weight": 700, "style": "normal" },
  { "family": "Maple Mono NF", "file": "MapleMono-NF-BoldItalic.ttf", "weight": 700, "style": "italic" }
]
JSON
echo "ui/fonts: Maple Mono NF ${MAPLE_VERSION}"
