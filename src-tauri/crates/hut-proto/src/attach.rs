// `conch-server attach <pane>`: the contract between the command at the end of
// a pane's SSH channel and whoever started it (the app's
// `Route::SshTerminal`, or a human's `ssh host conch-server attach p1`).
//
// Its stdout is the pane's bytes and nothing else, so, as for the proxy
// (`proxy_exit`), the only side channel is the exit status. The codes sit
// in their own 8x block so a client that maps both commands' statuses never
// confuses one for the other: 0 and 1 keep the proxy's sense ("done" and
// "the far side is still alive, reattaching resumes").
//
// One opt-in exception to "nothing but pane bytes": with `--seq-marks`,
// attach puts a `seq_mark` in the stream wherever the next stdout byte is
// not the one after the last (after a snapshot repaint, or past a gap), so a
// client counting stdout bytes always knows the holder seq it is at and can
// reattach with `--from-seq`. A mark is an OSC sequence a terminal ignores.

/// Why `conch-server attach` exited.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttachExit {
    /// The shell exited (the holder said `Exited`); its status is not
    /// passed on.
    Exited = 0,
    /// Attach stopped while the holder lives: the detach key, stdin closed,
    /// or stdout went away. Reattaching resumes the pane.
    Detached = 1,
    /// No live holder for the pane.
    NotFound = 80,
    /// The holder hung up (or could not be reached) without saying its
    /// shell exited: it crashed or was killed.
    HolderGone = 81,
    /// The holder speaks no protocol version in common with this attach,
    /// or sent a frame this version cannot read.
    ProtocolMismatch = 82,
    /// Attach itself panicked (Rust's panic exit status).
    Panicked = 101,
}

impl AttachExit {
    /// The process exit status.
    pub const fn code(self) -> i32 {
        self as i32
    }

    /// The exit for a status; `None` for codes attach never uses.
    pub fn from_code(code: i32) -> Option<Self> {
        Some(match code {
            0 => Self::Exited,
            1 => Self::Detached,
            80 => Self::NotFound,
            81 => Self::HolderGone,
            82 => Self::ProtocolMismatch,
            101 => Self::Panicked,
            _ => return None,
        })
    }
}

/// The OSC number of a seq mark (unassigned by xterm and friends).
pub const SEQ_MARK_OSC: u32 = 7707;

/// The mark meaning "the next stdout byte is holder output `seq`":
/// `ESC ] 7707 ; seq=<seq> BEL`.
pub fn seq_mark(seq: u64) -> Vec<u8> {
    format!("\x1b]{SEQ_MARK_OSC};seq={seq}\x07").into_bytes()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attach_exit_codes_round_trip_and_stay_out_of_the_proxy_block() {
        for e in [
            AttachExit::Exited,
            AttachExit::Detached,
            AttachExit::NotFound,
            AttachExit::HolderGone,
            AttachExit::ProtocolMismatch,
            AttachExit::Panicked,
        ] {
            assert_eq!(AttachExit::from_code(e.code()), Some(e));
        }
        assert_eq!(AttachExit::from_code(90), None);
        assert_eq!(AttachExit::from_code(2), None);
    }

    #[test]
    fn attach_seq_mark_is_an_osc() {
        assert_eq!(seq_mark(42), b"\x1b]7707;seq=42\x07");
    }
}
