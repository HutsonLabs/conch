# Agentic OS — build, land, release

**Paste this whole file as the opening prompt of a fresh session in
`/Users/hutson/code/term.hut`.** It is self-contained: every decision below is
already made, and none of them are yours to reopen.

---

## The job

Turn the nine mockups in `docs/mockups/agentic-os/` into shipped code, then cut a
release the user can install through the app's own update pill.

**You are done when — and only when — the user can click the update pill in a
running term.hut, get the new version, relaunch, and see all nine surfaces
working.** Not when the code is written. Not when the PRs are merged. When the
update lands and is verified.

Ground rules for the whole run:

- **One PR per epic.** Branch off `main`, land it, delete the branch, move on.
- **One commit per issue.** Each commit closes exactly one GitHub issue via
  `Closes #N` in its body. A commit that doesn't close an issue is a mistake —
  either you skipped filing it or you're doing unrequested work.
- **Every issue ships with tests.** `bun test ui/test` for JS, `cargo test` for
  Rust. An issue whose behavior can't be tested says so in the commit body and
  explains why.
- **Both suites green before every PR merge.** No exceptions, no "fix it in the
  next PR."
- Read `PRODUCT.md` before writing a line. Its five Product Principles and its
  durable constraints (no build step, no framework, no `node_modules`,
  Catppuccin Mocha only, vanilla JS, Tauri API via `withGlobalTauri`) are
  binding. The shipped dmg is ~5.4 MB and stays in that class.

---

## Where things stand

The substrate is further along than the mockups imply. Do not rebuild what
exists.

**Already shipped on `main`:**

| Capability | Where |
|---|---|
| Detached agents: spawn / attach / list / send / control / stop / forget | `src-tauri/src/agents.rs` |
| Plan-limit usage rings (5h + weekly, via the OAuth endpoint) | `src-tauri/src/usage.rs`, `ui/src/usage.js` |
| Slash-command typeahead fed by the CLI's own init message | `ui/src/typeahead.js` |
| OS notifications + per-anchor badges | `ui/src/notify.js` |
| Worktree and branch primitives — `list_worktrees`, `remove_worktree`, `git_branch_delete`, `git_status` | `src-tauri/src/worktrees.rs` |
| SSH remote workspaces, every fs/process command takes `conn: Option<SshConn>` | `src-tauri/src/ssh.rs` |

**Two traps:**

1. `ui/src/contextCard.js` is **not** mockup 02. It parses the CLI's `/context`
   token breakdown into a fill bar. Mockup 02 ("what this agent knows" — memory,
   CLAUDE.md chain, skills, hooks, MCP) is a new file. Do not extend
   `contextCard.js`; you will make a mess of two unrelated features.
2. `hut agent run` **does not exist.** `src-tauri/src/cli.rs` has no `agent`
   subcommand at all. Mockups 04 and 08 are both sugar over a command nobody has
   written. It is the backbone; E1 builds it.

**The unmerged root — read this carefully.** There is a complete, reviewed-by-
nobody branch `peer-pairing` in a worktree at `.claude/worktrees/peer-pairing`:

- One commit `499e45c`, **6,037 insertions**, working tree clean, never pushed,
  no remote branch.
- Ships `src-tauri/src/peer/` (identity, mTLS, SAS pairing, store, bootstrap,
  caps, route), peer-forwarding in `web/dispatch.rs`, a pairing wizard in
  `ui/src/peerPair.js`, plus `ui/test/peerPair.test.js`.
- Its plan is `docs/plans/peer-pairing.md` **on that branch**. Read it first.
- Verified on 2026-08-16: builds clean, **287 Rust tests pass** (80 of them in
  `peer/`), **918 JS tests pass**. It also bumps the version to `26.8.38`.

Its keystone: when `dispatch()` sees `conn: {"kind":"peer","id":…}` it forwards
the *entire invoke frame* to the paired daemon, which runs it locally. So every
existing command — including `agents_list` — gains peer support with no
per-command work. **That is why the fleet dashboard is cheap instead of an
epic-sized poller.** It gates all cross-host work.

One known defect to fix during review: `cargo build` warns that
`PairingOffer.degradation` and `.negotiated` are never read (`peer/bootstrap.rs:83`).
Those fields drive the version-skew fallback that the plan calls *"load-bearing
beyond redundancy"* — the silent degrade-to-SSH path is computed and then
dropped on the floor. Wire it or cut it, but don't merge it dead.

---

## Decisions already made — do not re-ask

| Question | Answer |
|---|---|
| Scope | **All nine mockups, one release.** |
| Tracker | **GitHub issues** on `HutsonLabs/term.hut` (private). Label every issue `board:term.hut` + `list:Backlog`. No milestones exist; don't create any. |
| Team shape | **Parallel agents in git worktrees.** Tasks are file-granular with explicit ownership. |
| `hut agent run` | **In scope, it's the backbone.** Full flag set. |
| Acting without attaching | **Full: approve *and* free-text reply**, written straight to the agent's control FIFO from an unattached card. Needs a guard so two viewers can't answer the same prompt twice. |
| Cross-host discovery | **Via peer-pairing**, not a bespoke poller. Land E0 first. |
| Housekeeping auto-clean | **Ship the policy, default OFF.** Destructive-by-default on a user's git repo is not acceptable for v1. Dirty worktrees are never auto-removed under any setting. |

---

## Step 1 — File the issues

The issues do not exist yet. Create them before writing code, so every commit
has something to close.

`gh` is at `/opt/homebrew/bin/gh` and is **not on the default PATH** — export it
first. Authenticated as `hutsonphd`.

File one **tracking issue** listing all twelve epics, then the ~44 issues below.
Every issue body must carry:

- **Mockup**: which file(s) in `docs/mockups/agentic-os/` it implements
- **Owns**: the exact files it may create or modify
- **Do not touch**: the coordinator-owned files, always
- **Acceptance**: what a reviewer checks
- **Tests**: which suite, which new test file
- **Blocked by**: issue numbers, where real

**Coordinator-owned — no worktree agent may edit these:** `src-tauri/src/main.rs`,
`ui/index.html`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`. Every
workstream wants them; contention there is what breaks a swarm. Collect the
needed additions (command registration, `<script>` tags, `:root` tokens, deps)
and apply them yourself at epic-integration time. This mirrors the convention
`docs/plans/peer-pairing.md` already set.

---

## The epics

### E0 · Land peer-pairing — *sequential, one owner, blocks E1 and E2*

Not swarmable. Do this yourself, first, on its own PR.

1. Review the 6,037-line diff, with a genuine security pass on `peer/tls.rs`,
   `peer/identity.rs`, and the SAS derivation in `peer/bootstrap.rs`. The trust
   model is pinned-SPKI mTLS bootstrapped over SSH with a six-word mutual
   authenticator — verify the SAS actually hashes *both* fingerprints plus the
   nonce, or it doesn't stop a MITM.
2. Resolve the dead `degradation` / `negotiated` fields.
3. Merge to `main`. This brings the version to `26.8.38`.

### E1 · `hut agent run` backbone — *blocks E10; owns `cli.rs`, so must follow E0*

E0 also edits `cli.rs` (+113 lines). Starting E1 before E0 lands guarantees a
conflict in the one file both need.

1. The `agent run` subcommand: `--cwd`, `--prompt`, `--prompt-file`, `--label`,
   `--permission-mode`, `--model`, `--effort`. Print `<id> · spawned · pid <n> ·
   <agent dir>` exactly as `04-unattended.html` shows.
2. A headless spawn path. `agent_spawn` is currently `#[tauri::command(async)]`
   taking `State<'_, ssh::SshManager>` — it cannot run with no app. Factor the
   spawn out of the command wrapper so the CLI can call it directly.
3. Run provenance in the agent dir's meta (`started_by: cron | user`, host,
   start time) so cards can say "started by cron · ran 22m".
4. Docs: the cron recipe from `04-unattended.html`, in `README.md`.

### E2 · Fleet aggregation — *blocked by E0; blocks E4, E9*

1. `fleet_list` — fan `agents_list` across local + every paired peer + every
   live SSH connection, merged into one flat list tagged by host.
2. State derivation from the agent dir alone: working / waiting-on-you /
   finished / error / exited, plus heartbeat liveness ("process gone —
   transcript kept", "last heartbeat Thu 11:42 pm").
3. Staleness and connection-failure states — a host that won't answer shows
   last-known values, dimmed, never an error dialog.

### E3 · Unattached actions — *blocked by E2*

1. Write a permission answer (allow once / always / deny) into a non-attached
   agent's control FIFO.
2. Write a one-line free-text reply the same way.
3. A claim/guard so two viewers on two devices can't answer one prompt twice.
   This is the part most likely to be subtly wrong — test it hard.

### E4 · ⌘⇧A fleet palette → `01-fleet.html` — *blocked by E2*

New `ui/src/fleetPalette.js`. Filter by label / cwd / host; `↵` attaches,
`⌘↵` attaches and anchors; a stalled permission prompt is one keystroke from
unblocked. Keybinding in `ui/src/keys.js`.

### E5 · Context card → `02-context.html` — *independent, start any time*

New file (**not** `contextCard.js`). Rows for the anchor's memory dir,
CLAUDE.md chain, skills, hooks, MCP servers — each opening the real file in the
editor pane. Local anchor reads local files; ssh anchor reads remote ones.
Implements no memory of its own; it surfaces the CLI's files. Where a repo has
no CLAUDE.md, `↵` creates one at the anchor.

### E6 · Slash typeahead → `03-skills.html` — *independent, smallest epic*

`ui/src/typeahead.js` already does the hard part. Gap-close only: source badges
(project / user / plugin / panel) and `⌘↵` to open the skill's `SKILL.md`.
Start by diffing the mockup against current behavior and file only the real gaps.

### E7 · Unattended surface → `04-unattended.html` — *blocked by E1*

The notifications panel: cron-started agents announcing themselves, "attach →"
from a notification, finished-work summaries.

### E8 · Agent card component → `05-agent-cards.html` — *independent, largest epic*

Port `docs/mockups/agentic-os/agent-cards.css` — it is written against the app's
real tokens and is meant to be lifted, not reinterpreted.

1. Card shell, fixed size, all six faces (working / needs-input·permission /
   needs-input·question / finished / error / exited). State changes the badge
   and the tinted left border, **never the layout**.
2. Vitals row: model chip, ctx/5h/wk rings, effort and permission icons, in the
   composer's order, labels on the face and numbers in tooltips.
3. Activity zone: a five-line window on the most recent tool tail.
4. Details overlay — scrollable, click-to-open, still a pure read of the agent
   dir. Opening the workspace is an explicit button, never a side effect.
5. List-row variant.
6. Truncation: 20.5rem minimum width, label keeps its beginning, ellipsis eats
   the tail.

### E9 · Dashboard panel → `06-dashboard.html`, `07-dashboard-list.html` — *blocked by E2, E8*

⌘⇧D plus the titlebar button and the ellipsis-menu item from `shell.html`.
Filter field, state chips with counts, grid/list toggle (persisted), needs-you
sorted first, remote agents marked with a dim broadcast glyph, account rings in
the header, new-agent launcher.

### E10 · New agent flow → `08-new-agent.html` — *blocked by E1, E9*

Where (host + recent workspaces), what (composer-style prompt), a label
suggested from the prompt, model / effort / permission chips, now-or-scheduled.
**Print the exact `hut agent run` command above the launch button** — the dialog
is sugar over the CLI and must say so truthfully. If the printed command and
what the button runs ever diverge, that's a bug.

### E11 · Subagents & housekeeping → `09-housekeeping.html` — *independent*

1. Subagent count on the card; click for the session tree.
2. Worktree marker and the yellow uncommitted chip that outlives the run.
3. The broom drawer: every leftover worktree and branch, grouped by repo and
   host, "safe" = clean and fully merged.
4. Remove-safe — `git worktree remove` + branch delete, safe ones pre-checked.
   Dirty ones are never auto-removed and never pre-checked.
5. The auto-clean-after-7-days policy, **defaulting to OFF**.

---

## Step 2 — Build each epic

For each epic, in dependency order:

1. Branch off current `main`.
2. Fan out its issues to parallel agents in **separate git worktrees**, honoring
   the Owns / Do-not-touch lists. Two agents must never hold the same file.
3. Each agent's work becomes **one commit** with `Closes #N`.
4. You apply the coordinator-owned edits (`main.rs`, `index.html`, `Cargo.toml`,
   `tauri.conf.json`) yourself.
5. Run both suites. Green or it doesn't leave the branch.
6. Open the PR, describe it against the mockup it implements, merge, delete the
   branch.

Dependency order, respecting the blocks above:

```
E0 ─┬─► E1 ─┬─► E7
    │       └─► E10 ◄─┐
    └─► E2 ─┬─► E3    │
            ├─► E4    │
            └─► E9 ───┘
                 ▲
E5, E6, E8, E11 ─┘   (E8 blocks E9; E5/E6/E11 are free-running)
```

Start E5, E6, E8 and E11 immediately — they don't wait on E0.

---

## Step 3 — Release

Use the project's `release` skill (`.claude/skills/release/SKILL.md`); don't
improvise the steps. In outline:

- `main` is at `26.8.37`; peer-pairing brings `26.8.38`. The scheme is
  `<YY>.<M>.<build>`. State the computed version before building.
- `scripts/release.sh <version>` bumps, builds, signs, notarizes, verifies the
  codesign, copies the dmg to `releases/`. Several minutes — background it with
  a generous timeout. If notarization fails, check `.env` exists and **stop**;
  do not retry blindly.
- Commit `release <version>` with a bullet per notable change, tag `v<version>`,
  `git push origin main --tags`.
- The tag fires `.github/workflows/release-linux.yml`. Watch it with
  `gh run watch --repo HutsonLabs/term.hut` and confirm the deb attaches.
- `scripts/publish-release.sh <version>` uploads the dmg, the updater tarball,
  and `latest.json` to the public mirror `HutsonLabs/term.hut-releases`. It is
  idempotent.

---

## Step 4 — Verify the update path, or you are not done

The updater endpoint is `https://termhut.hutsonlabs.com/latest.json`
(`src-tauri/tauri.conf.json:43`). `spawn_update_watch` in `main.rs` emits
`update://available`; `ui/src/update.js` shows the titlebar pill whose one
action is install-and-relaunch.

1. **Confirm the endpoint actually serves the new version.** Fetch
   `latest.json` and check the version, the platform key, and that the signature
   and tarball URL resolve. `publish-release.sh` succeeding is not proof the
   endpoint updated — verify the served bytes.
2. **Report to the user:** the version, the release URL, and the fact that the
   pill should now appear. Then **stop and let them click it.** Do not try to
   drive the GUI update yourself.
3. **When they confirm the relaunch, verify all nine surfaces against the
   mockups** — ⌘⇧A palette, context card, slash typeahead with badges,
   unattended notifications, the six card faces, ⌘⇧D dashboard in both views,
   the new-agent dialog's printed command, and the broom drawer with auto-clean
   OFF. Use the `run` skill to drive the app.
4. Anything that doesn't match is a bug to fix and ship in a follow-up release,
   not a note to hand back.

---

## Reporting

Report honestly and continuously. After each epic: the PR, the issues it closed,
the test counts. If an epic is blocked, say so and keep going on the ones that
aren't — don't stall the whole run on one bad dependency. If a mockup turns out
to be infeasible as drawn, build the rest, ship it, and say plainly what you
changed and why. Never report an issue as landed if its tests didn't run.
