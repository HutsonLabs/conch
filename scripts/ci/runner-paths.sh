# shellcheck shell=bash
# Sourced by the CI scripts: where the mac runner keeps what outlives a job.
# Each has its name since the rename (conch) and its name before it
# (term.hut); whichever is on the runner is used, so the runner never has to
# be renamed in step with a release.
#
#   runner_env    the runner clone's release .env: ~/runners/conch/.env, else
#                 ~/runners/term.hut/.env (the new path when neither exists)
#   runner_cache  the cargo target cache: ~/runners/cache/conch-target, else
#                 ~/runners/cache/term.hut-target (the new path when neither
#                 exists)

# The first of the paths that exists, else the first.
runner_first() {
  local p
  for p in "$@"; do
    [[ -e "$p" ]] && { printf '%s\n' "$p"; return; }
  done
  printf '%s\n' "$1"
}

runner_env() { runner_first "$HOME/runners/conch/.env" "$HOME/runners/term.hut/.env"; }
runner_cache() { runner_first "$HOME/runners/cache/conch-target" "$HOME/runners/cache/term.hut-target"; }
