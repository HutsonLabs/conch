#!/usr/bin/env bash
# Build the Arch packages, term-hut-bin for x86_64 and aarch64, from the debs
# scripts/build-linux.sh staged in releases/, and stage them there beside
# them. publish-release.sh uploads them; termhut-install.sh installs the one
# for the machine's arch with pacman.
#
#   scripts/build-arch.sh 26.11.7
#
# Runs scripts/aur-publish.sh (build and smoke-test, no AUR push) in an
# archlinux container, which exists for amd64 only: so this runs on an amd64
# host (the linux-amd64 runner, 10.1.2.5), the aarch64 package is the arm64
# deb repackaged there, and only the x86_64 one is installed and run.
#
# Each package is signed with the updater key (<pkg>.sig, as build-linux.sh's
# bundler signs the debs and rpms): latest.json's linux-<arch>-pacman entry
# carries it, and an Arch install updates itself with it (update_linux.rs).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "$ROOT/scripts/lib/runner-only.sh"
VERSION="${1:?usage: scripts/build-arch.sh <version>}"
# The bun the signer runs on (kit sync pins it from .workflows/ui.yml).
BUN_VERSION=1.4.2

case "$(uname -m)" in
  x86_64|amd64) ;;
  *) echo "the archlinux image is amd64 only — run this on an amd64 host, not $(uname -m)" >&2; exit 1 ;;
esac
for a in amd64 arm64; do
  deb="$ROOT/releases/term.hut_${VERSION}_$a.deb"
  [[ -s "$deb" ]] || { echo "$deb not found — run scripts/build-linux.sh $VERSION first" >&2; exit 1; }
done
command -v docker >/dev/null && docker info >/dev/null 2>&1 \
  || { echo "docker isn't answering — the Arch packages are release artifacts" >&2; exit 1; }
if [[ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]]; then
  TAURI_SIGNING_PRIVATE_KEY="$(security find-generic-password -s term.hut-updater-key -w 2>/dev/null)" \
    || { echo "no TAURI_SIGNING_PRIVATE_KEY and no term.hut-updater-key in the keychain — an unsigned Arch package can't be updated to" >&2; exit 1; }
fi
export TAURI_SIGNING_PRIVATE_KEY
NET=()
[[ -z "${SPACES_JOB_NETWORK:-}" ]] || NET=(--network "$SPACES_JOB_NETWORK")

OUT="$(mktemp -d "${TMPDIR:-/tmp}/th-arch.XXXXXX")"
trap 'rm -rf "$OUT"' EXIT

# makepkg refuses root, so a builder user with passwordless sudo runs it, on
# a copy of what it needs (the mount is read-only and root's). pacman's
# syscall sandbox doesn't survive some container runtimes (seccomp EINVAL).
docker run --rm --platform linux/amd64 "${NET[@]}" \
  -e TAURI_SIGNING_PRIVATE_KEY -e BUN_VERSION="$BUN_VERSION" \
  -v "$ROOT":/work:ro -v "$OUT":/out archlinux:latest bash -euc '
    V=$1
    sed -i "s/^#DisableSandboxSyscalls/DisableSandboxSyscalls/" /etc/pacman.conf
    pacman -Syu --noconfirm --needed base-devel pacman-contrib file sudo >/tmp/pacman.log 2>&1 \
      || { tail -30 /tmp/pacman.log; exit 1; }
    useradd -m builder
    echo "builder ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/builder
    S=/home/builder/src
    mkdir -p $S/scripts $S/packaging $S/debs /pkgdest
    cp /work/scripts/aur-publish.sh $S/scripts/
    cp -r /work/packaging/aur $S/packaging/
    cp /work/LICENSE $S/
    cp /work/releases/term.hut_${V}_amd64.deb /work/releases/term.hut_${V}_arm64.deb $S/debs/
    chown -R builder $S /pkgdest
    su builder -c "AUR_DEBS=$S/debs AUR_ARCHES=\"x86_64 aarch64\" PKGDEST=/pkgdest $S/scripts/aur-publish.sh $V"
    cp /pkgdest/term-hut-bin-$V-1-*.pkg.tar.zst /out/
    # bun, pinned, from the npm registry (as build-linux.sh gets it), for the
    # tauri CLI signer: the same minisign signature the bundler gives a deb.
    curl -fsSL --retry 3 "https://registry.npmjs.org/@oven/bun-linux-x64/-/bun-linux-x64-$BUN_VERSION.tgz" | tar -xzf - -C /tmp
    install -m 755 /tmp/package/bin/bun /usr/local/bin/bun
    cd /tmp
    for f in /out/term-hut-bin-$V-1-*.pkg.tar.zst; do
      bun x @tauri-apps/cli signer sign -p "" "$f" >/dev/null
    done
  ' _ "$VERSION"

for a in x86_64 aarch64; do
  f="term-hut-bin-$VERSION-1-$a.pkg.tar.zst"
  for g in "$f" "$f.sig"; do
    [[ -s "$OUT/$g" ]] || { echo "$g was not produced" >&2; exit 1; }
    cp "$OUT/$g" "$ROOT/releases/"
  done
  echo "==> staged releases/$f (+ .sig)"
done
