#!/usr/bin/env bash
# Make sure this machine's container engine has an Arch Linux image of its own
# arch, and print its name. scripts/build-arch.sh builds and smoke-tests the
# Arch packages in it: x86_64 on the linux-amd64 runner (10.1.2.5), aarch64 on
# the linux-arm64 runner (the M4 mini, Apple `container`).
#
#   scripts/arch-image.sh            # prints the image name
#
#   x86_64   archlinux:base, Arch's official image (pulled when missing).
#   aarch64  Arch has no official aarch64 image; Arch Linux ARM publishes its
#            root file system as a tarball (ArchLinuxARM-aarch64-latest.tar.gz,
#            checked against its .md5), imported FROM scratch as
#            term-hut-archlinuxarm:base, with the kernel and firmware removed
#            (a container boots none) and its keyring populated.
#
# Done once per engine: an image that's already there is reused. build-arch.sh
# brings it up to date (pacman -Syu) on every build, so it never goes stale.
set -euo pipefail

ALARM_URL="${ALARM_URL:-http://os.archlinuxarm.org/os/ArchLinuxARM-aarch64-latest.tar.gz}"

case "$(uname -m)" in
  x86_64|amd64)  ARCH=x86_64;  PLATFORM=linux/amd64; IMAGE=archlinux:base ;;
  arm64|aarch64) ARCH=aarch64; PLATFORM=linux/arm64; IMAGE=term-hut-archlinuxarm:base ;;
  *) echo "no Arch Linux image for $(uname -m)" >&2; exit 1 ;;
esac

# The engine, as scripts/build-linux.sh picks it: docker when its daemon
# answers (both runners), else Apple's `container` (the mini's own shell).
if command -v docker >/dev/null && docker info >/dev/null 2>&1; then
  CLI=(docker)
  BUILD=(docker build)
  [[ -z "${SPACES_JOB_NETWORK:-}" ]] || BUILD+=(--network "$SPACES_JOB_NETWORK")
elif command -v container >/dev/null; then
  container system start >/dev/null 2>&1 || true
  CLI=(container)
  BUILD=(container build)
else
  echo "neither docker nor Apple's container is available" >&2; exit 1
fi

if "${CLI[@]}" image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "$IMAGE"
  exit 0
fi

if [[ "$ARCH" == x86_64 ]]; then
  echo "==> pulling $IMAGE" >&2
  "${CLI[@]}" image pull --platform "$PLATFORM" "$IMAGE" >&2
  echo "$IMAGE"
  exit 0
fi

echo "==> building $IMAGE from $ALARM_URL" >&2
# On disk, not $TMPDIR: the spacer runner containers mount /tmp as a tmpfs.
WORK="$(mktemp -d "${ARCH_IMAGE_WORKDIR:-/var/tmp}/th-alarm.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
curl -fL --retry 3 --retry-delay 5 -sS -o "$WORK/rootfs.tar.gz" "$ALARM_URL"
curl -fL --retry 3 --retry-delay 5 -sS -o "$WORK/rootfs.tar.gz.md5" "$ALARM_URL.md5"
want="$(cut -d' ' -f1 "$WORK/rootfs.tar.gz.md5")"
got="$( (md5sum "$WORK/rootfs.tar.gz" 2>/dev/null || md5 -r "$WORK/rootfs.tar.gz") | cut -d' ' -f1)"
[[ "$got" == "$want" ]] || { echo "rootfs.tar.gz md5 $got, expected $want" >&2; exit 1; }

# ADD unpacks the tarball. The engine bind-mounts its own /etc/resolv.conf
# over the rootfs's (a systemd-resolved symlink) for every RUN and container.
cat > "$WORK/Dockerfile" <<'EOF'
FROM scratch
ADD rootfs.tar.gz /
RUN pacman-key --init && pacman-key --populate archlinuxarm
RUN { pacman -Rdd --noconfirm linux-aarch64 linux-firmware || true; } \
 && rm -rf /boot/* /usr/lib/modules/* /var/cache/pacman/pkg/*
CMD ["/bin/bash"]
EOF
"${BUILD[@]}" --platform "$PLATFORM" -t "$IMAGE" "$WORK" >&2
echo "$IMAGE"
