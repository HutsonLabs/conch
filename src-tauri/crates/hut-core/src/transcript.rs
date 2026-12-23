// transcript: what an interactive Claude Code session (the TUI in a
// terminal tab) has done, per turn, read from its own transcript —
// `~/.claude/projects/<slug>/<sessionId>.jsonl` (claude_state.rs reads the
// same files for the call in flight).
//
// A detached agent's turns come from its out.ndjson (history.rs TurnScan);
// a TUI session has no such stream, but its transcript carries the same
// facts in a slightly different shape:
//
//   a turn opens on a `user` record that is a prompt — a string, or a text
//   block — and not a tool's result (`toolUseResult`, a `tool_result`
//   block), a meta record (`isMeta`), a compaction summary, a subagent's
//   (`isSidechain`) or a local command's echo (`<command-…>`, `<bash-…>`)
//
//   the turn's file edits are its `assistant` records' `tool_use` blocks
//   for Edit, MultiEdit, Write and NotebookEdit, with the absolute path in
//   `file_path` (`notebook_path`)
//
//   every record carries the session's `cwd` at the time
//
// Local history (history.rs) uses this to credit a change on disk to the
// TUI session that was working on it: the session whose transcript named
// the file in its current turn, else the one working in a directory that
// holds it — so ⌘⇧Y reviews an agent running in a terminal tab the same
// way it reviews a detached one, here and (through conch-server, which
// records its host's history with this same module) on an SSH host.
//
// None of this is a documented interface: a record shaped otherwise is
// skipped, never an error.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};

use serde_json::Value;

/// The tools whose calls write a file, and the input key naming it.
const EDIT_TOOLS: &[(&str, &str)] =
    &[("Edit", "file_path"), ("MultiEdit", "file_path"), ("Write", "file_path"), ("NotebookEdit", "notebook_path")];

/// Echoes the CLI writes as `user` records that nobody typed as a prompt.
const NOT_PROMPTS: &[&str] = &["<command-", "<local-command-", "<bash-", "<system-reminder>", "[Request interrupted"];

/// The longest turn summary kept (characters), as history.rs's.
const SUMMARY_MAX: usize = 80;

/// One transcript, read so far.
#[derive(Debug, Default, Clone)]
pub struct TranscriptScan {
    offset: u64,
    /// Prompts seen: the turn in progress (or the last one) is this.
    pub turns: u32,
    /// The current turn's latest assistant text, else its prompt.
    pub summary: Option<String>,
    /// The session's cwd as its newest record says.
    pub cwd: Option<String>,
    /// Files the current turn's edit calls named.
    pub edits: HashSet<String>,
}

impl TranscriptScan {
    /// One transcript line.
    pub fn feed(&mut self, line: &str) {
        // Most of a transcript is bookkeeping (attachments, request blobs
        // megabytes long); only user and assistant records matter.
        if !line.contains("\"user\"") && !line.contains("\"assistant\"") {
            return;
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else { return };
        if v.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            return;
        }
        if let Some(cwd) = v.get("cwd").and_then(Value::as_str).filter(|c| !c.is_empty()) {
            self.cwd = Some(cwd.to_string());
        }
        match v.get("type").and_then(Value::as_str) {
            Some("user") => {
                if let Some(p) = prompt_of(&v) {
                    self.turns += 1;
                    self.summary = first_line(&p);
                    self.edits.clear();
                }
            }
            Some("assistant") => {
                for b in v.pointer("/message/content").and_then(Value::as_array).into_iter().flatten() {
                    match b.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            if let Some(t) = b.get("text").and_then(Value::as_str).and_then(first_line) {
                                self.summary = Some(t);
                            }
                        }
                        Some("tool_use") => {
                            let name = b.get("name").and_then(Value::as_str).unwrap_or("");
                            if let Some((_, key)) = EDIT_TOOLS.iter().find(|(t, _)| *t == name) {
                                if let Some(p) = b.pointer(&format!("/input/{key}")).and_then(Value::as_str) {
                                    self.edits.insert(p.to_string());
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }

    /// The turn a change made now belongs to: the one in progress (turn 1
    /// before any prompt was seen).
    pub fn turn(&self) -> u32 {
        self.turns.max(1)
    }
}

/// A `user` record's prompt text, if it is one.
fn prompt_of(v: &Value) -> Option<String> {
    if v.get("toolUseResult").is_some()
        || v.get("isMeta").and_then(Value::as_bool) == Some(true)
        || v.get("isCompactSummary").and_then(Value::as_bool) == Some(true)
    {
        return None;
    }
    let content = v.pointer("/message/content")?;
    let text = content.as_str().map(str::to_string).or_else(|| {
        let blocks = content.as_array()?;
        if blocks.iter().any(|b| b.get("type").and_then(Value::as_str) == Some("tool_result")) {
            return None;
        }
        blocks.iter().find_map(|b| {
            (b.get("type").and_then(Value::as_str) == Some("text")).then(|| b.get("text")?.as_str().map(str::to_string))?
        })
    })?;
    let t = text.trim_start();
    if t.is_empty() || NOT_PROMPTS.iter().any(|p| t.starts_with(p)) {
        return None;
    }
    Some(text)
}

/// The first non-empty line of `s`, clipped to [`SUMMARY_MAX`] characters.
fn first_line(s: &str) -> Option<String> {
    let line = s.lines().map(str::trim).find(|l| !l.is_empty())?;
    if line.chars().count() <= SUMMARY_MAX {
        return Some(line.to_string());
    }
    Some(line.chars().take(SUMMARY_MAX - 1).collect::<String>() + "…")
}

/// `f` over `path`'s scan, brought up to date first: only what was appended
/// since the last look is read (a long transcript is read whole once), and
/// only whole lines.
pub fn with_transcript<T>(path: &Path, f: impl FnOnce(&TranscriptScan) -> T) -> T {
    static SCANS: LazyLock<Mutex<HashMap<PathBuf, TranscriptScan>>> = LazyLock::new(Default::default);
    let mut g = SCANS.lock().unwrap_or_else(|e| e.into_inner());
    let scan = g.entry(path.to_path_buf()).or_default();
    let Ok(mut file) = std::fs::File::open(path) else { return f(scan) };
    let len = file.metadata().map_or(0, |m| m.len());
    if len < scan.offset {
        *scan = TranscriptScan::default();
    }
    if file.seek(SeekFrom::Start(scan.offset)).is_ok() {
        let mut buf = Vec::new();
        let _ = file.read_to_end(&mut buf);
        if let Some(end) = buf.iter().rposition(|&b| b == b'\n') {
            for line in String::from_utf8_lossy(&buf[..end]).lines() {
                scan.feed(line);
            }
            scan.offset += end as u64 + 1;
        }
    }
    f(scan)
}

/// A live Claude Code session on this host, as its sessions file says:
/// (session id, current cwd). `~/.claude/sessions/<pid>.json` — one per
/// process, the file claude_state reads; a dead process's file may linger,
/// which the caller's transcript-age check settles.
pub fn live_sessions(claude_root: &Path) -> Vec<(String, String)> {
    let Ok(rd) = std::fs::read_dir(claude_root.join("sessions")) else { return Vec::new() };
    rd.flatten()
        .filter(|e| e.path().extension().and_then(|x| x.to_str()) == Some("json"))
        .filter_map(|e| {
            let v: Value = serde_json::from_slice(&std::fs::read(e.path()).ok()?).ok()?;
            let id = v.get("sessionId")?.as_str()?.to_string();
            let cwd = v.get("cwd").and_then(Value::as_str).unwrap_or("").to_string();
            Some((id, cwd))
        })
        .collect()
}

/// Where session `id`'s transcript is: `projects/<slug>/<id>.jsonl`, the
/// slug being the cwd it started in — looked up across the slugs once, then
/// remembered.
pub fn transcript_path(claude_root: &Path, id: &str) -> Option<PathBuf> {
    static FOUND: LazyLock<Mutex<HashMap<(PathBuf, String), PathBuf>>> = LazyLock::new(Default::default);
    let key = (claude_root.to_path_buf(), id.to_string());
    if let Some(p) = FOUND.lock().unwrap_or_else(|e| e.into_inner()).get(&key).filter(|p| p.is_file()) {
        return Some(p.clone());
    }
    if id.is_empty() || id.contains('/') || id.contains("..") {
        return None;
    }
    let p = std::fs::read_dir(claude_root.join("projects"))
        .ok()?
        .flatten()
        .map(|e| e.path().join(format!("{id}.jsonl")))
        .find(|p| p.is_file())?;
    FOUND.lock().unwrap_or_else(|e| e.into_inner()).insert(key, p.clone());
    Some(p)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn scan(lines: &[Value]) -> TranscriptScan {
        let mut s = TranscriptScan::default();
        for l in lines {
            s.feed(&l.to_string());
        }
        s
    }

    #[test]
    fn turns_open_on_prompts_and_collect_their_edits() {
        let s = scan(&[
            json!({ "type": "user", "cwd": "/r", "message": { "content": "fix the resize bug" } }),
            json!({ "type": "assistant", "cwd": "/r", "message": { "content": [
                { "type": "text", "text": "Reading layout first." },
                { "type": "tool_use", "name": "Edit", "input": { "file_path": "/r/a.js" } },
            ] } }),
            json!({ "type": "user", "cwd": "/r", "toolUseResult": {}, "message": { "content": [{ "type": "tool_result", "content": "ok" }] } }),
            json!({ "type": "user", "cwd": "/r/wt", "message": { "content": [{ "type": "text", "text": "now the tests\nmore" }] } }),
            json!({ "type": "assistant", "message": { "content": [
                { "type": "tool_use", "name": "Write", "input": { "file_path": "/r/wt/t.js" } },
                { "type": "tool_use", "name": "MultiEdit", "input": { "file_path": "/r/wt/u.js" } },
                { "type": "tool_use", "name": "NotebookEdit", "input": { "notebook_path": "/r/wt/n.ipynb" } },
                { "type": "tool_use", "name": "Bash", "input": { "command": "ls" } },
            ] } }),
        ]);
        assert_eq!(s.turn(), 2);
        assert_eq!(s.summary.as_deref(), Some("now the tests"));
        assert_eq!(s.cwd.as_deref(), Some("/r/wt"));
        let mut e: Vec<_> = s.edits.iter().cloned().collect();
        e.sort();
        assert_eq!(e, ["/r/wt/n.ipynb", "/r/wt/t.js", "/r/wt/u.js"]);
    }

    #[test]
    fn echoes_meta_sidechains_and_results_are_not_prompts() {
        let s = scan(&[
            json!({ "type": "user", "isMeta": true, "message": { "content": "Caveat: …" } }),
            json!({ "type": "user", "message": { "content": "<command-name>/model</command-name>" } }),
            json!({ "type": "user", "message": { "content": "<bash-input>ls</bash-input>" } }),
            json!({ "type": "user", "isSidechain": true, "message": { "content": "subagent prompt" } }),
            json!({ "type": "user", "isCompactSummary": true, "message": { "content": "summary" } }),
            json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "content": "x" }] } }),
            json!({ "type": "attachment", "user": "x" }),
        ]);
        assert_eq!((s.turns, s.turn()), (0, 1));
        assert!(s.edits.is_empty());
    }

    #[test]
    fn reads_incrementally_and_finds_transcripts_by_session() {
        let root = std::env::temp_dir().join(format!("hut-transcript-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("projects/-r")).unwrap();
        std::fs::create_dir_all(root.join("sessions")).unwrap();
        std::fs::write(root.join("sessions/42.json"), json!({ "pid": 42, "sessionId": "s-1", "cwd": "/r" }).to_string())
            .unwrap();
        assert_eq!(live_sessions(&root), vec![("s-1".to_string(), "/r".to_string())]);
        let t = root.join("projects/-r/s-1.jsonl");
        std::fs::write(&t, format!("{}\n", json!({ "type": "user", "message": { "content": "one" } }))).unwrap();
        assert_eq!(transcript_path(&root, "s-1").as_deref(), Some(t.as_path()));
        assert_eq!(transcript_path(&root, "../x"), None);
        assert_eq!(with_transcript(&t, |s| s.turns), 1);
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new().append(true).open(&t).unwrap();
        // A half-written record waits for its newline.
        write!(f, "{}\n{{\"type\":\"user\"", json!({ "type": "user", "message": { "content": "two" } })).unwrap();
        assert_eq!(with_transcript(&t, |s| (s.turns, s.summary.clone())), (2, Some("two".into())));
        let _ = std::fs::remove_dir_all(&root);
    }
}
