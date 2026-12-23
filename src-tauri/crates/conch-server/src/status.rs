// `conch-server status`: whether the daemon for an identifier is running, its
// pid, and the clients it holds a session for (the `attempt` record), for
// `th remote doctor` to report the shared daemon (#54). Read only: it
// starts, stops and connects to nothing, and leaves a stale pid file alone.

use std::process::ExitCode;

use crate::attempt;
use crate::paths::{PathEnv, ServerPaths};
use crate::pid_file;

/// What `status` reports.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Status {
    pub identifier: String,
    pub running: bool,
    /// The daemon's pid, while it runs.
    pub pid: Option<u32>,
    /// The clients it holds a session for, as 16 hex digits, in order;
    /// empty when it isn't running.
    pub clients: Vec<String>,
}

/// The status of `identifier`'s daemon on this host.
pub fn status(identifier: &str) -> Status {
    let paths = ServerPaths::resolve_on_host(&PathEnv::from_process(), identifier);
    let pid = pid_file::holder(&paths.pid_file).ok().flatten();
    let clients = match pid {
        Some(_) => attempt::read(&attempt::file_for(&paths.pid_file))
            .unwrap_or_default()
            .into_iter()
            .map(|(client, _)| format!("{client:016x}"))
            .collect(),
        None => Vec::new(),
    };
    Status { identifier: identifier.to_string(), running: pid.is_some(), pid, clients }
}

/// Print `identifier`'s status, as JSON or a line of text.
pub fn run(identifier: &str, json: bool) -> ExitCode {
    let st = status(identifier);
    if json {
        println!("{}", serde_json::to_string(&st).expect("a status serializes"));
    } else {
        match st.pid {
            Some(pid) => println!("{}: running, pid {pid}, clients: {}", st.identifier, st.clients.join(" ")),
            None => println!("{}: not running", st.identifier),
        }
    }
    ExitCode::SUCCESS
}
