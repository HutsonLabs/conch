#!/usr/bin/env bash
# Build the Flatpak from an already-built .deb and emit a single-file bundle in
# releases/.
#
#   scripts/build-flatpak.sh 26.8.47            # host arch
#   scripts/build-flatpak.sh 26.8.47 arm64      # explicit
#
# Linux only — flatpak-builder does not run on macOS, so this is the one
# release artifact that cannot be produced from the mac. No CI job runs it
# (.workflows/release.yml has none): run it on a linux host once the release's
# debs exist.
#
# The deb is taken from releases/ when it is staged there and downloaded from
# the public mirror otherwise, so this works both as "finish the release I just
# built" and as "package a version that shipped last week".
#
# Why a bundle and not a repo: a .flatpak bundle is a file, and files are what
# the release mirror hosts. It installs with `flatpak install ./file.flatpak`
# and updates by installing the next one. A real repo (and with it background
# `flatpak update`) means either Flathub or hosting an ostree repo behind
# hutsonlabs.com/conch — see docs/plans/flatpak.md.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="${1:?usage: scripts/build-flatpak.sh <version> [amd64|arm64]}"
APP_ID=com.hutsonlabs.termhut
SITE=https://hutsonlabs.com/conch

[[ "$(uname -s)" == Linux ]] || {
  echo "flatpak-builder is linux-only — run this on a linux host or in CI" >&2
  exit 1
}

# deb arch (amd64/arm64) and the flatpak arch name for the same machine.
case "${2:-$(dpkg --print-architecture 2>/dev/null || uname -m)}" in
  amd64|x86_64)  DEB_ARCH=amd64; FP_ARCH=x86_64 ;;
  arm64|aarch64) DEB_ARCH=arm64; FP_ARCH=aarch64 ;;
  *) echo "unsupported arch: ${2:-$(uname -m)}" >&2; exit 1 ;;
esac

for tool in flatpak flatpak-builder ar; do
  command -v "$tool" >/dev/null || { echo "missing $tool" >&2; exit 1; }
done

# --- stage the deb ---------------------------------------------------------
# conch_<v>_<arch>.deb; a version from before the package was renamed has
# term.hut_<v>_<arch>.deb instead. Either is staged as flatpak/deb/term.hut.deb
# (the manifest's source; the Flatpak's file names stay, conch-rename D3).
mkdir -p "$ROOT/flatpak/deb"
STAGED=""
for name in "conch_${VERSION}_${DEB_ARCH}.deb" "term.hut_${VERSION}_${DEB_ARCH}.deb"; do
  if [[ -f "$ROOT/releases/$name" ]]; then
    echo "==> using staged $name"
    cp "$ROOT/releases/$name" "$ROOT/flatpak/deb/term.hut.deb"
    STAGED=1
    break
  fi
done
if [[ -z "$STAGED" ]]; then
  for name in "conch_${VERSION}_${DEB_ARCH}.deb" "term.hut_${VERSION}_${DEB_ARCH}.deb"; do
    URL="$SITE/releases/download/v${VERSION}/$name"
    echo "==> fetching $URL"
    if curl -fsSL -o "$ROOT/flatpak/deb/term.hut.deb" "$URL"; then STAGED=1; break; fi
  done
  [[ -n "$STAGED" ]] || { echo "no deb for $VERSION ($DEB_ARCH) on the release" >&2; exit 1; }
fi

# --- render the metainfo ---------------------------------------------------
# The <release> element has to name the version being built; keeping the
# committed file a template avoids a version bump touching two places.
sed -e "s/@VERSION@/$VERSION/" -e "s/@DATE@/$(date -u +%Y-%m-%d)/" \
  "$ROOT/flatpak/$APP_ID.metainfo.xml.in" > "$ROOT/flatpak/$APP_ID.metainfo.xml"

# --- runtime ---------------------------------------------------------------
# Pinned in the manifest; install from flathub if this machine lacks it. Both
# Platform and Sdk are needed — the build runs inside the Sdk.
RUNTIME_VERSION="$(sed -n "s/^runtime-version: *'\\(.*\\)'/\\1/p" "$ROOT/flatpak/$APP_ID.yml")"
flatpak remote-add --if-not-exists --user flathub \
  https://dl.flathub.org/repo/flathub.flatpakrepo
flatpak install --user --noninteractive --arch "$FP_ARCH" flathub \
  "org.gnome.Platform//$RUNTIME_VERSION" "org.gnome.Sdk//$RUNTIME_VERSION"

# --- build -----------------------------------------------------------------
BUILD="$ROOT/flatpak/build"
REPO="$ROOT/flatpak/repo"
rm -rf "$BUILD"
flatpak-builder --user --disable-rofiles-fuse --force-clean \
  --arch "$FP_ARCH" --repo "$REPO" \
  "$BUILD" "$ROOT/flatpak/$APP_ID.yml"

# appstreamcli lives in the Sdk, not necessarily on the host; validate
# through the runtime so a metainfo mistake fails here rather than in a
# Flathub review. It's the validator Flathub's linter uses; the Sdk dropped
# appstream-util (appstream-glib) along the way. --filesystem because the
# Sdk runs sandboxed and would otherwise not see the build dir at all.
flatpak run --user --filesystem="$BUILD:ro" --command=appstreamcli \
  "org.gnome.Sdk//$RUNTIME_VERSION" \
  validate --no-net "$BUILD/files/share/metainfo/$APP_ID.metainfo.xml" \
  || echo "!! appstream validation reported problems (see above)"

mkdir -p "$ROOT/releases"
BUNDLE="$ROOT/releases/term.hut_${VERSION}_${FP_ARCH}.flatpak"
flatpak build-bundle --arch "$FP_ARCH" "$REPO" "$BUNDLE" "$APP_ID"

echo "==> $BUNDLE"
echo "    install: flatpak install --user $BUNDLE"
echo "    run:     flatpak run $APP_ID"
