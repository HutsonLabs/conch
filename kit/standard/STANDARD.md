# Repo and Claude standard

The baseline every HutsonLabs repo and every Claude Code setup should meet. Derived from an
audit of the existing repos (Oct 2026); each item names the repo it was taken from.

`repo-standard audit` shows conformance; `repo-standard adopt <repo>` scaffolds what's missing
from [`templates/`](templates/) without overwriting anything.

## Machine (installed by `install.sh`)

| Item | Why |
|---|---|
| devkit's `kit` hooks + `kit reap` every 10 min | jj workspaces in `<repo>/.worktrees`, landed with `kit merge`; build guard; merged-workspace and build-dir cleanup |
| `~/.claude/settings.json` baseline: no attribution, deny `git push --force`/`-f`, `--no-verify` | gates can't be skipped by an agent |
| managed block in `~/.claude/CLAUDE.md` | agents know the workspace/landing rules |
| global gitignore `.worktrees/`, `fetch.prune=true` | |
| recommended tools: `gh`, `shellcheck`, `actionlint`, `gitleaks` | used by the repo gates |
| Rust dev tools from `bin/rust-tools.sh` (install.sh only checks; run it to install) | one recorded set, so a lost `~/.cargo` is rebuilt the same |

Machine-specific things stay out of this repo: signing keychains, self-hosted runners,
per-person hooks (e.g. the provenance recorder). Hooks that reference optional local tools must
no-op when the tool is absent (`[ -x "$tool" ] || exit 0`).

## Every repo

| Item | Standard | Exemplar |
|---|---|---|
| Agent docs | `AGENTS.md` canonical; `CLAUDE.md` is `@AGENTS.md`. Sections: what it is, run & test, landing work, boundaries, map | iceberg `CLAUDE.md` RULES, excali-rust `AGENTS.md` |
| One gate | `scripts/check.sh` (step table; `--fast`, `--only`, `--list`). The full run is a `[[check]]` in `.devkit.toml`, so `kit verify` runs it on main after work lands; CI runs the same script | provenance `scripts/check.sh`, drift `cargo xtask ci` |
| Agent gate | `scripts/gate [--affected] [--base REV] [--fix] [--json]`: the one command an agent runs before `kit merge` (contract below) | `repo-standard adopt` template |
| Command index | `AGENTS.md` carries a generated commands block between `<!-- gen:run:begin -->` and `<!-- gen:run:end -->` (contract below) | — |
| Git hooks | `.githooks/` with **relative** `core.hooksPath=.githooks`: pre-commit = attribution (staged) + `check.sh --fast`; commit-msg = attribution; pre-push = attribution (history). Nothing slow gates local work | excali-rust `.githooks/`, iceberg-design-system |
| Version control | jj colocated over git (`kit jj adopt`; `.jj/` next to `.git/`): agents write with jj, git only reads; each agent has a jj workspace, landed by `kit merge`. jj runs no git hooks, so pre-commit and commit-msg don't fire on jj changes; pre-push still runs on `kit push`, and checks run on main after landing. See devkit `docs/jj.md` | devkit |
| Setup | `scripts/bootstrap.sh`: identity from `GIT_NAME`/`GIT_EMAIL` or global (never a hardcoded email), hooksPath, toolchain check | excali-rust `scripts/bootstrap.sh` |
| Attribution gate | `scripts/gates/attribution.py` + `attribution-allow.txt` | excali-rust `scripts/gates/attribution.py` |
| Secrets | `scripts/gates/secrets.sh` (gitleaks; required in CI) | — (none existed) |
| Forge | Spaces (`ssh://git@repos.hutson.cloud:2222/HutsonLabs/<repo>.git`) is `origin`; GitHub, if kept, is remote `github` and a push mirror | spaces, drift |
| CI | `.workflows/check.yml` on Spaces: `actions/checkout` + `scripts/check.sh`, `runs-on: macos` (spacer host runner), **no other `uses:`** (spacer can't run them); `${{ }}` only via `env:` | spaces `.workflows/release.yml` |
| Dependencies | `cargo deny` / lockfile checks in `check.sh` (Dependabot is GitHub-only; only for repos still on GitHub) | drift `deny.toml` |
| `.gitignore` | in-repo (not just global): `.env`, `.env.*`, `!.env.example`, `.worktrees/`, `.claude/worktrees/`, `.claude/settings.local.json`, `.DS_Store`, build output | |
| Hygiene | `.editorconfig`, `LICENSE` (chosen deliberately), `.github/pull_request_template.md` with **Evidence** | excali-rust PR evidence |
| Claude project settings | commit `.claude/settings.json`; never commit `settings.local.json`; hook commands use `$CLAUDE_PROJECT_DIR`, never `/Users/...` | iceberg `.claude/settings.json` |
| Releases | CalVer `YY.M.N`; `scripts/release.sh` validates, commits, tags, **never pushes** | mediamoose `scripts/release.sh` |
| Merge drivers | `.gitattributes` gives every committed generated file a driver: lockfiles and committed `[[derive]]` outputs `merge=kit-regen` (with a `[[merge]] path/run` entry in `.devkit.toml` when no `[[derive]]` owns it); append-mostly registries (CODEOWNERS, allowlists, the deferral ledger) kept sorted, one line or one TOML table per entry, `merge=kit-union-sorted`. `repo-standard audit` flags generated files without one | kodiak `Cargo.lock`, `UNSAFE_ALLOWLIST.toml` |
| Closing issues | agents close with `kit land N --summary … [--deferred F.json]` from their workspace, never by hand: one comment shape (`Landed in <sha>: …` + `Deferred:`), deferrals routed (machine queue, ledger, labelled issues), never blocking. Code follow-ups (tests, refactors, missing features, docs, fixes) are kind `agent`: an open `deferred:agent` issue in the landed issue's milestone, depending on it, that the next `/land-issues` run lands. `human` is only for what needs a person's authority or credentials; a human must never slow development. `[land]` in `.devkit.toml` names the gate, the enqueue command and the ledger | kodiak audit D2 |

## Issues: acceptance that runs

Issues keep one shape: Why / What / Acceptance / Verification / Depends on. Each checkbox under
`### Acceptance` should carry its proof as a backticked command, the last code span on the line:

    ### Acceptance
    - [ ] 25 inheritance cases pass `cargo nextest run -p kodiak-permissions policy::inheritance`
    - [ ] the denylist check is clean `cargo xtask check-release-artifacts`
    - [ ] reads well on a phone

`kit spaces issue verify N` runs each command in the current directory (run it from the repo root)
and reports pass/FAIL;
`--tick` ticks the passing boxes. A box without a command is judged by a person and never run.
`kit land` runs the same check on the merged result: passing boxes are ticked, and a failing one
becomes a `machine` deferral (queued for a box to rerun), so "done" is computed but never blocks.
Commands must be non-interactive, run from the repo root, and finish in 10 minutes; anything longer
(a fuzz campaign, a cross-OS matrix) belongs in the deferred list, not in Acceptance.

## `scripts/gate`: the agent gate

`scripts/check.sh` is the full gate that `kit verify` and CI run. `scripts/gate` is the agent's: what
it runs before `kit merge`, sized so one tool call settles it.

    scripts/gate [--affected] [--base REV] [--fix] [--json]

| Rule | Why |
|---|---|
| Foreground, done inside a 10-minute tool timeout (the template stops at `GATE_BUDGET`, 540 s) | agents polled background test runs; a blocking call that returns a verdict costs one turn |
| Prints at most about 20 lines: a line per step, the verdict, where the logs are | full logs go to files (`target/gate/` or `.gate/`), not into the context |
| Writes `target/gate.json` (cargo repos) or `.gate.json` as `{ok, steps: [{name, ok, seconds, first_error}]}` | the next step reads the first error, not a scrollback |
| The exit code is the verdict | nothing to parse |
| `--affected`: only what changed vs `--base` (default: the integration branch) plus what depends on it | cost scales with the change |
| `--fix`: formatters and regenerators (`kit sync`) first | a fmt-only failure never costs a round trip |

Agents: before `kit merge`, `scripts/gate --affected --fix` exits 0; never poll a background test
run. `repo-standard adopt` writes a per-language default ([`templates/scripts/gate`](templates/scripts/gate),
python3 stdlib, its `LANGS` line set from what it detects):

- **Rust**: affected workspace crates (changed files mapped to crates, plus their reverse
  dependencies, from `cargo metadata`; a root `Cargo.toml`/`Cargo.lock`/toolchain change means all),
  then `cargo fmt`, `clippy --all-targets -D warnings`, and `cargo nextest run` (or `cargo test`)
  for those crates.
- **bun/npm/pnpm**: per package with changes, its `typecheck`, `lint` and `test` scripts (`--fix`:
  `format`, `lint:fix` or `fix` first).
- **Swift**: `swift format lint --strict` on changed files (`--fix`: `--in-place` first), `swift test`
  for a package.
- **Python**: ruff format and check on changed files, then pytest or `unittest discover -s tests`.
- **Shell**: shellcheck `-S warning` on changed `*.sh`.

## Generated command index in AGENTS.md

AGENTS.md lists the repo's entry points (gate, context, run, release) in a block between
`<!-- gen:run:begin -->` and `<!-- gen:run:end -->`. It is generated, never hand-edited: from a
manifest such as `commands.toml`, or the repo's own generator (`cargo xtask`, `scripts/…`). Something
in `.devkit.toml` keeps it fresh: a `[[splice]]` into AGENTS.md, a `[[derive]]` whose outputs name
it, or a `[[check]]` that fails when it is stale. `repo-standard audit` reports `run-index` as `Y`
(markers and a `[[derive]]`/`[[splice]]`/`[[check]]` naming AGENTS.md), `~` (markers only) or `-`.

## Fast CI

`kit ci` (any GitHub repo) measures these; each rule is from a run it caught.

| Rule | Why |
|---|---|
| One concurrency group per branch for push and pull_request: `${{ github.workflow }}-${{ github.head_ref \|\| github.ref_name }}` | a push to a branch with an open PR otherwise runs everything twice; on a capped runner pool the duplicate queues every other job (qaction-frontend: verify waited 37 min) |
| `needs:` only for an artifact the job consumes | a job that builds what it runs gains nothing by waiting; qaction-editor's e2e waited 25-30 min for the rust job |
| Size parallelism to the runner, not the host | standard hosted runners for private repos and 2-CPU pods give vitest and Playwright one or two workers; split the suite across jobs (`--shard=i/n`) instead of tuning workers |
| Shard by duration | Playwright and vitest shard by count; the slowest shard sets the time |
| Free disk in the background: `sudo sh -c 'nohup rm -rf ... > /dev/null 2>&1 &'` | the delete takes ~100 s and nothing needs the space until the first link |
| Build output a cache action drops gets a cache of its own | `Swatinem/rust-cache` keeps only external dependencies' artifacts and deletes loose files, in nested target dirs too: a test-built wasm guest's workspace crates rebuild at release opt-level every run, and a wasmtime compile cache under `target/` is wiped |

## Per language (`adopt` adds the matching `check.sh` steps and CI setup)

- **Rust**: `rust-toolchain.toml` pinned, `rustfmt.toml`, `clippy.toml`, `[workspace.lints]`
  (`unsafe_op_in_unsafe_fn = "deny"`, `rust_2018_idioms`), `deny.toml` with a reason per ignore.
  Gates: `fmt --check`, `clippy --all-targets --locked -D warnings`, `test --locked`, `cargo deny`.
  Exemplar: drift.
- **TS/JS (bun)**: `strict` + `noUncheckedIndexedAccess`; `typecheck`/`lint`/`test` package scripts;
  `bun install --frozen-lockfile` in CI. Exemplar: drift `ui/tsconfig.json`; iceberg bun-only guard hook.
- **Swift**: `.swift-format` + `swift format lint --strict`; XcodeGen `project.yml` as source of
  truth; PostToolUse formatter hook. Exemplar: iceberg.
- **Python**: `pyproject.toml` with ruff (lint + format), `.python-version`; hooks run `python3 -I`.
- **Shell**: shellcheck `-S warning` on every tracked `*.sh`.

## Claude project hooks worth copying

| Hook | Purpose | Source |
|---|---|---|
| SessionStart: set `core.hooksPath .githooks` | gates active in every clone/workspace | mizzou `.claude/hooks/ensure-gates.sh` (in template) |
| PreToolUse(Bash) guard returning `permissionDecision: deny`, with test cases | block main-branch commits, wrong package manager | mizzou `guard.sh` + `.claude/tests/guard-cases.sh`, iceberg `guard_bun.py` |
| PostToolUse(Edit\|Write) formatter | keep diffs formatted | iceberg (swift-format) |
| Stop: agents' work landed | handled globally by devkit (`kit hook stop`) | — |
