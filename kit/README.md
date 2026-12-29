# devkit

Keeps every repo in `~/code` in line with itself without slowing anyone down. The ideas
come from Anthropic's Scion/Antique write-up ("Redesigning source control at Anthropic",
Oct 2026), scaled down to one person and many agents:

| Scion | here |
|---|---|
| store the change; derive everything else | each value has one source; pins, copies and built files are derived, built files are gitignored |
| no global merge lock; test after merge, before deploy | nothing slow gates local work; checks run on main after it lands, in the background |
| automated bisect and revert | a red main is announced (notification + context on the next prompt) and fixed forward first |
| cost scales with the change | only checks whose inputs changed since they last passed run |
| short-lived changes, few refs | worktree per task, owned by a subagent and merged into main by the Stop gate; the main session stays on main |

## Install

    ~/code/conch/kit/install.sh

macOS and Linux alike. kit is one Rust binary (`src-tauri/crates/hut-kit`), with no Python or other
runtime behind it: install.sh builds it with cargo (`cargo build --profile kit -p hut-kit`, the
size-tuned profile; without cargo it says how to get Rust and exits 1), installs it as
`~/.local/libexec/kit/kit` with `~/.local/bin/kit` linked to it, then runs `kit install --profile ops`
(everything below; it turns that link into its recorded wrapper). Rerun it after changing kit. Needs git 2.38+ and curl (jq only for
`spacer-runner`; Bun only for `kit trace` in a repo with `[trace] routes`).

`kit install [--profile generic|ops]` (default ops) comes in two profiles; ops implies generic:

- **generic**, safe for anyone (Conch's "Repo standards (kit)" setting runs this one): every hook in
  `~/.claude/settings.json` (user level, so every repo gets them and none carries a copy; the guard is
  one of them), kit's status line if you have none, a `~/.local/bin/kit` wrapper running the
  installed binary (`~/.local/libexec/kit/kit`, with a `kit-dir` link to this checkout's `kit/`), the `jj` and `trace-comments` skills linked into `~/.claude/skills`, the jj config in
  `~/.config/jj/conf.d/devkit.toml` (and jj's user.name/email from git when jj has none), kit's
  global git merge drivers, `.worktrees/` in the global git ignore, and `kit reap` scheduled
  (launchd or cron; not with `KIT_NO_SCHEDULE` set).
- **ops**, HutsonLabs: Spaces (`repos.hutson.cloud`) over SSH everywhere (a global git `insteadOf` rewrite,
  and cargo set to fetch with the system git so git dependencies follow it; manifests keep https
  URLs, so container builds without SSH keys still work), `fetch.prune`, `repo-standard`,
  `spaces-migrate` (two-line wrappers for `kit repo-standard` / `kit spaces-migrate`) and `spacer-runner`
  linked into `~/.local/bin`, the agent rules as a managed block
  in `~/.claude/CLAUDE.md`, the settings baseline (no tool attribution, the deny list), the
  `land-issues` workflow, and a note when the Rust dev tools are missing.

Kit's hook entries are recognised by shape (`'<any path>/libexec/kit/kit' hook <name>`, and the
retired Python kit's `'<python>' '<any path>/bin/kit' hook <name>`, quoted or not, and `… statusline`),
so installing from a moved kit (`~/code/devkit` before) replaces the old entries instead of adding a
second set; other hooks are left alone.

Every install records what it changed in `~/.config/devkit/installed.json`, merged across runs (the
value from before kit's first install is kept):

```json
{"version": 1, "kit": "/Users/me/code/conch/kit",
 "profiles": ["generic", "ops"], "updated": "2026-12-13T10:00:00-0600",
 "items": {
  "generic": {"settings_file": "~/.claude/settings.json",
              "hooks": [{"event": "Stop", "command": "'~/.local/libexec/kit/kit' hook stop"}, …],
              "statusline": "'~/.local/libexec/kit/kit' statusline",
              "files": [{"path": "~/.local/bin/kit", "sha256": "…"}, {"path": "~/.local/libexec/kit/kit", "sha256": "…"}, {"path": "~/.config/jj/conf.d/devkit.toml", "sha256": "…"}],
              "links": [{"path": "~/.claude/skills/jj", "target": "…/kit/claude/skills/jj", "aside": null}, …],
              "git_config": [{"key": "merge.kit-regen.driver", "value": "…", "previous": null}, …],
              "jj_config": [{"key": "user.name", "value": "…"}],
              "lines": [{"path": "~/.config/git/ignore", "line": ".worktrees/", "created": false}],
              "schedule": {"kind": "launchd", "label": "com.hutsonlabs.devkit.reap", "plist": "~/Library/LaunchAgents/…plist"},
              "settings": [], "deny": [], "blocks": [], "appends": []},
  "ops": {"settings": [{"key": "attribution", "value": {"commit": "", "pr": ""}, "had": false, "previous": null}, …],
          "deny": ["Bash(git push --force *)", …],
          "blocks": [{"path": "~/.claude/CLAUDE.md", "begin": "<!-- devkit:begin -->", "end": "<!-- devkit:end -->"}],
          "links": [{"path": "~/.local/bin/spacer-runner", "target": "…", "aside": null}, …],
          "git_config": [{"key": "url.ssh://git@repos.hutson.cloud:2222/.insteadOf", "value": "https://repos.hutson.cloud/", "previous": null},
                         {"key": "fetch.prune", "value": "true", "previous": "false"}],
          "appends": [{"path": "~/.cargo/config.toml", "text": "[net]\ngit-fetch-with-cli = true\n", "created": true}], …}}}
```

(Paths are absolute in the file.) `kit uninstall [--profile generic|ops|all]` (default all) reverses
exactly that, and only what is still kit's: hook entries and the status line only while they are
kit's commands, a file only while its sha256 matches, a link only while it points into kit (a real
file moved aside to `<name>.pre-devkit` comes back), a git or jj config key only while it holds kit's
value (then restored to `previous`, or unset), a setting only while it holds kit's value. Whatever
you changed since is kept and listed. `--profile ops` leaves generic installed; `generic` or `all`
removes everything. A second run is a no-op. The reap schedule is left alone when `KIT_NO_SCHEDULE`
is set.

**Conch ships kit.** The app and conch-server each carry a kit for their platform, with these files (skills,
templates, tools) inside it, so it installs without a checkout: `kit install` then writes them to
`~/.local/libexec/kit/data` and uses them there. A checkout that the last install read is kept as the source
while it exists. Each time the app or a conch-server daemon starts, it runs `kit install --refresh`: where kit
is installed and older, this one replaces it in the same profile; otherwise nothing happens. It never installs
kit for the first time and never puts an older kit over a newer one. Turn kit on in Conch's Settings, or on a
remote host with `conch-server kit install --profile generic`.

On a machine without Conch, or to work on kit, clone from origin and install:

    git clone ssh://git@repos.hutson.cloud:2222/HutsonLabs/conch.git ~/code/conch && ~/code/conch/kit/install.sh

Every hook is a `kit hook <name>` subcommand of the binary (`src-tauri/crates/hut-kit/src/hooks/`).

| hook | what it does | cost while you work |
|---|---|---|
| WorktreeCreate | `.worktrees/<name>` on `worktree-<name>`, off local or origin main (whichever contains the other); then, in the background, clone gitignored caches from the main checkout and `kit sync` | none |
| WorktreeRemove | stop processes left running in it, remove it, and its branch once merged; a dirty worktree is kept | < 1 s |
| Stop | merge gate: a session running in an agent worktree has it landed (`kit merge`, worktree kept); worktrees its subagents left unlanded block once, and again only when their work changes (one whose agent is still running doesn't); then the [reply cap](#replies-scratch-files-and-background-commands); marks the worktree idle | git only, < 1 s; a merge when there's work to land |
| SubagentStart | kit's rules in short, for a subagent that doesn't get them from CLAUDE.md (`hooks/rules.rs`) | one file |
| SubagentStop | a subagent in an agent worktree: uncommitted (jj: undescribed) work blocks once for a commit, and stays in the worktree with a note if it is still so; committed work lands in main (`kit merge`) and the worktree goes; a failed merge blocks up to 3 times; an agent that is still working, or that ends in a worktree made for someone else, lands nothing (below) | a merge when there's work |
| PostToolUse (edits, Bash) | `kit sync` the edited checkout; if main moved, rebuild main's derived files and start `kit verify` | async, never blocks |
| SessionStart | kit's rules in short when CLAUDE.md doesn't give them (the generic profile, or `CLAUDE_CODE_DISABLE_CLAUDE_MDS`); then a few lines, only those that apply: main is red; other live sessions in the repo, their worktree, branch and changed files ("don't edit these"); machines from `hosts.toml`; secret names from `secrets.toml`; the repo's `[release]`; its trace URL | local files and git, ~100 ms |
| UserPromptSubmit | red main; other sessions again only if they changed; the same prompt sent to another session in the last 3 min; a one-line hint at the kit command for a release, cleanup, push or device install; marks the worktree's agent working | local files and git |
| SessionEnd | clears the session's activity marker | one file |
| PreToolUse (Bash, EnterWorktree, Write, Edit, MultiEdit, NotebookEdit) | the guard: see [Machine hygiene](#machine-hygiene-guard-and-reap) | ~40 ms; `ps` only for a build |

"Merged" means main already has the branch's content, by any of six checks, cheapest first:
same commit, ancestor, empty three-dot diff, identical trees, a simulated merge that changes
nothing (plain and squash merges), or the branch's whole diff matching one commit on main by
patch-id (a squash merge that main has since edited over).

The integration branch comes from one place: a pin for this clone (`kit main BRANCH`), else
`main =` in the main checkout's `.devkit.toml`, else the `devkit.main` repo config (a cache), else
`origin/HEAD`, else a local `main` or `master`. The default stays `main`; the pin is for a
workstation that must land elsewhere, e.g. `kit main dev` where `main` is protected.

### Caches for new worktrees: `.worktreeinclude`

A new worktree gets the main checkout's gitignored entries that `.worktreeinclude` names
(gitignore syntax, the same file Claude Code desktop reads), e.g. `target/`, `node_modules/`,
`.env`. Without the file, only `.env`. They are cloned copy-on-write (`cp -c` on APFS,
`cp --reflink=auto` on btrfs/XFS), so a 10 GB `target/` costs seconds and no disk; elsewhere it
is a plain copy. mtimes are kept, so builds stay incremental. Existing files are never overwritten.

### Rust dev tools: `bin/rust-tools.sh`

The Rust tool set every machine should have lives in [`bin/rust-tools.sh`](bin/rust-tools.sh)
and nowhere else, so a lost `~/.cargo` is one command to rebuild:

- rustup components `clippy`, `rustfmt`, `rust-src`, `llvm-tools-preview`
- targets `wasm32-unknown-unknown`, `wasm32-wasip1`
- `cargo-binstall` first, then via `cargo binstall -y --locked` (falling back to
  `cargo install --locked` per tool): `cargo-nextest`, `cargo-deny`, `cargo-hakari`,
  `cargo-llvm-cov`, and `wasm-bindgen-cli` pinned to 0.2.129
- `[net] git-fetch-with-cli = true` in `~/.cargo/config.toml` (install.sh calls
  `rust-tools.sh --cargo-config` for this, so the logic has one copy)

`wasm-bindgen-cli` is pinned because the CLI must be exactly the version of the `wasm-bindgen`
crate in the project's `Cargo.lock` (qaction-editor's), or it rejects the `.wasm`; bump both
together. A wrong version counts as missing and is replaced.

    ~/code/conch/kit/bin/rust-tools.sh                # install what's missing; skips what's there
    ~/code/conch/kit/bin/rust-tools.sh --check        # list what's missing, exit 1 if anything is
    ~/code/conch/kit/bin/rust-tools.sh --list         # print the set
    ~/code/conch/kit/bin/rust-tools.sh --with-rustup  # no rustup yet: install it (minimal profile) first

It honours `CARGO_HOME`/`RUSTUP_HOME` and never edits shell profiles (rustup is installed with
`--no-modify-path`; it prints a note if `$CARGO_HOME/bin` isn't on `PATH`). install.sh only runs
`--check` when rustup is present and prints a one-line note if anything is missing; it never
installs the set, so it stays quick.

## A repo opts in with `.devkit.toml`

```toml
main = "main"                      # integration branch (default main)
squash = true                      # every landing is one commit (false: never; unset: see kit merge)

[[value]]                          # one source, many pins (regex group 1 is rewritten)
name = "version"
source = { file = "Cargo.toml", pattern = '(?ms)^\[workspace\.package\][^\[]*?^version = "([^"]+)"' }
pins = [
  { file = "app/tauri.conf.json", pattern = '"version": "([^"]+)"' },
  { files = ["scripts/*.sh"], pattern = 'rust:([0-9.]+)-', required = false },
]

[[copy]]                           # whole file
from = "design/src/tokens.css"
to = "web/tokens.css"

[[splice]]                         # region of a file, between markers in another
from = "design/src/icons.js"
from_start = "const ICONS = {"
from_end = "\n};\n"
to = "web/icons.js"
to_start = "// ---- begin copy ----\n"
to_end = "// ---- end copy ----"

[[derive]]                         # regenerate (gitignored) files when inputs change
name = "site"
inputs = ["design/src/*"]          # globs; '*' crosses '/'
outputs = ["design/index.html"]    # rebuilt if missing
run = "python3 design/build.py"
check = ""                         # optional: command for `kit sync --check`

[[check]]                          # slow; on main after it lands, in the background
name = "tests"
inputs = ["src/*", "Cargo.*"]      # skipped when unchanged since it last passed
run = "cargo test --workspace"

[[merge]]                          # kit-regen: how a committed generated file is regenerated
path = "Cargo.lock"                # glob ('*' crosses '/'); a [[derive]]'s outputs count too
run = "cargo update -w --offline"

[land]                             # kit land (all optional)
gate = "scripts/gate --affected --fix"   # run before and after the merge; a failure stops it
enqueue = "cargo xtask campaign enqueue" # gets each machine deferral as one JSON line on stdin
ledger = "plan/deferred.toml"            # after-engine, agent and human deferrals (default deferred.toml)
skip_labels = ["deferred:human"]         # kit issues land leaves these out (needs a person)
check = "scripts/land-check"             # must pass before main moves (string or list; below)
check_timeout = 60                       # seconds for all of `check` together (default 60)
pr = true                                # kit merge opens a draft PR into main instead of landing (below)
```

## Commands

    kit sync            bring this checkout in line (what the hook does)
    kit sync --check    report drift, exit 1 if any (part of every verify)
    kit verify          run main's checks now, in the foreground
    kit status [--json] [--all] [PATH...]   per repo: main's verify (red/green/running), the
                        integration branch, jj, each agent worktree/workspace with its land target
                        and pending count, the trace URL (state lives in <git-common-dir>/devkit/)

    kit list [--json]   every worktree: changes (+ staged, ! modified, ? untracked), ↑↓ vs main,
                        state (_ same as main, ⊂ merged, ✗ would conflict), agent working/idle,
                        owning session, age; the header shows main's last verify
    kit jobs [--json]   what kit is doing here: landings (the stop hooks' too), releases, kit runs and
                        main's verify, running or ended in the last hour
    kit merge [-m MSG]  land this worktree's work on local main and
                        remove the worktree unless you're in it (--keep, --no-squash, or name a
                        BRANCH from elsewhere). No checks first (but `[land] check`): main is
                        verified after it lands. Landings in a repo take turns.
                        A jj workspace's changes land as they are, each with its description; --squash, -m or
                        `squash = true` makes them one, as does an epic whose commits each need an issue key.
                        A git branch is committed, squashed to one commit (backup in
                        refs/devkit-backup/<branch>) and rebased. Unsquashed (--no-squash, or `squash = false` in .devkit.toml), a branch whose
                        commits are already on a remote, or that has merges, lands as a merge commit:
                        rebasing would rewrite pushed SHAs and drop the merges. A jj workspace lands
                        on its land-target bookmark instead (--onto BOOKMARK sets it; see jj below);
                        --parked lands changes another workspace bookmarked under it too
    kit main [BRANCH]   show the integration branch and where it comes from; BRANCH pins it for
                        this clone (over .devkit.toml), --unset drops the pin
    kit prune           remove agent worktrees that are merged, clean, idle and a day old
                        (--min-age 2h, --dry-run)
    kit copy-ignored    clone .worktreeinclude caches into this worktree (--from DIR)
    kit reap            free disk now (--disk: space only, --dry-run: show it)
    kit port [BRANCH]   a stable port for the branch's dev server (10000-19999, same everywhere)
    kit run -- CMD      run a script or long command so it ends when its work does: own process
                        group, log in .scratch/runs/, --done/--fail/--ready RE, --idle, --timeout
    kit statusline      Claude Code's status line: branch, changes, ↑↓ vs main, main's verify
    kit ci              where a GitHub repo's Actions time goes (gh api, last --runs N): wall time
                        and queueing per run, median time and runner wait per job, slowest steps, and
                        findings with the usual fix: duplicate push+PR runs, jobs chained by needs:,
                        queues, slow free-disk steps, uneven shards, the critical path

### `kit status --json`: the app's view of a repo

`kit status [--json] [--all] [PATH...]` reports each repo once (PATH may be any checkout or
worktree of it; default the current directory; `--all` adds every repo kit reap knows). With
`--json` it prints JSON Lines: one compact object per repo, one line even for a single PATH. A PATH
that isn't a git checkout prints `{"root": PATH, "error": "not a git checkout"}` and the exit code is
2; otherwise 0. Without `--json`, a few readable lines per repo. Keys (stable; new ones may be added):

```json
{"name": "term.hut", "root": "/Users/me/code/term.hut", "integration": "main", "jj": true,
 "main": {"branch": "main", "sha": "d39370d3…", "verify": "green", "verify_sha": "d39370d3…",
          "current": true, "failed": []},
 "trace": "http://127.0.0.1:12049/",
 "worktrees": [{"name": "agent-a29…", "path": "/Users/me/code/term.hut/.worktrees/agent-a29…",
                "kind": "jj", "branch": null, "target": "main", "pending": 1, "behind": 0,
                "state": "ahead", "dirty": false, "conflicted": false, "activity": "working",
                "session": "…", "prunable": false}]}
```

- `name`, `root`: the main checkout. `integration`: the integration branch (`kit main`).
  `jj`: the repo is jj-adopted (`.jj/` in the main checkout).
- `main.verify`: `green`, `red`, `running` or `never` (main's last `kit verify`); `verify_sha` the
  commit it ran on, `current` whether that is main's tip `sha`; `failed` the red checks.
- `trace`: the `kit trace` URL from `.devkit.toml`'s `[trace]` (the Tailscale address when bound to
  0.0.0.0 and there is one), or null.
- `release`: what `kit release` runs here (`[release]` `run`), or null.
- `worktrees`: agent worktrees and jj workspaces (not the main checkout), from `kit list`'s rows.
  `kind` `jj` or `git`; `name` the workspace name or the worktree's directory name; `target` where it
  lands (a workspace's land-target bookmark, else the integration branch; a bookmark that doesn't
  exist still shows by name, its work counted against the integration branch); `pending` its unlanded changes (jj: non-empty changes; git: commits
  ahead), `behind` commits on the target since; `state` as in `kit list` (`ahead`, `diverged`,
  `behind`, `empty`, `integrated`, `would_conflict`, `same_commit`, or null when unknown); `dirty`
  uncommitted edits, `conflicted` a conflict in it; `activity` `working`, `idle` or null; `session`
  the owning Claude session or null; `prunable` its directory is gone.

### `kit jobs --json`: what is under way

One object, `{"now": T, "jobs": […]}`, newest first. A job has `kind` (`merge`, `release`, `run`,
`verify`), `name` (the worktree's branch or workspace, the repo, the run's log name, `main @ SHA`),
`state` (`running`, `ok`, `failed`, or `lost`: its process went without saying how it ended),
`started` and `finished` in seconds since the epoch, `step` (what it is at), `note` (how it ended),
`log` and `pid`; what doesn't apply is left out. A job is listed until an hour after it ended. The
files are `<git-common-dir>/devkit/jobs/`; they hold no command line. Conch's `conch-kit-desk` mod
draws them.

### Landing a milestone: the `land-issues` workflow

`claude/workflows/land-issues.js` is a Claude Code saved workflow; `kit install` links it into
`~/.claude/workflows/` (Claude Code's user-level workflow dir; a repo's `.claude/workflows/` of the
same name wins), so every repo has `/land-issues`. Pack its args first:

    kit issues land --milestone M05 [--max-land N] [--dry-run] [--json]

It reads `kit spaces issues --milestone M05 --json` (a milestone is its id, title, or title's first
word), keys each issue by a leading `[KEY]` in its title (else `#N`), and takes dependencies from
the `#N` references under a body's "Depends on" heading or line. Issues waiting on an open issue
outside the batch, or on a cycle, are listed as blocked and left out. Issues labelled with any of
`skip_labels` under `[land]` (default `["deferred:human"]`) need a person, so they are listed as
skipped, with the label, and left out too. It writes the args
(`packed` lines `key|number|dep,dep`, `maxLand`, and `extraRules` from `rules` under `[land]` in
`.devkit.toml`) to `<git-common-dir>/devkit/land-issues/M05.json` and says how to start the run:
in Claude Code, in the repo, "/land-issues with the args in <that file>". `--dry-run` writes
nothing and shows the launch waves.

The workflow runs one worktree agent per issue, 4 at a time (slots 0-3, passed as `KIT_SLOT`),
in dependency order, until `maxLand` have landed. Each agent's prompt is five steps:
`scripts/context N` (else `kit spaces issue show N`), implement, `scripts/gate --affected --fix`
until it exits 0, commit, `kit land N --summary … [--deferred F.json]`, plus `extraRules`.
Everything procedural lives in those scripts. The status comes from `kit land`'s JSON line
(`landed`, or `landed_partial` exactly when a deferral was filed), not from the agent's judgement.
An agent that has to stop early commits its WIP and returns `partial` with its branch. The one
retry resumes from that branch (`git reset --hard BRANCH`); a failure retries once from main
with the reason. An agent that dies (usage limit, API error) halts the run: no retry and no new
launches, so it doesn't keep hitting the weekly limit. The result's `resume` map
(`{key: branch}`) goes back in as `args.resume` on the next run.

### Measuring agents: `kit agents audit`

    kit agents audit [REPO] [--session ID] [--since DATE] [--until DATE] [--json]

Mines `~/.claude/projects/<REPO path, / as ->/**/*.jsonl` (main sessions, sessions started in
the repo's worktrees, and every subagent transcript under `<session>/subagents/`, workflow agents
included). It reports agents, agent wall hours, median minutes and tool calls per agent, Bash
count, hours and errors by category, reruns of each check per agent, guard refusals (error results
saying "Refusing to run"), merge conflicts and the files involved, polling hours (sleeps, sleep
loops, Monitor), agents that died on an API error, and the share with no final result. The default
output is a compact table; `--json` is for comparing runs. Use it to measure a process change before
and after (`--since`/`--until`). The categories are fixed in `kit agents`' source (`ops/agents.rs`); changing them bumps
`categories_version`, which every report carries.

### Chores

One line each; see `kit --help`:

    kit secret get|set|list|rm|import|run ...  secrets in the OS keychain, never in files or output
    kit spaces issues|issue|milestone|release-check|latest|runs|api ...  the API of the repo's forge (below)
                                               (issue verify N [--tick]: run an issue's acceptance commands)
    kit sign unlock|identity KIND|status|path   Apple code signing for every repo: unlock the shared
                                               apple-signing keychain (password from kit secret), print an
                                               identity's SHA-1 (developer-id|distribution|development);
                                               setup recipe in `kit sign --help`
    kit issues land --milestone M [--dry-run]  pack a milestone's open issues for /land-issues
    kit agents audit [REPO] [--json]           where a repo's agents spend their time (transcripts)
    kit hosts | kit host NAME | kit ssh NAME [CMD]   named machines (~/.config/devkit/hosts.toml)
    kit release [--dry-run]                    cut a release: run it, wait for Spaces + :latest, deploy devices
    kit deploy [TARGET...]                     install a build on a device or remote Mac ([[device]])
    kit brew status|sync [CASK...]             a Homebrew tap's casks at each app's live release (below)
    kit tidy [--land] [--dry-run] [--local]    land/prune worktrees, sync main with origin, drop merged remote branches
    kit push                                   push the integration branch to origin, from any worktree
    kit epic start KEY|--new SUMMARY | task SUMMARY | status | ready | stop   the epic flow (below)
    kit land N --summary TEXT [--deferred F]   close an issue: gate, merge, gate, verify, defer, close (below)
    kit spaces issue verify N [--tick]         run the `commands` in the issue's ### Acceptance boxes

kit is tested by `cargo test -p hut-kit` (unit tests) and by a black-box CLI suite in `tests/`
(Python's stdlib unittest, a test-time-only dependency) run against the binary:
`scripts/kit-parity.sh` builds it and runs the suite with `KIT_BIN` set; on main after it lands like
any repo (`.devkit.toml`), and on Spaces (Conch's `.workflows/kit.yml`): macOS, Debian and Alpine.

### Your own commands

`kit foo` runs a file when kit has no command `foo`: `.kit/commands/foo.ts` in the checkout, else
`~/.config/devkit/commands/foo.ts`. TypeScript and JavaScript run with Bun; an executable without an
extension runs as it is. It gets the arguments, `$KIT` (this kit) and `$KIT_ROOT` (the checkout), and its exit
code is kit's. A built-in command can't be replaced. `kit --help` lists what it finds.

### Forges: Spaces, GitHub, Codeberg, GitLab

A repo is on the forge its origin names; `[forge] use = "NAME"` in `.devkit.toml` picks another. Spaces,
GitHub, Codeberg and gitlab.com are known; others, or changes to those, go in `~/.config/devkit/forges.toml`:

```toml
[forge.work]
kind = "forgejo"              # forgejo | github | gitlab
host = "git.example.com"
aliases = ["ssh.example.com"] # other host names its origins use
secret = "[REDACTED]"               # `kit secret get work`; GitHub's default is gh's own login
```

A token goes only to its own forge, never to a host no forge names. `kit spaces` issue commands and draft PRs work on Forgejo and
GitHub; `release-check` and `latest` on Forgejo only; GitLab isn't supported yet and says so.

### Homebrew casks: `kit brew`

    kit brew status [CASK...] [--if-tapped]
    kit brew sync [CASK...] [--expect VERSION] [--wait SECONDS] [--if-tapped] [--dry-run] [--push]

Keeps the casks of the `hutsonlabs/tap` tap (hl-bear, hl-conch, hl-editor) at each app's live
release. Its source of record is the Spaces repo HutsonLabs/homebrew-tap
(`ssh://git@repos.hutson.cloud:2222/HutsonLabs/homebrew-tap.git`, or `$KIT_BREW_REMOTE`); Spaces
push-mirrors every commit to github.com/HutsonLabs/homebrew-tap, which is private until it is
published by making it public. Nothing bypasses Spaces, and there is no standing local checkout:
each run clones the Spaces repo into a fresh temp dir under the current git repo's `.scratch/` (a
system temp dir outside a repo), works there, pushes to Spaces' `main` and deletes the clone.
Another tap is named in the app repo's `.devkit.toml` (`[brew] tap = "GIT URL"`, `mirror =
"github.com/OWNER/REPO"`), or for every repo with the same two keys in `~/.config/devkit/brew.toml`.
`$KIT_BREW_TAP` names an existing checkout to use instead (tests, hand work); it is refused when
dirty, and its pushes also go to the Spaces remote.

The cask file is the source of truth: its `version`, `sha256`, `url "…#{version}…"`, and a
livecheck block whose `url` is the site's /download and whose `regex(%r{…}i)` (Ruby's syntax, read as a
regular expression) picks the version out of that URL's `Location` header; the redirect is not followed.
`status` prints each cask's version on Spaces, its live version and current/behind/unreachable, then
whether the GitHub mirror is public and, when it is, whether its main matches Spaces' main (`git
ls-remote` of both). It exits 1 if any cask is behind or unreachable or the public mirror lags.

`sync` (every cask in `Casks/` by default) downloads the DMG of each cask whose live version
differs into a temp dir under the tap's `.scratch/`, verifies it (`xcrun stapler validate`; `spctl
-a -t open --context context:primary-signature -v` accepts it as source Notarized Developer ID and,
when it shows an origin, from the team in the tap's `.devkit.toml` `[brew] team = "…"`), rewrites
only the `version` and `sha256` lines, runs `brew style` on it when brew is installed, commits
("hl-bear 26.12.431.abcdef0") and pushes to Spaces' `main`. If that push is rejected as
non-fast-forward (two releases at once) it re-clones and redoes the sync once. `--push` is accepted
and does nothing (sync always pushes). It refuses off macOS. `--expect V` (one cask) polls until the
live version is V, for up to `--wait` seconds (default 600: the sites' Workers cache ~5 min), else
fails. `--dry-run` reports the change and the downloaded sha256 and writes and pushes nothing.

`--if-tapped` means "the tap is published": unless an unauthenticated GET of
`https://api.github.com/repos/HutsonLabs/homebrew-tap` answers 200 with `"private": false`, kit brew
warns once ("kit brew: github.com/HutsonLabs/homebrew-tap is not public yet; skipping") and exits 0,
as it does when that probe fails (the release itself has already succeeded). So an app's release
step runs `kit brew sync hl-bear --expect "$VERSION" --push --if-tapped`, a no-op until the GitHub
repo goes public.

### Checks that must pass before main moves: `[land] check`

`[[check]]` runs on main after a landing, so it can only report. `check` under `[land]` refuses:
`kit merge`, the Stop and SubagentStop hooks and `kit land` run it in the worktree after the rebase
and regeneration, on the exact commit that would land, and main moves only if every command
exits 0. A failure, a missing command or a timeout leaves main where it is and the worktree with its
work; `kit merge` exits 3 and says why (whole output in a log of its own, which it names, under
`<git-common-dir>/devkit/land-check/`). If main moves while the check runs, the landing is rebased and
checked again. It isn't run for a jj land target other than the integration branch. Unset, nothing changes.

- The setting is read from main's commit, so a landing can't drop or loosen it; checks a landing adds
  run too, and one that leaves `.devkit.toml` unparsable is refused.
- A `.devkit.toml` on main that doesn't parse isn't an unset check: nothing lands but a repair of it, judged
  by the check as it last parsed. (A broken manifest that never set a check changes nothing.)
- Commands run under `sh -c` with `KIT_LAND_TREE` (the tree being judged, also the working directory)
  and `KIT_LAND_ROOT` (the main checkout). A landing can edit a script the check runs; call main's copy
  (`"$KIT_LAND_ROOT"/scripts/land-check`) and have it look at `$KIT_LAND_TREE`.
- Keep it to seconds: the hooks have 120 s in all, and what `check_timeout` takes of that is not there to wait
  for other landings. Keep it read-only: a check that changes tracked files is refused.
- `kit push` (and tidy's push) publishes only a commit that passed, and exactly that one. A main that moved another way
  (Conch's own Land, by hand) is checked first, in a main checkout that is clean and on that commit.
- Without a jj workspace, a `--no-squash` landing that needs a merge commit is refused: no checkout holds
  that tree.

### The PR flow: worktree work lands as a draft PR

`pr = true` under `[land]` in the main checkout's `.devkit.toml` changes what `kit merge` (and the
Stop and SubagentStop hooks) do with a worktree. Nothing lands. The worktree's branch is pushed to
origin (a jj workspace's work goes to a bookmark `pr/<workspace>`) and `gh pr create --draft` opens
a draft PR into the integration branch, or finds the open one; `kit merge` prints its URL. The
local integration branch never moves, and neither the branch nor the worktree is removed, so review
can continue there. Merging the PR on GitHub is what lands the work. `--squash` doesn't apply: the
commits go up as they are. `--onto BOOKMARK` (jj) still names the land target, and the PR goes into
that bookmark. Off by default, and the epic flow doesn't use it.

## The epic flow: main only by pull request

Repos kit owns (HutsonLabs) take the main flow: work lands on main and `kit push` pushes it. A repo
whose origin owner is listed in `owners` in `~/.config/devkit/epics.toml` (or whose `.devkit.toml`
says `flow = "epic"`) takes the epic flow instead:

- The main checkout stays on main. kit never lands on it or pushes it; the guard denies commits on
  it and pushes to it. `kit tidy` only fast-forwards it from origin.
- `kit epic start QF-123` (an existing epic; `--new "Summary"` files one) fetches main, makes branch
  `QF-123` (from origin's if it exists, else from origin/main, opened with an empty
  `QF-123: start epic: …` commit), its worktree `.worktrees/QF-123`, pushes it, opens a draft PR
  into main (`gh`, or the Forgejo API), and makes it the clone's integration branch: agent worktrees branch from it,
  `kit merge` lands on it, `kit push` pushes it and reopens the PR if it is missing.
- With no `[jira]` in epics.toml an epic is just a branch: `kit epic start NAME` (or `--new "Summary"`, which
  names the branch after it), and commits need no key. The next point applies only with it.
- Every commit on the epic starts with the key of a Jira child issue of the epic. `kit epic task
  "Summary"` files one and prints its key; `kit merge` files one (summary: the commit subject,
  description: its body) for a commit that names none, and refuses a key that is not the epic's
  child; `kit push` (and tidy's push) refuse such commits too.
- `kit epic status` shows the epic, branch, PR and children; `kit epic ready` marks the PR ready
  for review; `kit epic stop` drops the pin (branch, worktree and PR stay). An epic's branch is
  deleted by `kit tidy` only once origin's main holds it.

```toml
# ~/.config/devkit/epics.toml
owners = ["qflowsystems"]
[jira]                        # optional
site = "https://qflow.atlassian.net"
email = "you@example.com"     # the account the API token belongs to; the token: `kit secret set jira`
project = "QF"
child_type = "Task"           # default
```

## jj: Jujutsu over git

Repos run jj layered over git: git stays the storage and what remotes see; jj is how
history changes. It takes the Scion table further: a change keeps its id across rewrites (store
the change), a rebase always completes and stores conflicts to fix forward (no merge lock, nothing
half-done), there is no branch per task and no staging (few refs, small steps), and `jj undo`
reverts any step. Design and landing details: [`docs/jj.md`](docs/jj.md).

    kit jj adopt [PATH...|--all] [--dry-run]   colocate jj (`.jj/` next to `.git/`) in each repo;
                                               trunk() = the integration branch; idempotent
    kit jj status                              which repos are adopted, their jj workspaces

- **Workspaces.** In an adopted repo, agent worktrees are jj workspaces (`jj workspace add
  --colocate`, still at `.worktrees/<name>` and still git worktrees). `kit merge` lands one:
  rebase onto the integration bookmark, resolve with kit's merge drivers, move the
  bookmark, bring the main checkout's working copy along and reattach its git HEAD to the branch.
  Conflicts it can't resolve come back to the agent to fix forward.
- **Land target.** A workspace lands on another local bookmark when
  `$(git -C <ws> rev-parse --path-format=absolute --git-dir)/devkit/land-target` names one (one
  line; missing or empty: the integration branch). `kit merge --onto BOOKMARK [NAME]` lands there
  and writes the file; a bookmark that doesn't exist is exit 2, never created. main doesn't move
  (no derive/verify); Stop, tidy, prune, list and the status line measure the workspace against
  its target. One landing per repo at a time, git worktrees' too (a lock; the next waits up to 60 s, then
  exits 1 and says to rerun), and of one workspace the second finds "nothing to merge" (exit 0). Details: [`docs/jj.md`](docs/jj.md#land-target-a-workspace-that-lands-on-another-bookmark).
- **Mixed mode.** Worktrees made before adoption stay git branches (no `.jj` inside) and keep the
  git rules until they land; landing one still moves main through jj.
- **Submodules.** Repos with submodules are adopted; gitlinks survive, but a workspace starts with
  empty submodule directories and a gitlink bump needs git.
- **Guard, as data.** `kit hook guard --explain` takes the hook's JSON and prints the decision:
  `{"verdict": "allow"}`, or `"deny"` with the hook's `reason` and, where one command is to blame,
  `sub`, `segment`, `advice` and `jj` (the command to run instead, only where git's says enough and
  the guard allows it). `kit hook guard --rules` lists the git writes and their jj counterparts. The
  rules are `hooks/guard.rs`'s alone; Conch's `conch-kit-guard` mod shows what these say.
- **Guard.** In a jj checkout `kit hook guard` lets git only read (status, diff, log, show, blame,
  fetch; commit, add, reset, rebase, stash, switch, branch writes, pull, push, clean are denied
  with their jj form); denies jj commands that would open an editor or TUI (describe/commit
  without `-m`, squash without `-m`/`-u`, split without `-m` and paths, `-i`, diffedit, resolve
  with a merge tool); and leaves to kit moving the integration bookmark, `jj git push`, adding or
  forgetting workspaces, and `jj op restore`. The main checkout's working copy stays on main.
- **Agents.** The `jj` skill (`claude/skills/jj`, linked user-wide) has the workflow, conflict
  steps and a git→jj table; `claude/CLAUDE.md` the rules. `kit install` gives Claude Code sessions
  a jj config scope (`CLAUDECODE`): no editor, no pager, git-style conflict markers.

## Closing an issue: `kit land`

An agent finishes an issue from its worktree with one command, so every close has the same shape:

    kit land 42 --summary "route BroadcastChannel through the hub" --deferred /tmp/deferred.json

1. `[land].gate` (unless `--no-gate`); a failure stops here, nothing merged.
2. `kit merge`, retried through rebase conflicts: a conflict in a file with a kit merge driver
   resolves itself (even if the drivers aren't registered on this machine); a real code conflict
   stops with exit 1 and the paths listed, the rebase left open. Resolve, `git add`, rerun the
   same `kit land`: it continues the rebase.
3. The gate again, on the merged result. Red: the issue stays open; fix forward and rerun.
4. The issue's runnable acceptance items (`kit spaces issue verify`); passing boxes are ticked, a
   failing one becomes a `machine` deferral instead of blocking.
5. The deferrals, then `kit spaces issue close` with `Landed in <sha>: <summary>` and a `Deferred:`
   list (`Deferred: none` when empty).

stdout's last line is JSON, on failure too (with `error`, and `conflicts` for a conflict):

    {"sha": "…", "closed": true, "deferred_counts": {"machine": 1, "after-engine": 0, "agent": 1, "human": 1}, "landed_partial": true}

`landed_partial` is true if anything was deferred, of any kind. A human must never slow development,
so no deferral blocks landing or closing and none waits on a person. `--deferred` is a JSON list
(`-` reads stdin; an untracked file inside the checkout is deleted once read, so it isn't committed):

```json
[{"kind": "machine", "what": "fuzz ipc for 1h", "command": "cargo fuzz run ipc -- -max_total_time=3600"},
 {"kind": "after-engine", "what": "benchmark postMessage fan-out"},
 {"kind": "agent", "what": "test the hub's reconnect path", "command": "cargo test -p hub"},
 {"kind": "human", "what": "rotate the release signing key"}]
```

| kind | for | goes to |
|---|---|---|
| `machine` | long fuzz/Miri/kani, another OS or kernel, anything a box can run | one JSON line (`kind`, `what`, `command`, `issue`, `key`, `sha`) on `[land].enqueue`'s stdin, e.g. a queue the always-on mini (`kit host mini`) drains; without one, or if it fails, an issue labelled `deferred:machine` |
| `after-engine` | performance and benchmark work, parked until the engine is complete | `[land].ledger`, committed with the land; no issue |
| `agent` | repo work an agent can do: tests, refactors, missing features, docs, code fixes | the ledger, plus one open issue per item in the landed issue's milestone, labelled `deferred:agent`, titled `[KEY-fN] what` and shaped Why / What / Acceptance (the `command`, if any, as a runnable box) / `Depends on #N` / plan key `KEY-fN`, so the next `/land-issues` run lands it |
| `human` | only what needs a person's authority or credentials: signing keys, branch protection, sign-offs | the ledger (`blocking = false`), plus one issue per land labelled `deferred:human` |

Most follow-ups are code, so they are `agent`, never `human`: a person never stands between a
deferral and the work getting done. N in `KEY-fN` counts the issue's `agent` entries in the ledger,
so reruns keep the same keys.

The ledger has one `[[KEY]]` entry per item (`what`, `kind`, `blocking`, `issue`, `deferred`,
`command`), KEY being the issue title's plan key (`M05-027`) or `#N`. Reruns don't duplicate
entries, and missing labels are created.

## Merge drivers

`kit install` registers two global git merge drivers (`kit merge-driver install` does just that);
a repo opts a path in with `.gitattributes`:

    CODEOWNERS            merge=kit-union-sorted
    plan/deferred.toml    merge=kit-union-sorted
    Cargo.lock            merge=kit-regen

- **`kit-union-sorted`**: both sides' entries, minus those either side deleted, re-sorted. Line
  files (a leading comment block, then one entry per line) and TOML made of one table or
  `[[array]]` entry per item, sorted by header then first key; keys added to the same `[table]` on
  both sides are unioned too. The same entry changed both ways, comments among entries, a
  sub-table of an array entry, or a file that doesn't parse: a normal conflict.
- **`kit-regen`**: during a rebase (what `kit merge` does) the branch's side is set aside and the
  owning command, a `[[merge]]` whose `path` matches or a `[[derive]]` whose `outputs` do, runs
  once the rebase is done; its output is amended into the commit. Outside a rebase (a plain
  `git merge`, or `kit merge`'s merge-commit path) it's a normal conflict, with the command named.

`repo-standard audit` flags committed generated files (lockfiles, `[[derive]]` and `[[merge]]`
outputs) that have no merge driver.

## Machine hygiene: guard and reap

Agents share each machine's disk. Two pieces keep it usable (`hooks/guard.rs` and
`install/reap.rs`, from what was claude-tools' `agent-hygiene`):

- **`kit hook guard`** (PreToolUse, Bash) denies, with a message saying what to do instead: a
  build/test command (cargo, xcodebuild, swift, bun/npm/pnpm test/build, vitest, playwright, docker
  build, go, gradle, `check.sh`) below `build_min_free_gb` free (and starts `kit reap --disk`), or
  while `max_heavy_builds` already run; `git worktree add` outside `<repo>/.worktrees`; a local
  `git clone` as a second checkout; `git branch -D` of work that is in neither main nor a remote;
  `git switch`/`checkout` of another branch (or `gh pr checkout`) in the main checkout; in jj
  repos, git writes and interactive jj ([jj](#jj-jujutsu-over-git)). The main
  session (hook input without `agent_id`) also may not EnterWorktree (in a jj repo it may enter its
  own worktree, a jj workspace) or `cd` into a worktree: work
  that needs one goes to a subagent with `isolation: "worktree"`, which lands it with `kit merge`.
  With `site_from_main`, also dev servers run from a worktree. Writes outside the repo (its main
  checkout and `.worktrees/`) are denied too, with a pointer to `.scratch/`: see
  [below](#replies-scratch-files-and-background-commands). When it denies nothing, it drops a
  no-op `cd` to the session's own directory from the front of a command (`cd . &&`, `cd ~/…` or
  `cd "$PWD"` spelling the cwd, then `;`/`&&`), returning `updatedInput` (`hooks/rewrite.rs`): Claude
  Code's worktree isolation runs after PreToolUse hooks and refuses those prefixes as "a location
  computed at runtime". It also wraps a `run_in_background` command in `kit run`. No permission
  decision comes with either rewrite, so your rules still apply.
- **`kit reap`**, every 10 minutes (launchd on macOS, cron on Linux, set up by install.sh): runner
  job dirs idle 30 min, temp trees test runners leak, caches over their cap, Docker's build cache
  (hourly); and at most hourly, per repo, `kit prune` plus gitignored build dirs (`target`, `build`,
  `dist`, `.next`, `coverage`, …, never `node_modules`) untouched for `keep_days`, unless a process
  is using them. Below `low_disk_gb` that drops to 6 hours; below `crit_disk_gb` coverage and
  cross-target builds and idle worktrees' build dirs go too. `kit reap --dry-run` shows what it
  would do; the log is `~/.local/state/devkit/reap.log`.

Repos are found under `roots` (depth 3) plus every repo a session has started in. Settings, all
optional, in `~/.config/devkit/hygiene.toml`:

```toml
roots = ["~/code"]
keep_days = 3
low_disk_gb = 60
crit_disk_gb = 20
build_min_free_gb = 40
max_heavy_builds = 6               # default: a third of the cores, at least 2
site_from_main = false
docker = true
docker_build_cache_gb = 20
outside_ok = []              # more places outside the repo agents may write
[cache_caps]                 # dir = GB, emptied once over
"~/Library/Caches/foo" = 15
```

Full test suites aren't run nightly or per session: a repo lists them as `[[check]]`, and
`kit verify` runs them on main after work lands.

## Replies, scratch files and background commands

These three are enforced by hooks, not left to the prompt.

**Long replies go to a file.** When a session's final reply is over 40 lines or 4000 characters,
the Stop hook saves the whole reply to `<main checkout>/.responses/<time>-<session>.md`. That
folder ignores itself, and it sits in the main checkout so it outlives worktrees. The first time,
the hook blocks, and the agent replies again in at most 40 lines: the outcome, what the user must
act on, and the path. Subagents' reports to their parent are not capped. Where Conch's
`conch-kit-desk` mod is on, the saved reply is folded in the chat and that second reply isn't asked for. To change the limits, set
`max_lines`, `max_chars` or `enabled = false` in `~/.config/devkit/responses.toml`, or use
`$KIT_RESPONSE_MAX_LINES` / `$KIT_RESPONSE_MAX_CHARS`.

**Files stay in the repo.** The guard denies any write outside the repo: an Edit/Write/NotebookEdit
path, or in Bash a `>`/`>>`/`&>` redirect, `tee`, `mkdir`/`touch`, the destination of
`cp`/`mv`/`ln`/`install`/`rsync`, `curl -o`, `wget -O`, or `mktemp` without `-p`. Paths under
`$TMPDIR` count as outside. A `/tmp/x`, `$TMPDIR/x` or bare `mktemp` is moved to
`<checkout>/.scratch/tmp/` instead, and the agent is told, when every temp path in the call can move with
certainty (`hooks/guard/redirect.rs`); otherwise it is denied like the rest. `$CLAUDE_JOB_DIR/…` is read from the environment: under `~/.claude` (the
job's own dir) it is allowed, and it counts as outside when it's unset or points elsewhere. A few
places are allowed: `/dev`, `~/.claude`,
`~/.config/devkit`, and whatever `outside_ok` lists. The deny message points to
`<checkout>/.scratch/`, which the guard creates with a `.gitignore` of `*`. Outside a git repo,
nothing is restricted.

**Only finished work lands.** A stop event isn't proof that the agent is done: Claude Code also fires
one when it writes a compaction summary beside an agent that is still working. So the hooks read the
agent's transcript, and leave the worktree alone (with a note that names the `kit merge` that lands it)
unless it ends in a reply that calls no tool, in an accepted `StructuredOutput` answer or in another call that
ended the turn (`SubagentHandback`), or while a background task that agent started is running. A session whose own
command still runs (a dev server) is blocked once, to be told which task it is and that stopping it lands the work. One cut off by a usage limit or an API error isn't done either. An event that names no transcript is taken at its word.

**Only its owner lands a worktree.** A helper subagent without a worktree ends in its parent's, so where an
agent ends says nothing. A worktree is an agent's own when it is `agent-<its id>`, or when the
`agent-<id>.meta.json` Claude Code writes beside its transcript names it as `worktreePath`. A session's named
worktree (`claude --worktree channels`) lands at that session's own Stop. A `claude` started inside an
agent's worktree doesn't land it. When nothing says whose it is, it is kept, with the command that lands it.

**Finished work always lands.** When a worktree subagent finishes, SubagentStop lands its work in the
integration branch with `kit merge` and removes the worktree. If there are uncommitted changes (in jj: changes
with no description), it first blocks once and asks for a commit with a real message; what is still unnamed
after that isn't landed, but kept in the worktree with a note, since nobody said it is finished. If the merge conflicts, it blocks (at
most 3 times) and asks the agent to resolve it. If other landings hold it up, it blocks (at most 10 times)
and asks the agent only to finish again; after that the note says where the work is and how to land it. A session that runs in a worktree has it landed at
each Stop and keeps it, since the session still needs it. `kit prune`/`kit reap` remove it once
it's idle.

**`kit run`: commands that end when their work does.**

    kit run [--timeout 20m] [--idle 5m] [--done RE] [--fail RE] [--ready RE] [--tail 40] [--log PATH] [--raw] -- CMD

`kit run` gives the command its own process group and sends its output to
`.scratch/runs/<time>-<name>.log`, never to kit run's own stdout. That way a child left behind
(a server, a watcher, a test runner's helper) can't hold a background task open after the work is
done. Output is unbuffered: the command gets `PYTHONUNBUFFERED=1` and, where `stdbuf` exists,
`stdbuf -oL -eL`, which reaches every process it starts, so `python bench.py | grep -v Warning` logs
each line as it's printed instead of in 4 KB blocks (`--raw` turns both off). The run ends at the
first of these:

- the command exits: any leftovers are stopped;
- `--done RE` matches: the group gets 2 s to exit, then it's stopped, and the exit code is 0;
- `--fail RE` matches: exit code 1;
- `--ready RE` matches: the server is left running and its process group is printed;
- no output for `--idle` and no CPU use, or `--timeout` passes: exit code 124.

When `--idle` passes in silence, kit run checks how much CPU the process group has used since the
output stopped. If that's more than 2% of the window (at least 1 s), the command is working, not
hung: kit run prints `no output for 15m but the command used 412s CPU; still waiting` on its own
stdout (not in the log, so `--done`/`--fail`/`--ready` never match it) and waits another `--idle`.
`--timeout` is still the hard cap.

At the end it prints the log's tail and `kit run: <reason> · exit N · <duration> · log PATH`. The
guard rewrites every `run_in_background` Bash call into `kit run -- '<cmd>'`, except kit commands
and dev servers, so the defaults apply even when an agent forgets.

## Repo standard and CI on Spaces

[`standard/STANDARD.md`](standard/STANDARD.md) is the baseline for every repo; `repo-standard`
(on PATH after install.sh) checks and scaffolds it:

    repo-standard audit                       # matrix for every repo under ~/code (DEVKIT_ROOTS);
                                              # gate = scripts/gate, run-index = AGENTS.md command
                                              # block (Y kept fresh by .devkit.toml, ~ markers only)
    repo-standard adopt ~/code/myrepo --dry-run
    repo-standard adopt ~/code/myrepo         # add missing files, never overwrites; doesn't commit

`adopt` detects Rust / bun-npm-pnpm / Swift / Python / shell and writes matching
`scripts/check.sh` steps, the agent gate `scripts/gate [--affected] [--base REV] [--fix] [--json]`
(foreground, under 10 minutes, ~20 lines, `target/gate.json` or `.gate.json`, exit code = verdict;
Rust narrows to changed crates and their reverse deps), an AGENTS.md with the
`<!-- gen:run:begin -->`/`<!-- gen:run:end -->` command block, a `.devkit.toml` whose `[[check]]` runs it on main, git hooks (fast
gates only), CI and agent docs from [`standard/templates/`](standard/templates/).

CI runs on [Spaces](https://repos.hutson.cloud) (`.workflows/`), whose runner runs only `run:`
steps and `actions/checkout`:

    spacer-runner install --token <org registration token>   # this Mac becomes a `runs-on: macos` runner
    spaces-migrate --status                                   # forge, remotes and CI dir per repo
    spaces-migrate ~/code/myrepo --apply --mirror-github --disable-github-actions

`spaces-migrate` needs a Spaces token in `~/.config/devkit/spaces-token` (chmod 600).

## Trace: pin comments on any page

`kit trace` (`trace/` holds its page client) is the standard way to leave notes on a page for an agent to act on.
It serves a repo's pages with the comment client injected, so no repo carries a copy:

    kit trace                                    # serve what [trace] in .devkit.toml names
    kit trace --root site | --proxy http://127.0.0.1:5173
    kit trace service install                    # serve the main checkout at login, kept alive
                                                 # (launchd on macOS, systemd --user on Linux)
    kit trace status                             # service, URLs, open/claimed/done, watcher alive?
    kit trace url                                # the URL to share: Tailscale, else LAN, else local
    kit trace watch                              # an agent: one JSON line per new comment (+ heartbeat)
    kit trace wait                               # …or block until the next one
    kit trace comments [--open] [--page P]       # every comment, as JSON
    kit trace claim ID [--by NAME] | unclaim ID  # one agent per comment; a claim is fresh for 2 h
    kit trace done ID "what changed"             # pin turns green, the note shows on hover
    kit trace note ID "question" | reopen ID | rm ID

```toml
[trace]
root = ["site", "static"]              # static dirs, searched in order (or proxy = "http://…")
mounts = { "/assets" = "assets" }      # URL prefix → dir, repo-relative or absolute
routes = "site/routes.ts"              # optional Bun module: export default (req, ctx) => Response | undefined
port = 12049
```

In the browser: C (or the **Comment** pill, a round speech-bubble button at the top centre, faded
until hovered and amber while on; hover it for the label and the here/open counts), click the
outlined element (⌥↑ while writing widens to its parent), write, ⌘↵. A comment carries the element (`element`: selector, tag, id, classes,
text, path, rect) for the agent. Each pin is kept per page
(path + hash) and per view, at a fraction of the page's root element, so it stays put at any
size. Pages with frames (devices, zoomed stages) set `window.devkitTrace = { view, root }`; an
element marked `data-devkit-trace-pill` hosts the pill (just the circle) in the page's own toolbar. Hover a pin to
read it, mark it done or delete it. Static pages reload themselves when a served file changes.
Comments live in `comments.json` and every change in `events.jsonl`, under
`<git-common-dir>/devkit/trace/`, shared by every worktree and never committed.

Tailscale and LAN URLs are listed when `[trace]` binds `host = "0.0.0.0"` (the Tailscale address
comes from the local `tailscale ip -4`). `kit trace watch` beats `watch.json` next to
`comments.json` every 30 s; `status` calls a watcher alive while its pid runs and the beat is under
90 s old. A claimed pin gets a blue ring.

Agents watch with the `trace-comments` skill (`claude/skills/`), which `kit install` links into
`~/.claude/skills` with the rest of devkit's skills. It carries the defaults: Monitor on
`kit trace watch`, re-armed; one worktree subagent per comment, up to 4, each `claim`s its pin;
design first, then the app; TDD, `kit merge`; after landing, `kit trace done` then `kit trace rm`
(landed comments leave the page; `events.jsonl` keeps the record); questions go back to the user.

Switching a repo over: [`docs/trace-adoption.md`](docs/trace-adoption.md) (a prompt to paste in that repo).

## Rules for agents

[`claude/CLAUDE.md`](claude/CLAUDE.md), which install.sh keeps as a managed block
(`<!-- devkit:begin -->` … `<!-- devkit:end -->`) in `~/.claude/CLAUDE.md`; text outside the
markers is yours. install.sh also sets the settings baseline: no tool attribution, and
`git push --force`/`-f` and `--no-verify` denied.
