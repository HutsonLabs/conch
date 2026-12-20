#!/usr/bin/env bash
# Build this machine's Arch package, conch-bin for x86_64 or aarch64, from
# the debs scripts/build-linux.sh staged in releases/, and stage it there
# beside them. publish-release.sh uploads both arches'; conch-install.sh
# installs the one for the machine's arch with pacman.
#
#   scripts/build-arch.sh 26.11.7
#
# Runs scripts/aur-publish.sh (build, install, `conch --version`; no AUR
# push) natively, in an Arch Linux container of this machine's arch
# (scripts/arch-image.sh: archlinux:base, or Arch Linux ARM on aarch64): the
# release workflow runs it on the linux-amd64 runner (10.0.0.2) for x86_64 and the
# linux-arm64 runner (the M4 mini) for aarch64, so each package is installed
# and run on an Arch of the arch it's for. Both debs
# must be in releases/: the PKGBUILD's checksums cover both arches.
#
# The package is signed with the updater key (<pkg>.sig, as build-linux.sh's
# bundler signs the debs and rpms): latest.json's linux-<arch>-pacman entry
# carries it, and an Arch install updates itself with it (update_linux.rs).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "$ROOT/scripts/lib/runner-only.sh"
VERSION="${1:?usage: scripts/build-arch.sh <version>}"
# The bun the signer runs on (kit sync pins it from .workflows/ui.yml).
BUN_VERSION=1.4.2

case "$(uname -m)" in
  x86_64|amd64)  ARCH=x86_64;  BUN_PKG=bun-linux-x64 ;;
  arm64|aarch64) ARCH=aarch64; BUN_PKG=bun-linux-aarch64 ;;
  *) echo "no Arch package for $(uname -m)" >&2; exit 1 ;;
esac
for a in amd64 arm64; do
  deb="$ROOT/releases/conch_${VERSION}_$a.deb"
  [[ -s "$deb" ]] || { echo "$deb not found — run scripts/build-linux.sh $VERSION first (both arches)" >&2; exit 1; }
done

# The engine, as scripts/build-linux.sh picks it: docker when its daemon
# answers (both runners), else Apple's `container` (the mini's own shell).
if command -v docker >/dev/null && docker info >/dev/null 2>&1; then
  RUN=(docker run)
  [[ -z "${SPACES_JOB_NETWORK:-}" ]] || RUN+=(--network "$SPACES_JOB_NETWORK")
elif command -v container >/dev/null; then
  container system start >/dev/null 2>&1 || true
  RUN=(container run -c 8 -m 16G)
else
  echo "neither docker nor Apple's container is available — the Arch packages are release artifacts" >&2; exit 1
fi
if [[ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]]; then
  TAURI_SIGNING_PRIVATE_KEY="$(security find-generic-password -s term.hut-updater-key -w 2>/dev/null)" \
    || { echo "no TAURI_SIGNING_PRIVATE_KEY and no term.hut-updater-key in the keychain — an unsigned Arch package can't be updated to" >&2; exit 1; }
fi
export TAURI_SIGNING_PRIVATE_KEY

IMAGE="$("$ROOT/scripts/arch-image.sh")"
echo "==> building conch-bin $VERSION ($ARCH) in $IMAGE"

OUT="$(mktemp -d "${TMPDIR:-/tmp}/th-arch.XXXXXX")"
trap 'rm -rf "$OUT"' EXIT

# makepkg refuses root, so a builder user with passwordless sudo runs it, on
# a copy of what it needs (the mount is read-only and root's). The system is
# brought up to date first, as an Arch user's would be. pacman's sandbox is
# off: it fails under some container runtimes (seccomp EINVAL).
"${RUN[@]}" --rm \
  -e TAURI_SIGNING_PRIVATE_KEY -e BUN_VERSION="$BUN_VERSION" -e BUN_PKG="$BUN_PKG" -e ARCH="$ARCH" \
  -v "$ROOT":/work:ro -v "$OUT":/out "$IMAGE" bash -euc '
    V=$1
    pacman-key --init >/dev/null 2>&1 || true
    grep -q "^DisableSandbox" /etc/pacman.conf || sed -i "/^\[options\]/a DisableSandbox" /etc/pacman.conf
    pacman -Syu --noconfirm --needed base-devel pacman-contrib file sudo >/tmp/pacman.log 2>&1 \
      || { tail -30 /tmp/pacman.log; exit 1; }
    id builder >/dev/null 2>&1 || useradd -m builder
    echo "builder ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/builder
    S=/home/builder/src
    mkdir -p $S/scripts $S/packaging $S/debs /pkgdest
    cp /work/scripts/aur-publish.sh $S/scripts/
    cp -r /work/packaging/aur $S/packaging/
    cp /work/LICENSE $S/
    cp /work/releases/conch_${V}_amd64.deb /work/releases/conch_${V}_arm64.deb $S/debs/
    chown -R builder $S /pkgdest
    su builder -c "AUR_DEBS=$S/debs AUR_ARCHES=$ARCH PKGDEST=/pkgdest $S/scripts/aur-publish.sh $V"
    cp /pkgdest/conch-bin-$V-1-$ARCH.pkg.tar.zst /out/
    # The package carries what the deb did: kit and the Claude Code mods
    # (src-tauri/src/claude_mods.rs copies them from /usr/lib/conch/claude-mods).
    for f in usr/lib/conch/kit usr/lib/conch/claude-mods/.claude-plugin/marketplace.json usr/bin/conch; do
      bsdtar -tf /out/conch-bin-$V-1-$ARCH.pkg.tar.zst | grep -qx "$f" || { echo "the Arch package has no /$f"; exit 1; }
    done
    # bun, pinned, from the npm registry (as build-linux.sh gets it), for the
    # tauri CLI signer: the same minisign signature the bundler gives a deb.
    curl -fsSL --retry 3 "https://registry.npmjs.org/@oven/$BUN_PKG/-/$BUN_PKG-$BUN_VERSION.tgz" | tar -xzf - -C /tmp
    install -m 755 /tmp/package/bin/bun /usr/local/bin/bun
    cd /tmp
    bun x @tauri-apps/cli signer sign -p "" /out/conch-bin-$V-1-$ARCH.pkg.tar.zst >/dev/null
  ' _ "$VERSION"

f="conch-bin-$VERSION-1-$ARCH.pkg.tar.zst"
for g in "$f" "$f.sig"; do
  [[ -s "$OUT/$g" ]] || { echo "$g was not produced" >&2; exit 1; }
  cp "$OUT/$g" "$ROOT/releases/"
done
echo "==> staged releases/$f (+ .sig)"
