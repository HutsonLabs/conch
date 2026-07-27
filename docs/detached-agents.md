# Detached agents

How a Claude session survives the app closing, and how term.hut re-attaches to
it — locally and over SSH, from any device that can reach the host.

## The problem

Before this, a session's lifetime *was* the app's lifetime:

- **Local**: `claude` ran as a direct child with piped stdin/stdout. Quitting
  killed it (`child.kill()`), and even if it hadn't, the pipes die with the
  parent — there is no way to re-attach to a bare child once you've lost its
  fds.
- **SSH**: `claude` ran on a russh `exec` channel. Closing the app drops the
  TCP connection → the channel closes → the remote process gets EOF on stdin
  and SIGHUP, and dies. Nothing recorded that it ever existed.
- **Resume**: `--resume <id>` restores the model's context, but the CLI never
  re-emits the history, so the panel read `~/.claude/projects/<id>.jsonl` —
  **local HOME only**. For an SSH anchor the transcript lives on the *remote*
  host, so the lookup always failed, the error was swallowed, and you got a
  bare `resuming abc12345…` line with no conversation above it.

## The model

An **agent** is a detached `claude` process plus a directory that describes it.
The directory lives on whichever host runs the process — `$HOME` locally, the
remote `$HOME` over SSH — so the same layout and the same shell snippets drive
both transports.

```
$HOME/.term-hut/agents/<agent_id>/
  meta.jsonl    append-only patches; merged last-wins (cwd, label, session_id…)
  run.sh        the launcher, written at spawn
  in            FIFO — one NDJSON line per user turn / control request
  out.ndjson    claude stdout, append-only: the replayable stream
  err.log       claude stderr
  pid           the claude pid
```

`agent_id` is minted by term.hut (`ag_<base36-time><rand>`), not by the CLI —
we need a handle *before* the CLI reports its `session_id`. Ids are validated
against `^ag_[A-Za-z0-9_]+$` before ever reaching a shell.

### Why a FIFO and not a daemon

A broker daemon owning child processes is the textbook answer and is clean
locally, but it has to be **shipped, versioned, and kept running on every
remote host**. A FIFO plus `nohup` needs nothing on the host that isn't already
there — the host already has `claude`, and everything else here is `sh`, `wc`,
`tail`, `grep`, `stat`. That property is worth more than the tidiness.

The one trick that makes it work: the launcher opens the FIFO **read-write**
(`exec 0<>"$AGDIR/in"`) before exec'ing `claude`. A FIFO with a permanent
writer never delivers EOF to its reader, so `claude` keeps waiting for input
across any number of attach/detach cycles. Without it, the first detach would
look like end-of-input and the CLI would exit.

`nohup` (not `setsid`, which macOS lacks) detaches from the terminal. Over SSH,
sshd SIGHUPs the process group when the channel closes; `nohup` is exactly the
thing that survives that.

### Why not tmux

tmux/screen would give persistence in one line, but they insert a **tty**. The
protocol here is raw NDJSON on stdin/stdout; a pty adds echo, line editing,
wrapping and control sequences, so you'd be un-mangling a terminal to recover
JSON. The FIFO keeps the bytes exactly as the CLI wrote them.

## Lifecycle

**Spawn** — one short-lived command (local `sh -c`, remote `"$SHELL" -lc` over
`exec`). It creates the dir and FIFO, writes `run.sh`, appends the first
`meta.jsonl` patch, `nohup`s the launcher, and echoes the pid.

**Attach** — one long-lived command whose stdout is the message stream and
stderr the error stream, so it maps onto the existing
`claude://message` / `claude://stderr` / `claude://exit` events unchanged:

```sh
sz=$(wc -c < out.ndjson)                 # freeze the boundary first
head -c "$sz" | grep -v '"type":"stream_event"'   # replay, filtered
tail -c +$((sz+1)) -f out.ndjson &                # then follow, unfiltered
tail -n 20     -f err.log >&2 &
while kill -0 "$PID"; do sleep 2; done            # exit when the agent dies
```

Two details matter:

- **`stream_event` is stripped from the replay only.** With
  `--include-partial-messages` those are per-token deltas — the bulk of the
  file. The final `assistant` message carries the same content in one record,
  so filtering them makes replay orders of magnitude cheaper while *increasing*
  fidelity over the old `~/.claude/projects` path (which dropped tool results
  and cost lines). The live tail keeps them, so streaming still renders
  token-by-token.
- **Replay is capped at the last 8 MB.** Very long sessions replay their tail.
- The `head`/`tail` split can bisect one line at the boundary; the two
  fragments fail `JSON.parse` and are dropped. One garbled line per attach at
  worst.

Between the two stages the script emits a sentinel record,
`{"type":"hut_replay_end"}`. The panel needs it because **a permission prompt
is indistinguishable from an answered one in `out.ndjson`** — our answers go
to the FIFO, so nothing in the file records them. So during replay the panel
holds back `control_request`s, keeping only the most recent one with no
records after it, and at the sentinel renders that one (if any) as a live card.
That is how you unblock an agent that stalled on a permission prompt while the
app was closed. The sentinel also restores busy state: a replayed user turn
with no `result` after it means the agent is still working.

**Detach** — drop the reader and the FIFO handle. The process keeps running.
This is what quitting the app does now. The reader's `claude://exit` is
suppressed via a `quiet` flag so a deliberate detach doesn't read as a crash.

**Stop** — `kill` the pid, then detach. Only ever user-initiated.

**Forget** — `rm -rf` the agent dir. Dead agents idle for more than 14 days are
pruned automatically during `agents_list`; the `rm` is confined to paths that
came out of the `$HOME/.term-hut/agents/*/` glob.

**Stop all / clear all** — the same two operations over a list of agent ids,
concatenated into one script so N agents still cost one round trip. The
frontend passes the ids the drawer is showing for that host rather than asking
for "everything", so a bulk action can never reach an agent on another host, and
only the attachments streaming those ids are dropped. Clear-all is the one
irreversible agent operation, so it goes through a `confirmDialog` first.

## Writing to a live agent

- **Local**: open the FIFO `O_RDWR` from Rust and write lines to it. Opening a
  FIFO read-write never blocks, which sidesteps the "no reader yet" race that
  `O_WRONLY` would hit.
- **Remote**: a second `exec` channel running `cat > "$AGDIR/in"`, written via
  the channel — the same `ChannelWriteHalf` shape the old direct spawn used.

So an attached remote agent costs two channels (reader, writer) on the pooled
connection.

## Multi-device attach

`agents_list` walks `$HOME/.term-hut/agents/*/` on a host and reports, per
agent, its merged meta, pid, liveness, byte size and last-activity time. Any
device that can reach the host sees the same list, because the source of truth
is the host's filesystem, not app state.

The CLI itself refuses to `--resume` a session another process holds
("currently running as a background agent"). Attaching sidesteps that entirely:
a second device reads `out.ndjson` and never touches `--resume`. Only the
device that writes to the FIFO drives the conversation; the others watch. There
is no lock — two writers would interleave turns, which the UI discourages by
marking an agent as attached elsewhere but does not forbid.

## Known limitations

- **IDE tools degrade after re-attach.** `mcp__ide__*` reaches the app through
  a reverse port-forward (remote) or a local WebSocket port, both of which die
  with the app. A re-attached agent's `getTerminalContents` / `openFile` calls
  will fail until the session is restarted. The env is still exported at spawn,
  so it works for the life of the spawning attachment.
- **No write lock.** See above.
- **Interactive permission prompts stall a detached agent.** A `can_use_tool`
  control request written to `out.ndjson` with nobody attached simply waits.
  Use `acceptEdits`/`bypassPermissions` for agents meant to run unattended —
  the same trade-off the background-worktree agents already make.

## Resume, when there is no live agent

If an anchor's agent is dead, the panel shows a resume card instead of silently
retrying: the session's title, age, and turn count, with **Resume** (spawn a
fresh agent with `--resume <session_id>`), **Fork** (`--fork-session`), and
**New**. Errors are surfaced on the card rather than swallowed.

`sessions_list` and `session_transcript` now take a `conn`, so the sessions
drawer reads `~/.claude/projects` on the *remote* host for an SSH anchor. That
covers sessions term.hut didn't start (and therefore has no `out.ndjson` for).
