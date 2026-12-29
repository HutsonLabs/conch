// A holder pane's screen as plain text: what the Shell sessions list reads an
// agent's state off (the ask, the spinner, the prompt; ui/src/agentSessions.js
// readScreen). The holder keeps the screen itself (conch_server::hold) and hands
// it out as a Snapshot (hut_proto::hold, v1 `Snapshot{cols, rows, screen_vt,
// tail, seq}`): `screen_vt` paints the screen on a fresh terminal of
// `cols` x `rows`, `tail` is the raw output that led up to it. This renders
// that onto a vt100 terminal and reads the text back, the same way on this
// machine (the app, from the holder's socket) and on an SSH host
// (`conch-server holders --screen`, or the term cap's `term.snapshot` read in
// the app). Read only: nothing here reaches the pane.

use std::num::NonZeroU16;

/// The most history lines one read returns.
pub const MAX_HISTORY: u32 = 10_000;

/// The screen's text, one line per row (a row that wrapped joined to the
/// next, trailing blanks and blank rows at the bottom dropped), preceded by
/// up to `history` lines from above it (0: the screen only).
///
/// The screen is `screen_vt`'s, exactly; the history is rebuilt from `tail`,
/// so it reaches back only as far as the holder kept output, and a TUI that
/// draws with absolute moves leaves what it drew last rather than a log.
pub fn screen_text(cols: u16, rows: u16, screen_vt: &[u8], tail: &[u8], history: u32) -> String {
    let size = |n: u16| NonZeroU16::new(n).unwrap_or(NonZeroU16::MIN);
    let (rows, cols) = (size(rows), size(cols));
    let mut screen = vt100::Parser::new(rows, cols, 0);
    screen.process(screen_vt);
    let contents = screen.screen().contents();
    let text = contents.lines().map(str::trim_end).collect::<Vec<_>>().join("\n");
    if history == 0 {
        return text;
    }
    let mut past = vt100::Parser::new(rows, cols, history.min(MAX_HISTORY) as usize);
    past.process(tail);
    if past.screen().alternate_screen() {
        // The history is the main screen's: a full-screen program keeps none.
        past.process(b"\x1b[?1049l");
    }
    let lines = scrollback(&mut past);
    if lines.is_empty() {
        text
    } else {
        format!("{}\n{text}", lines.join("\n"))
    }
}

/// The lines scrolled off the top of `p`'s screen, oldest first, wrapped
/// rows joined.
fn scrollback(p: &mut vt100::Parser) -> Vec<String> {
    let len = p.screen().scrollback_len();
    let (rows, cols) = p.screen().size();
    let (rows, cols) = (usize::from(rows.get()), cols.get());
    let mut lines = Vec::new();
    let mut line = String::new();
    let mut start = 0;
    while start < len {
        // Scrolled back `len - start` rows, the top visible row is
        // scrollback row `start`.
        p.screen_mut().set_scrollback(len - start);
        let n = rows.min(len - start);
        let screen = p.screen();
        for (i, text) in screen.rows(0, cols).take(n).enumerate() {
            line.push_str(&text);
            if !screen.row_wrapped(i as u16) {
                lines.push(std::mem::take(&mut line).trim_end().to_string());
            }
        }
        start += n;
    }
    if !line.is_empty() {
        lines.push(line.trim_end().to_string());
    }
    p.screen_mut().set_scrollback(0);
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What a holder's Snapshot would carry for `output` on a `cols` x
    /// `rows` terminal: the screen as VT (conch_server::hold paints it with
    /// vt100's contents_formatted) and the output itself as the tail.
    fn snapshot(cols: u16, rows: u16, output: &[u8]) -> (Vec<u8>, Vec<u8>) {
        let mut p = vt100::Parser::new(NonZeroU16::new(rows).unwrap(), NonZeroU16::new(cols).unwrap(), 0);
        p.process(output);
        (p.screen().state_formatted().into_bytes(), output.to_vec())
    }

    #[test]
    fn the_screen_reads_as_its_text() {
        let out = "\x1b[1m⏺ Bash(cargo publish)\x1b[0m\r\n\x1b[32m│ Do you want to proceed?\x1b[0m   \r\n❯ 1. Yes\r\n";
        let (vt, tail) = snapshot(40, 6, out.as_bytes());
        assert_eq!(screen_text(40, 6, &vt, &tail, 0), "⏺ Bash(cargo publish)\n│ Do you want to proceed?\n❯ 1. Yes");
    }

    #[test]
    fn a_wrapped_row_is_one_line() {
        let long = "x".repeat(25);
        let (vt, tail) = snapshot(10, 5, format!("{long}\r\nok").as_bytes());
        assert_eq!(screen_text(10, 5, &vt, &tail, 0), format!("{long}\nok"));
    }

    #[test]
    fn a_full_screen_program_reads_as_what_it_shows() {
        let out = b"shell line\r\n\x1b[?1049h\x1b[H\x1b[2J\x1b[3;5Hin the TUI";
        let (vt, tail) = snapshot(20, 4, out);
        assert_eq!(screen_text(20, 4, &vt, &tail, 0), "\n\n    in the TUI");
    }

    #[test]
    fn history_is_the_lines_above_the_screen_as_far_as_asked() {
        let out: String = (1..=10).map(|i| format!("line {i}\r\n")).collect();
        let (vt, tail) = snapshot(20, 4, out.as_bytes());
        // Rows: line 8, line 9, line 10, the empty prompt row.
        assert_eq!(screen_text(20, 4, &vt, &tail, 0), "line 8\nline 9\nline 10");
        assert_eq!(screen_text(20, 4, &vt, &tail, 2), "line 6\nline 7\nline 8\nline 9\nline 10");
        let all: Vec<String> = (1..=10).map(|i| format!("line {i}")).collect();
        assert_eq!(screen_text(20, 4, &vt, &tail, 100), all.join("\n"));
    }

    #[test]
    fn history_joins_wrapped_rows_and_ignores_the_alternate_screen() {
        let long = "y".repeat(15);
        let out = format!("{long}\r\na\r\nb\r\nc\r\nd\r\n\x1b[?1049hTUI");
        let (vt, tail) = snapshot(10, 3, out.as_bytes());
        assert_eq!(screen_text(10, 3, &vt, &tail, 0), "TUI");
        assert_eq!(screen_text(10, 3, &vt, &tail, 50), format!("{long}\na\nb\nTUI"));
    }

    #[test]
    fn a_zero_size_is_read_as_one_cell_rather_than_refused() {
        assert!(!screen_text(0, 0, b"hi", b"hi", 5).is_empty());
    }
}
