#!/usr/bin/env bash
# Publish a release's debs to the AUR as term-hut-bin (packaging/aur/PKGBUILD).
#
#   scripts/aur-publish.sh 26.10.1          # build + smoke-test only
#   scripts/aur-publish.sh 26.10.1 --push   # ...then push to the AUR
#
# Arch only, as a non-root user with passwordless sudo (makepkg refuses root;
# sudo installs the package's dependencies and the package itself). In CI it
# runs in an archlinux container, in the aur job of
# .github/workflows/release-linux.yml, once both debs are on the release.
#
# The package is built for this machine's arch and installed, and
# `term-hut --version` has to answer: that is the check that the bookworm-built
# binary still loads against Arch's current libraries. The checksums cover both
# arches' debs, so both have to be on the release first.
#
# The built package is left in $PKGDEST when that's set (makepkg's own
# variable), for the release: termhut-install.sh installs it on Arch while the
# AUR itself is out of reach.
#
# --push needs an SSH key registered to the AUR account that owns the package
# (in CI: the AUR_SSH_KEY secret, loaded by the workflow). The first push
# creates the package. Re-running for a version that's already up is a no-op.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="${1:?usage: scripts/aur-publish.sh <version> [--push]}"
PUSH="${2:-}"
PKG=term-hut-bin
AUR="ssh://aur@aur.archlinux.org/$PKG.git"

command -v makepkg >/dev/null || { echo "makepkg not found — this runs on Arch" >&2; exit 1; }
[[ $EUID -ne 0 ]] || { echo "makepkg won't run as root — use a regular user with sudo" >&2; exit 1; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
if [[ "$PUSH" == --push ]]; then
  # Cloning a package that doesn't exist yet gives an empty repo, which the
  # first push then creates.
  git clone -q "$AUR" "$WORK/aur"
else
  mkdir "$WORK/aur"
fi
cd "$WORK/aur"

cp "$ROOT/packaging/aur/PKGBUILD" "$ROOT/LICENSE" .
sed -i -e "s/^pkgver=.*/pkgver=$VERSION/" -e "s/^pkgrel=.*/pkgrel=1/" PKGBUILD
updpkgsums
makepkg --printsrcinfo > .SRCINFO

makepkg -sf --noconfirm
sudo pacman -U --noconfirm "${PKGDEST:-.}/$PKG-$VERSION"-1-*.pkg.tar.*
got="$(term-hut --version)"
echo "==> $got"
[[ "$got" == *"$VERSION"* ]] || { echo "installed binary reports '$got', not $VERSION" >&2; exit 1; }

[[ "$PUSH" == --push ]] || { echo "==> built and installed $PKG $VERSION (not pushed)"; exit 0; }

git add PKGBUILD .SRCINFO LICENSE
if git diff --cached --quiet; then
  echo "==> the AUR already has $PKG $VERSION — nothing to push"
  exit 0
fi
git -c user.name="Hutson Labs" -c user.email=dev@hutsonlabs.com commit -qm "$VERSION"
git push -q origin HEAD:master
echo "==> pushed $PKG $VERSION to the AUR"
