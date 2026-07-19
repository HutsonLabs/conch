#!/usr/bin/env bash
# Fetch the zmx prebuilt binaries and stage them as Tauri sidecars.
#
# zmx (https://zmx.sh) gives each anchored workspace a persistent terminal:
# `zmx attach hut-<hash>` creates/reattaches a session whose shell + jobs +
# scrollback survive detach. We bundle it as a sidecar so the .app ships it and
# it gets code-signed with the app (resources would lose the executable bit /
# signing on macOS).
#
# The bundler expects per-target-triple filenames next to `binaries/zmx`; it
# strips the suffix at bundle time. Re-run this to refresh or bump ZMX_VERSION.
set -euo pipefail

ZMX_VERSION="${ZMX_VERSION:-0.6.0}"
DEST="$(cd "$(dirname "$0")/.." && pwd)/binaries"
BASE="https://github.com/neurosnap/zmx/releases/download/v${ZMX_VERSION}"

mkdir -p "$DEST"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

fetch() { # <zmx-arch> <target-triple>
  local arch="$1" triple="$2"
  echo "→ zmx ${ZMX_VERSION} ${arch} → binaries/zmx-${triple}"
  curl -fsSL "${BASE}/zmx-${ZMX_VERSION}-macos-${arch}.tar.gz" | tar xz -C "$tmp"
  mv "$tmp/zmx" "$DEST/zmx-${triple}"
  chmod +x "$DEST/zmx-${triple}"
}

fetch aarch64 aarch64-apple-darwin
fetch x86_64 x86_64-apple-darwin
echo "done."
