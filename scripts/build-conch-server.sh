#!/usr/bin/env bash
# Cross-build the conch-server release assets (the conch-server crate's binary) and write the manifest the app
# embeds (docs/plans/remote-server.md, F2.1).
#
# The app compiles src-tauri/conch-server-manifest.json in (hut_proto::manifest)
# and only installs a server whose hashes it lists, so this has to run before
# the app build: release.sh calls it right after the version bump, and the
# release commit includes the manifest it writes. The CI debs built at that
# tag then embed the same hashes without rebuilding the server.
#
# Usage: scripts/build-conch-server.sh --out DIR [--manifest FILE] [--channel stable|nightly]
#                                       [--version ID]
#
#   --out DIR        receives conch-server-{channel}-{version}-{target}.gz, one
#                    per target, and nothing else
#   --manifest FILE  where to write the manifest (default
#                    src-tauri/conch-server-manifest.json)
#   --channel C      stable (default) or nightly; part of every asset name
#   --version V      build as release V instead of the checkout's version, to
#                    rehearse a release that hasn't been cut; needs --manifest
#
# The version is the conch-server crate's Cargo.toml version, which release.sh keeps in
# lockstep with the app. With --version, the build runs in a scratch copy of
# src-tauri/ whose workspace crates are bumped to V (the server reports
# CARGO_PKG_VERSION, which no environment variable can override), so no
# tracked file changes; the copy is removed when the script exits. The
# committed manifest describes the checkout's own version, which is why a
# rehearsal must write its manifest elsewhere. Targets, as Zed ships its
# remote server:
#
#   x86_64-unknown-linux-musl, aarch64-unknown-linux-musl
#       static binaries via `cargo zigbuild --no-default-features` (no libpam;
#       password admission is refused there), so they run on any glibc or musl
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
USAGE="usage: scripts/build-conch-server.sh --out DIR [--manifest FILE] [--channel stable|nightly] [--version ID]"

die() { echo "build-conch-server.sh: $*" >&2; exit 1; }

# --- arguments: all validated before anything is built or written -------------
OUT=""
MANIFEST="$TAURI/conch-server-manifest.json"
MANIFEST_SET=""
CHANNEL=stable
VERSION=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --out)      [[ $# -ge 2 ]] || die "--out needs a directory"; OUT="$2"; shift 2 ;;
    --manifest) [[ $# -ge 2 ]] || die "--manifest needs a file"; MANIFEST="$2"; MANIFEST_SET=1; shift 2 ;;
    --channel)  [[ $# -ge 2 ]] || die "--channel needs a value"; CHANNEL="$2"; shift 2 ;;
    --version)  [[ $# -ge 2 ]] || die "--version needs a value"; VERSION="$2"; shift 2 ;;
    -h|--help)  echo "$USAGE"; exit 0 ;;
    *)          echo "$USAGE" >&2; die "unknown argument: $1" ;;
  esac
done
[[ -n "$OUT" ]] || { echo "$USAGE" >&2; die "--out is required"; }
case "$CHANNEL" in
  stable|nightly) ;;
  *) die "unknown channel '$CHANNEL' (expected stable or nightly)" ;;
esac
if [[ -n "$VERSION" ]]; then
  [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "--version '$VERSION' is not a release version (expected the release ID YYMMDD.HHMM.N, e.g. 261216.54.3)"
  [[ -n "$MANIFEST_SET" ]] || die "--version needs --manifest: src-tauri/conch-server-manifest.json is the checkout's own release"
fi
MANIFEST_DIR="$(dirname "$MANIFEST")"
[[ -d "$MANIFEST_DIR" && -w "$MANIFEST_DIR" ]] \
  || die "--manifest: directory $MANIFEST_DIR does not exist or is not writable"

CURRENT="$(sed -n 's/^version = "\(.*\)"$/\1/p' "$TAURI/crates/conch-server/Cargo.toml" | head -1)"
[[ -n "$CURRENT" ]] || die "could not read the version from crates/conch-server/Cargo.toml"
VERSION="${VERSION:-$CURRENT}"

command -v cargo-zigbuild >/dev/null || die "cargo-zigbuild not found (cargo binstall cargo-zigbuild; brew install zig)"
INSTALLED_TARGETS="$(rustup target list --installed)"
for t in "${LINUX_TARGETS[@]}" "$MAC_TARGET"; do
  grep -qx "$t" <<<"$INSTALLED_TARGETS" || die "rust target $t is not installed (rustup target add $t)"
done

# Cargo resolves a relative CARGO_TARGET_DIR against its working directory,
# which is src-tauri/ below.
#
# The default is a directory of its own, never the app's target/. `cargo
# zigbuild` builds the host half of each target (proc macros, build scripts)
# into <target-dir>/release/deps under the same names the app's release build
# uses, and a proc-macro dylib linked that way fails to load in the app build
# ("mis-aligned LINKEDIT string pool", then "can't find crate"). Keeping the
# two apart costs one extra dependency build per release.
TARGET_DIR="${CARGO_TARGET_DIR:-$TAURI/target/conch-server-release}"
[[ "$TARGET_DIR" == /* ]] || TARGET_DIR="$TAURI/$TARGET_DIR"
export CARGO_TARGET_DIR="$TARGET_DIR"

# Removed on exit, whichever step stops the script: the rehearsal copy, and
# the staged assets and manifest below.
# (The expansion guards an empty array, which bash 3.2's `set -u` rejects.)
SCRATCH=()
trap 'rm -rf ${SCRATCH[@]+"${SCRATCH[@]}"}' EXIT

# --- another version: build a bumped copy ----------------------------------------
# Everything cargo reads is copied, but no target dir (the build still uses the
# checkout's target dir, so dependencies stay cached). Every workspace member
# moves to V together, as release.sh bumps them, and cargo updates the copy's
# Cargo.lock to match. The copy sits at <scratch>/src-tauri, so ROOT's path
# remap below keeps its source paths the same as a checkout build's.
WORK=""
if [[ "$VERSION" != "$CURRENT" ]]; then
  WORK="$(mktemp -d "${TMPDIR:-/tmp}/conch-server-build.XXXXXX")"
  SCRATCH+=("$WORK")
  mkdir "$WORK/src-tauri"
  # conch-server embeds Conch's Claude mods from ../claude-mods (its build.rs).
  cp -R "$ROOT/claude-mods" "$WORK/claude-mods"
  # kit embeds its own files from ../kit (crates/hut-kit/build.rs).
  cp -R "$ROOT/kit" "$WORK/kit"
  for entry in "$TAURI"/* "$TAURI"/.[!.]*; do
    case "$(basename "$entry")" in target|target-*) continue ;; esac
    [[ -e "$entry" ]] || continue
    cp -R "$entry" "$WORK/src-tauri/"
  done
  for toml in "$WORK/src-tauri/Cargo.toml" "$WORK"/src-tauri/crates/*/Cargo.toml; do
    sed "s/^version = \"$CURRENT\"\$/version = \"$VERSION\"/" "$toml" > "$toml.bumped"
    mv "$toml.bumped" "$toml"
    grep -q "^version = \"$VERSION\"\$" "$toml" || die "version bump failed in the copy of ${toml#"$WORK/"}"
  done
  ROOT="$WORK"
  TAURI="$WORK/src-tauri"
fi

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
echo "==> building conch-server $VERSION ($CHANNEL)${WORK:+ in a scratch copy at $VERSION}"
# Strip through cargo rather than a host `strip`, which can't read the linux
# ELFs; rustc strips each binary at link time for its own target.
export CARGO_PROFILE_RELEASE_STRIP=symbols
LINUX_ARGS=()
for t in "${LINUX_TARGETS[@]}"; do LINUX_ARGS+=(--target "$t"); done
# The Linux musl builds turn off the crate's default `pam` feature: libpam can't
# be linked statically, and password admission (direct/password.rs) is refused
# there (`method_not_allowed`), fail closed. conch-server has no other features, so
# nothing else is dropped. The macOS build keeps the defaults, PAM included.
# conch-server carries kit for its own target (crates/conch-server/src/kit.rs), so
# kit is built first, size-tuned (the `kit` profile), and named by CONCH_KIT_BINS.
(cd "$TAURI" && cargo zigbuild --profile kit -p hut-kit "${LINUX_ARGS[@]}")
(cd "$TAURI" && cargo build --profile kit -p hut-kit --target "$MAC_TARGET")
KITS="$TARGET_DIR/kit-bins"
for t in "${LINUX_TARGETS[@]}" "$MAC_TARGET"; do
  [[ -x "$TARGET_DIR/$t/kit/kit" ]] || die "expected kit not found: $TARGET_DIR/$t/kit/kit"
  mkdir -p "$KITS/$t"
  cp "$TARGET_DIR/$t/kit/kit" "$KITS/$t/kit"
done
export CONCH_KIT_BINS="$KITS"
(cd "$TAURI" && cargo zigbuild --release -p conch-server --no-default-features "${LINUX_ARGS[@]}")
(cd "$TAURI" && cargo build --release -p conch-server --target "$MAC_TARGET")

# --- compress, hash, and write the manifest ----------------------------------
# Everything is staged next to its destination and moved into place only once
# all three targets succeeded, so a failed run never leaves a partial set.
mkdir -p "$OUT"
STAGE="$(mktemp -d "$OUT/.conch-server-build.XXXXXX")"
MANIFEST_TMP="$(mktemp "$MANIFEST_DIR/.conch-server-manifest.XXXXXX")"
SCRATCH+=("$STAGE" "$MANIFEST_TMP")

sha256() { shasum -a 256 "$1" | cut -d' ' -f1; }

ENTRIES=()
for t in "${LINUX_TARGETS[@]}" "$MAC_TARGET"; do
  BIN="$TARGET_DIR/$t/release/conch-server"
  [[ -x "$BIN" ]] || die "expected binary not found: $BIN"
  NAME="conch-server-$CHANNEL-$VERSION-$t.gz"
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

mv "$STAGE"/conch-server-*.gz "$OUT/"
mv "$MANIFEST_TMP" "$MANIFEST"
echo "==> wrote $MANIFEST"
