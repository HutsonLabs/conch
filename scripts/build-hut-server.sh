#!/usr/bin/env bash
# Cross-build the hut-server release assets and write the manifest the app
# embeds (docs/plans/remote-server.md, F2.1).
#
# The app compiles src-tauri/hut-server-manifest.json in (hut_proto::manifest)
# and only installs a server whose hashes it lists, so this has to run before
# the app build: release.sh calls it right after the version bump, and the
# release commit includes the manifest it writes. The CI debs built at that
# tag then embed the same hashes without rebuilding the server.
#
# Usage: scripts/build-hut-server.sh --out DIR [--manifest FILE] [--channel stable|nightly]
#
#   --out DIR        receives hut-server-{channel}-{version}-{target}.gz, one
#                    per target, and nothing else
#   --manifest FILE  where to write the manifest (default
#                    src-tauri/hut-server-manifest.json)
#   --channel C      stable (default) or nightly; part of every asset name
#
# The version is hut-server's Cargo.toml version, which release.sh keeps in
# lockstep with the app. Targets, as Zed ships its remote server:
#
#   x86_64-unknown-linux-musl, aarch64-unknown-linux-musl
#       static binaries via `cargo zigbuild`, so they run on any glibc or musl
#       host (Alpine included) without a cross toolchain on this machine;
#   aarch64-apple-darwin
#       a native build. Intel Macs are not a target.
#
# Every binary is a stripped release build, compressed with `gzip -9 -n` (no
# embedded name or timestamp, so the same binary always yields the same .gz).
# The manifest records the sha256 of each .gz and of the binary inside it;
# its format is documented in src-tauri/crates/hut-proto/src/manifest.rs.
#
# Needs: cargo-zigbuild and zig, plus the two musl rustup targets
#   rustup target add x86_64-unknown-linux-musl aarch64-unknown-linux-musl
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TAURI="$ROOT/src-tauri"
LINUX_TARGETS=(x86_64-unknown-linux-musl aarch64-unknown-linux-musl)
MAC_TARGET=aarch64-apple-darwin
USAGE="usage: scripts/build-hut-server.sh --out DIR [--manifest FILE] [--channel stable|nightly]"

die() { echo "build-hut-server.sh: $*" >&2; exit 1; }

# --- arguments: all validated before anything is built or written -------------
OUT=""
MANIFEST="$TAURI/hut-server-manifest.json"
CHANNEL=stable
while [[ $# -gt 0 ]]; do
  case "$1" in
    --out)      [[ $# -ge 2 ]] || die "--out needs a directory"; OUT="$2"; shift 2 ;;
    --manifest) [[ $# -ge 2 ]] || die "--manifest needs a file"; MANIFEST="$2"; shift 2 ;;
    --channel)  [[ $# -ge 2 ]] || die "--channel needs a value"; CHANNEL="$2"; shift 2 ;;
    -h|--help)  echo "$USAGE"; exit 0 ;;
    *)          echo "$USAGE" >&2; die "unknown argument: $1" ;;
  esac
done
[[ -n "$OUT" ]] || { echo "$USAGE" >&2; die "--out is required"; }
case "$CHANNEL" in
  stable|nightly) ;;
  *) die "unknown channel '$CHANNEL' (expected stable or nightly)" ;;
esac
MANIFEST_DIR="$(dirname "$MANIFEST")"
[[ -d "$MANIFEST_DIR" && -w "$MANIFEST_DIR" ]] \
  || die "--manifest: directory $MANIFEST_DIR does not exist or is not writable"

VERSION="$(sed -n 's/^version = "\(.*\)"$/\1/p' "$TAURI/crates/hut-server/Cargo.toml" | head -1)"
[[ -n "$VERSION" ]] || die "could not read the version from crates/hut-server/Cargo.toml"

command -v cargo-zigbuild >/dev/null || die "cargo-zigbuild not found (cargo install cargo-zigbuild; brew install zig)"
INSTALLED_TARGETS="$(rustup target list --installed)"
for t in "${LINUX_TARGETS[@]}" "$MAC_TARGET"; do
  grep -qx "$t" <<<"$INSTALLED_TARGETS" || die "rust target $t is not installed (rustup target add $t)"
done

# Cargo resolves a relative CARGO_TARGET_DIR against its working directory,
# which is src-tauri/ below.
TARGET_DIR="${CARGO_TARGET_DIR:-$TAURI/target}"
[[ "$TARGET_DIR" == /* ]] || TARGET_DIR="$TAURI/$TARGET_DIR"

# --- source paths -------------------------------------------------------------
# rustc embeds source paths in panic locations and debug info: this checkout,
# every dependency under the cargo registry, and the toolchain. Remap the
# $HOME-rooted ones, so a release publishes neither the builder's user name
# nor their directory layout. When several prefixes match, rustc applies the
# last one, so $HOME itself (the catch-all) comes first. The flags go in
# CARGO_ENCODED_RUSTFLAGS (0x1f-separated), which survives spaces in a path.
#
# Cargo ignores RUSTFLAGS whenever CARGO_ENCODED_RUSTFLAGS is set, so flags
# the environment passes in RUSTFLAGS (crt-static, linker flags) are folded
# in, split on whitespace as cargo would. An existing CARGO_ENCODED_RUSTFLAGS
# already wins over RUSTFLAGS, and is extended as is. Flags from a cargo
# config's build.rustflags are ignored under either variable; this checkout
# has none.
REMAP=(
  "--remap-path-prefix=$HOME=/home"
  "--remap-path-prefix=${CARGO_HOME:-$HOME/.cargo}=/cargo"
  "--remap-path-prefix=${RUSTUP_HOME:-$HOME/.rustup}=/rustup"
  "--remap-path-prefix=$ROOT=/term.hut"
)
SEP=$'\x1f'
if [[ -z "${CARGO_ENCODED_RUSTFLAGS:-}" && -n "${RUSTFLAGS:-}" ]]; then
  read -r -a INHERITED <<<"$RUSTFLAGS"
  CARGO_ENCODED_RUSTFLAGS="$(IFS="$SEP"; echo "${INHERITED[*]}")"
fi
CARGO_ENCODED_RUSTFLAGS="${CARGO_ENCODED_RUSTFLAGS:+$CARGO_ENCODED_RUSTFLAGS$SEP}$(IFS="$SEP"; echo "${REMAP[*]}")"
export CARGO_ENCODED_RUSTFLAGS

# --- build ------------------------------------------------------------------
echo "==> building hut-server $VERSION ($CHANNEL)"
# Strip through cargo rather than a host `strip`, which can't read the linux
# ELFs; rustc strips each binary at link time for its own target.
export CARGO_PROFILE_RELEASE_STRIP=symbols
LINUX_ARGS=()
for t in "${LINUX_TARGETS[@]}"; do LINUX_ARGS+=(--target "$t"); done
(cd "$TAURI" && cargo zigbuild --release -p hut-server "${LINUX_ARGS[@]}")
(cd "$TAURI" && cargo build --release -p hut-server --target "$MAC_TARGET")

# --- compress, hash, and write the manifest ----------------------------------
# Everything is staged next to its destination and moved into place only once
# all three targets succeeded, so a failed run never leaves a partial set.
mkdir -p "$OUT"
STAGE="$(mktemp -d "$OUT/.hut-server-build.XXXXXX")"
MANIFEST_TMP="$(mktemp "$MANIFEST_DIR/.hut-server-manifest.XXXXXX")"
trap 'rm -rf "$STAGE" "$MANIFEST_TMP"' EXIT

sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }

ENTRIES=()
for t in "${LINUX_TARGETS[@]}" "$MAC_TARGET"; do
  BIN="$TARGET_DIR/$t/release/hut-server"
  [[ -x "$BIN" ]] || die "expected binary not found: $BIN"
  NAME="hut-server-$CHANNEL-$VERSION-$t.gz"
  gzip -9 -n -c "$BIN" > "$STAGE/$NAME"
  ENTRIES+=("$(printf '    {\n      "target": "%s",\n      "name": "%s",\n      "sha256": "%s",\n      "binary_sha256": "%s"\n    }' \
    "$t" "$NAME" "$(sha256 "$STAGE/$NAME")" "$(sha256 "$BIN")")")
  echo "==> $NAME ($(wc -c < "$STAGE/$NAME" | tr -d ' ') bytes)"
done

{
  printf '{\n  "version": "%s",\n  "channel": "%s",\n  "assets": [\n' "$VERSION" "$CHANNEL"
  for i in "${!ENTRIES[@]}"; do
    printf '%s' "${ENTRIES[$i]}"
    [[ $i -lt $(( ${#ENTRIES[@]} - 1 )) ]] && printf ','
    printf '\n'
  done
  printf '  ]\n}\n'
} > "$MANIFEST_TMP"
chmod 644 "$MANIFEST_TMP"

mv "$STAGE"/hut-server-*.gz "$OUT/"
mv "$MANIFEST_TMP" "$MANIFEST"
echo "==> wrote $MANIFEST"
