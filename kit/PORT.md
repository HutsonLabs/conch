# kit's Rust port

kit is moving from Python (`kit/bin/kit`, `kit/bin/*.py`) to Rust (`src-tauri/crates/hut-kit`, a
`kit` binary), one module at a time. The binary is a drop-in replacement throughout: a command whose
module isn't ported returns `Outcome::Unported`, and the binary execs the Python kit with the same
argv, stdin and env (`src/shim.rs`; the Python kit is `$KIT_PY`, else `kit/bin/kit` beside the
binary's checkout, run by the first python3 ≥ 3.11, `$KIT_PYTHON` and Homebrew's first).

## Porting a command

1. Write the command in its module (paths below are under `src-tauri/crates/hut-kit/src/`). Reuse
   `hut_core::{vcs, jj, land, git}` rather than copying them. No async runtime: hooks run on every
   tool call. Return `Outcome::Exit(code)`; until a code path is ported it may still return
   `Outcome::Unported`, provided it has read no stdin and printed nothing.
2. Run `scripts/kit-parity.sh` (the suite with `KIT_BIN` set; `-j 1 test_x` for some modules). The
   tests listed for the command must pass under `KIT_BIN`. Tests that `load_kit()` or run
   `bin/*.py` directly keep testing the Python: give the port Rust tests of its own for that logic.
3. Set the status here to `ported`. Remove the Python only when every caller is the binary.

A new command adds its module file and one line in its group's `mod.rs` (`name => ["cmd"]`).

## Commands

| command | Python source | Rust module | status | tests |
|---|---|---|---|---|
| `kit`, `-h`, `--help`, `help` | kit:main (`__doc__`) | main.rs, help.rs | ported | test_brew |
| `kit --version` | (none: Python has no `--version`) | main.rs, help.rs | ported | hut-kit's own |
| `kit sync` | kit:sync | sync/sync.rs | unported | test_sync |
| `kit verify` | kit:verify | sync/verify.rs | unported | test_status, test_land, test_list, test_ci |
| (helper) [[check]] runner | kit:verify | sync/check.rs | unported | test_sync, test_status |
| `kit merge-driver` | land.py:merge_driver | sync/merge_driver.rs | unported | test_land, test_jj |
| `kit copy-ignored` | kit:main, copy_ignored | sync/copy_ignored.rs | unported | test_copy_ignored |
| `kit port` | kit:port | sync/port.rs | unported | test_port_statusline |
| `kit run` | run.py:main | sync/run.rs | unported | test_run (bin/run.py directly), test_secret, test_ship |
| `kit merge` | kit:main (arg parsing), merge | ws/merge.rs | unported | test_merge, test_jj, test_land, test_epic |
| `kit land` | land.py:land | ws/land.rs | unported | test_land, test_issues |
| `kit tidy`, `kit push` | tidy.py:main (Tidy.run, push) | ws/tidy.rs | unported | test_tidy, test_epic, test_jj, test_ship |
| `kit list` | kit:listing, print_listing | ws/list.rs | unported | test_list, test_jj |
| `kit prune` | kit:main (arg parsing), prune | ws/prune.rs | unported | test_prune, test_jj |
| `kit status` | kit:status_main | ws/status.rs | unported | test_status |
| `kit jj` | jjvcs.py:main | ws/jj.rs | unported | test_jj |
| `kit main` | kit:pin_main | ws/main.rs | unported | test_integration_branch, test_epic |
| `kit setup-worktree` | kit:setup_worktree | ws/setup_worktree.rs | unported | (via hook worktree-create: test_hooks, test_copy_ignored) |
| `kit install` | kit:main (profile parsing), install | install/install.rs | unported | test_install, test_portability |
| `kit uninstall` | kit:main (profile parsing), uninstall | install/uninstall.rs | unported | test_install |
| `kit reap` | hygiene.py:reap_main | install/reap.rs | unported | test_hygiene, test_reap |
| `kit statusline` | kit:statusline | install/statusline.rs | unported | test_port_statusline, test_jj, test_install |
| (helper) what install writes for Claude | kit:managed_block, link_skills, link_workflows | install/context.rs | unported | test_install |
| `kit spaces` | spaces.py:main | ops/spaces.rs | unported | test_spaces, test_land |
| `kit issues` | issues.py:main | ops/issues.rs | unported | test_issues (bin/issues.py directly) |
| `kit epic` | epic.py:main | ops/epic.rs | unported | test_epic |
| `kit secret` | secret.py:main | ops/secret.rs | unported | test_secret, test_sign, test_spaces |
| `kit sign` | sign.py:main | ops/sign.rs | unported | test_sign |
| `kit brew` | brew.py:main | ops/brew.rs | unported | test_brew |
| `kit hosts`, `kit host`, `kit ssh` | hosts.py:main | ops/hosts.rs | unported | test_hosts |
| `kit ci` | ci.py:main | ops/ci.rs | unported | test_ci |
| `kit agents` | agents.py:main | ops/agents.rs | unported | test_agents (bin/agents.py directly) |
| `kit release` | ship.py:cmd_release | ops/release.rs | unported | test_ship |
| `kit deploy` | ship.py:cmd_deploy | ops/deploy.rs | unported | test_ship |
| (helper) release/deploy shared | ship.py | ops/ship.rs | unported | test_ship |
| `kit trace` | kit:main (execs `bun kit/trace/server.ts`) | ops/trace.rs | unported | test_trace, test_status |
| (separate executable) `repo-standard` | bin/repo-standard | ops/repo_standard.rs | unported | test_standard, test_land |
| (separate executable) `spaces-migrate` | bin/spaces-migrate | ops/spaces_migrate.rs | unported | test_portability |

## Hooks (`kit hook <name>`, JSON on stdin)

`worktree-create` and `worktree-remove` exit non-zero on failure (Claude Code acts on it); every other
hook must exit 0 whatever happens (Python prints the exception to stderr and returns 0).

| hook (event) | Python source | Rust module | status | tests |
|---|---|---|---|---|
| `guard` (PreToolUse) | kit:hook_guard → hygiene.py:guard_hook, guard | hooks/guard.rs (+ guard/{py,json,kit}.rs) | ported | through the binary: test_hygiene (ParentStaysPutTest.test_hook_prints_the_decision), test_rewrite (GuardHookRewriteTest), test_epic (GuardTest); test_hygiene's in-process cases (BuildGate, GitGuard, JjGuard, ParentStaysPut, WritesStayInTheRepo, CommandParsing) ported to hooks/guard/tests.rs |
| (helper of guard) Bash rewrites | rewrite.py:rewrite | hooks/rewrite.rs | ported | test_rewrite (GuardHookRewriteTest through the binary; StripNoopCdTest, BackgroundWrapTest ported to rewrite.rs's tests) |
| `stop` (Stop) | kit:hook_stop | hooks/stop.rs | unported | test_hooks, test_merge, test_integrated, test_integration_branch, test_jj |
| `subagent-stop` (SubagentStop) | kit:hook_subagent_stop | hooks/subagent_stop.rs | unported | test_hooks, test_jj |
| `context` (SessionStart) | kit:hook_context | hooks/session_start.rs | unported | test_context, test_hygiene, test_jj |
| `prompt` (UserPromptSubmit) | kit:hook_prompt | hooks/prompt.rs | unported | test_activity, test_context, test_list, test_prune |
| `post-tool` (PostToolUse, async) | kit:hook_post_tool | hooks/post_tool.rs | unported | test_install (load_kit only) |
| `worktree-create` (WorktreeCreate) | kit:hook_worktree_create | hooks/worktree_create.rs | unported | test_hooks, test_copy_ignored, test_jj |
| `worktree-remove` (WorktreeRemove) | kit:hook_worktree_remove | hooks/worktree_remove.rs | unported | test_hooks, test_integrated, test_jj, test_reap |
| `session-end` (SessionEnd) | kit:hook_session_end | hooks/session_end.rs | unported | test_activity, test_context |

`kit:` is `kit/bin/kit`; other files are in `kit/bin/`. Not yet assigned a module: `spacer-runner`
(bash) and `rust-tools.sh` (test_rust_tools), which install links but kit doesn't dispatch.

## Parity baseline

Scaffold, every command unported (shim only), 2026-12-13: `scripts/kit-parity.sh` passes all 504
tests in 35 modules under `KIT_BIN`, the same 504 as the Python kit alone (`--python`). None fails
only under `KIT_BIN`. 269 of the 504 go through `KIT_BIN` (they fail when it points at a binary that
exits 99); the other 235 `load_kit()` or run `bin/*.py`, `repo-standard` or `rust-tools.sh`
directly and test the Python whatever `KIT_BIN` is. A port that keeps the 269 green is at parity
on what the suite can see; the 235 cover logic that needs Rust tests of its own.

`kit --version` starts in about 2 ms (release build, M5 Max: 2.1 ms median against 1.6 ms for
`/usr/bin/true`); the shim adds about 1.3 ms in front of the Python kit's 40 ms.

### guard and rewrite (2026-12-13)

Ported in Rust: no fallback to Python for `kit hook guard`. Still 504 of 504 under `KIT_BIN`. 50 Rust
tests in hooks/guard/{tests,py,json}.rs and hooks/rewrite.rs cover test_hygiene's and test_rewrite's
in-process cases. A differential run fed 5004 hook inputs to both kits (Bash commands in a git repo,
a worktree, a jj repo and workspace, an epic-flow repo, outside git, through a symlink; the edit
tools; run_in_background; malformed JSON; three hygiene.toml variants). Stdout and exit code matched
for every input. Release build, M5 Max, measured by spawning the hook (`/usr/bin/true` is 1.9 ms):
allow path p50 3.8 ms / p95 4.3 ms (Python 64 / 81 ms). Build and test commands still run `ps` as
Python does, about 65 ms on macOS, so the p95 over the whole mix is 67 ms (Python 140 ms).

`toplevel`/`root_of` read `.git`, `gitdir:` and `commondir` directly rather than spawning git. When
GIT_DIR, GIT_WORK_TREE, GIT_COMMON_DIR, GIT_CEILING_DIRECTORIES or GIT_DISCOVERY_ACROSS_FILESYSTEM is
set, they fall back to git. Known differences:
- Error text on stderr is not Python's exception repr. The exit codes match.
- In bookmark arguments, `regex:` patterns use Rust's regex syntax instead of Python's `re`.
- A lone `\uD800` surrogate in the input JSON becomes U+FFFD.
- A non-string `cwd` prints an error to stderr where Python silently allows. Both exit 0 with no output.
