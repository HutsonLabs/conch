#!/usr/bin/env bash
# CI: the files one job stages in releases/ and uploads to the tag's Spaces
# release, so the build's check and the upload name the same list.
#
#   scripts/ci/artifacts.sh [--check] mac   <version>
#   scripts/ci/artifacts.sh [--check] linux <version> <amd64|arm64>
#   scripts/ci/artifacts.sh [--check] arch  <version> <x86_64|aarch64>
#
# Prints the paths (relative to the repo root), one per line, each signed
# package followed by its .sig. --check instead lists each with its size and
# fails if any is missing or empty.
set -euo pipefail

cd "$(dirname "$0")/../.."
CHECK=0
[[ "${1:-}" == --check ]] && { CHECK=1; shift; }
USAGE="usage: scripts/ci/artifacts.sh [--check] mac|linux|arch <version> [arch]"
KIND="${1:?$USAGE}"; VERSION="${2:?$USAGE}"; ARCH="${3:-}"

files=()
case "$KIND" in
  mac)
    files=("releases/term.hut_${VERSION}.dmg"
           "releases/term.hut_${VERSION}.app.tar.gz" "releases/term.hut_${VERSION}.app.tar.gz.sig")
    for t in x86_64-unknown-linux-musl aarch64-unknown-linux-musl aarch64-apple-darwin; do
      files+=("releases/conch-server-${CONCH_SERVER_CHANNEL:-${HUT_SERVER_CHANNEL:-stable}}-${VERSION}-$t.gz")
    done
    files+=(src-tauri/conch-server-manifest.json) ;;
  linux)
    case "$ARCH" in amd64) RPM_ARCH=x86_64 ;; arm64) RPM_ARCH=aarch64 ;; *) echo "$USAGE" >&2; exit 2 ;; esac
    DEB="releases/term.hut_${VERSION}_${ARCH}.deb"
    RPM="releases/term.hut-${VERSION}-1.${RPM_ARCH}.rpm"
    files=("$DEB" "$DEB.sig" "$RPM" "$RPM.sig") ;;
  arch)
    case "$ARCH" in x86_64|aarch64) ;; *) echo "$USAGE" >&2; exit 2 ;; esac
    PKG="releases/term-hut-bin-${VERSION}-1-${ARCH}.pkg.tar.zst"
    files=("$PKG" "$PKG.sig") ;;
  *) echo "$USAGE" >&2; exit 2 ;;
esac

if [[ $CHECK == 0 ]]; then printf '%s\n' "${files[@]}"; exit 0; fi
missing=0
for f in "${files[@]}"; do
  if [[ -s "$f" ]]; then
    printf 'ok %10s  %s\n' "$(wc -c < "$f" | tr -d ' ')" "$f"
  else
    echo "::error::missing or empty: $f"; missing=1
  fi
done
if [[ $missing == 1 ]]; then
  echo "releases/ holds:"; ls -la releases/ 2>/dev/null || echo "(no releases/)"
fi
exit "$missing"
