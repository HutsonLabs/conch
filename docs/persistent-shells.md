# Persistent Shells

How a terminal pane keeps its shell across a restart.

Status: **Phase 1 and Phase 2 implemented.** Phase 3 (roaming via zmosh) is
designed but not built.

## The ladder

Two rungs, and they fail independently — which is the whole reason there are
two rather than one.

| Rung | Mechanism | Survives | Costs |
|---|---|---|---|
| **Tier 3a** | `zmx attach hut_<paneKey>` owns the shell in its own daemon | app quit, crash, webview reload, LRU eviction — process, jobs and real scrollback | an optional dependency on `PATH` |
| **Tier 1** | plain-text scrollback tail on disk, replayed above a fresh shell | anything at all — no dependencies | history only; jobs are gone |

Tier 1 is not a lesser version of Tier 3a; it is the rung that catches the
fall when Tier 3a is unavailable, out of date, or a session simply died.
Both run: the snapshot is written even when zmx is working.

**zmx is not bundled.** It was, once, and was removed as bloat (see
[anchored-workspaces.md](anchored-workspaces.md)). It is probed on `PATH`,
absent by default, and the Settings ▸ Terminal ▸ *Persistent shells* row is
the one place that says out loud which rung you are on — with a button that
installs it in a visible terminal tab rather than a hidden child process.

## Stable pane keys

Everything rests on this. A pane's `termId` used to be a per-run counter
(`t1`, `t2`, …) and `splitTree.serialize` deliberately discarded it — a leaf
serialized to `0` — because a PTY had nothing to restore into anyway. Once a
shell outlives the app, that counter is actively harmful: nothing on the
second launch can say which surviving shell belongs to which pane, so every
launch strands a daemon per pane and collects none of the last one's.

So a pane mints a durable key once (`sh_<base36>`, shaped after `mintAgentId`),
it is persisted in the split tree beside the ratios, and the host session is
`hut_<paneKey>`.

- **Randomness, not position.** A key derived from a pane's place in the tree
  would collide the moment two clients restored the same layout — and a served
  browser page keeps its own uistate, so it *does*. Minting per pane is what
  the old ids' `bootId` suffix used to buy.
- **`hut_` is a namespace, and it is load-bearing.** A user's own
  `zmx attach dev` shares the socket directory. Reaping or resizing one would
  be term.hut destroying state it never created, so nothing outside `hut_` is
  ever touched.
- **Validated twice**, at the frontend for convenience (`shellKeys.js`) and in
  Rust at the boundary where a string becomes an argv
  (`shells::check_session`), the same discipline `agents::check_id` applies.

**Legacy trees are dropped, not migrated.** A tree whose leaves serialize to
`0` cannot name its shells, and inventing keys for it would claim panes with
no sessions behind them. Such a workspace opens on a default tab — a one-time
upgrade cost, paid once.

## Boot reconciliation

`zmx ls` on the host is the source of truth, exactly as
`$HOME/.term-hut/agents/*/` is for agents, and it is re-read on every boot
rather than trusting anything the last run wrote down. Intersecting it with
the persisted pane keys gives three outcomes:

- **attach** — pane and session both exist; re-attach.
- **replay** — pane persisted, session gone; Tier 1.
- **orphan** — our session, no pane wants it; kill it.

Two rules that are cheap to state and expensive to get wrong:

1. Sessions outside `hut_` are never ours (above).
2. **The pane-key set must be the union across every workspace**, not just the
   one booting. Split trees are persisted per anchor path and parked
   workspaces restore lazily, so a parked workspace's panes are absent from
   the booting tree while its sessions are very much alive. Scoping the sweep
   to the active workspace empties every workspace you are not looking at.
   Pinned in `ui/test/shellReconcile.test.js`.

Bulk actions take explicit id lists, never a "kill everything" flag — so under
a drawer filter they can only reach the rows actually on screen. Same
discipline as `agents_stop_all`.

## What did *not* need to change

Two claims worth recording because they were verified rather than assumed:

- **`reap_orphans` is unmodified.** Killing the pty client on boot is harmless
  now that the daemon owns the shell. Verified empirically: a zmx session
  survives `SIGHUP` to the client's whole process group — which is stronger
  than what `HangupControl` does — with its exported environment and
  background jobs intact.
- **The generation machinery is unmodified.** A re-attach is still an ordinary
  `pty_spawn` from term.hut's side, so `spawnGate.js`'s token guard and
  `replayCursor.js` keep working untouched; the daemon's scrollback snapshot
  arrives as ordinary pty bytes.

## term.hut is the sole client

zmx permits concurrent clients per session, but panes are arbitrary sizes and
a second client letterboxes whoever has the larger grid. Pane size is pushed
on attach and on every fit through the ordinary `term.onResize → pty_resize`
path. An external `zmx attach` to a `hut_` session will fight it; the drawer
surfaces a `clients` count above one so the symptom is visible rather than
mysterious.

## Lifetime rules

| Event | Session | Snapshot |
|---|---|---|
| pane closed by the user | killed | deleted |
| tab closed | killed | deleted |
| workspace parked | kept | kept |
| workspace evicted by the retain LRU | **kept** | kept |
| anchor removed from the sidebar | killed | deleted |
| ⌘R restart | **killed first**, then recreated | kept and replayed |

Two of these carry the reasoning:

- **LRU eviction keeps the session.** The workspace's tree is still persisted
  and the user can switch back, so only the local pty client goes away.
  Eviction used to cost that workspace's shells and running jobs; now it costs
  the xterms and nothing else.
- **⌘R kills the session first.** Otherwise "restart" would re-attach to the
  same shell — the exact opposite of what it means, and a wedged shell would
  come back just as wedged.

## Not covered

- **Served browser clients get no persistent shells**, deliberately. Their
  shells are reaped on a grace timer the webview knows nothing about, and the
  boot sweep reconciles against trees that never contain a browser's pane
  keys — so a zmx-backed browser shell would be swept as an orphan by the next
  GUI launch. They keep the replay ring (`web/replay.rs`), which is the
  continuity mechanism actually built for them.
- **Remote (SSH) anchors get no persistent shells.** Their PTY comes from
  `ssh::spawn_pty`, which never runs a local zmx. This is Phase 3's territory.
- **A re-attached shell keeps its original environment.** `CLAUDE_CODE_SSE_PORT`
  is set per run, so `claude` launched inside a shell that predates this run
  will not find the current IDE server. Injecting an `export` into a live
  shell would mean typing at whatever prompt happens to be there — possibly
  inside vim — so this is accepted rather than papered over. ⌘R fixes it for a
  pane that needs it.
- **`zmx` upgrades kill live sessions** when the IPC protocol changes, which
  zmx documents. A `brew upgrade` will eat running shells; Tier 1 catches the
  fall, but the jobs are gone.

## Phase 3 (designed, not built)

zmosh as a **subprocess, not a linked library**, through the same argv-wrapping
seam Tier 3a uses (`pty_spawn`'s `session` parameter): `zmosh attach -r <host>
<session>`. That buys roaming and sleep-survival with no new blast radius.

Do **not** link `libzmosh.a` into the backend. A pre-1.0 static library shares
the address space — one abort takes down the GUI, every other pane, all
attached agents, and the hut web server. As a subprocess in a pty, a crash
kills one shell and Tier 1 catches the fall. Revisit only if remote shells
should render with no local pty at all, and only once the fork is off its
"cannot be disabled until we reach a stable state" footing.

Design around UDP reachability: bastions and corporate firewalls that allow
only port 22 fail zmosh outright, so the ladder must fall back to Tier 3a
silently.

## Code map

| File | Role |
|---|---|
| `ui/src/shellKeys.js` | mint/validate pane keys and session names (pure) |
| `ui/src/shellReconcile.js` | `zmx ls` parsers + the attach/replay/orphan split (pure) |
| `ui/src/shellRestore.js` | snapshot trimming, the marked preamble (pure) |
| `ui/src/shellPersist.js` | probe, boot reconcile, snapshot IO — the impure glue |
| `ui/src/shellsView.js` | the drawer's "shells on this host" group |
| `src-tauri/src/shells.rs` | zmx probe/list/kill, snapshot store, argv guards |
| `ui/src/terminals.js` | pane lifetime, `spawnRestoring`, the `session` argument |
