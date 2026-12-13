#!/usr/bin/env bash
# One-shot, idempotent setup for this repository. Re-run any time.
#
#   1. git identity  -> the responsible human (GIT_NAME / GIT_EMAIL, else your global identity)
#   2. hooks path    -> .githooks (attribution gate + scripts/check.sh)
#   3. toolchain     -> reports any tool scripts/check.sh needs that is missing
set -euo pipefail
root="$(git rev-parse --show-toplevel)"
cd "$root"
# GUI-launched shells may not have cargo on PATH (check.sh does the same).
[ -d "$HOME/.cargo/bin" ] && PATH="$HOME/.cargo/bin:$PATH"

step() { printf '\n== %s\n' "$*"; }

step "git identity"
[ -n "${GIT_NAME:-}" ] && git config user.name "$GIT_NAME"
[ -n "${GIT_EMAIL:-}" ] && git config user.email "$GIT_EMAIL"
name="$(git config user.name || true)"; email="$(git config user.email || true)"
[ -n "$name" ] && [ -n "$email" ] || { echo "   set GIT_NAME and GIT_EMAIL (or a global git identity) and re-run" >&2; exit 1; }
# A signature from a tool-vendor key is an identity marker; sign only with your own key.
git config commit.gpgsign "${GIT_SIGN:-false}"
echo "   $name <$email>"

step "hooks"
git config core.hooksPath .githooks
chmod +x .githooks/* scripts/check.sh scripts/gates/attribution.py
echo "   core.hooksPath = $(git config core.hooksPath)"

step "toolchain"
missing=0
for t in $(scripts/check.sh --list | awk '{print $2}' | sort -u); do
  case "$t" in scripts/*|python3) continue ;; esac
  command -v "$t" >/dev/null || { echo "   missing: $t"; missing=1; }
done
[ "$missing" = 0 ] && echo "   all present"
echo
echo "ok. Run scripts/check.sh to see the gates."
