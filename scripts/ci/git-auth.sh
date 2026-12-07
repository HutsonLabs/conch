#!/usr/bin/env bash
# CI: git auth for the rest of the job (pushes, and publish-release.sh's
# ls-remote of the tag) with the job token, through $GITHUB_ENV rather than
# in .git/config, so it never lands on the runner's disk.
#
#   JOB_TOKEN=${{ github.token }} scripts/ci/git-auth.sh
set -euo pipefail

[[ -n "${JOB_TOKEN:-}" ]] || { echo "::error::JOB_TOKEN is empty (pass github.token)"; exit 1; }
: "${GITHUB_ENV:?not in a workflow step}"
{
  echo "GIT_CONFIG_COUNT=1"
  echo "GIT_CONFIG_KEY_0=http.extraheader"
  echo "GIT_CONFIG_VALUE_0=AUTHORIZATION: basic $(printf 'x-access-token:%s' "$JOB_TOKEN" | base64 | tr -d '\n')"
} >> "$GITHUB_ENV"
echo "git authenticates with the job token for the rest of the job"
