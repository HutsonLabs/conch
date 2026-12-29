#!/usr/bin/env bash
# Build the linux debs and rpms, signed for the in-place updater, in docker,
# and stage them with their .sigs in releases/, as conch_<v>_<arch>.deb and
# conch-<v>-1.<arch>.rpm. The package is conch (its binary /usr/bin/conch,
# /usr/bin/term-hut a script that runs it); it replaces term-hut, its name
# before the rename (src-tauri/tauri.linux.conf.json), so an older install's
# updater moves over to it. release.sh runs this after the
# dmg for both arches; .workflows/release.yml runs it once per arch on the
# linux-amd64 (10.0.0.2) and linux-arm64 (the M4 mini) runners, natively.
# publish-release.sh uploads what it staged and names the packages in
# latest.json.
#   scripts/build-linux.sh 26.10.17            # both arches
#   scripts/build-linux.sh 26.10.17 amd64      # one
#
# Each arch builds in a rust:1.99.1-bookworm container of the host's own platform:
# natively when the host matches, and amd64 cross-compiled from an arm64 host
# (an Apple Silicon Mac building both). amd64 under qemu does not work — bun
# aborts and the tauri CLI panics — and arm64 from an amd64 host isn't
# supported. Bookworm sets the glibc floor at 2.36, so the debs start on
# Debian 12 / Ubuntu 22.04.
#
# The repo is tar-copied into the container rather than built in a bind mount:
# target dirs under docker's virtiofs produce files the bundler (and later even
# `rm`) can't touch. The cargo registry and each arch's target dir live in
# named volumes (th-cargo-<host arch>, th-target-<arch>), so only our own
# crates rebuild between releases. For a native build in docker, the system
# packages and bun are kept too, as the image conch-linux-build (deps_image).
#
# Signing key: TAURI_SIGNING_PRIVATE_KEY if set (the release workflow's secret on the
# linux runners), else the login keychain's term.hut-updater-key (the private
# half of tauri.conf.json's pubkey; its password is empty).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
source "$ROOT/scripts/lib/runner-only.sh"
USAGE="usage: scripts/build-linux.sh <version> [amd64|arm64]"
# The bun the build uses; .workflows/ui.yml's BUN_VERSION is the source (kit sync).
BUN_VERSION=1.4.2
VERSION="${1:?$USAGE}"
ARCHES="${2:-amd64 arm64}"
case "$(uname -m)" in
  x86_64|amd64)  HOST=amd64 ;;
  arm64|aarch64) HOST=arm64 ;;
  *) echo "unsupported build host: $(uname -m)" >&2; exit 1 ;;
esac
for a in $ARCHES; do
  case "$a" in
    "$HOST") ;;
    amd64) ;; # cross-compiled from arm64
    arm64) echo "arm64 packages build on an arm64 host (the linux-arm64 runner or a Mac), not $HOST" >&2; exit 1 ;;
    *) echo "$USAGE" >&2; exit 1 ;;
  esac
done

# The engine: docker when its daemon answers, else Apple's `container` (what
# the m4mini-linux spacer runner runs in; Docker Desktop is optional). It
# takes the same flags but defaults to 1 GB, which no rust build survives,
# and doesn't create named volumes on first use.
if command -v docker >/dev/null && docker info >/dev/null 2>&1; then
  ENGINE=(docker run)
  # A spacer runner's own engine may have no bridge network (the mini's, in
  # Apple's container); its image says which network job containers use.
  [[ -z "${SPACES_JOB_NETWORK:-}" ]] || ENGINE+=(--network "$SPACES_JOB_NETWORK")
elif command -v container >/dev/null; then
  container system start >/dev/null 2>&1 || true
  for v in "th-cargo-$HOST" th-target-arm64 th-target-amd64; do
    container volume inspect "$v" >/dev/null 2>&1 || container volume create "$v" >/dev/null
  done
  ENGINE=(container run -c 8 -m 16G)
else
  echo "neither docker nor Apple's container is available — the linux packages are required release artifacts" >&2; exit 1
fi
if [[ -z "${TAURI_SIGNING_PRIVATE_KEY:-}" ]]; then
  TAURI_SIGNING_PRIVATE_KEY="$(security find-generic-password -s term.hut-updater-key -w 2>/dev/null)" \
    || { echo "no TAURI_SIGNING_PRIVATE_KEY and no term.hut-updater-key in the keychain — unsigned packages can't be updated to" >&2; exit 1; }
fi
export TAURI_SIGNING_PRIVATE_KEY

OUT="$(mktemp -d "${TMPDIR:-/tmp}/th-linux.XXXXXX")"
trap 'rm -rf "$OUT"' EXIT

RUST_IMAGE=rust:1.99.1-bookworm

# The system deps (as :<arch> for a cross build) and bun, on $RUST_IMAGE. $1 is
# the deb arch, $2 the rust target ("" = native).
DEPS='
  set -e
  ARCH=$1 TARGET=$2
  apt-get update -qq >/dev/null
  if [ -n "$TARGET" ]; then
    dpkg --add-architecture "$ARCH"
    apt-get update -qq >/dev/null
    # The -dev libs pull gobject-introspection:amd64, a code generator that
    # cannot co-install with the native python3; linking never runs it, so a
    # stub package stands in for it.
    GI=$(apt-cache show gobject-introspection:$ARCH | sed -n "s/^Version: //p" | head -1)
    mkdir -p /tmp/gi/DEBIAN
    printf "Package: gobject-introspection\nVersion: %s\nArchitecture: %s\nMulti-Arch: foreign\nMaintainer: stub <stub@localhost>\nDescription: stub\n" "$GI" "$ARCH" > /tmp/gi/DEBIAN/control
    dpkg-deb --build /tmp/gi /tmp/gi.deb >/dev/null && dpkg -i /tmp/gi.deb >/dev/null
    S=":$ARCH" CROSS="gcc-x86-64-linux-gnu g++-x86-64-linux-gnu libc6-dev-amd64-cross"
  else
    S="" CROSS=""
  fi
  apt-get install -y -qq --no-install-recommends $CROSS \
    libwebkit2gtk-4.1-dev$S libgtk-3-dev$S libayatana-appindicator3-dev$S librsvg2-dev$S \
    libxdo-dev$S libssl-dev$S file wget curl unzip xdg-utils rpm >/tmp/apt.log 2>&1 \
    || { tail -30 /tmp/apt.log; exit 1; }
  # bun, pinned, from the npm registry: bun.sh/install fetches GitHub release
  # assets, which have failed the amd64 build with a 504.
  case "$(uname -m)" in x86_64) BP=bun-linux-x64 ;; *) BP=bun-linux-aarch64 ;; esac
  curl -fsSL --connect-timeout 10 --retry 5 --retry-all-errors -o /tmp/bun.tgz "https://registry.npmjs.org/@oven/$BP/-/$BP-$BUN_VERSION.tgz"
  tar -xzf /tmp/bun.tgz -C /tmp
  install -m 755 /tmp/package/bin/bun /usr/local/bin/bun
  touch /etc/conch-linux-build
'

# $RUST_IMAGE with DEPS in it, made when this engine has none for this week and
# this recipe; prints its name. Installing them for each release took the
# linux-amd64 runner, whose disk is slow, about 3 of its 15 minutes. Weekly, so
# they keep up with Debian; older ones are removed.
deps_image() { # <deb arch>
  local ctx="$OUT/deps" tag img net=()
  mkdir -p "$ctx"
  printf '%s' "$DEPS" > "$ctx/deps.sh"
  printf 'FROM %s\nCOPY deps.sh /tmp/deps.sh\nRUN BUN_VERSION=%s bash /tmp/deps.sh %s "" && rm -rf /var/lib/apt/lists/* /tmp/deps.sh /tmp/bun.tgz /tmp/package\n' \
    "$RUST_IMAGE" "$BUN_VERSION" "$1" > "$ctx/Dockerfile"
  tag="$(date -u +%G%V)-$(cat "$ctx/Dockerfile" "$ctx/deps.sh" | sha256sum | cut -c1-12)"
  img="conch-linux-build:$tag"
  if ! docker image inspect "$img" >/dev/null 2>&1; then
    echo "==> building $img" >&2
    [[ -z "${SPACES_JOB_NETWORK:-}" ]] || net=(--network "$SPACES_JOB_NETWORK")
    docker build ${net[@]+"${net[@]}"} --platform "linux/$1" -t "$img" "$ctx" >&2 || return 1
    docker image ls --format '{{.Repository}}:{{.Tag}}' conch-linux-build | grep -vxF "$img" \
      | xargs -r docker image rm >&2 || true
  fi
  rm -rf "$ctx"
  echo "$img"
}

# The build itself, after DEPS in the same shell when the image has none: the
# source copy, kit, the packages, their checks. $1 and $2 as for DEPS.
COMMON='
  set -e
  ARCH=$1 TARGET=$2
  mkdir /build
  cd /work
  tar --exclude=src-tauri/target --exclude=src-tauri/target-linux --exclude=releases \
      --exclude=.git --exclude=node_modules --exclude=.claude -cf - . | tar -xf - -C /build
  cd /build/src-tauri
  export CARGO_TARGET_DIR=/target
  # kit (src-tauri/crates/hut-kit) ships in both packages at
  # /usr/lib/conch/kit, where the app looks for it (src/kit.rs); the
  # Arch package and the Flatpak repackage the deb, so they carry it too.
  # Built with the size-tuned `kit` profile (Cargo.toml).
  # The Claude Code mods (claude-mods/, the conch plugin marketplace) ship at
  # /usr/lib/conch/claude-mods, where the app copies them from
  # (src/claude_mods.rs); the Arch package and the Flatpak carry them too.
  [ -f /build/claude-mods/.claude-plugin/marketplace.json ] || { echo "no claude-mods/ marketplace to ship"; exit 1; }
  kit_conf() { # <built kit>
    F="{\"/usr/lib/conch/kit\":\"$1\",\"/usr/lib/conch/claude-mods\":\"../claude-mods\"}"
    echo "{\"bundle\":{\"linux\":{\"deb\":{\"files\":$F},\"rpm\":{\"files\":$F}}}}"
  }
  if [ -n "$TARGET" ]; then
    rustup target add "$TARGET" >/dev/null
    export PKG_CONFIG_ALLOW_CROSS=1 PKG_CONFIG_SYSROOT_DIR=/ \
      PKG_CONFIG_LIBDIR=/usr/lib/x86_64-linux-gnu/pkgconfig:/usr/share/pkgconfig \
      CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=x86_64-linux-gnu-gcc \
      CC_x86_64_unknown_linux_gnu=x86_64-linux-gnu-gcc CXX_x86_64_unknown_linux_gnu=x86_64-linux-gnu-g++
    cargo build --profile kit -p hut-kit --target "$TARGET"
    bun x @tauri-apps/cli build --bundles deb,rpm --target "$TARGET" --config "$(kit_conf "/target/$TARGET/kit/kit")"
    B=/target/$TARGET/release/bundle
  else
    cargo build --profile kit -p hut-kit
    bun x @tauri-apps/cli build --bundles deb,rpm --config "$(kit_conf /target/kit/kit)"
    B=/target/release/bundle
  fi
  # The packages must carry kit, the Claude mods, the binary under its name and its old one,
  # and replace the package by its old name. The mode of kit is not checked:
  # src/kit.rs runs a copy of one that lost its exec bit, but a package
  # without it has no kit. tauri writes deb entries without a leading ./
  # (usr/lib/...); accept both.
  for f in usr/lib/conch/kit usr/lib/conch/claude-mods/.claude-plugin/marketplace.json usr/bin/conch usr/bin/term-hut; do
    dpkg-deb -c $B/deb/*.deb | grep -qE " (\./)?$f( |$)" || { echo "the deb has no /$f"; exit 1; }
    rpm -qlp $B/rpm/*.rpm 2>/dev/null | grep -qx "/$f" || { echo "the rpm has no /$f"; exit 1; }
  done
  [ "$(dpkg-deb -f $B/deb/*.deb Package)" = conch ] || { echo "the deb is not the package conch"; exit 1; }
  for k in Replaces Conflicts; do
    dpkg-deb -f $B/deb/*.deb $k | grep -qw term-hut || { echo "the deb does not list term-hut in $k"; exit 1; }
  done
  [ "$(rpm -qp --qf "%{NAME}" $B/rpm/*.rpm 2>/dev/null)" = conch ] || { echo "the rpm is not the package conch"; exit 1; }
  rpm -qp --obsoletes $B/rpm/*.rpm 2>/dev/null | grep -qw term-hut || { echo "the rpm does not obsolete term-hut"; exit 1; }
  cp $B/deb/*.deb $B/deb/*.deb.sig $B/rpm/*.rpm $B/rpm/*.rpm.sig /out/
'

build() { # <deb arch> <rpm arch> <rust target, "" = native>
  local arch="$1" rpm_arch="$2" target="$3" image="$RUST_IMAGE"
  echo "==> linux $arch: building ($(date +%T))"
  if [[ -z "$target" && "${ENGINE[0]}" == docker ]]; then
    image="$(deps_image "$arch")" || { echo "==> linux $arch: no deps image; installing them in the build" >&2; image="$RUST_IMAGE"; }
  fi
  # Stale bundles in the cached target dir must not be staged as this
  # version's: clear the bundle dirs before building.
  "${ENGINE[@]}" --rm --platform "linux/$HOST" \
    -e TAURI_SIGNING_PRIVATE_KEY -e TAURI_SIGNING_PRIVATE_KEY_PASSWORD= -e CI=true -e BUN_VERSION="$BUN_VERSION" \
    -v "$ROOT":/work:ro -v "$OUT":/out \
    -v "th-cargo-$HOST":/usr/local/cargo/registry -v "th-target-$arch":/target \
    "$image" bash -c 'rm -rf /target/release/bundle /target/*/release/bundle
      [ -e /etc/conch-linux-build ] || { '"$DEPS"'
      }'"$COMMON" _ "$arch" "$target"
  # tauri names the files after productName (Conch_<v>_<arch>.deb,
  # Conch-<v>-1.<arch>.rpm); they are staged lowercase, as the package is.
  local deb="Conch_${VERSION}_${arch}.deb" rpm="Conch-${VERSION}-1.${rpm_arch}.rpm"
  for f in "$deb" "$deb.sig" "$rpm" "$rpm.sig"; do
    [[ -s "$OUT/$f" ]] || { echo "linux $arch: $f was not produced (got: $(ls "$OUT" | tr '\n' ' '))" >&2; exit 1; }
  done
  for f in "$deb" "$deb.sig" "$rpm" "$rpm.sig"; do
    mv "$OUT/$f" "$OUT/$(sed 's/^Conch/conch/' <<<"$f")"
  done
  echo "==> linux $arch: done ($(date +%T))"
}

for a in $ARCHES; do
  case "$a:$HOST" in
    arm64:*)     build arm64 aarch64 "" ;;
    amd64:amd64) build amd64 x86_64 "" ;;
    amd64:arm64) build amd64 x86_64 x86_64-unknown-linux-gnu ;;
  esac
done

mkdir -p "$ROOT/releases"
for a in $ARCHES; do
  rpm_arch="$([[ "$a" == amd64 ]] && echo x86_64 || echo aarch64)"
  for f in "conch_${VERSION}_${a}.deb" "conch-${VERSION}-1.${rpm_arch}.rpm"; do
    cp "$OUT/$f" "$OUT/$f.sig" "$ROOT/releases/"
    echo "==> staged releases/$f (+ .sig)"
  done
done
