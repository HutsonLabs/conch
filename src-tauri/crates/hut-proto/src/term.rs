// The `term` capability's messages (docs/hut-server-next.html, phase 2
// "term cap"): hut-server reaches each holder pane's holder and multiplexes
// it over the one hut-proto session, so an SSH workspace's shells need no
// SSH channel of their own. Like every command these ride a `Request` /
// `Response` as JSON, and the pushes ride an `Event`; bytes are base64
// strings, as `{"$bin": …}` frames them elsewhere on the wire. `caps.rs`
// routes and classes the requests; the shapes are here.
//
// They mirror holder protocol v1 (`hold.rs`), so the server forwards rather
// than translates:
// - `term.spawn` starts a holder as `hut-server hold` does, with the same
//   pane id, cwd, env, argv and size, and answers `{}`.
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
//   A terminal that already shows the pane gets [`REPAINT`] before the
//   snapshot's screen: the screen is painted for a fresh terminal.
// - `term.write` and `term.resize` are the holder's `Write` and `Resize`;
//   `term.kill{pane}` ends the shell. Each answers `{}` and is a mutation:
//   never resent blindly after a daemon restart (`caps.rs`).
// - `term.exited{pane, status}` is the holder's `Exited`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Request names, as `caps::term_requests` lists them.
pub const ATTACH: &str = "term.attach";
pub const SNAPSHOT: &str = "term.snapshot";
pub const SPAWN: &str = "term.spawn";
pub const WRITE: &str = "term.write";
pub const RESIZE: &str = "term.resize";
pub const KILL: &str = "term.kill";

/// Event names, as `caps::TERM_EVENTS` lists them.
pub const OUTPUT: &str = "term.output";
pub const GAP: &str = "term.gap";
pub const EXITED: &str = "term.exited";

/// What a terminal already showing the pane is sent before a snapshot's
/// `screen_vt`, which paints for a fresh one and so sets only the modes
/// that are on: whatever the pane was in before the hole (a full-screen
/// program that quit meanwhile) is turned off. Off the alternate screen
/// (`screen_vt` goes back to it if it is on), mouse reporting and its
/// encodings off, then a soft reset (DECSTR: scroll region, origin, SGR,
/// cursor and keypad modes). The scrollback stays.
pub const REPAINT: &[u8] =
    b"\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[!p";

/// `term.snapshot` and `term.kill` args: just the pane.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pane {
    pub pane: String,
}

/// `term.spawn` args: `hut-server hold`'s flags.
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
