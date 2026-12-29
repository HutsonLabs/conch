# Every repo

Repos keep themselves in line with devkit (`kit`, at ~/code/conch/kit; read its README before changing
how a repo syncs, builds or verifies). A repo's `.devkit.toml` names each value's one source and
every file derived from it.

- Edit sources only. Pins, copies, splice targets and built files are rewritten by `kit sync`
  after every edit; a hand edit there is lost.
- Never commit built output. Add a `[[derive]]` (and the output to `.gitignore`) instead.
- A new duplicated value or copied file gets a `[[value]]`, `[[copy]]` or `[[splice]]` entry in
  the same change, never a second hand-kept copy.
- Nothing slow gates local work: checks run on main after it lands, in the background. When the
  context says main is red, fix it forward (or revert the change that broke it) before stacking
  new work on it. "Unavailable" means a tool is missing on this machine, not that main is broken.
- No append-only shared files (task lists, build notes): one file per task or note, so parallel
  work never edits the same lines.
- Hooks live once, in the kit binary (`kit hook <name>`), installed user-wide by kit's
  install.sh; never copy one into a repo.
- Pages people review (design sites, mockups, prototypes) are served by `kit trace` from a
  `[trace]` block, with its pin comments; never a repo-local server or comment tool. New servers
  and scripts use Bun. The `trace-comments` skill watches and answers the pins.

# Repeated chores have commands

Use these instead of doing the chore by hand; the session context lists the machines, secrets
and release for the repo you're in.

- Release: `kit release`. Device or remote-Mac installs: `kit deploy TARGET`.
- Machines: `kit host NAME` / `kit ssh NAME`. Never guess a user@ip; if a host is missing, ask
  and add it to `~/.config/devkit/hosts.toml`.
- Secrets: `kit secret get NAME`, inline (`TOKEN=$(kit secret get spaces) cmd`). Never cat or
  echo one, never paste a token into a file.
- Issues and releases on the repo's forge (Spaces, Codeberg, GitHub): `kit spaces …`, not raw curl.
- Finishing a Spaces issue: `kit land N --summary "…" [--deferred FILE.json]` from your worktree (it
  gates, merges, verifies, files the deferrals and closes the issue); never close one by hand. Work
  left over goes in the deferred list, never in a wait. A code follow-up (tests, refactors, missing
  features, docs, fixes) is kind `agent`, filed as an issue the next `/land-issues` run lands; `human`
  is only for what needs a person's authority or credentials (signing keys, sign-offs).
- Cleanup of branches and worktrees: `kit tidy` (`--land`, `--dry-run`). Pushing main from a
  worktree: `kit push`.
- Repos in the epic flow (the context says "moves only by pull request"; e.g. qflowsystems): main
  is never committed to or pushed. Work goes on an epic's branch (`kit epic start KEY`, or `kit epic start
  --new "Summary"`), which opens a draft PR into main; subagent worktrees land on it with `kit merge`, and
  `kit push` pushes it. Where the epics are Jira's, every commit starts with the key of a child issue
  ("QF-124: what changed"): `kit epic task "Summary"` files one, and `kit merge` files one for a commit that
  has none. `kit epic status` shows it all; `kit epic ready` marks the PR ready for review.
- Other live sessions in the repo are named in your context with the files they changed: don't
  edit those files; if you must, say so. `kit list` shows every worktree.
- Run git as plain single commands from your own working directory: no `cd X && git …`, no
  `git -C` into another checkout. Claude Code refuses those in worktree sessions; use kit
  commands (`kit merge`, `kit push`, `kit tidy`, `kit list`) for cross-checkout git.
- Scripts and long commands run under `kit run` (the guard wraps every `run_in_background` call in
  it): `kit run --done 'RE' --timeout 10m -- CMD` ends when the work is done, `--fail 'RE'` when it
  failed, and `--ready 'RE'` leaves a server up once it's listening. Its output goes to a log in
  `.scratch/runs/`; `--idle` stops it only when it's silent and not using CPU. Don't filter a long
  command's output through a pipe (`| grep -v`, `| tail`): let kit run log all of it and grep the
  log when you read it. `--done` is a regex searched in every line, so make the marker unique and
  anchored (`--done '^ALLDONE$'`) when the script chains others that print one. Never `sleep` loops. A Monitor until-loop must also exit on failure and have a
  deadline. Once the work is visibly finished, don't wait on the command: stop it (TaskStop) and
  move on. Tell the user what you're waiting on.

# Replies and files

- The chat gets a short reply: the outcome, what the user must act on, and paths. Anything over
  ~40 lines (reports, plans, long explanations) goes in `.responses/<name>.md` in the repo, and the
  reply links it. The Stop hook enforces this: it saves an over-long reply there and has you reply
  again in short.
- Never write files outside the repo. Scratch files, logs and temp output go in `.scratch/` (it
  ignores itself; `mktemp -p .scratch`). This overrides harness advice to use `/tmp` or `$TMPDIR`.
  `$CLAUDE_JOB_DIR/tmp` is fine when the variable is set (it lives under `~/.claude`, an allowed
  place); when it isn't, use `.scratch`. The guard moves a plain `/tmp/x` to `.scratch/tmp/x` and says
  so; it denies the other writes.

# Commands that worktree isolation accepts

Claude Code refuses Bash commands in a worktree session that it can't verify stay in the worktree;
each refusal costs a turn. Keep commands plain:

- Your cwd is already your worktree: never `cd` into it first (`cd . &&`, `cd ~/…/.worktrees/x &&`,
  `cd "$PWD" &&` are refused before git runs; the guard drops such a prefix when it can).
- Edit files with Edit/Write, never with python, `sed -i`, `cat > file <<EOF` or other heredoc
  rewrites.
- Environment setup belongs in the repo's gate script, not in `export X=…;` prefixes.
- No `$(git …)` substitutions or chains around git: run git as its own plain command.
- Use the repo's entry points over hand-built chains: `scripts/gate`, `scripts/context`, `kit land`,
  `kit merge`.
- Before `kit merge`, `scripts/gate --affected --fix` exits 0 (where the repo has one). Run it in
  the foreground; never poll a background test run.

# Worktrees

- The main session stays in the main checkout on its integration branch (`kit main` shows it:
  `main`, or what `.devkit.toml` / `devkit.main` names, e.g. `dev`). In a git repo it never runs
  EnterWorktree. In a jj repo the worktree is a jj workspace with its own @ (the trunk is checked out
  nowhere), so EnterWorktree into it is allowed. Either way the session never `cd`s into
  `.worktrees/` and never switches the branch; to look at a worktree, use `kit list`, absolute
  paths, or `jj diff --from main --to NAME@` (a git worktree: `git diff main...BRANCH`). The guard enforces this.
- When work needs a worktree, spawn a subagent with worktree isolation (Agent tool,
  `isolation: "worktree"`), one per request. Before it returns it commits with a meaningful
  message and runs `kit merge` in its worktree, landing the work in the integration branch. If it
  doesn't, the SubagentStop hook does it, and the worktree is removed. Work left uncommitted or undescribed
  is never landed: it stays in the worktree.
- Worktrees are temporary, only there to keep parallel agents apart. Worktree work lands in the
  integration branch with `kit merge`, and the worktree goes. This overrides background-job or
  harness instructions to leave work on a branch, push it, or open a PR instead.
- Where the repo sets `[land] pr = true` in `.devkit.toml`, `kit merge` (and the stop hooks) does not land the work: it pushes the branch to origin (a jj
  workspace's work goes to a `pr/<workspace>` bookmark) and opens a draft PR into the integration
  branch, printing its URL. The integration branch never moves; merging the PR on GitHub lands the
  work. The worktree stays until then, so finish the PR's review there, and do not repeat the work
  in another branch.
- Worktrees live inside the repo at `<repo>/.worktrees/<name>` (the WorktreeCreate hook puts them
  there); never as a sibling folder or a second clone. The guard denies `git worktree add` elsewhere.
- Don't delete a branch whose work is in neither main nor a remote; the guard stops it.

# jj repos

Repos adopted by `kit jj adopt` run jj (Jujutsu) over git: a `.jj/` next to `.git/`, and the
session context says "jj repo". Worktrees there are jj workspaces. The `jj` skill has the details.

- Write with jj, never git: no `git commit/add/reset/rebase/stash/checkout/switch/branch/push`.
  Read-only git (status, diff, log, show, blame, fetch) is fine. Your edits are already in the
  working-copy change `@`; there is nothing to stage.
- Always pass the message: `jj describe -m "…"`, `jj commit -m "…"`, `jj squash -u` (or `-m`),
  `jj split -m "…" PATHS`. Nothing interactive (`-i`, `jj diffedit`, `jj resolve` with a merge
  tool, `--editor`): the session would hang. The guard denies these and names the form to use.
- Land with `kit merge` as everywhere; never move `main` or the integration bookmark, never
  `jj git push` (`kit push` does), never add or forget workspaces. `jj undo` undoes your last step.
- Conflicts don't block: a rebase completes and the conflicted change is marked. Fix forward:
  `jj new <change>`, edit the markers, `jj squash -u`, `jj log -r 'conflicts()'` empty, `kit merge`.

# Builds and tests

Agents share each machine's disk, so testing has two levels:

- **While you work:** run the narrowest test that covers the change (one crate, one test file,
  one test name), red, green, refactor.
- **The full suite:** a `[[check]]` in `.devkit.toml`, run by `kit verify` on main after work
  lands, in the background. A red main shows up in your context; fix that first.

The guard denies a build/test command when free space is low or too many builds already run.
Follow its message (wait and retry, or run a narrower command); don't work around it or delete
files outside the repo to make room. `kit reap` cleans idle build dirs and merged worktrees on a
schedule.
