#!/usr/bin/env bash
# Installs devkit for every repo, on macOS or Linux: wires kit's hooks into ~/.claude/settings.json
# (user level, so no repo carries a copy) and writes ~/.local/bin/kit, both pinned to a python3 that
# is 3.11 or newer (kit needs tomllib; macOS's /usr/bin/python3 is older). Idempotent: rerun after
# changing devkit; earlier devkit entries are replaced, other hooks are left alone.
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

"$py" "$here/bin/kit" install

# spaces.hutson.cloud over SSH, never HTTPS: git rewrites the URL for every repo and tool, and
# cargo uses the system git (rust-tools.sh --cargo-config) so the rewrite covers git dependencies
# too. Manifests keep their https URLs, so container builds without SSH keys still fetch them.
git config --global url."ssh://git@spaces.hutson.cloud:2222/".insteadOf "https://spaces.hutson.cloud/"
"$here/bin/rust-tools.sh" --cargo-config
# The Rust dev-tool set (bin/rust-tools.sh) is only checked here, never installed: install.sh stays quick.
if command -v rustup >/dev/null 2>&1 || [ -x "${CARGO_HOME:-$HOME/.cargo}/bin/rustup" ]; then
  "$here/bin/rust-tools.sh" --check >/dev/null 2>&1 ||
    echo "note: Rust dev tools are missing; run $here/bin/rust-tools.sh (--check lists them)"
fi

# Worktrees live in <repo>/.worktrees: never shown as untracked anywhere. Deleted remote branches
# drop out of every fetch.
ignore=$(git config --global core.excludesFile || true)
ignore=${ignore:-${XDG_CONFIG_HOME:-$HOME/.config}/git/ignore}
ignore=${ignore/#\~/$HOME}
mkdir -p "$(dirname "$ignore")"
grep -qxF '.worktrees/' "$ignore" 2>/dev/null || echo '.worktrees/' >>"$ignore"
git config --global fetch.prune true

case ":$PATH:" in *":$HOME/.local/bin:"*) ;; *) echo "note: add ~/.local/bin to PATH to run kit by name" ;; esac
