#!/bin/sh
# Install or update Conch on Linux with the system's own package manager:
#
#   curl -fsSL https://hutsonlabs.com/conch/releases/latest/download/conch-install.sh | sh
#
#   Debian, Ubuntu, Mint, Pop!_OS   the deb, through apt
#   Fedora, RHEL-likes              the rpm, through dnf
#   openSUSE                        the rpm, through zypper
#   Arch, Omarchy, Manjaro, Endeavour  conch-bin, through pacman
#
# Run it again to update. The deb, the rpm and the Arch package also update
# themselves from inside the app (from 26.11.10 on; an older Arch install is
# updated by this script once).
#
# Before the rename this was termhut-install.sh, and the packages term-hut
# (deb, rpm) and term-hut-bin (Arch). Every release still publishes this
# script under that name too, so the old one-liner
# (.../releases/latest/download/termhut-install.sh) runs this. The conch
# packages replace the term-hut ones when installed over them. A version from
# before the rename (CONCH_VERSION=26.12.15) is installed by its own names.
#
# The Arch package is the deb's contents repackaged by CI
# (packaging/aur/PKGBUILD, scripts/build-arch.sh) and attached to each
# release, for x86_64 and aarch64.
#
# Environment:
#   CONCH_VERSION     install this version instead of the latest (e.g. 26.10.1);
#                     TERMHUT_VERSION, its name before the rename, still works
#
# POSIX sh, not bash: it is piped into whatever `sh` the distro has.
set -eu

SITE=https://hutsonlabs.com/conch

say() { printf '==> %s\n' "$*"; }
die() { printf 'conch-install: %s\n' "$*" >&2; exit 1; }

if [ "$(id -u)" -eq 0 ]; then SUDO=; else
  command -v sudo >/dev/null || die "needs root or sudo to install a package"
  SUDO=sudo
fi
command -v curl >/dev/null || die "needs curl"
[ "$(uname -s)" = Linux ] || die "this installs the Linux packages; on macOS download the dmg"

case $(uname -m) in
  x86_64|amd64)  ARCH=x86_64  DEB_ARCH=amd64 ;;
  aarch64|arm64) ARCH=aarch64 DEB_ARCH=arm64 ;;
  *) die "unsupported architecture: $(uname -m)" ;;
esac

# The redirect target of releases/latest names the tag; no API rate limit.
VERSION=${CONCH_VERSION:-${TERMHUT_VERSION:-}}
if [ -z "$VERSION" ]; then
  url=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$SITE/releases/latest") ||
    die "can't reach hutsonlabs.com"
  VERSION=${url##*/v}
fi
DOWNLOADS="$SITE/releases/download/v$VERSION"

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
# World-readable: apt reads a local deb as its _apt sandbox user.
chmod 755 "$TMP"

# fetch NEW OLD: the package under its name, or (a release from before the
# rename) its old one; sets PKG to the one downloaded.
fetch() {
  for PKG in "$1" "$2"; do
    say "downloading $PKG"
    if curl -fL --progress-bar -o "$TMP/$PKG" "$DOWNLOADS/$PKG"; then
      chmod 644 "$TMP/$PKG"
      return 0
    fi
    [ "$PKG" = "$2" ] || say "no $1 on $VERSION's release; trying the name before the rename"
  done
  die "no $1 (or $2) on the release mirror for $VERSION"
}

# Package manager first, not /etc/os-release: derivatives name their parent
# inconsistently, but the tool on PATH is what installs the package.
if command -v pacman >/dev/null; then
  fetch "conch-bin-$VERSION-1-$ARCH.pkg.tar.zst" "term-hut-bin-$VERSION-1-$ARCH.pkg.tar.zst"
  # A local file, so pacman's LocalFileSigLevel (Optional) applies; the same
  # package from a URL would need a signature. --ask 4 answers yes to
  # removing a conflicting package, which --noconfirm alone answers no:
  # term-hut-bin, which conch-bin replaces.
  $SUDO pacman -U --needed --noconfirm --ask 4 "$TMP/$PKG"
elif command -v apt-get >/dev/null; then
  fetch "conch_${VERSION}_$DEB_ARCH.deb" "term.hut_${VERSION}_$DEB_ARCH.deb"
  $SUDO apt-get install -y "$TMP/$PKG"
elif command -v dnf >/dev/null; then
  fetch "conch-$VERSION-1.$ARCH.rpm" "term.hut-$VERSION-1.$ARCH.rpm"
  $SUDO dnf install -y "$TMP/$PKG"
elif command -v zypper >/dev/null; then
  fetch "conch-$VERSION-1.$ARCH.rpm" "term.hut-$VERSION-1.$ARCH.rpm"
  # The rpm carries the updater's signature, not an rpm GPG one.
  $SUDO zypper --non-interactive install --allow-unsigned-rpm "$TMP/$PKG"
else
  die "no apt, dnf, zypper or pacman here; the release page has a Flatpak: $SITE/releases/tag/v$VERSION"
fi

say "installed Conch $VERSION -- launch it from your app menu, or run: conch"
