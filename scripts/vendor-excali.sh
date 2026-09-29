#!/usr/bin/env bash
# Vendor the drawing editor: build excali-rust's web release and copy it into
# ui/vendor/excali, which ui/src/excalidrawEditor.js loads.
#
#   scripts/vendor-excali.sh ~/code/excali-rust     # a clean checkout
#
# excali-rust (HutsonLabs/excali-rust) is a port of Excalidraw to Rust and
# WASM; its scripts/web/build.sh writes the release this directory holds:
#
#   excali_editor.js        one plain ES module (wasm-bindgen --target web plus
#                           the <excali-editor> custom element), no bare imports
#   excali_editor_bg.wasm   fetched relative to the module by init()
#   excali.css              the element's stylesheet
#   fonts/                  range-split faces, fetched on demand by unicode
#                           range, each directory with its licence
#
# and this script adds LICENSE (excali-rust's), SOURCE.json (the commit and
# version it was built from, and what was left out) and SHA256SUMS (every
# file above).
#
# One thing is left out: fonts/Xiaolai, upstream's CJK fallback, which is 12 MB
# of the release's 14 MB of fonts on its own. The dmg is ~5.4 MB and must stay
# in that class (PRODUCT.md), so a CJK character falls back to the webview's
# system fonts instead (PingFang on macOS); the font registry is compiled into
# the wasm, and a face whose file is missing only fails that unicode range.
# ui/test/excaliVendor.test.js holds the directory to SHA256SUMS, so a hand
# edit fails the tests; re-run this script instead. The build needs what
# excali-rust's own build needs (rustup's wasm32 target, the wasm-bindgen-cli
# its Cargo.lock pins); see the top of its build.sh.
set -euo pipefail

src="${1:?usage: scripts/vendor-excali.sh <excali-rust checkout>}"
src="$(cd "$src" && pwd)"
root="$(cd "$(dirname "$0")/.." && pwd)"
out="$root/ui/vendor/excali"

if [ -n "$(git -C "$src" status --porcelain)" ]; then
  echo "vendor-excali: $src has uncommitted changes; vendor a commit" >&2
  exit 1
fi
commit="$(git -C "$src" rev-parse HEAD)"
version="$(awk -F'"' '/^version = / { print $2; exit }' "$src/Cargo.toml")"

stage="$(mktemp -d "${TMPDIR:-/tmp}/excali-vendor.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
"$src/scripts/web/build.sh" "$stage/excali"

rm -rf "$stage/excali/fonts/Xiaolai"
cp "$src/LICENSE" "$stage/excali/LICENSE"
cat >"$stage/excali/SOURCE.json" <<EOF
{
  "repository": "https://github.com/HutsonLabs/excali-rust",
  "commit": "$commit",
  "version": "$version",
  "build": "scripts/web/build.sh",
  "omitted": ["fonts/Xiaolai"]
}
EOF
(cd "$stage/excali" && find . -type f ! -name SHA256SUMS | sed 's|^\./||' | LC_ALL=C sort |
  while IFS= read -r f; do shasum -a 256 "$f"; done >SHA256SUMS)

rm -rf "$out"
mv "$stage/excali" "$out"
echo "vendor-excali: ui/vendor/excali from excali-rust $version ($commit)"
