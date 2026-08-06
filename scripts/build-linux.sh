#!/usr/bin/env bash
# Build the linux amd64 deb in local docker and stage it in releases/.
# Manual fallback only: releases normally get their deb from the Forgejo
# runner (.forgejo/workflows/release-linux.yml) on tag push. Keep the recipe
# here in sync with that workflow.
#   scripts/build-linux.sh 26.8.1
#
# The whole build happens inside the container's own filesystem: bind-mounted
# target dirs under virtiofs/colima produce files the bundler (and later even
# `rm`) can't touch, so the repo is tar-copied in and only the finished deb
# comes back out. AppImage is not part of the deterministic set — it works via
# the same flow (`--bundles appimage`) but drags ~100 MB of GTK/gstreamer into
# the artifact; add it here if it earns its keep.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="${1:?usage: scripts/build-linux.sh <version>}"

command -v docker >/dev/null || { echo "docker not available — linux deb is a required release artifact" >&2; exit 1; }

mkdir -p "$ROOT/releases"
# --platform pins the image to amd64: on an Apple Silicon host docker would
# otherwise resolve rust:1-bookworm to arm64 and the deb comes out _arm64.
docker run --rm --platform linux/amd64 -v "$ROOT":/work rust:1-bookworm bash -c '
  set -e
  apt-get update -qq >/dev/null
  apt-get install -y -qq libwebkit2gtk-4.1-dev libgtk-3-dev \
    libayatana-appindicator3-dev librsvg2-dev libxdo-dev libssl-dev \
    file wget curl unzip xdg-utils >/dev/null 2>&1
  curl -fsSL https://bun.sh/install | bash >/dev/null 2>&1
  export PATH=/root/.bun/bin:$PATH
  mkdir /build
  cd /work
  tar --exclude=src-tauri/target --exclude=src-tauri/target-linux \
      --exclude=releases --exclude=.git -cf - . | tar -xf - -C /build
  cd /build/src-tauri
  export CARGO_TARGET_DIR=/build/target
  bunx @tauri-apps/cli build --bundles deb \
    --config "{\"bundle\":{\"createUpdaterArtifacts\":false}}"
  cp /build/target/release/bundle/deb/term.hut_'"$VERSION"'_amd64.deb /work/releases/
'
[[ -f "$ROOT/releases/term.hut_${VERSION}_amd64.deb" ]] || { echo "deb not staged" >&2; exit 1; }
