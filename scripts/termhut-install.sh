#!/bin/sh
# Install or update term.hut on Linux with the system's own package manager:
#
#   curl -fsSL https://github.com/HutsonLabs/termhut.hutsonlabs.com/releases/latest/download/termhut-install.sh | sh
#
#   Debian, Ubuntu, Mint, Pop!_OS   the deb, through apt
#   Fedora, RHEL-likes              the rpm, through dnf
#   openSUSE                        the rpm, through zypper
#   Arch, Omarchy, Manjaro, Endeavour  term-hut-bin, through pacman
#
# Run it again to update. The deb and the rpm also update themselves from
# inside the app; the Arch package is updated by this script.
#
# The Arch package is the deb's contents repackaged by CI
# (packaging/aur/PKGBUILD, scripts/aur-publish.sh) and attached to each
# release. It is x86_64 only -- an aarch64 Arch install gets the Flatpak.
#
# Environment:
#   TERMHUT_VERSION   install this version instead of the latest (e.g. 26.10.1)
#
# POSIX sh, not bash: it is piped into whatever `sh` the distro has.
set -eu

MIRROR=HutsonLabs/termhut.hutsonlabs.com

say() { printf '==> %s\n' "$*"; }
die() { printf 'termhut-install: %s\n' "$*" >&2; exit 1; }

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
if [ -n "${TERMHUT_VERSION:-}" ]; then
  VERSION=$TERMHUT_VERSION
else
  url=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$MIRROR/releases/latest") ||
    die "can't reach github.com"
  VERSION=${url##*/v}
fi
DOWNLOADS="https://github.com/$MIRROR/releases/download/v$VERSION"

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
# World-readable: apt reads a local deb as its _apt sandbox user.
chmod 755 "$TMP"

fetch() {
  say "downloading $1"
  curl -fL --progress-bar -o "$TMP/$1" "$DOWNLOADS/$1" ||
    die "no $1 on the release mirror for $VERSION"
  chmod 644 "$TMP/$1"
}

# Package manager first, not /etc/os-release: derivatives name their parent
# inconsistently, but the tool on PATH is what installs the package.
if command -v pacman >/dev/null; then
  [ "$ARCH" = x86_64 ] || die "the Arch package is x86_64 only; use the Flatpak from the release page"
  PKG="term-hut-bin-$VERSION-1-x86_64.pkg.tar.zst"
  fetch "$PKG"
  # A local file, so pacman's LocalFileSigLevel (Optional) applies; the same
  # package from a URL would need a signature.
  $SUDO pacman -U --needed --noconfirm "$TMP/$PKG"
elif command -v apt-get >/dev/null; then
  PKG="term.hut_${VERSION}_$DEB_ARCH.deb"
  fetch "$PKG"
  $SUDO apt-get install -y "$TMP/$PKG"
elif command -v dnf >/dev/null; then
  PKG="term.hut-$VERSION-1.$ARCH.rpm"
  fetch "$PKG"
  $SUDO dnf install -y "$TMP/$PKG"
elif command -v zypper >/dev/null; then
  PKG="term.hut-$VERSION-1.$ARCH.rpm"
  fetch "$PKG"
  # The rpm carries the updater's signature, not an rpm GPG one.
  $SUDO zypper --non-interactive install --allow-unsigned-rpm "$TMP/$PKG"
else
  die "no apt, dnf, zypper or pacman here; the release page has a Flatpak: https://github.com/$MIRROR/releases/tag/v$VERSION"
fi

say "installed term.hut $VERSION -- launch it from your app menu, or run: term-hut"
