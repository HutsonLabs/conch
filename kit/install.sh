#!/usr/bin/env bash
# Installs devkit for every repo, on macOS or Linux, with the full (ops) profile.
#
# kit is one Rust binary (src-tauri/crates/hut-kit). This builds it with cargo (`--profile kit`,
# size-tuned), installs it as ~/.local/libexec/kit/kit with ~/.local/bin/kit linked to it, then runs
# `kit install --profile ops`, which wires kit's hooks into ~/.claude/settings.json (user level, so no
# repo carries a copy), writes ~/.local/bin/kit, links the skills and tools, ignores .worktrees/
# globally, sends Spaces (repos.hutson.cloud) over SSH (git insteadOf; cargo's [net] git-fetch-with-cli via
# rust-tools.sh --cargo-config), notes missing Rust dev tools (rust-tools.sh --check) and schedules kit
# reap, recording all of it in ~/.config/devkit/installed.json for `kit uninstall`. Idempotent: rerun
# after changing devkit; earlier kit entries (from any checkout, the retired Python kit's included)
# are replaced, other hooks are left alone. At run time kit needs git, and jj 0.48 or newer
# for agents' workspaces (Conch installs it with kit; else `brew install jj`).
#
# $KIT_BIN names a kit binary to install instead of building one (the test suite's).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(dirname "$here")

if [ -n "${KIT_BIN:-}" ]; then
  [ -x "$KIT_BIN" ] || { echo "install.sh: KIT_BIN=$KIT_BIN is not an executable" >&2; exit 1; }
  bin=$KIT_BIN
else
  if ! { command -v cargo >/dev/null 2>&1 && cargo --version >/dev/null 2>&1; }; then
    cat >&2 <<'EOF'
install.sh: kit is built from source with cargo, which isn't on PATH. Install Rust, then rerun:
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh     (or: brew install rustup && rustup-init)
  . "$HOME/.cargo/env"
EOF
    exit 1
  fi
  echo "install.sh: building kit (cargo build --profile kit -p hut-kit)" >&2
  cargo build --profile kit --manifest-path "$repo/src-tauri/Cargo.toml" -p hut-kit --bin kit >&2 \
    || { echo "install.sh: cargo build failed (see above)" >&2; exit 1; }
  target=${CARGO_TARGET_DIR:-$repo/src-tauri/target}
  [[ $target == /* ]] || target=$PWD/$target
  bin=$target/kit/kit
fi

# Copied, not linked, so a rebuild never changes the binary a running hook execs; renamed into place
# so no hook ever sees half a file.
libexec=$HOME/.local/libexec/kit
mkdir -p "$libexec" "$HOME/.local/bin"
if ! [ "$bin" -ef "$libexec/kit" ]; then
  cp "$bin" "$libexec/.kit.$$"
  chmod 755 "$libexec/.kit.$$"
  mv -f "$libexec/.kit.$$" "$libexec/kit"
fi
ln -sfn "$libexec/kit" "$HOME/.local/bin/kit"

# The binary installs this checkout (skills, CLAUDE.md, tools), whichever checkout it was built in.
export KIT_DIR="$here"
exec "$libexec/kit" install --profile ops
