#!/usr/bin/env bash
# The local gate before a merge: the UI unit suites and the e2e suites (as
# .workflows/ui.yml runs them), plus cargo tests when Rust changed.
#
#   scripts/check.sh            # ui unit + e2e; cargo test --workspace if src-tauri/ differs from origin/main
#   scripts/check.sh --rust     # force the cargo tests
#   scripts/check.sh --ui       # ui unit + e2e only
#
# Prints one summary line per suite and exits non-zero on the first failure.
set -euo pipefail
cd "$(dirname "$0")/.."

rust=auto
case "${1:-}" in --rust) rust=yes ;; --ui) rust=no ;; "") ;; *) sed -n '2,9p' "$0"; exit 2 ;; esac
if [[ $rust == auto ]]; then
  base=$(git merge-base HEAD origin/main 2>/dev/null || echo HEAD)
  if git diff --quiet "$base" -- src-tauri/ && [[ -z "$(git status --porcelain -- src-tauri/)" ]]; then rust=no; else rust=yes; fi
fi

run() { # run NAME CMD...
  local log; log=$(mktemp); local t=$SECONDS
  if "${@:2}" >"$log" 2>&1; then echo "ok   $1 ($((SECONDS - t))s) $(grep -E '^ *[0-9]+ pass|test result:' "$log" | tail -1 | xargs)"
  else echo "FAIL $1 — last lines:"; tail -40 "$log"; rm -f "$log"; exit 1; fi
  rm -f "$log"
}
run "ui unit" bun test ui/test
# A fresh worktree has no ui/e2e/node_modules; without them the e2e suites skip
# and "pass" with 0 tests. Install them, and make a missing browser fail.
[[ -d ui/e2e/node_modules ]] || (cd ui/e2e && bun install --frozen-lockfile >/dev/null && bunx playwright-core install chromium-headless-shell >/dev/null)
HUT_E2E_REQUIRED=1 run "ui e2e" bun test ui/e2e
[[ $rust == yes ]] && run "cargo test" cargo test --manifest-path src-tauri/Cargo.toml --workspace --quiet
echo "check: all green"
