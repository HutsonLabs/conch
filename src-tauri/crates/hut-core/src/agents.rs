// agents: detached agents on this machine (plan, "Capabilities": `agents`),
// moved out of src-tauri/src/agents.rs, new_agent.rs and fleet.rs's
// dir snapshot. See docs/detached-agents.md for the design.
//
// An agent is a process in a directory: `$HOME/.term-hut/agents/<id>/`
// holds the FIFO it reads (`in`), its NDJSON stream (`out.ndjson`),
// `err.log`, `meta.jsonl` (JSON patches, merged last-wins), and `pid` +
// `fp` (the process start-time fingerprint, so a recycled pid never reads
// as a live agent). Spawned agents are nohup'd and outlive their spawner.
// The shell snippets are the app's, run here through `/bin/sh` with the
// host's `HOME` and `PATH`, so the directory an SSH host, a paired device
// and the laptop write is the same shape.
//
// `new_agent_launch` is the new-agent dialog's seam: it writes the opening
// prompt under `~/.term-hut/prompts/` and runs the printed
// `th agent run …` line verbatim, after refusing anything that isn't one.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::CoreError;

/// Where agent dirs live, under `$HOME`.
pub const AGENTS_DIR: &str = ".term-hut/agents";

/// Where opening prompts live, under `$HOME`.
pub const PROMPT_DIR: &str = ".term-hut/prompts";

/// The machine's environment the agent scripts run in: the home whose
/// `.term-hut` they use, and the PATH that resolves `claude` and `th`.
#[derive(Debug, Clone)]
pub struct Host {
    pub home: PathBuf,
    pub path: String,
}

impl Host {
    /// This process's `$HOME` and `$PATH`.
    pub fn current() -> Result<Host, CoreError> {
        todo!("agents: Host::current")
    }
}

/// Everything a spawn needs (agents.rs SpawnParams, unchanged).
#[derive(Debug, Clone)]
pub struct SpawnParams {
    pub agent_id: String,
    pub cwd: String,
    pub permission_mode: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub resume: Option<String>,
    pub fork: bool,
    pub label: Option<String>,
    pub cross_session_inbound: Option<String>,
    /// Absolute path when already resolved; empty means "resolve `claude`
    /// from the host's PATH".
    pub claude_bin: String,
    /// Extra env exported to the agent for its lifetime.
    pub env: Vec<(String, String)>,
    /// Who initiated the spawn: "user" or "cron".
    pub started_by: String,
    /// The runtime the dir declares; empty is "claude".
    pub runtime: String,
}

impl Default for SpawnParams {
    fn default() -> Self {
        todo!("agents: SpawnParams::default")
    }
}

/// A fresh agent id: `ag_` + millis in base36 + 6 random base36 chars.
pub fn mint_agent_id() -> String {
    todo!("agents: mint_agent_id")
}

/// Spawn a detached agent on `host`. Returns its pid. Ids and options are
/// validated before any script runs.
pub fn spawn(host: &Host, p: &SpawnParams) -> Result<u32, CoreError> {
    let _ = (host, p);
    todo!("agents: spawn")
}

/// Every agent on `host`, live or dead, newest stream first: one
/// `{ id, live, pid, bytes, mtime, meta }` row each, `meta` merged
/// last-wins. Dead agents untouched for 14 days are pruned on the way.
pub fn list(host: &Host) -> Result<Vec<Value>, CoreError> {
    let _ = host;
    todo!("agents: list")
}

/// Kill agents' processes, keeping their dirs. Every id is checked before
/// anything is killed.
pub fn stop(host: &Host, ids: &[String]) -> Result<(), CoreError> {
    let _ = (host, ids);
    todo!("agents: stop")
}

/// Kill agents and delete their dirs. Every id is checked before anything
/// is killed.
pub fn forget(host: &Host, ids: &[String]) -> Result<(), CoreError> {
    let _ = (host, ids);
    todo!("agents: forget")
}

/// The inputs a fleet card's state is derived from.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DirSnapshot {
    /// The last 64 KiB of out.ndjson.
    pub out_tail: String,
    /// The last 8 KiB of err.log.
    pub err_tail: String,
    pub heartbeat: Option<u64>,
    pub exit_code: Option<i32>,
}

/// Snapshot one agent's dir, or None when there is no such dir (or the id
/// isn't an agent id).
pub fn snapshot(host: &Host, id: &str) -> Option<DirSnapshot> {
    let _ = (host, id);
    todo!("agents: snapshot")
}

/// The new-agent dialog's launch.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchRequest {
    /// The dialog's printed `th agent run …` line, run verbatim.
    pub command: String,
    pub prompt: String,
    /// `~/.term-hut/prompts/<slug>.md`.
    pub prompt_path: String,
    /// Stage the prompt file and run nothing (the scheduled path).
    #[serde(default)]
    pub write_only: bool,
}

/// What a launch reports back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchReport {
    /// Parsed from `th agent run`'s report; None when write-only.
    pub agent_id: Option<String>,
    pub pid: Option<u32>,
    /// The CLI's stdout lines, verbatim.
    pub report: Vec<String>,
}

/// Write the prompt, then (unless write-only) run the command on `host`.
pub fn new_agent_launch(host: &Host, req: &LaunchRequest) -> Result<LaunchReport, CoreError> {
    let _ = (host, req);
    todo!("agents: new_agent_launch")
}
