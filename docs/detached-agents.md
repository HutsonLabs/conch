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
printf '{"type":"hut_replay_begin"}\n'            # the stream's identifiable head
sz=$(wc -c < out.ndjson)                 # freeze the boundary first
head -c "$sz" | grep -v '"type":"stream_event"'   # replay, filtered
printf '{"type":"hut_replay_end"}\n'              # replay/live boundary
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

The `hut_replay_begin` sentinel that opens the stream is not for rendering — it
is the head marker the generation gate below needs. See **Attach generations**.

## Attach generations

An anchor has exactly one attachment backend-side, but its events fan out to
every client, and attaches race: a WS blip re-attaches every conversation, a
second device attaches the same anchor, a Resume spawns a new agent under the
anchor a moment before the old stream drains. Without ordering, a replaced
reader's buffered tail interleaves into the log the replacement just rebuilt,
and a stale `claude://exit` alarms a session that is very much alive.

So every attach mints a generation from one global monotonic counter
(`AgentState.gen`, a single `AtomicU64` shared by all anchors — comparisons are
valid across anchors, and a higher generation is always the newer attach), and
every event the resulting reader emits carries it:

```
claude://message  { anchorId, agentId, gen, data }
claude://stderr   { anchorId, agentId, gen, data }
claude://exit     { anchorId, agentId, gen }
```

Both transports build these through the same three functions in `agents.rs`
(the local reader threads directly, `ssh.rs`'s `emit_lines` by calling them),
so local, web and ssh-remote cannot drift. The `agentId` is what lets a client
adopting someone else's attach learn *which* agent it is now following — a
client that adopted a stream but kept its old agent id would re-attach the
wrong agent on its next pass, closing the live reader for everyone and
repointing the writer at a dead FIFO.

**The slot is gen-ordered, not arrival-ordered.** `agent_attach` does
remove → mint → spawn → insert under separate lock acquisitions, so two racing
attaches can reach the insert inverted. `install_attachment` keeps whichever
generation is newer and hands the loser back to close itself. A loser is
therefore an attach whose reader never emits anything at all — not even an
exit, since `quiet` suppresses it — so `agent_attach` reports it rather than
returning a generation nothing will ever match:

```rust
struct AttachResult { gen: u64, superseded: bool }
```

**The frontend gate** (`ui/src/genGate.js`, pure and unit-tested) classifies
each event's generation against the attach the conversation is following:

| verdict | when | why |
| --- | --- | --- |
| `accept` | generation matches | the stream we are on |
| `drop` | older generation | a replaced reader's tail, or a stale sentinel/exit |
| `adopt` | newer, **at the replay head** | another client re-attached; rebuild from its replay and follow it |
| `resync` | newer, **mid-stream** | its head is gone (a WS gap); never adopt partial data — re-attach ourselves |
| `buffer` | our own attach is in flight | our new generation is unknown; deciding now is how a foreign stream interleaves into the log we just cleared |

Adoption only ever happens from `hut_replay_begin`. Joining a replay from the
middle would build a permanently partial transcript, so a mid-stream newer
generation is dropped and the client schedules its own full re-attach instead
— which replays from the top with coherent busy and permission state.

The `buffer` window is what makes concurrent attaches safe: between
`beginAttach` and `settleAttach` nothing newer is processed, so a foreign
stream can neither interleave into the cleared log nor flip its own
classification halfway through when our invoke finally resolves. On settle the
buffer is re-routed in arrival order against state that is by then coherent —
which is also why a buffered `exit` lands on the attach it belongs to instead
of firing a false death alarm against the pre-attach leftovers.

`conv.gen` only ever moves forward. A higher generation is always the live
reader, so an out-of-order resolve can never drag the view back onto a closed
one.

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

Because there is only one attachment per anchor, a second device attaching
*displaces* the first one's reader rather than adding to it. The generation
gate is what makes that survivable: the displaced device sees the new attach's
replay head, adopts it, and rebuilds its transcript from the same stream — so
every viewer converges on the agent's own output instead of one of them going
dark. Adoption reuses replay mode, so the rebuild does not re-fire
notifications or re-render already-answered permission prompts.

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
- **Held cross-session messages expire unseen.** Since CLI 2.1.224 other Claude
  sessions can message an agent through its `cc-socks` unix socket
  (docs/claude-2.1.224-protocol-notes.md). Delivered messages land in
  `out.ndjson` wrapped in `<cross-session-message>` and the panel renders them
  as attributed peer cards (ui/src/peerMsg.js), live and in replay. But a
  message the CLI *holds* for approval (mode parity: e.g. a bypassPermissions
  agent hearing from a prompting session) never reaches `out.ndjson`, and the
  approval card is TUI-only — in an agent it parks until `dialogExpiry`
  (default 5 m) and silently drops. The Settings → Claude → "Peer messages"
  policy spawns agents with an explicit `crossSessionInbound` so nothing holds.

## Resume, when there is no live agent

If an anchor's agent is dead, the panel shows a resume card instead of silently
retrying: the session's title, age, and turn count, with **Resume** (spawn a
fresh agent with `--resume <session_id>`), **Fork** (`--fork-session`), and
**New**. Errors are surfaced on the card rather than swallowed.

`sessions_list` and `session_transcript` now take a `conn`, so the sessions
drawer reads `~/.claude/projects` on the *remote* host for an SSH anchor. That
covers sessions term.hut didn't start (and therefore has no `out.ndjson` for).
