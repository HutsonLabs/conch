#!/usr/bin/env bash
# Publish a release's debs to the AUR as conch-bin (packaging/aur/PKGBUILD).
# Before the rename it was term-hut-bin, which conch-bin replaces.
#
#   scripts/aur-publish.sh 26.10.1          # build + smoke-test only
#   scripts/aur-publish.sh 26.10.1 --push   # ...then push to the AUR
#
# Arch only, as a non-root user with passwordless sudo (makepkg refuses root;
# sudo installs the package's dependencies and the package itself). The
# release workflow runs it through scripts/build-arch.sh, in an Arch Linux container
# (scripts/arch-image.sh) on each arch's own runner, once both arches' debs
# are built.
#
# AUR_ARCHES (default: this machine's) names the pacman arches to build, of
# x86_64 and aarch64. Each is the release deb repackaged, nothing compiled, so
# a foreign arch builds here too (CARCH overridden, its dependencies not
# installed). The package for this machine's arch is installed, and
# `conch --version` has to answer (and `term-hut --version`, the old name
# the package keeps): that is the check that the bookworm-built binary still
# loads against Arch's current libraries.
#
# The checksums cover both arches' debs. They come from AUR_DEBS, a directory
# holding conch_<version>_{amd64,arm64}.deb, when that's set, else from the
# release, so both have to be there first.
#
# The built packages are left in $PKGDEST when that's set (makepkg's own
# variable), for the release: conch-install.sh installs them on Arch while
# the AUR itself is out of reach.
#
# --push needs an SSH key registered to the AUR account that owns the package
# (in CI: the AUR_SSH_KEY secret, loaded by the workflow). The first push
# creates the package. Re-running for a version that's already up is a no-op.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="${1:?usage: scripts/aur-publish.sh <version> [--push]}"
PUSH="${2:-}"
PKG=conch-bin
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
# makepkg uses a source already in the build dir instead of downloading it.
if [[ -n "${AUR_DEBS:-}" ]]; then
  for a in amd64 arm64; do cp "$AUR_DEBS/conch_${VERSION}_$a.deb" .; done
fi
updpkgsums
makepkg --printsrcinfo > .SRCINFO

# The release ships .pkg.tar.zst; Arch Linux ARM's makepkg.conf defaults to .xz.
export PKGEXT=.pkg.tar.zst
NATIVE="$(uname -m)"
ARCHES="${AUR_ARCHES:-$NATIVE}"
for a in $ARCHES; do
  case "$a" in x86_64|aarch64) ;; *) echo "unsupported pacman arch: $a" >&2; exit 1 ;; esac
  if [[ "$a" == "$NATIVE" ]]; then
    makepkg -sf --noconfirm
  else
    # CARCH is one of the variables makepkg lets the environment override.
    CARCH="$a" makepkg -df --noconfirm
  fi
  built="${PKGDEST:-$PWD}/$PKG-$VERSION-1-$a.pkg.tar.zst"
  [[ -s "$built" ]] || { echo "$built was not produced" >&2; exit 1; }
  # A package that claims one arch and carries the other's binary is worse
  # than none.
  # -S: file's own seccomp sandbox kills it (SIGSYS) reading a pipe in some
  # container runtimes (file 5.48 under Apple container).
  bin="$(bsdtar -xOf "$built" usr/bin/conch | file -S -b -)"
  case "$a:$bin" in
    x86_64:*x86-64*|aarch64:*aarch64*) echo "==> $(basename "$built"): $bin" ;;
    *) echo "$(basename "$built") carries the wrong binary: $bin" >&2; exit 1 ;;
  esac
done

[[ " $ARCHES " == *" $NATIVE "* ]] \
  || { echo "==> built $PKG $VERSION for $ARCHES (none native: not installed, not pushed)"; exit 0; }
# --ask 4: yes to removing a conflicting term-hut-bin, which --noconfirm
# alone answers no (a builder that had the old package).
sudo pacman -U --noconfirm --ask 4 "${PKGDEST:-.}/$PKG-$VERSION-1-$NATIVE.pkg.tar.zst"
for exe in conch term-hut; do
  got="$($exe --version)"
  echo "==> $exe: $got"
  [[ "$got" == *"$VERSION"* ]] || { echo "installed $exe reports '$got', not $VERSION" >&2; exit 1; }
done

[[ "$PUSH" == --push ]] || { echo "==> built and installed $PKG $VERSION (not pushed)"; exit 0; }

git add PKGBUILD .SRCINFO LICENSE
if git diff --cached --quiet; then
  echo "==> the AUR already has $PKG $VERSION — nothing to push"
  exit 0
fi
git -c user.name="Hutson Labs" -c user.email=dev@hutsonlabs.com commit -qm "$VERSION"
git push -q origin HEAD:master
echo "==> pushed $PKG $VERSION to the AUR"
