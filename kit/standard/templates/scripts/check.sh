#!/usr/bin/env bash
#
# The single gate. Runs every repository check in order, prints a one-line
# PASS/FAIL per step and a summary table, and exits non-zero if any gating
# step failed. Every step runs even after a failure so the table is complete.
#
#   scripts/check.sh                 # everything (what CI and `kit verify` run)
#   scripts/check.sh --fast          # skip the slow steps (pre-commit)
#   scripts/check.sh --only spelling # one step by name
#   scripts/check.sh --list          # step names and commands
#
# Steps are declared in run_steps() below with
#     step <name> <flags> <command...>
# where <flags> is "-" or a comma-separated subset of
#     slow      skipped under --fast
#     advisory  a failure prints WARN and does not affect the exit status
# Add a check by appending one step line; the table and options follow.
#
# A failing step's captured output is replayed after its FAIL line.
# Run by .githooks/pre-commit (--fast), on main after work lands by `kit verify`
# (.devkit.toml), and in CI, so local and CI gates are identical.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# Hooks started from GUI clients may not have cargo on PATH.
[ -d "$HOME/.cargo/bin" ] && PATH="$HOME/.cargo/bin:$PATH"

FAST=0
ONLY=""
LIST=0
while [ $# -gt 0 ]; do
  case "$1" in
    --fast) FAST=1 ;;
    --only) [ $# -ge 2 ] || { echo "check.sh: --only needs a step name" >&2; exit 2; }
            ONLY="$2"; shift ;;
    --list) LIST=1 ;;
    -h|--help) sed -n '2,21p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "check.sh: unknown option '$1' (try --help)" >&2; exit 2 ;;
  esac
  shift
done

# ---------------------------------------------------------------------------
# Step declarations. Order here is run order.
# ---------------------------------------------------------------------------
run_steps() {
  true # @STEPS@ (repo-standard adopt replaces this line with detected steps)
}

# ---------------------------------------------------------------------------
# Machinery.
# ---------------------------------------------------------------------------
if [ -t 1 ]; then
  C_PASS=$'\033[32m'; C_FAIL=$'\033[31m'; C_WARN=$'\033[33m'; C_DIM=$'\033[2m'; C_OFF=$'\033[0m'
else
  C_PASS=""; C_FAIL=""; C_WARN=""; C_DIM=""; C_OFF=""
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

NAMES=()     # step name
RESULTS=()   # PASS FAIL WARN SKIP
TIMES=()     # wall seconds per step
CMDS=()      # command text
FAILED=0
MATCHED=0

has_flag() { case ",$1," in *",$2,"*) return 0 ;; esac; return 1; }

step() {
  local name="$1" flags="$2"; shift 2
  local cmd="$*"
  if [ "$LIST" = 1 ]; then printf '%-10s %s\n' "$name" "$cmd"; return 0; fi
  if [ -n "$ONLY" ]; then
    [ "$name" = "$ONLY" ] || return 0
    MATCHED=1
  fi

  NAMES+=("$name"); CMDS+=("$cmd")
  if [ "$FAST" = 1 ] && has_flag "$flags" slow; then
    RESULTS+=(SKIP); TIMES+=(0)
    printf '%s[ SKIP ]%s %-10s %s(--fast)%s\n' "$C_DIM" "$C_OFF" "$name" "$C_DIM" "$C_OFF"
    return 0
  fi

  printf '%s[ .... ]%s %-10s %s%s%s\n' "$C_DIM" "$C_OFF" "$name" "$C_DIM" "$cmd" "$C_OFF"
  local log="$TMP/$name.log" start end rc=0
  start=$(date +%s)
  "$@" >"$log" 2>&1 || rc=$?
  end=$(date +%s)
  TIMES+=($((end - start)))

  if [ "$rc" = 0 ]; then
    RESULTS+=(PASS)
    printf '%s[ PASS ]%s %-10s %s%ss%s\n' "$C_PASS" "$C_OFF" "$name" "$C_DIM" "$((end - start))" "$C_OFF"
  elif has_flag "$flags" advisory; then
    RESULTS+=(WARN)
    printf '%s[ WARN ]%s %-10s exit %s, advisory: not gating (%s lines of output; rerun with --only %s to see them)\n' \
      "$C_WARN" "$C_OFF" "$name" "$rc" "$(wc -l <"$log" | tr -d ' ')" "$name"
    [ -n "$ONLY" ] && sed 's/^/    /' "$log"
  else
    RESULTS+=(FAIL); FAILED=1
    printf '%s[ FAIL ]%s %-10s exit %s\n' "$C_FAIL" "$C_OFF" "$name" "$rc"
    sed 's/^/    /' "$log"
  fi
  return 0
}

START_ALL=$(date +%s)
run_steps
[ "$LIST" = 1 ] && exit 0
if [ -n "$ONLY" ] && [ "$MATCHED" = 0 ]; then
  echo "check.sh: no step named '$ONLY'; steps are:" >&2
  LIST=1 run_steps >&2
  exit 2
fi
END_ALL=$(date +%s)

echo
printf '%-10s  %-6s  %6s  %s\n' STEP RESULT TIME COMMAND
printf '%-10s  %-6s  %6s  %s\n' ---------- ------ ------ -------
for i in "${!NAMES[@]}"; do
  case "${RESULTS[$i]}" in
    PASS) c="$C_PASS" ;; FAIL) c="$C_FAIL" ;; WARN) c="$C_WARN" ;; *) c="$C_DIM" ;;
  esac
  printf '%-10s  %s%-6s%s  %5ss  %s\n' "${NAMES[$i]}" "$c" "${RESULTS[$i]}" "$C_OFF" "${TIMES[$i]}" "${CMDS[$i]}"
done
echo
NFAIL=0
for r in "${RESULTS[@]}"; do [ "$r" = FAIL ] && NFAIL=$((NFAIL + 1)); done
if [ "$FAILED" = 1 ]; then
  printf '%sFAIL%s: %s step(s) failed in %ss\n' "$C_FAIL" "$C_OFF" "$NFAIL" "$((END_ALL - START_ALL))"
  exit 1
fi
printf '%sOK%s: all gating steps passed in %ss\n' "$C_PASS" "$C_OFF" "$((END_ALL - START_ALL))"
