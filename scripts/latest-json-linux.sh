#!/usr/bin/env bash
# Add the linux debs, rpms and Arch packages to a release's latest.json, in place.
#
# publish-release.sh calls this with the packages build-linux.sh staged
# locally (<sig-dir> = releases/), before uploading them. Without a <sig-dir>
# it reads the .sigs already on the mirror's release (a HUT_SKIP_LINUX
# publish); the release workflow's final publish has every package staged.
#
# Each deb that has a `.deb.sig` on the release becomes `linux-<arch>-deb`,
# each rpm with an `.rpm.sig` `linux-<arch>-rpm`, and each Arch package with a
# `.pkg.tar.zst.sig` `linux-<arch>-pacman`: the keys a deb, rpm or Arch install
# looks up (update_linux.rs). A missing .sig (that
# arch's build failed, or hasn't run) just leaves its entry out. With a
# <sig-dir>, a .sig found there is used instead of the release's copy.
#
# Reads only public download URLs — no credential.
#
# Every other field is kept as it is: "version" (the release ID) and, when
# publish-release.sh had a MARKETING, "marketing" (27.1). Given MARKETING
# itself, it also sets "marketing" (for a latest.json written before the field
# existed).
#
# Usage: scripts/latest-json-linux.sh <version> <latest.json> [sig-dir]
set -euo pipefail

VERSION="${1:?usage: scripts/latest-json-linux.sh <version> <latest.json>}"
LATEST="${2:?usage: scripts/latest-json-linux.sh <version> <latest.json> [sig-dir]}"
SIG_DIR="${3:-}"
DOWNLOADS="https://hutsonlabs.com/termhut/releases/download/v$VERSION"

have="$(jq -r .version "$LATEST")"
[[ "$have" == "$VERSION" ]] || { echo "$LATEST is for $have, not $VERSION" >&2; exit 1; }
if [[ -n "${MARKETING:-}" ]]; then
  [[ "$MARKETING" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]] || { echo "MARKETING '$MARKETING' must be 1-3 period-separated integers" >&2; exit 1; }
  jq --arg m "$MARKETING" '.marketing = $m' "$LATEST" > "$LATEST.tmp"
  mv "$LATEST.tmp" "$LATEST"
fi

# deb arch -> the updater's arch (std::env::consts::ARCH), which is also the
# rpm's
for pair in amd64:x86_64 arm64:aarch64; do
  deb_arch="${pair%%:*}" arch="${pair##*:}"
  for pkg in "deb:term.hut_${VERSION}_${deb_arch}.deb" "rpm:term.hut-${VERSION}-1.${arch}.rpm" \
             "pacman:term-hut-bin-${VERSION}-1-${arch}.pkg.tar.zst"; do
    kind="${pkg%%:*}" FILE="${pkg#*:}"
    if [[ -n "$SIG_DIR" && -s "$SIG_DIR/$FILE.sig" ]]; then
      sig="$(cat "$SIG_DIR/$FILE.sig")"
    elif ! sig="$(curl -fsL "$DOWNLOADS/$FILE.sig")"; then
      echo "==> no $FILE.sig on the release yet — linux-$arch-$kind left out"
      continue
    fi
    jq --arg key "linux-$arch-$kind" --arg sig "$sig" --arg url "$DOWNLOADS/$FILE" \
      '.platforms[$key] = {signature: $sig, url: $url}' "$LATEST" > "$LATEST.tmp"
    mv "$LATEST.tmp" "$LATEST"
    echo "==> latest.json: linux-$arch-$kind -> $FILE"
  done
done
