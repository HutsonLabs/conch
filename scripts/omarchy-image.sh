#!/usr/bin/env bash
# Make sure this machine's container engine has an Omarchy image of its own
# arch, and print its name. scripts/build-arch.sh builds and smoke-tests the
# Arch packages in it: x86_64 on the linux-amd64 runner (10.1.2.5), aarch64 on
# the linux-arm64 runner (the M4 mini, Apple `container`).
#
#   scripts/omarchy-image.sh            # prints term-hut-omarchy:<version>
#
# Omarchy publishes no container image, only installer ISOs (iso.omarchy.org,
# omarchy-<version>-{x86,aarch64}.iso; source releases at
# github.com/omacom/omarchy/releases). Each ISO carries the installed system
# as a btrfs image, arch/<arch>/omarchy-root.img.zst, beside its sha256. The
# image is that root, unchanged but for what a container can't use:
#
#   - the ISO is downloaded, the root image pulled out of it and checked
#     against the ISO's own sha256;
#   - `btrfs restore` (owners, modes, xattrs, symlinks; no mount, so no
#     privileges) copies its root subvolume out, in a throwaway alpine
#     container;
#   - snapshot and bootloader pacman hooks (snap-pac, limine) are removed, the
#     kernels are held back (IgnorePkg), pacman's syscall sandbox is off (it
#     fails under some container runtimes, seccomp EINVAL), and
#     /etc/resolv.conf is a plain file for the engine to fill in;
#   - the result is imported (FROM scratch, ADD) as term-hut-omarchy:<version>.
#
# Done once per engine: an image that's already there is reused. Needs ~20 GB
# free while it builds (the ISO, the root image, the restored tree and its
# tarball) under /var/tmp (OMARCHY_WORKDIR), all removed after.
# OMARCHY_VERSION picks another release.
set -euo pipefail

OMARCHY_VERSION="${OMARCHY_VERSION:-4.5.0}"
IMAGE="term-hut-omarchy:$OMARCHY_VERSION"

case "$(uname -m)" in
  x86_64|amd64)  ISO_ARCH=x86;     ARCH=x86_64;  PLATFORM=linux/amd64 ;;
  arm64|aarch64) ISO_ARCH=aarch64; ARCH=aarch64; PLATFORM=linux/arm64 ;;
  *) echo "no Omarchy ISO for $(uname -m)" >&2; exit 1 ;;
esac
ISO_URL="https://iso.omarchy.org/omarchy-$OMARCHY_VERSION-$ISO_ARCH.iso"

# The engine, as scripts/build-linux.sh picks it: docker when its daemon
# answers (both runners), else Apple's `container` (the mini's own shell).
if command -v docker >/dev/null && docker info >/dev/null 2>&1; then
  CLI=(docker)
  RUN=(docker run)
  [[ -z "${SPACES_JOB_NETWORK:-}" ]] || RUN+=(--network "$SPACES_JOB_NETWORK")
elif command -v container >/dev/null; then
  container system start >/dev/null 2>&1 || true
  CLI=(container)
  RUN=(container run -c 8 -m 16G)
else
  echo "neither docker nor Apple's container is available" >&2; exit 1
fi

if "${CLI[@]}" image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "$IMAGE"
  exit 0
fi

echo "==> building $IMAGE from $ISO_URL" >&2
# On disk, not $TMPDIR: the spacer runner containers mount /tmp as a tmpfs
# (8 GB on the mini, 31 GB on 10.1.2.5), too small for the ~20 GB unpack.
WORK="$(mktemp -d "${OMARCHY_WORKDIR:-/var/tmp}/th-omarchy.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

"${RUN[@]}" --rm --platform "$PLATFORM" -v "$WORK":/w alpine:3 sh -euc '
  URL=$1 A=$2
  apk add --no-cache curl libarchive-tools zstd btrfs-progs >/dev/null
  cd /w
  curl -fL --retry 3 --retry-delay 5 -sS -o omarchy.iso "$URL"
  bsdtar -xf omarchy.iso "arch/$A/omarchy-root.img.zst" "arch/$A/omarchy-root.img.zst.sha256"
  rm omarchy.iso
  (cd "arch/$A" && sha256sum -c omarchy-root.img.zst.sha256 >&2)
  zstd -dq --rm "arch/$A/omarchy-root.img.zst" -o root.img
  rm -rf arch
  mkdir tree
  btrfs restore -s -x -m -S root.img tree >/dev/null
  rm root.img
  # Omarchy installs into an @ subvolume; an image without one is its root.
  R=tree; [ -d tree/@/etc ] && R=tree/@
  [ -x "$R/usr/bin/pacman" ] || { echo "no pacman in the restored root" >&2; ls "$R" >&2; exit 1; }
  rm -f "$R"/usr/share/libalpm/hooks/*snap-pac* "$R"/usr/share/libalpm/hooks/*limine* \
        "$R"/etc/pacman.d/hooks/*snap-pac* "$R"/etc/pacman.d/hooks/*limine*
  sed -i "s/^#DisableSandboxSyscalls/DisableSandboxSyscalls/" "$R/etc/pacman.conf"
  awk "{ print } /^\[options\]/ { print \"IgnorePkg = linux-omarchy* linux-t2* linux linux-headers\" }" \
    "$R/etc/pacman.conf" > pacman.conf && cat pacman.conf > "$R/etc/pacman.conf" && rm pacman.conf
  rm -f "$R/etc/resolv.conf" && : > "$R/etc/resolv.conf"
  tar -C "$R" --numeric-owner --xattrs -cf rootfs.tar .
  rm -rf tree
' _ "$ISO_URL" "$ARCH"

printf 'FROM scratch\nADD rootfs.tar /\nCMD ["/bin/bash"]\n' > "$WORK/Dockerfile"
"${CLI[@]}" build --platform "$PLATFORM" -t "$IMAGE" "$WORK" >&2
echo "$IMAGE"
