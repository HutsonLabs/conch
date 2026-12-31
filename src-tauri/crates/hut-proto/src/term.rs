// The `term` capability's messages (docs/hut-server-next.html, phase 2
// "term cap"): conch-server reaches each holder pane's holder and multiplexes
// it over the one hut-proto session, so an SSH workspace's shells need no
// SSH channel of their own. Like every command these ride a `Request` /
// `Response` as JSON, and the pushes ride an `Event`; bytes are base64
// strings, as `{"$bin": …}` frames them elsewhere on the wire. `caps.rs`
// routes and classes the requests; the shapes are here.
//
// They mirror holder protocol v1 (`hold.rs`), so the server forwards rather
// than translates:
// - `term.spawn` starts a holder as `conch-server hold` does, with the same
//   pane id, cwd, env, argv and size, and answers `{}`. With a `project`
//   the server records which project the pane is in, beside the holder.
// - `term.list{}` answers every live holder pane with its project, so a
//   client with no SSH to the host (This Mac, hut-client `direct`) lists
//   panes over the session. A server that predates it refuses the request.
// - `term.attach{pane, from_seq}` answers `{}` and then pushes the pane's
//   output from `from_seq` on: `term.output{pane, seq, bytes}` under the
//   holder's own seq (the byte offset into the PTY's output), so a client
//   that reattaches asks for exactly what it missed.
// - `term.gap{pane, from, to}` is the holder's `Gap`: `[from, to)` has
//   fallen out of its buffer and output resumes at `to`. A `term.output`
//   whose seq is past the next byte the client expected is a gap too (the
//   server's replay budget dropped events while no client was attached,
//   `ReplayBuffer::trim_events`). Either way the client asks for
//   `term.snapshot{pane}`, answered with the holder's `Snapshot` (live
//   output continues at its `seq`), and drops any output before that seq.
//   `term.snapshot{pane, max_tail}` caps the snapshot's `tail` at its last
//   `max_tail` bytes (0: none), for a reader that wants the screen and
//   little or no scrollback (the agent cards, remote::holders): the whole
//   tail is up to 4 MiB, base64 on the wire, every poll. A server that
//   predates `max_tail` ignores it and sends the whole tail, which still
//   reads; a client that sends none gets the whole tail, as before.
//   A terminal that already shows the pane gets [`REPAINT`] before the
//   snapshot's screen: the screen is painted for a fresh terminal.
// - `term.write` and `term.resize` are the holder's `Write` and `Resize`;
//   `term.kill{pane}` ends the shell. Each answers `{}` and is a mutation:
//   never resent blindly after a daemon restart (`caps.rs`).
// - `term.exited{pane, status}` is the holder's `Exited`.
// - `term.resized{pane, cols, rows}`: the pane's holder is now that size.
//   Holder v1 says nothing when another client resizes it, so the server
//   pushes this for every `term.resize` it runs and whenever a holder
//   `Info`, asked after output (`SizeWatch`), shows a size it didn't know:
//   a client the size came from someone else stops sizing the pane and
//   shows it at that size (the most recent client sets it, ui/src/
//   resizePolicy.js).
// - `term.status{pane, records}`: the pane's program status records (OSC
//   7501, `program_status`), whole, each time they change, and at once to
//   a client attaching to a pane that has some. Holder v1 doesn't say them
//   either: the holder keeps them in its `HolderRecord`, which the server
//   reads whenever it asks the holder's `Info` after output (`SizeWatch`),
//   the holder having rewritten the record before it sent that output.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::holders::HolderRecord;
use crate::program_status::StatusRecord;

/// Request names, as `caps::term_requests` lists them.
pub const ATTACH: &str = "term.attach";
pub const SNAPSHOT: &str = "term.snapshot";
pub const LIST: &str = "term.list";
pub const SPAWN: &str = "term.spawn";
pub const WRITE: &str = "term.write";
pub const RESIZE: &str = "term.resize";
pub const KILL: &str = "term.kill";

/// Event names, as `caps::TERM_EVENTS` lists them.
pub const OUTPUT: &str = "term.output";
pub const GAP: &str = "term.gap";
pub const EXITED: &str = "term.exited";
pub const RESIZED: &str = "term.resized";
pub const STATUS: &str = "term.status";

/// What a terminal already showing the pane is sent before a snapshot's
/// `screen_vt`, which paints for a fresh one and so sets only the modes
/// that are on: whatever the pane was in before the hole (a full-screen
/// program that quit meanwhile) is turned off. Off the alternate screen
/// (`screen_vt` goes back to it if it is on), mouse reporting and its
/// encodings off, then a soft reset (DECSTR: scroll region, origin, SGR,
/// cursor and keypad modes). The scrollback stays.
pub const REPAINT: &[u8] =
    b"\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[!p";

/// `term.kill` args: just the pane.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pane {
    pub pane: String,
}

/// Most raw output a holder's `Snapshot` `tail` carries (conch-server
/// `hold.rs`): the whole tail a snapshot with no `max_tail` sends.
pub const MAX_TAIL: usize = 4 * 1024 * 1024;

/// `term.snapshot` args: the pane, and at most how many bytes of `tail` to
/// send (the last ones; 0 for none). None, or a client that predates it:
/// the whole tail the holder keeps.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapshotArgs {
    pub pane: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tail: Option<u64>,
}

/// The `max_tail` a reader of the screen and `history` lines above it asks
/// for: none for the screen alone, else room for that many lines of raw
/// output (escapes and all), so the agent cards never pull the 4 MiB tail.
pub fn tail_for_history(history: u32) -> u64 {
    /// Raw bytes allowed per history line: a colored, wrapped line is a
    /// few hundred.
    const PER_LINE: u64 = 512;
    /// The least a history read gets, for a TUI's redraws between lines.
    const MIN: u64 = 64 * 1024;
    if history == 0 {
        0
    } else {
        (u64::from(history) * PER_LINE).clamp(MIN, MAX_TAIL as u64)
    }
}

impl Snapshot {
    /// Keep only the last `max` bytes of `tail` (all of it for None).
    pub fn cap_tail(&mut self, max: Option<u64>) {
        if let Some(max) = max {
            let max = usize::try_from(max).unwrap_or(usize::MAX);
            if self.tail.len() > max {
                self.tail.drain(..self.tail.len() - max);
            }
        }
    }
}

/// `term.spawn` args: `conch-server hold`'s flags.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Spawn {
    /// Names the holder's socket and is the shell's `HUT_PANE`.
    pub pane: String,
    pub cwd: String,
    /// Extra environment for the shell.
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// The shell and its arguments; `$SHELL` if empty.
    #[serde(default)]
    pub argv: Vec<String>,
    #[serde(default = "default_cols")]
    pub cols: u16,
    #[serde(default = "default_rows")]
    pub rows: u16,
    /// Start the login shell (an empty `argv`) with term.hut's shell
    /// integration (`conch-server hold --shell-integration`), as the app's
    /// `shellIntegration` setting asks. Absent is off, so a client that
    /// predates it gets the plain shell it always did, and it is left out
    /// when off, so a server that predates it sees the args it knew (and
    /// ignores it when on: a plain shell, as before).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub shell_integration: bool,
    /// The project the pane is in, for `term.list`. Absent, or from a
    /// client that predates it: none is recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

/// `term.list` args: none yet.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListArgs {}

/// `term.list`'s reply: every live holder pane, oldest first.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct List {
    pub panes: Vec<Listed>,
}

/// One pane of a `term.list`: its holder's record, and its project if one
/// was recorded.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Listed {
    pub holder: HolderRecord,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

fn default_cols() -> u16 {
    80
}

fn default_rows() -> u16 {
    24
}

/// `term.attach` args: replay the pane's output from `from_seq` on, then
/// push it live.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Attach {
    pub pane: String,
    pub from_seq: u64,
}

/// `term.write` args: bytes for the shell's input.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Write {
    pub pane: String,
    #[serde(with = "b64")]
    pub bytes: Vec<u8>,
}

/// `term.resize` args.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Resize {
    pub pane: String,
    pub cols: u16,
    pub rows: u16,
}

/// `term.snapshot`'s reply: the holder's `Snapshot`. `screen_vt` paints the
/// screen on a fresh `cols` x `rows` terminal; `tail` is the raw output that
/// ended at `seq`, for scrollback; live output continues at `seq`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Snapshot {
    pub cols: u16,
    pub rows: u16,
    #[serde(with = "b64")]
    pub screen_vt: Vec<u8>,
    #[serde(with = "b64")]
    pub tail: Vec<u8>,
    pub seq: u64,
}

/// `term.output`: the pane's output bytes `[seq, seq + bytes.len())`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Output {
    pub pane: String,
    pub seq: u64,
    #[serde(with = "b64")]
    pub bytes: Vec<u8>,
}

/// `term.gap`: the output `[from, to)` is gone; the next starts at `to`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Gap {
    pub pane: String,
    pub from: u64,
    pub to: u64,
}

/// `term.exited`: the shell's exit code, or 128 + the killing signal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Exited {
    pub pane: String,
    pub status: i32,
}

/// `term.resized`: the pane's holder is `cols` x `rows` now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Resized {
    pub pane: String,
    pub cols: u16,
    pub rows: u16,
}

/// `term.status`: the pane's program status records now, least recently
/// updated first; empty when it has none left.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Status {
    pub pane: String,
    pub records: Vec<StatusRecord>,
}

/// The least time between two `Info`s a [`SizeWatch`] asks for.
pub const PROBE_GAP: Duration = Duration::from_millis(250);

/// When to ask a holder's `Info` ([`SizeWatch::on_output`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Ask {
    /// Now.
    Now,
    /// After this long: the last ask was too recent, and output since may
    /// follow a resize.
    After(Duration),
    /// An ask is already due.
    No,
}

/// What one connection to a holder knows of its size, for telling its
/// clients when another client resized it. Holder v1 pushes nothing on a
/// resize, but a program redraws on SIGWINCH, so output follows one: after
/// output (at most once a `PROBE_GAP`, and once more at its end if output
/// came meanwhile) the connection asks the holder's `Info`, whose
/// `cols`/`rows` are news only when they differ from what it knew, its own
/// resizes included. Used by the term cap's links (conch-server `term.rs`)
/// and the app's local attachments.
#[derive(Debug, Default, Clone)]
pub struct SizeWatch {
    known: Option<(u16, u16)>,
    asked: Option<Instant>,
    /// An ask is waiting for the gap to pass.
    owed: bool,
    /// Our resizes so far, and how many there had been at the last ask:
    /// an answer to an `Info` asked before our latest resize is stale.
    resizes: u64,
    asked_after: u64,
}

impl SizeWatch {
    /// Output came at `now`: when to ask the holder's `Info`. For `Now`
    /// the ask is noted; for `After`, call [`SizeWatch::ask`] when sending
    /// it.
    pub fn on_output(&mut self, now: Instant) -> Ask {
        match self.asked.map(|t| now.saturating_duration_since(t)) {
            Some(since) if since < PROBE_GAP => {
                if self.owed {
                    return Ask::No;
                }
                self.owed = true;
                Ask::After(PROBE_GAP - since)
            }
            _ if self.owed => Ask::No,
            _ => {
                self.ask(now);
                Ask::Now
            }
        }
    }

    /// An `Info` is being asked at `now`.
    pub fn ask(&mut self, now: Instant) {
        self.asked = Some(now);
        self.owed = false;
        self.asked_after = self.resizes;
    }

    /// This connection resized the holder: whether that is a new size.
    pub fn resized(&mut self, cols: u16, rows: u16) -> bool {
        self.resizes += 1;
        self.known.replace((cols, rows)) != Some((cols, rows))
    }

    /// The holder's `Info` says `cols` x `rows`: the size, if it is news.
    pub fn on_info(&mut self, cols: u16, rows: u16) -> Option<(u16, u16)> {
        if self.asked_after != self.resizes {
            return None;
        }
        (self.known.replace((cols, rows)) != Some((cols, rows))).then_some((cols, rows))
    }
}

/// Bytes as a standard base64 string.
mod b64 {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine as _;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(bytes: &[u8], s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&STANDARD.encode(bytes))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<u8>, D::Error> {
        let text = String::deserialize(d)?;
        STANDARD.decode(text).map_err(serde::de::Error::custom)
    }
}
