// osc_tap: a pane's OSC 9 / 777 / 99 messages, through tmux (Spaces #35).
//
// tmux drops these three outright — no terminal-features flag forwards
// them, unlike OSC 9;4 progress (render_conf's `progressbar`) — so under
// term.hut's tmux the tab only ever heard a program that wrapped its
// message in passthrough itself (`\ePtmux;…\e\\`). The bell still got
// through, so Claude Code's dot showed; the text was lost.
//
// `pipe-pane -O` hands a command the pane's raw output, byte for byte,
// messages included. The tap is that command: this module's `run`, as the
// `osc-tap <tty>` subcommand of a binary already on the host (the app's own
// locally, hut-server's on an SSH host through `LINK`). It scans the output
// for whole messages and writes each one back to the pane's own tty wrapped
// in passthrough — exactly what a program that wraps its own message
// writes — so tmux forwards it to the pane's client, unwrapped, in band.
// From there it is any other message: the same pty stream to the tab
// (local `pty://output/<id>`, an SSH channel remotely), the same
// oscSignals.js parse, kitty chunking, base64 and the "focus clears the
// mark" rule unchanged, addressed to the right pane because it IS that
// pane's output. Nothing new crosses the wire, so a remote host needs no
// protocol change and the daemon need not be up.
//
// Wrapped sequences are skipped, which is both "no duplicates" (a program
// that wraps its own message already reaches the tab) and "no loop" (the
// tap's own write comes back through the pipe). 9;4 is left alone: tmux
// forwards progress natively. The tmux server owns the tap, so it lives as
// long as the pane does, whoever is attached.
//
// A pane has one pipe, so on term.hut's server `pipe-pane` is reserved for
// this (the generated config says so). The tap's write goes in between two
// of the program's writes, never inside one; a program that splits a single
// escape sequence across writes could, rarely, have the message land in its
// middle — the price of having no other road into the client.
//
// `osc-tap <tty>` is an interface between versions: the link on a host may
// point at an older or newer hut-server than the app attaching. Keep it.

use std::io::{Read, Write};
use std::path::Path;

use crate::CoreError;

/// The subcommand every binary that can be the tap answers to.
pub const SUBCOMMAND: &str = "osc-tap";

/// Under $HOME on an SSH host: the link hut-server's daemon points at its
/// own binary when it starts, which a pane's attach (shells.rs
/// remote_attach_cmd) looks for. No link, no tap: the pane is bell-only.
pub const LINK: &str = ".term-hut/bin/hut-tap";

/// The longest message payload kept. kitty's chunks and the tooltip
/// (oscSignals.js NOTE_MAX, KITTY_MAX) are far shorter; anything longer is
/// dropped whole rather than delivered cut.
pub const MAX_OSC: usize = 8192;

const ESC: u8 = 0x1b;
const BEL: u8 = 0x07;
/// CAN and SUB abort any sequence in progress (tmux, xterm).
const CAN: u8 = 0x18;
const SUB: u8 = 0x1a;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Ground,
    /// After an ESC.
    Esc,
    /// Inside `ESC ]`, collecting.
    Osc,
    /// An ESC inside an OSC: `\` ends it, anything else aborts it.
    OscEsc,
    /// Inside a string we never deliver (DCS — passthrough among them — SOS,
    /// PM, APC), up to its ST.
    Str,
    /// An ESC inside such a string: `\` ends it; inside passthrough every
    /// ESC is doubled, so anything else is still the string.
    StrEsc,
    /// An OSC past MAX_OSC, being dropped up to its end.
    Skip,
    SkipEsc,
}

/// The tap's scanner: raw pane output in, whole messages out. State carries
/// over between `feed`s, so a message split across reads comes out whole.
pub struct Scanner {
    state: State,
    /// The OSC so far, from its `ESC ]`.
    buf: Vec<u8>,
}

impl Default for Scanner {
    fn default() -> Self {
        Scanner::new()
    }
}

impl Scanner {
    pub fn new() -> Scanner {
        Scanner { state: State::Ground, buf: Vec::new() }
    }

    /// The messages `bytes` completes, each a whole sequence as the program
    /// wrote it (`ESC ] … BEL` or `ESC ] … ESC \`).
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<Vec<u8>> {
        let mut found = Vec::new();
        for &b in bytes {
            self.step(b, &mut found);
        }
        found
    }

    fn step(&mut self, b: u8, found: &mut Vec<Vec<u8>>) {
        use State::*;
        if (b == CAN || b == SUB) && self.state != Ground {
            self.buf.clear();
            self.state = Ground;
            return;
        }
        self.state = match (self.state, b) {
            (Ground, ESC) => Esc,
            (Ground, _) => Ground,
            (Esc, b']') => {
                self.buf.clear();
                self.buf.extend_from_slice(&[ESC, b']']);
                Osc
            }
            (Esc, b'P' | b'X' | b'^' | b'_') => Str,
            (Esc, ESC) => Esc,
            (Esc, _) => Ground,
            (Osc, BEL) => {
                self.buf.push(BEL);
                self.finish(found);
                Ground
            }
            (Osc, ESC) => OscEsc,
            (Osc, _) if self.buf.len() >= MAX_OSC + 2 => {
                self.buf.clear();
                Skip
            }
            (Osc, _) => {
                self.buf.push(b);
                Osc
            }
            (OscEsc, b'\\') => {
                self.buf.extend_from_slice(&[ESC, b'\\']);
                self.finish(found);
                Ground
            }
            // An ESC that isn't ST starts a new sequence; the OSC is gone.
            (OscEsc | SkipEsc, _) => {
                self.buf.clear();
                self.state = Esc;
                return self.step(b, found);
            }
            (Str, ESC) => StrEsc,
            (Str, _) => Str,
            (StrEsc, b'\\') => Ground,
            (StrEsc, _) => Str,
            (Skip, BEL) => Ground,
            (Skip, ESC) => SkipEsc,
            (Skip, _) => Skip,
        };
    }

    fn finish(&mut self, found: &mut Vec<Vec<u8>>) {
        let seq = std::mem::take(&mut self.buf);
        let end = if seq.ends_with(&[BEL]) { seq.len() - 1 } else { seq.len() - 2 };
        if wanted(&seq[2..end]) {
            found.push(seq);
        }
    }
}

/// The payloads tmux drops and the tab reads (oscSignals.js): kitty's 99,
/// urxvt's 777;notify, and iTerm2's 9 — but not ConEmu's numbered 9
/// sub-commands (`9;4` progress, which tmux forwards itself, `9;9` cwd, …),
/// which parseOsc9Message never shows either.
fn wanted(payload: &[u8]) -> bool {
    if payload.starts_with(b"99;") || payload.starts_with(b"777;notify;") {
        return true;
    }
    let Some(text) = payload.strip_prefix(b"9;") else { return false };
    let digits = text.iter().take_while(|b| b.is_ascii_digit()).count();
    let numbered = (1..=2).contains(&digits)
        && text[0] != b'0'
        && matches!(std::str::from_utf8(&text[..digits]).ok().and_then(|n| n.parse::<u8>().ok()), Some(1..=12))
        && matches!(text.get(digits), None | Some(b';'));
    !text.is_empty() && !numbered
}

/// `seq` in tmux passthrough: `ESC P tmux;`, the sequence with every ESC
/// doubled, `ESC \`.
pub fn wrap(seq: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(seq.len() + 16);
    out.extend_from_slice(b"\x1bPtmux;");
    for &b in seq {
        if b == ESC {
            out.push(ESC);
        }
        out.push(b);
    }
    out.extend_from_slice(b"\x1b\\");
    out
}

/// The `pipe-pane` command that starts the tap on a pane: `exe`, quoted for
/// `sh -c`, with the pane's tty from tmux's own format. `#` doubled, since
/// tmux expands the command as a format first.
pub fn pipe_command(exe: &Path) -> String {
    let quoted = format!("'{}'", exe.to_string_lossy().replace('\'', "'\\''"));
    format!("exec {} {SUBCOMMAND} '#{{pane_tty}}'", quoted.replace('#', "##"))
}

/// The tap: scan `input` (the pipe) until it ends and write each message,
/// wrapped, to `tty`. Keeps reading whatever happens to a write — a pipe
/// nobody reads would back up into tmux. The exit status is the process's.
pub fn run(tty: &str, mut input: impl Read) -> i32 {
    // Only ever a terminal: the argument comes from `#{pane_tty}`.
    if !tty.starts_with("/dev/") {
        eprintln!("{SUBCOMMAND}: not a tty: {tty}");
        return 2;
    }
    let mut scanner = Scanner::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = match input.read(&mut buf) {
            Ok(0) => return 0,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return 1,
        };
        for seq in scanner.feed(&buf[..n]) {
            let _ = deliver(tty, &wrap(&seq));
        }
    }
}

/// One write, so the wrapped message lands between the program's writes.
/// Opened per message (they are rare) and never as a controlling terminal:
/// the tap is no part of the pane's session.
fn deliver(tty: &str, bytes: &[u8]) -> std::io::Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new().write(true).custom_flags(libc::O_NOCTTY).open(tty)?;
    f.write_all(bytes)
}

/// `<binary> osc-tap <tty>`'s body: the pipe is stdin.
pub fn main(tty: Option<String>) -> i32 {
    match tty {
        Some(tty) => run(&tty, std::io::stdin().lock()),
        None => {
            eprintln!("usage: {SUBCOMMAND} <tty>");
            2
        }
    }
}

/// Point `home`'s LINK at `exe` (hut-server's daemon, at start).
pub fn link(home: &Path, exe: &Path) -> Result<(), CoreError> {
    crate::notch::swap_link(&home.join(LINK), exe)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn all(chunks: &[&[u8]]) -> Vec<Vec<u8>> {
        let mut s = Scanner::new();
        chunks.iter().flat_map(|c| s.feed(c)).collect()
    }

    #[test]
    fn each_protocol_is_found_whole() {
        let out = all(&[b"hi \x1b]777;notify;Build;done; 0 errors\x07 then \x1b]99;i=1:d=0;Tests\x1b\\\x1b]9;Deploy finished\x07"]);
        assert_eq!(
            out,
            [
                b"\x1b]777;notify;Build;done; 0 errors\x07".to_vec(),
                b"\x1b]99;i=1:d=0;Tests\x1b\\".to_vec(),
                b"\x1b]9;Deploy finished\x07".to_vec(),
            ]
        );
    }

    /// Progress is tmux's own (render_conf `progressbar`), ConEmu's other
    /// numbered 9s aren't messages, and other OSCs (title, cwd, colours,
    /// hyperlinks, 777's other sub-commands) are none of the tap's business.
    #[test]
    fn everything_else_is_left_alone() {
        let out = all(&[
            b"\x1b]9;4;1;40\x07\x1b]9;4;0\x1b\\\x1b]9;9;/tmp\x07\x1b]9;12\x07\x1b]9;\x07\x1b]9\x07",
            b"\x1b]0;title\x07\x1b]7;file://h/tmp\x07\x1b]11;?\x1b\\\x1b]8;;http://x\x1b\\\x1b]777;preexec\x07",
            b"\x1b]133;A\x07\x1b[31mred\x1b[0m",
        ]);
        assert!(out.is_empty(), "{out:?}");
        // A number that only starts like ConEmu's is text.
        assert_eq!(all(&[b"\x1b]9;13 tests passed\x07"]).len(), 1);
        assert_eq!(all(&[b"\x1b]9;4 builds left\x07"]).len(), 1);
        assert_eq!(all(&[b"\x1b]9;01;x\x07"]).len(), 1);
    }

    /// A program that wraps its own message reaches the tab in band; the
    /// tap's own delivery comes back through the pipe the same way.
    #[test]
    fn wrapped_messages_are_skipped() {
        let wrapped = wrap(b"\x1b]777;notify;T;B\x07");
        assert_eq!(wrapped, b"\x1bPtmux;\x1b\x1b]777;notify;T;B\x07\x1b\\");
        assert!(all(&[&wrapped]).is_empty());
        let st = wrap(b"\x1b]99;i=1;hi\x1b\\");
        assert_eq!(st, b"\x1bPtmux;\x1b\x1b]99;i=1;hi\x1b\x1b\\\x1b\\");
        assert!(all(&[&st]).is_empty());
        // Split anywhere, still skipped, and the scanner is back in ground.
        for cut in 1..st.len() {
            let mut s = Scanner::new();
            assert!(s.feed(&st[..cut]).is_empty(), "cut {cut}");
            assert!(s.feed(&st[cut..]).is_empty(), "cut {cut}");
            assert_eq!(s.feed(b"\x1b]9;after\x07").len(), 1, "cut {cut}");
        }
        // Other strings (sixel, APC) hide nothing either.
        assert!(all(&[b"\x1bPq#0;2;0;0;0\x1b\\\x1b_Ga=T;\x1b]9;no\x07\x1b\\"]).is_empty());
    }

    #[test]
    fn a_message_split_across_reads_comes_out_whole() {
        let seq = b"\x1b]99;i=7:p=body;all green\x1b\\";
        for cut in 1..seq.len() {
            let out = all(&[b"..", &seq[..cut], &seq[cut..], b".."]);
            assert_eq!(out, [seq.to_vec()], "cut {cut}");
        }
        // Byte by byte.
        let bytes: Vec<&[u8]> = seq.chunks(1).collect();
        assert_eq!(all(&bytes), [seq.to_vec()]);
    }

    #[test]
    fn an_oversize_message_is_dropped_whole() {
        let mut big = b"\x1b]9;".to_vec();
        big.extend(std::iter::repeat_n(b'x', MAX_OSC + 10));
        big.push(BEL);
        let mut s = Scanner::new();
        assert!(s.feed(&big[..5000]).is_empty());
        assert!(s.feed(&big[5000..]).is_empty());
        assert!(s.buf.capacity() <= MAX_OSC * 2 + 16, "buffer {}", s.buf.capacity());
        // And the next one is found.
        assert_eq!(s.feed(b"\x1b]9;next\x07"), [b"\x1b]9;next\x07".to_vec()]);
        // Right at the limit is kept.
        let mut edge = b"\x1b]9;".to_vec();
        edge.extend(std::iter::repeat_n(b'y', MAX_OSC - 2));
        edge.push(BEL);
        assert_eq!(all(&[&edge]).len(), 1);
    }

    /// An ESC that isn't ST abandons the OSC (and starts what follows); CAN
    /// and SUB abandon it outright.
    #[test]
    fn an_interrupted_message_is_dropped() {
        assert_eq!(all(&[b"\x1b]9;cut\x1b[31m\x1b]9;whole\x07"]), [b"\x1b]9;whole\x07".to_vec()]);
        assert_eq!(all(&[b"\x1b]9;cut\x1b\x1b]9;whole\x07"]), [b"\x1b]9;whole\x07".to_vec()]);
        assert!(all(&[b"\x1b]9;cut\x18rest\x07"]).is_empty());
        assert!(all(&[b"\x1bPtmux;\x1a\x1b]9;now\x07"]).len() == 1);
    }

    #[test]
    fn the_pipe_command_quotes_the_binary() {
        assert_eq!(
            pipe_command(Path::new("/Applications/term.hut.app/Contents/MacOS/term-hut")),
            "exec '/Applications/term.hut.app/Contents/MacOS/term-hut' osc-tap '#{pane_tty}'"
        );
        assert_eq!(pipe_command(Path::new("/o'd/#1/th")), "exec '/o'\\''d/##1/th' osc-tap '#{pane_tty}'");
    }

    /// Only ever a terminal: anything but a /dev path is refused.
    #[test]
    fn run_refuses_a_path_that_is_not_a_tty() {
        assert_eq!(run("/tmp/not-a-tty", &b""[..]), 2);
        assert_eq!(main(None), 2);
    }

    /// The tap end to end on a pty of its own standing in for the pane's:
    /// split input in, each message out on the tty once, wrapped, and the
    /// wrapped echo of an earlier one skipped.
    #[cfg(feature = "pty")]
    #[test]
    fn run_writes_each_message_wrapped_to_the_tty() {
        use portable_pty::{native_pty_system, PtySize};
        let pair = native_pty_system().openpty(PtySize::default()).unwrap();
        let tty = pair.master.tty_name().expect("the pty's name");
        let mut reader = pair.master.try_clone_reader().unwrap();
        let input = [&b"a\x1b]777;notify;Bu"[..], b"ild;done\x07", &wrap(b"\x1b]9;echo\x07"), b"\x1b]9;two\x07"].concat();
        struct Chunks<'a>(std::slice::Chunks<'a, u8>);
        impl Read for Chunks<'_> {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let Some(c) = self.0.next() else { return Ok(0) };
                buf[..c.len()].copy_from_slice(c);
                Ok(c.len())
            }
        }
        assert_eq!(run(&tty.to_string_lossy(), Chunks(input.chunks(7))), 0);
        let want = [wrap(b"\x1b]777;notify;Build;done\x07"), wrap(b"\x1b]9;two\x07")].concat();
        let mut got = Vec::new();
        let mut buf = [0u8; 4096];
        while got.len() < want.len() {
            let n = reader.read(&mut buf).unwrap();
            assert!(n > 0);
            got.extend_from_slice(&buf[..n]);
        }
        assert_eq!(got, want);
        drop(pair.slave);
    }
}
