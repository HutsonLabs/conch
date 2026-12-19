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
# looks up (update_linux.rs). The packages are conch_*, conch-* and
# conch-bin-*: every install, including one from before the rename (the
# term-hut deb and rpm, the term-hut-bin Arch package), reads the same keys,
# and the conch packages replace the term-hut ones when installed over them.
# A release from before the rename (re-run here) has only the old names, so
# each entry takes the new name when its .sig is there, else the old one.
# A missing .sig (that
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
DOWNLOADS="https://hutsonlabs.com/conch/releases/download/v$VERSION"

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
  for pkg in "deb:conch_${VERSION}_${deb_arch}.deb:term.hut_${VERSION}_${deb_arch}.deb" \
             "rpm:conch-${VERSION}-1.${arch}.rpm:term.hut-${VERSION}-1.${arch}.rpm" \
             "pacman:conch-bin-${VERSION}-1-${arch}.pkg.tar.zst:term-hut-bin-${VERSION}-1-${arch}.pkg.tar.zst"; do
    IFS=: read -r kind NEW OLD <<<"$pkg"
    sig="" FILE=""
    for f in "$NEW" "$OLD"; do
      if [[ -n "$SIG_DIR" && -s "$SIG_DIR/$f.sig" ]]; then
        sig="$(cat "$SIG_DIR/$f.sig")" FILE="$f"; break
      fi
    done
    if [[ -z "$FILE" ]]; then
      for f in "$NEW" "$OLD"; do
        if sig="$(curl -fsL "$DOWNLOADS/$f.sig")"; then FILE="$f"; break; fi
      done
    fi
    if [[ -z "$FILE" ]]; then
      echo "==> no $NEW.sig on the release yet — linux-$arch-$kind left out"
      continue
    fi
    jq --arg key "linux-$arch-$kind" --arg sig "$sig" --arg url "$DOWNLOADS/$FILE" \
      '.platforms[$key] = {signature: $sig, url: $url}' "$LATEST" > "$LATEST.tmp"
    mv "$LATEST.tmp" "$LATEST"
    echo "==> latest.json: linux-$arch-$kind -> $FILE"
  done
done
