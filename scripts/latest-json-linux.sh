#!/usr/bin/env bash
# Add the linux debs to a release's latest.json, in place.
#
# latest.json has two writers, and either can run last: publish-release.sh
# writes it on the Mac with the darwin entry, and the linux CI job
# (.github/workflows/release-linux.yml) signs the debs a while later. Both call
# this, so whichever finishes second leaves a file naming every platform —
# a publish before CI finds no .sig yet and adds nothing; CI after a publish
# adds both debs.
#
# Each deb that has a `.deb.sig` on the release becomes `linux-<arch>-deb`, the
# key tauri-plugin-updater looks up for a deb install (update_linux.rs). A
# missing .sig (that arch's CI failed, or hasn't run) just leaves its entry out.
#
# Reads only public download URLs — no credential.
#
# Usage: scripts/latest-json-linux.sh <version> <latest.json>
set -euo pipefail

VERSION="${1:?usage: scripts/latest-json-linux.sh <version> <latest.json>}"
LATEST="${2:?usage: scripts/latest-json-linux.sh <version> <latest.json>}"
DOWNLOADS="https://github.com/HutsonLabs/termhut.hutsonlabs.com/releases/download/v$VERSION"

have="$(jq -r .version "$LATEST")"
[[ "$have" == "$VERSION" ]] || { echo "$LATEST is for $have, not $VERSION" >&2; exit 1; }

# deb arch -> the updater's arch (std::env::consts::ARCH)
for pair in amd64:x86_64 arm64:aarch64; do
  deb_arch="${pair%%:*}" arch="${pair##*:}"
  DEB="term.hut_${VERSION}_${deb_arch}.deb"
  if ! sig="$(curl -fsL "$DOWNLOADS/$DEB.sig")"; then
    echo "==> no $DEB.sig on the release yet — linux-$arch-deb left out"
    continue
  fi
  jq --arg key "linux-$arch-deb" --arg sig "$sig" --arg url "$DOWNLOADS/$DEB" \
    '.platforms[$key] = {signature: $sig, url: $url}' "$LATEST" > "$LATEST.tmp"
  mv "$LATEST.tmp" "$LATEST"
  echo "==> latest.json: linux-$arch-deb -> $DEB"
done
