# @REPO@

<!-- One paragraph: what this is, who uses it, where it runs. -->

## Run and test

<!-- gen:run:begin -->
<!-- Generated: replace this block from the repo's commands manifest (e.g. commands.toml) and keep it
     fresh with a [[splice]], [[derive]] or [[check]] in .devkit.toml. Never edit it by hand. -->
```sh
scripts/bootstrap.sh                # once per clone: identity + git hooks
scripts/gate --affected --fix       # before `kit merge`: what changed, foreground, exit code = verdict
scripts/check.sh                    # every gate (what CI and `kit verify` on main run)
scripts/check.sh --fast             # quick subset (pre-commit)
```
<!-- gen:run:end -->

<!-- Add: how to run the app locally. -->

## Landing work

1. Work in a worktree at `.worktrees/<name>` on its own branch, never on `@DEFAULT_BRANCH@` directly.
2. Run the narrowest tests that cover the change. Before landing, `scripts/gate --affected --fix`
   exits 0 (one foreground call; never poll a background test run). Never bypass hooks (`--no-verify`).
3. Commit with a meaningful message and `kit merge`; the full `scripts/check.sh` runs on
   `@DEFAULT_BRANCH@` after it lands. Where the repo takes PRs, push the branch and open one with
   the Evidence section filled in instead.
4. No tool attribution in commits, PRs, or files (`scripts/gates/attribution.py` enforces it).

## Boundaries

<!-- What agents may not do here: releases, deploys, secrets, upstream repos, schema migrations… -->

## Map

<!-- Key directories and what lives in each. Link ADRs / design docs. -->
