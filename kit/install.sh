#!/usr/bin/env bash
# Installs devkit for every repo, on macOS or Linux, with the full (ops) profile: `kit install --profile
# ops` wires kit's hooks into ~/.claude/settings.json (user level, so no repo carries a copy), writes
# ~/.local/bin/kit, links the skills and tools, ignores .worktrees/ globally, sends spaces.hutson.cloud
# over SSH (git insteadOf; cargo's [net] git-fetch-with-cli via rust-tools.sh --cargo-config), notes
# missing Rust dev tools (rust-tools.sh --check) and schedules kit reap, recording all of it in
# ~/.config/devkit/installed.json for `kit uninstall`. Everything is pinned to a python3 that is 3.11
# or newer (kit needs tomllib; macOS's /usr/bin/python3 is older). Idempotent: rerun after changing
# devkit; earlier kit entries (from any checkout) are replaced, other hooks are left alone.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)

py=""
for c in "${KIT_PYTHON:-}" python3.15 python3.14 python3.13 python3.12 python3.11 \
         /opt/homebrew/bin/python3 /home/linuxbrew/.linuxbrew/bin/python3 /usr/local/bin/python3 python3; do
  [ -n "$c" ] || continue
  p=$(command -v "$c" 2>/dev/null) || continue
  if "$p" -c 'import sys; sys.exit(sys.version_info < (3, 11))' 2>/dev/null; then py=$p; break; fi
done
[ -n "$py" ] || { echo "install.sh: kit needs python3 >= 3.11 (brew install python / apt install python3)" >&2; exit 1; }

exec "$py" "$here/bin/kit" install --profile ops
