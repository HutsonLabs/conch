#!/usr/bin/env bash
# Installs devkit for every repo, on macOS or Linux, with the full (ops) profile: `kit install --profile
# ops` wires kit's hooks into ~/.claude/settings.json (user level, so no repo carries a copy), writes
# ~/.local/bin/kit, links the skills and tools, ignores .worktrees/ globally, sends spaces.hutson.cloud
# over SSH (git insteadOf; cargo's [net] git-fetch-with-cli via rust-tools.sh --cargo-config), notes
# missing Rust dev tools (rust-tools.sh --check) and schedules kit reap, recording all of it in
# ~/.config/devkit/installed.json for `kit uninstall`. Idempotent: rerun after changing devkit; earlier
# kit entries (from any checkout, Python or Rust) are replaced, other hooks are left alone.
#
# kit is the Rust binary (src-tauri/crates/hut-kit). The first of these that exists runs the install:
#   $KIT_BIN                   a kit binary you built or downloaded
#   target/release/kit         built here with cargo (`cargo build --release -p hut-kit`)
#   kit/bin/kit-rs             a prebuilt binary shipped beside this script
# `kit install` copies itself to ~/.local/libexec/kit/kit and points the hooks, the status line,
# ~/.local/bin/kit, the merge drivers and the reap schedule there. Commands the binary hasn't ported
# yet run the Python kit (kit/bin/kit), so a python3 >= 3.11 is still needed (kit needs tomllib;
# macOS's /usr/bin/python3 is older). With no binary (no cargo, or KIT_INSTALL_PYTHON=1) the Python
# kit installs itself instead, as before the port.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repo=$(dirname "$here")

py=""
for c in "${KIT_PYTHON:-}" python3.15 python3.14 python3.13 python3.12 python3.11 \
         /opt/homebrew/bin/python3 /home/linuxbrew/.linuxbrew/bin/python3 /usr/local/bin/python3 python3; do
  [ -n "$c" ] || continue
  p=$(command -v "$c" 2>/dev/null) || continue
  if "$p" -c 'import sys; sys.exit(sys.version_info < (3, 11))' 2>/dev/null; then py=$p; break; fi
done

python_install() {
  echo "install.sh: $1: installing the Python kit (kit/bin/kit)" >&2
  [ -n "$py" ] || { echo "install.sh: kit needs python3 >= 3.11 (brew install python / apt install python3)" >&2; exit 1; }
  exec "$py" "$here/bin/kit" install --profile ops
}

bin=""
if [ -n "${KIT_INSTALL_PYTHON:-}" ]; then
  python_install "KIT_INSTALL_PYTHON is set"
elif [ -n "${KIT_BIN:-}" ]; then
  [ -x "$KIT_BIN" ] || { echo "install.sh: KIT_BIN=$KIT_BIN is not an executable" >&2; exit 1; }
  bin=$KIT_BIN
elif [ -f "$repo/src-tauri/Cargo.toml" ] && command -v cargo >/dev/null 2>&1 && cargo --version >/dev/null 2>&1; then
  echo "install.sh: building kit (cargo build --release -p hut-kit)" >&2
  if cargo build --release --manifest-path "$repo/src-tauri/Cargo.toml" -p hut-kit --bin kit >&2; then
    target=${CARGO_TARGET_DIR:-$repo/src-tauri/target}
    [[ $target == /* ]] || target=$PWD/$target
    bin=$target/release/kit
  elif [ -x "$here/bin/kit-rs" ]; then
    echo "install.sh: cargo build failed; using $here/bin/kit-rs" >&2
    bin=$here/bin/kit-rs
  else
    python_install "cargo build failed"
  fi
elif [ -x "$here/bin/kit-rs" ]; then
  bin=$here/bin/kit-rs
else
  python_install "no cargo and no prebuilt kit/bin/kit-rs"
fi

# The binary installs this checkout (skills, CLAUDE.md, tools) and links its Python kit beside itself.
export KIT_PY="$here/bin/kit"
[ -n "$py" ] || echo "install.sh: warning: no python3 >= 3.11; kit's commands not yet ported to Rust won't run" >&2
exec "$bin" install --profile ops
