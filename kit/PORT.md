# kit's Rust port

kit moved from Python (`kit/bin/kit`, `kit/bin/*.py`) to Rust (`src-tauri/crates/hut-kit`, a `kit`
binary), one module at a time, the binary a drop-in replacement throughout: until a code path was
ported it returned `Outcome::Unported` and a shim exec'd the Python kit with the same argv, stdin and
env. The port is complete (see "Port complete" at the end): every command and hook is native, the
shim and the Python kit are gone, and kit/tests is the binary's black-box CLI suite. The tables and
dated sections below are the port's record; where they say a path "falls through" to Python, that
was so until the end.

## Adding a command

1. Write the command in its module (paths below are under `src-tauri/crates/hut-kit/src/`). Reuse
   `core/` and `hut_core::{vcs, jj, land, git}` rather than copying them. No async runtime: hooks run
   on every tool call. Return `Outcome::Exit(code)`; argument errors go through `help::ArgError`
   (argparse's shape: usage, `kit X: error: ...`, exit 2).
2. Give it Rust tests for its logic, and CLI tests in kit/tests if its output is what callers read;
   `scripts/kit-parity.sh` builds the binary and runs the suite (`-j 1 test_x` for some modules).

A new command adds its module file and one line in its group's `mod.rs` (`name => ["cmd"]`).

## Commands

| command | Python source | Rust module | status | tests |
|---|---|---|---|---|
| `kit`, `-h`, `--help`, `help` | kit:main (`__doc__`) | main.rs, help.rs | ported | test_brew |
| `kit --version` | (none: Python has no `--version`) | main.rs, help.rs | ported | hut-kit's own |
| `kit sync` | kit:sync, locked_sync | sync/sync.rs | ported (`[[value]]` patterns Rust's regex can't read as `re` does, and Python's exceptions, fall through) | test_sync, test_verify; hut-kit's own |
| `kit verify` | kit:verify, supersede | sync/verify.rs | ported | test_verify, test_status, test_land, test_list; hut-kit's own |
| (helper) [[check]] runner | kit:verify | sync/check.rs | ported | test_verify; hut-kit's own |
| `kit merge-driver` | land.py:merge_driver, driver, jj_driver, register_drivers | sync/merge_driver.rs | ported (no arguments: Python's docstring) | test_land, test_jj |
| `kit copy-ignored` | kit:main, copy_ignored | sync/copy_ignored.rs (the copy: ws/setup_worktree.rs) | ported | test_copy_ignored |
| `kit port` | kit:port | sync/port.rs | ported | test_port_statusline; hut-kit's own |
| `kit run` | run.py:main, run | sync/run.rs | ported (argparse errors/help fall through) | test_run (bin/run.py directly, but for test_kit_dispatches_run), test_secret, test_ship; hut-kit's own (test_run's cases) |
| `kit merge` | kit:main (arg parsing), merge, merge_jj, resolve_jj | ws/merge.rs | ported (epic flow: Python) | test_merge, test_jj, test_land, test_epic |
| `kit land` | land.py:land, land_steps | ws/land.rs | ported (epic flow, argparse errors/help: Python) | test_land, test_issues |
| `kit tidy`, `kit push` | tidy.py:main (Tidy.run, push) | ws/tidy.rs | ported (epic flow, argparse errors/help: Python) | test_tidy, test_epic, test_jj, test_ship |
| `kit list` | kit:listing, print_listing | ws/list.rs | ported | test_list, test_jj |
| `kit prune` | kit:main (arg parsing), prune | ws/prune.rs | ported | test_prune, test_jj |
| `kit status` | kit:status_main | ws/status.rs | ported (`--all`: Python; install/reap.rs's `Reaper::repos` is that repo list now) | test_status |
| `kit jj` | jjvcs.py:main | ws/jj.rs | ported | test_jj |
| `kit main` | kit:pin_main | ws/main.rs | ported | test_integration_branch, test_epic |
| `kit setup-worktree` | kit:setup_worktree | ws/setup_worktree.rs | ported | (via hook worktree-create: test_hooks, test_copy_ignored) |
| `kit install` | kit:main (profile parsing), install, cargo_config, rust_tools_note, installed.json | install/install.rs | ported (everything it writes runs the binary, see below) | test_install, test_portability (install.sh); hut-kit's own |
| `kit uninstall` | kit:main (profile parsing), uninstall, undo_record | install/uninstall.rs | ported | test_install; hut-kit's own |
| `kit reap` | hygiene.py:reap_main, Reaper, schedule, unschedule, launchd_* | install/reap.rs | ported | test_hygiene (ReapTest through the binary); hut-kit's own for its load_kit cases |
| `kit statusline` | kit:statusline | install/statusline.rs | ported | test_port_statusline, test_jj, test_install |
| (helper) what install writes for Claude | kit:HOOKS, KIT_COMMAND, strip_kit_hooks, link, managed_block, link_skills, link_workflows, jj_config | install/context.rs | ported | test_install; hut-kit's own |
| `kit spaces` | spaces.py:main | ops/spaces.rs | ported (`issue verify` and argparse errors/help fall through) | test_spaces, test_land; hut-kit's own |
| `kit issues` | issues.py:main | ops/issues.rs | ported | test_issues (bin/issues.py directly); hut-kit's own |
| `kit epic` | epic.py:main | ops/epic.rs | ported (the commit rule kit merge/push use is ported too, unused until they are) | test_epic; hut-kit's own |
| `kit secret` | secret.py:main | ops/secret.rs | ported | test_secret, test_sign, test_spaces; Rust tests (fake `security`) |
| `kit sign` | sign.py:main | ops/sign.rs | ported | test_sign; Rust tests (FakeSecurity) |
| `kit brew` | brew.py:main | ops/brew.rs | ported | test_brew; Rust tests (its direct-import cases) |
| `kit hosts`, `kit host`, `kit ssh` | hosts.py:main | ops/hosts.rs | ported | test_hosts; Rust tests |
| `kit ci` | ci.py:main | ops/ci.rs | ported (argparse errors/help fall through) | test_ci; hut-kit's own |
| `kit agents` | agents.py:main | ops/agents.rs | ported | test_agents (bin/agents.py directly); hut-kit's own |
| `kit release` | ship.py:cmd_release | ops/release.rs | ported (argparse errors/help fall through) | test_ship; hut-kit's own |
| `kit deploy` | ship.py:cmd_deploy | ops/deploy.rs | ported (argparse errors/help fall through) | test_ship; hut-kit's own |
| (helper) release/deploy shared | ship.py | ops/ship.rs | ported | test_ship; hut-kit's own |
| `kit trace` | trace/server.ts (Bun) | ops/trace.rs | ported (a repo with `[trace] routes` still serves under Bun) | test_trace, test_status; Rust tests |
| `kit repo-standard` (and bin/repo-standard) | bin/repo-standard | ops/repo_standard.rs | ported | test_standard, test_land; Rust tests |
| `kit spaces-migrate` (and bin/spaces-migrate) | bin/spaces-migrate (bash) | ops/spaces_migrate.rs | ported | test_portability (install links only); Rust tests |

### Notes on the ported ops commands

- **Shared helpers** are core/'s (below): one JSON value and writer (`core::pyjson::Py`), one TOML
  reader (`core::config::{parse_toml, load_toml, load_manifest, user_toml}`, the `toml` crate with
  `preserve_order`), one HTTP transport (`core::http`, curl), one hosts resolver (`core::hosts`).
- **argparse**: every command parses its own arguments; what argparse would reject (an unknown or
  ambiguous option, a bad choice, a missing value) gets argparse's usage line, `kit X: error: ...`
  and exit 2 (`help::ArgError`), and options may be abbreviated as argparse allows.
- **HTTPS** (Spaces and Jira for kit spaces/epic/land, brew's livecheck/download/GitHub probe,
  spaces-migrate's Spaces API) goes through curl (`core::http`): no TLS stack in kit. The URL and
  headers (a token) go in a config on curl's stdin, never its argv. A refused connection or a
  timeout is worded as urllib words it; other network errors carry curl's text.
- **repo-standard / spaces-migrate** are `kit` commands. `kit/bin/repo-standard` and
  `kit/bin/spaces-migrate` are two-line wrappers (`exec kit repo-standard "$@"`) that install links
  into ~/.local/bin and test-standard.sh runs.
- **kit trace** serves from Rust (thread per connection, notify for live reload); `kit trace
  service install` points launchd/systemd at the kit binary. A repo with `[trace] routes = "x.ts"`
  (a Bun module) prints one line and runs `serve`, and its service, under Bun with server.ts.
  The Rust proxy speaks plain `http://` upstreams only (https: 502). test_trace's servers and
  watchers now start through `KIT_ARGV`, so they test whichever kit `KIT_BIN` names.

## The shared core (`src/core/`)

What every command module builds on; each file names the Python it ports. Use it rather than
re-running git or re-reading files your own way, and add to it what more than one module needs.

| module | what | Python |
|---|---|---|
| `config` | `.devkit.toml` as typed structs (`Manifest`: main, squash, flow, `[[value]]`, `[[copy]]`, `[[splice]]`, `[[derive]]`, `[[check]]`, `[[merge]]`, `[land]`, `[release]`, `[trace]`, `[[device]]`; unknown keys ignored, `raw` keeps the table), `load`, `load_or_default`, `match_globs`, `fnmatch`; any TOML file as a `Py` (`parse_toml`, `load_toml`, `load_manifest`, `user_toml`) | `load`, `match`, `tomllib` |
| `run` (git) | also `git_out` (the whole std Output, extra env, a timeout) | `run_git(..., env=, timeout=)` |
| `repo` | `toplevel`, `root_of`, `git_dir`, `common_dir` (all four from the filesystem, as git discovers a repo; git itself when GIT_DIR and the like are set), `state_dir(top, common)`, `common_state`, `rev`, `is_dirty`, `current_branch`, `is_agent_worktree`, `WORKTREE_DIRS`, `resolve` (Path.resolve), `py_str` (str(Path)) | same names |
| `integration` | `integration`, `integration_source` (hut_core::vcs::integration_source's order, cached; kit's epic flow first), `flow`, `is_epic_flow`, `home_branch`, `active_epic`, `origin_owner`, `is_epic_key` | same names |
| `worktree` | `Worktree`, `worktrees`, `git_worktrees`, `integrated` (the six checks), `ahead_count`, `owner`, `owner_of`, `land_target`, `land_target_file`, `ws_target`, `jj_pending`, `jj_unlanded`, `remove_worktree`, `remove_workspace`, `drop_empty_parents`, `worktree_age`, `parse_age` | same names |
| `state` | activity markers (`activity`, `marker`, `set_activity`, `clear_activity`, `Activity::is_working`, `STALE_WORKING`), `session_file`, `user_config`, `user_state`, `config_home`, `home`, `now`, `local_time` (strftime) | same names; `time.strftime` |
| `run` | `git`, `git_ok`, `git_check` (check=True), `run_git`, `run_git_env`, `git_cmd`, `shell`, `Cmd` (env, stdin, timeout, detached), `Out`, `last_line` | `git`, `run_git` |
| `jj` | `binary` (`$KIT_JJ`), `run`, `out`, `sym`, `workspaces`, `workspace_name`, `changes`, `pending`, `conflicts`, `commit_of`, `bookmark_exists`, `tool_config`, `advance`, `Tools` (kit's runners for hut_core::land) | bin/jjvcs.py |
| `drivers` | kit-union-sorted (`union_sorted`), kit-regen (`regen_command`, `record_regen`, `finish_regen`, `finish_regen_jj`), `attr_driver`, `unmerged`, `resolve_open`, `rebasing`, `DRIVER_INFO` (kind and description, what install registers) | land.py's driver half, `DRIVERS` |
| `notify` | `notify_cmd`, `notify` (nothing under `KIT_NO_NOTIFY`) | same names |
| `procs` | `process_table`, `own_line`, `processes_in`, `reap` | same names |
| `kit` | kit running itself: `exe`, `spawn` (detached), `run_quiet`, `spawn_verify`, `main_moved`, `after_main_moved` (sync's `locked_sync`, derive only, then `kit verify` when `wants_verify`), `secret_get` (`kit secret get` as a subprocess) | `spawn`, `spawn_verify`, `after_main_moved`, `secret.get` |
| `pyjson` | JSON byte for byte as `json.dumps` writes it (`dumps`, `dumps_with(indent, sort_keys)`, `dumps_indent(indent, ensure_ascii)`, `string` ensure_ascii, `string_unicode`), `js_stringify` (JavaScript's), ordered `loads`/`loads_bytes`, `repr`, `Py` (`get`, `get_mut`, `set`, `remove`, `at`, `with`, `as_str`, `int`, `arr`, `truthy`) + `pyobj!` | `json`, `repr` |
| `http` | HTTP through curl: `request` (the token in a config on curl's stdin), `curl`, `error` (urllib's words), `base64`, `quote`, `urlencode` | spaces.py's `http`, `urllib.parse` |
| `hosts` | hosts.toml (`load_hosts`, `find`), `reachable`, `is_local`, `local_names`, `resolve`, `ssh_argv` | bin/hosts.py |
| `sys` | `print`/`println`/`eprintln` (a closed pipe ignored), `run`, `run_capture`, `Ran`, `which`, `expanduser`, `realpath`, `exec`, `strerror`, `splitlines`, `py_int`, `TempDir` | the standard library |
| `time` | `now`, `now_ms`, `iso` (`datetime.fromisoformat`), `iso_ms`/`parse_iso_ms` (JavaScript's), `civil`, local time | `datetime`, `Date` |

`core::pyrepr` is Python's `repr()` of a str. Native jj landing is one implementation:
`hut_core::land::land_stack` (with `Tools` for the runners and `StackHooks` for kit's merge
drivers, kit-regen and notes) runs both `kit merge` on a jj workspace and term.hut's
`land_native`; `hut_core::land::advance_with` moves the bookmark for both, and
`hut_core::land::lock_landing` is the land lock. Only the conflict report differs: kit lists every
conflicted change, as its Python did; term.hut leaves out empty ones.

### ops/ helpers

The ops commands' private helpers (`ops/util.rs`, `ops/util2.rs`, `ops/pyjson.rs`, `ops/http.rs`,
`ops/hosts_lookup.rs`) were folded into core/ when the port finished: see "Port complete".

Known differences from the Python: `kit agents audit` lists conflicted files with equal counts in the
order they first appear, where Python's order is a set's (it varies run to run); a naive timestamp
(no offset) is read as UTC where Python reads local time; an error Python would end with a
traceback (a broken TOML file, malformed JSON from the server) ends with a one-line `kit X: ...`
message and exit 1 instead. TOML tables are read in file order, as tomllib reads them.

## Hooks (`kit hook <name>`, JSON on stdin)

`worktree-create` and `worktree-remove` exit non-zero on failure (Claude Code acts on it); every other
hook must exit 0 whatever happens (Python prints the exception to stderr and returns 0).

| hook (event) | Python source | Rust module | status | tests |
|---|---|---|---|---|
| `guard` (PreToolUse) | kit:hook_guard → hygiene.py:guard_hook, guard | hooks/guard.rs (+ guard/{py,json,kit}.rs) | ported | through the binary: test_hygiene (ParentStaysPutTest.test_hook_prints_the_decision), test_rewrite (GuardHookRewriteTest), test_epic (GuardTest); test_hygiene's in-process cases (BuildGate, GitGuard, JjGuard, ParentStaysPut, WritesStayInTheRepo, CommandParsing) ported to hooks/guard/tests.rs |
| (helper of guard) Bash rewrites | rewrite.py:rewrite | hooks/rewrite.rs | ported | test_rewrite (GuardHookRewriteTest through the binary; StripNoopCdTest, BackgroundWrapTest ported to rewrite.rs's tests) |
| `stop` (Stop) | kit:hook_stop, response_limits, cap_reply | hooks/stop.rs (+ hooks/land.rs) | ported | test_hooks, test_merge, test_integrated, test_integration_branch, test_jj |
| `subagent-stop` (SubagentStop) | kit:hook_subagent_stop | hooks/subagent_stop.rs (+ hooks/land.rs) | ported | test_hooks, test_jj |
| `context` (SessionStart) | kit:hook_context, context_lines and its lines; hygiene.py:register | hooks/session_start.rs | ported | test_context, test_hygiene, test_jj |
| `prompt` (UserPromptSubmit) | kit:hook_prompt, duplicate_prompt, intent_hint | hooks/prompt.rs | ported | test_activity, test_context, test_list, test_prune; test_context's in-process IntentTest and test_log_is_trimmed in prompt.rs's tests |
| `post-tool` (PostToolUse, async) | kit:hook_post_tool, locked_sync | hooks/post_tool.rs | ported (`kit sync` itself: sync/) | test_install (load_kit only) |
| `worktree-create` (WorktreeCreate) | kit:hook_worktree_create, create_workspace | hooks/worktree_create.rs | ported | test_hooks, test_copy_ignored, test_jj |
| `worktree-remove` (WorktreeRemove) | kit:hook_worktree_remove | hooks/worktree_remove.rs | ported | test_hooks, test_integrated, test_jj, test_reap |
| `session-end` (SessionEnd) | kit:hook_session_end | hooks/session_end.rs | ported | test_activity, test_context |
| (helper) hook input, dispatch and error semantics | kit:main's `hook` branch, quietly, short | hooks/common.rs | ported | every hook test |
| (helper) the merge gate | kit:land_here, land_workspace, land_blocks, rebase_branch, last_reply | hooks/land.rs | ported | test_hooks, test_jj (HookTest, LandTargetTest); last_reply, land_blocks in land.rs's tests |

`kit:` was `kit/bin/kit`; other files were in `kit/bin/`. Not commands: `spacer-runner` (bash) and
`rust-tools.sh` (test_rust_tools), which install links or runs but kit doesn't dispatch.

## Parity baseline

Scaffold, every command unported (shim only), 2026-12-13: `scripts/kit-parity.sh` passes all 504
tests in 35 modules under `KIT_BIN`, the same 504 as the Python kit alone (`--python`). None fails
only under `KIT_BIN`. 269 of the 504 go through `KIT_BIN` (they fail when it points at a binary that
exits 99); the other 235 `load_kit()` or run `bin/*.py`, `repo-standard` or `rust-tools.sh`
directly and test the Python whatever `KIT_BIN` is. A port that keeps the 269 green is at parity
on what the suite can see; the 235 cover logic that needs Rust tests of its own.

ops, first half (spaces, issues, epic, ci, agents, release, deploy), 2026-12-13: still all 504 pass
under `KIT_BIN`, and the commands run in Rust (checked against the Python on fake Spaces, Jira, gh and
fixtures with `KIT_PY=/nonexistent`, so nothing could fall through); hut-kit has 38 Rust tests
for them, covering what test_spaces, test_issues, test_ci, test_ship and test_agents check in-module.

Ops, second half (secret, sign, brew, hosts/host/ssh, trace, repo-standard, spaces-migrate),
2026-12-13: all 504 still pass under `KIT_BIN`, and under `--python`. test_trace now runs its
servers through `KIT_ARGV` (12 tests, Rust server under `KIT_BIN`), and bin/repo-standard execs
`$KIT_BIN repo-standard`, so test_standard and test_land's audit test the port too. hut-kit has 54
Rust tests for these modules (util2, secret, sign, brew, hosts, repo_standard, spaces_migrate,
trace), covering the cases test_secret, test_sign, test_brew and test_hosts check by importing the
Python directly.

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

### sync/ (2026-12-13)

`kit sync`, `kit verify` (and its `[[check]]` runner), `kit merge-driver`, `kit copy-ignored`, `kit
port` and `kit run` run in Rust. 512 of 512 under `KIT_BIN` (504 plus test_verify's 8); with
`KIT_PY=/nonexistent`, test_verify, test_sync, test_run, test_merge and test_land's merge-driver
cases pass, so nothing they cover falls through (the rest of those modules need the unported
worktree-create hook or statusline). 20 Rust tests in sync/ and core/kit.rs cover what test_run
(which runs bin/run.py), test_sync and test_copy_ignored check in-module. A differential run of
edge cases (Python-only patterns, missing files, bad TOML, failing derives, merge-driver and run
usage errors) matched the Python's stdout, stderr, exit code, files and verify state.

- `verify.json` keeps the Python's keys and order (`sha`, `started`, `status`, `failed`, `green`,
  then `unavailable` when there is one, `finished`; `indent=1`), so ws/status.rs, ws/list.rs and
  the Python statusline/context hooks read it unchanged. `verify.log`, `verify.pid`, `verify.lock`,
  `main.seen`, `sync.lock`/`sync.again` and `derive-<name>` stamps are the same files.
- The fix ported in both kits: `after_main_moved` runs verify when the repo has `[[check]]`s **or a
  `verify.json` exists**, even without a `.devkit.toml`, so a landing that removes the last check
  records green for the new sha instead of leaving the old red (test_verify's
  `test_landing_that_removes_*`; core::kit::wants_verify).
- `kit sync` and `kit verify` fall through to the Python before doing anything when a `[[value]]`
  pattern may read differently in Rust's regex (one it rejects, e.g. look-around or backreferences,
  or a `$` outside `(?m)`, which Python also matches before a final newline). Where the Python
  raised (missing file, splice markers not found, a manifest that doesn't parse), `kit sync` falls
  through too and the Python's traceback is the output; `kit verify` prints `kit verify: <error>`
  and exits 1 where the Python printed a traceback (exit 1 too).
- setup-worktree and after_main_moved call `locked_sync` in-process instead of running `kit sync`.
- `kit merge-driver install` registers this binary (`'<kit>' merge-driver <kind> %O %A %B %P`)
  where the Python registered `<python> kit/bin/kit`; the output is the same.
- `kit run`: when the command can't be started (argv form, a missing program) the Rust prints
  `kit run: <program>: <error>` and exits 1 after the `kit run: log` line, where the Python raised
  (traceback, exit 1). SIGTERM/SIGINT are noticed at the next poll (0.3 s) rather than at once.
  Empty matches adjacent to a previous match in `re.sub` (Python 3.7+) aren't produced by Rust's
  regex; no real pin pattern matches empty.

### install, uninstall, reap, statusline (2026-12-13)

Ported in Rust, no fallback to Python: `kit install`, `kit uninstall`, `kit reap`, `kit statusline`
(install/). Still 504 of 504 under `KIT_BIN` (and test_portability, test_install, test_rust_tools,
test_hygiene under `--python`). hut-kit has 27 unit tests in install/ (the hook matcher, records and
their merge, installed.json, the CLAUDE.md block, links, jj's conf.d text, undo of each record kind,
reap's config, walk, `%g`, plist, cron, statusline) and 11 end-to-end tests in `tests/install.rs`
(the binary in a throwaway HOME): test_install's load_kit cases (profiles, reinstall keeping the
pre-kit value, uninstall restoring and idempotent, user changes kept, ops/generic, a tool moved
aside, a moved kit's hooks replaced, launchd load/unload with a fake launchctl, jj identity,
isolation) and test_hygiene's (a failed prune's short log line, roots, schedule).

Everything install writes runs the binary, not `python3 kit/bin/kit`:
- `kit install` copies itself to `~/.local/libexec/kit/kit` (to a temp file, then renamed over, so a
  running hook never sees half a binary; skipped when it already is that file) and links
  `~/.local/libexec/kit/python-kit` → `<checkout>/kit/bin/kit`, which the shim prefers after
  `$KIT_PY` (src/shim.rs). Both are recorded (generic `files` with sha256, `links`), so uninstall
  removes them, and the empty dir.
- Hooks: `'<home>/.local/libexec/kit/kit' hook <name>`; status line `'<…>/kit' statusline`;
  `~/.local/bin/kit`: `exec '<…>/kit' "$@"`; git drivers `'<…>/kit' merge-driver <kind> %O %A %B %P`;
  jj's merge tools `program = "<…>/kit"`; launchd `ProgramArguments` `[<…>/kit, reap]`, cron
  `nice -n 15 <…>/kit reap`.
- Dedupe by shape: a kit command is `[python] <path>/bin/kit hook X` (the Python kit, any checkout) or
  `<path>/libexec/kit/kit hook X` (the binary), quoted or not, in both kits' matchers (context.rs's
  `KIT_COMMAND`, kit/bin/kit's), so either kit's install replaces the other's hooks and either
  uninstall removes them.
- kit/install.sh picks the binary: `$KIT_BIN`, else `cargo build --release -p hut-kit` and
  `$CARGO_TARGET_DIR|src-tauri/target/release/kit`, else a prebuilt `kit/bin/kit-rs`, else (no cargo,
  a failed build, or `KIT_INSTALL_PYTHON=1`) the Python kit installs itself and says so. It exports
  `KIT_PY=<checkout>/kit/bin/kit` so a binary from elsewhere installs this checkout.

Differences from the Python: install's summary line names the binary (`~/.local/bin/kit ->
~/.local/libexec/kit/kit`) where Python named its interpreter; installed.json's `python` is the
interpreter the shim would use (first python3 ≥ 3.11, Homebrew's first) rather than the one that ran
install; generic's record also lists the binary and the python-kit link. A settings.json that isn't a
JSON object, or install failing midway, prints `kit install: <error>` and exits 1 (Python: a
traceback, exit 1). The plist XML-escapes `&<>` in paths. `kit reap`'s log lines match byte for byte
(checked side by side on a sandbox HOME); a prune that panics is logged as `Error('…')` (Python: the
exception's repr). `kit statusline` matched the Python on a git repo, a jj workspace, a plain dir, `/`
and bad JSON.

Still Python after this and sync/ (through the shim, so Python ≥ 3.11 stays needed): `kit trace`,
`kit secret`, `kit sign`, `kit brew`, `kit hosts`/`host`/`ssh`, `kit status --all` (the hooks
are all Rust now: see "the other hooks" below), the epic flow of merge/land/tidy, argparse errors/help of the ops commands,
land/tidy and run, `spaces issue verify`, sync/'s own fall-throughs (above), and the separate
executables repo-standard and spaces-migrate.

### the other hooks (2026-12-13)

stop, subagent-stop, context, prompt, post-tool, worktree-create, worktree-remove and session-end
run in Rust: no `kit hook` falls through to Python any more. 512 of 512 under `KIT_BIN` (after
sync/ and install/); with `KIT_PY=/nonexistent`, test_hooks, test_context, test_activity, test_jj,
test_integrated, test_integration_branch, test_copy_ignored, test_reap, test_list and test_prune all
pass (144 tests), so nothing they cover falls through. 18 new Rust tests in
hooks/{common,land,stop,session_start,prompt}.rs cover what test_context checks in-process
(IntentTest, test_log_is_trimmed) and the pieces (last_reply, land_blocks, the release and trace
lines, owners, response limits). A differential run (a throwaway harness: each case's fixture
built twice, the Python kit on one and the binary on the other) compared 99 hook calls: context with
peers, hosts, secrets, release, trace and a red main; the epic flow with and without an active epic;
duplicate prompts and intent hints; stop in the main checkout with owned and unowned worktrees, in a
worktree that lands, stays dirty or conflicts four times; the reply cap from a message and a
transcript, with responses.toml limits; subagent-stop; worktree create and remove; jj workspaces
(undescribed changes, landing, a workspace owned by the session, removal kept for unlanded work);
malformed input to every hook. Stdout and exit codes matched for all of them.

How they call kit: `kit merge` (the merge gate) runs in-process through ws/merge.rs from the main
checkout, as the Python's subprocess did (the epic flow, which ws/merge.rs leaves to Python, runs
`kit merge` as a process); worktree-remove uses core::worktree::remove_worktree; worktree-create
starts `kit setup-worktree` (ws/, this binary) detached. `kit sync` (post-tool, under the
checkout's `sync.lock` as locked_sync held it, so the `kit sync` command must not take that lock
itself) and `kit sync --derive-only`/`kit verify` (after main moves) run as this binary, so they
switch over when sync/ is ported.

Speed: these run on every prompt and stop, so git is asked only what the answer needs.
core::repo finds the checkout, git dir and common dir from the filesystem; stop reads
`git worktree list` only when the repo has linked worktrees, the integration branch only when a
worktree is in play, and the sessions that own worktrees in one `git config --get-regexp`.
hut_core's git runner waited for each command in 25 ms naps; it now waits on a thread (exact), and
`integration_source` reads `devkit.mainPinned` and `devkit.main` in one call. Release build, M5 Max,
p50 (p95) by spawning the hook from Python, Python kit against Rust:

| hook | Python | Rust |
|---|---|---|
| context, no other sessions | 92.6 (101.1) ms | 4.3 (4.7) ms |
| prompt, no other sessions | 112.6 (114.0) ms | 5.8 (6.4) ms |
| stop, no worktrees | 113.7 (123.6) ms | 4.4 (4.7) ms |
| context, one other live session | 150.4 (159.0) ms | 33.9 (36.7) ms |
| prompt, one other live session | 163.1 (175.1) ms | 35.6 (39.9) ms |
| stop, main checkout with 3 worktrees | 135.5 (145.7) ms | 16.9 (17.2) ms |
| stop, agent worktree with nothing to land | 202.0 (217.5) ms | 58.3 (60.3) ms |

What's left is git (about 6 ms a call here): the integration branch (3 calls) and two per live
peer at SessionStart and on a prompt.

Known differences:
- Unreadable JSON on stdin exits 1 with a one-line `kit hook NAME: ...` rather than a traceback.
- A field of the wrong type (a non-string `cwd`, `prompt` or `transcript_path`) is read as missing,
  where the Python raised (stderr, exit 0, or exit 1 for the worktree hooks) or used it.
- A transcript line whose `message` or content blocks aren't objects is skipped; the Python raised
  (no cap, or a failed hook).
- `kit merge` from the merge gate has no 100 s limit in-process (the epic flow's subprocess does).
- post-tool runs `kit sync` at most 50 times in a row while other hooks keep flagging it again
  (Python: no limit).

## Port complete (2026-12-13)

Every command and hook is native. `Outcome::Unported` and the shim are gone; an argument the Python
left to argparse gets argparse's usage line, `kit X: error: ...` and exit 2 (`help::ArgError`),
abbreviations included. Nothing in the binary is Python: no `include_str!`/`include_bytes!` reads
`kit/bin` (kit trace embeds kit/trace's `client.js`, `client.css` and `server.ts`, the Bun server it
hands a repo with `[trace] routes` to).

**One set of helpers.** ops/'s private helpers were folded into core/: `ops/pyjson.rs` and
util2's JSON value into `core::pyjson::Py` (one JSON value, one writer for Python's `json.dumps` and
JavaScript's `JSON.stringify`); util2's hand-written TOML parser and util's `load_toml`/
`load_manifest`/`user_config` into `core::config` (the `toml` crate, file order kept); `ops/http.rs`
(ureq with rustls, falling back to curl) and brew's and spaces-migrate's own curl calls into
`core::http`, curl only, the token always in a config on curl's stdin; `ops/hosts_lookup.rs` and
ops/hosts.rs's resolver into `core::hosts` (ops/hosts.rs keeps the CLI); util/util2's process,
path, time and repo helpers onto `core::{sys, time, repo, run, integration, worktree, notify, kit}`.
The guard keeps its own JSON value (`hooks/guard/json.rs`: integers as written, Python's error
words for malformed input) and TOML reads (`hooks/guard/kit.rs`), which its byte-for-byte parity and
its 5 ms budget depend on.

**Deleted**: `kit/bin/kit` and `kit/bin/{agents,brew,ci,epic,hosts,hygiene,issues,jjvcs,land,rewrite,
run,secret,ship,sign,spaces,tidy}.py`. `kit/bin/repo-standard` and `kit/bin/spaces-migrate` are
two-line wrappers (`exec kit repo-standard "$@"`); `rust-tools.sh` and `spacer-runner` stay.
`kit/install.sh` needs cargo (without it, it prints how to get Rust and exits 1), builds `--profile
kit`, installs `~/.local/libexec/kit/kit` with `~/.local/bin/kit` linked to it and runs `kit install
--profile ops`.

**Tests.** `cargo test -p hut-kit`: 293 (278 unit, 15 end to end in tests/install.rs); kit/tests,
the CLI suite (Python only runs it; `kittest.py` puts the binary under test on PATH as `kit`): 393
tests in 36 modules, all through the binary. Cases that imported the Python were dropped from
kit/tests where Rust tests already had them, and ported first where they didn't:

| Python case | now |
|---|---|
| test_brew: sync outside a repo | ops/brew.rs `sync_outside_a_repo_clones_into_the_system_temp_dir` |
| test_hygiene: home as a root | install/reap.rs `home_as_a_root_finds_repos_straight_in_it_and_skips_library_and_hidden_dirs` |
| test_hygiene: launchd into gui, user-domain fallback without a GUI session, fallback on 125, reinstall moving domains | tests/install.rs `launchd_*` (the binary, a fake launchctl) |
| test_issues: the dry-run text, the skip_labels override | ops/issues.rs `skip_labels` (`main_to` writes to a buffer) |
| test_reap: found by cwd, a terminal's process spared, SIGKILL after the grace period | core/procs.rs (real processes, a pty) |
| test_run: the line-buffered pipeline, SIGTERM (and every other case) | test_run, now against the binary |
| test_sign: KIT_SIGN_SECRET | ops/sign.rs `kit_sign_secret_names_the_secret`, and test_sign's CliTest |
| test_ship: mac-app deploy to a remote host | test_ship, through the binary (host `127.1`: this machine under a name kit doesn't call its own) |
| test_tidy: the hidden rebase conflict | ws/tidy.rs `a_hidden_rebase_conflict_puts_the_branch_back` (`land_with` takes the merge) |
| test_rewrite: `cd ~/<name>` | hooks/rewrite.rs `spellings_isolation_cannot_resolve` (HOME set under the env lock), and test_rewrite through the binary |

test_hygiene's guard cases, test_rewrite and test_agents now run the binary (`kit hook guard`,
`kit agents audit --json`) instead of importing the Python; test_install drives `kit install` and
`kit uninstall`; test_portability runs install.sh with `KIT_BIN`.

**Size** (`cargo build -p hut-kit --profile kit`, aarch64-apple-darwin, Rust 1.99.1): 4,166,592
bytes before, 3,136,560 after; dropping ureq took rustls, ring and webpki out.

**Speed** (the same build, p50 of 40 runs spawned from Python in a throwaway HOME and repo, M5 Max;
unchanged by this step):

| command | p50 |
|---|---|
| `kit hook guard`, `ls -la` | 5.3 ms |
| `kit hook guard`, `cargo test -p x` (the build gate reads `ps`) | 51.5 ms |
| `kit hook context` | 4.2 ms |
| `kit hook prompt` | 5.5 ms |
| `kit hook stop` (main checkout, one worktree) | 16.7 ms |
| `kit list` | 145.9 ms |
| `kit status` | 145.9 ms |

Not native: `kit trace` in a repo with `[trace] routes` (a Bun module) still serves under Bun with
kit/trace/server.ts; spacer-runner and rust-tools.sh are shell, as they always were.
