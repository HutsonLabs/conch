// What a live shell holder (`conch-server hold`) says about itself: the
// record in its lock file, which `conch-server holders --json` lists. Here
// rather than in conch-server so a client that only reads a host's listing
// (the app, a phone's included) needn't link the server. Not part of the
// holder protocol (hold.rs): a record is read off disk or out of a listing,
// never framed.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::program_status::StatusRecord;

/// The holder exit code for "another live holder already has this pane".
pub const EXIT_PANE_HELD: u8 = 2;

/// What a live holder says about itself in its lock file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HolderRecord {
    pub pane: String,
    /// The holder process.
    pub pid: u32,
    /// The shell it runs (its session and process group leader).
    pub shell_pid: u32,
    /// The conch-server version the holder runs from.
    pub version: String,
    /// The directory the shell started in.
    pub cwd: String,
    /// The shell's argv.
    pub cmd: Vec<String>,
    /// When the holder started, in Unix milliseconds.
    pub started: u64,
    /// Clients attached right now; the holder rewrites its record as this
    /// changes. Absent (0) in a record from before it was kept.
    #[serde(default)]
    pub attached: u32,
    /// When the shell last printed, in Unix milliseconds, kept to within
    /// `hold::ACTIVITY_STEP` (the holder rewrites its record at most that
    /// often for it); its start until it prints. Absent (0) in a record
    /// from before it was kept.
    #[serde(default)]
    pub activity: u64,
    /// The shell's program status records (OSC 7501,
    /// `program_status`), least recently updated first; the holder
    /// rewrites its record as they change. Absent (none) when it has none,
    /// and in a record from before they were kept.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub status: Vec<StatusRecord>,
    /// The program in the terminal's foreground (`zsh` at a prompt, `vim`,
    /// `sleep`…): not kept in the record
    /// but read by `list` from the OS, so a listing says it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreground: Option<String>,
    /// The holder's socket.
    #[serde(skip)]
    pub socket: PathBuf,
}
