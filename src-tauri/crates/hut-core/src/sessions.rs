// sessions: the Claude Code CLI's own transcripts on this host
// (~/.claude/projects/<project>/<id>.jsonl), ported from the session
// history commands in src-tauri/src/main.rs for hut-server (the app's copy
// still serves its local and SSH hosts; until it moves here a fix to one
// belongs in both).
//
// They are for sessions term.hut didn't start: its own agents replay from
// their out.ndjson. Deleting one takes `claude --resume` with it, which is
// why the UI confirms first.

use std::io::{BufRead, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::CoreError;

/// How many sessions the listing holds, newest first.
const LIST_CAP: usize = 40;

/// Lines of a transcript's head searched for its cwd and opening prompt.
const HEAD_LINES: usize = 40;

/// How much of a transcript's tail a resume reads: huge sessions would
/// otherwise cross as one blob. A cut mid-line is harmless, since the
/// parse skips what doesn't parse.
const TRANSCRIPT_BYTE_CAP: u64 = 4 * 1024 * 1024;

/// The most turns a transcript answers, keeping the latest.
const MAX_TURNS: usize = 400;

fn projects_root(home: &Path) -> PathBuf {
    home.join(".claude/projects")
}

/// A session id only reaches a path; keep it to the shape the CLI mints.
fn check_session_id(id: &str) -> Result<(), CoreError> {
    let ok = !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    if ok {
        Ok(())
    } else {
        Err(CoreError::Invalid("bad session id".into()))
    }
}

/// Every `.jsonl` under the projects root; none when there is no root.
fn transcripts(home: &Path) -> Result<Vec<PathBuf>, CoreError> {
    let root = projects_root(home);
    if !root.is_dir() {
        return Ok(vec![]);
    }
    let mut out = Vec::new();
    for proj in std::fs::read_dir(&root)?.flatten() {
        let Ok(files) = std::fs::read_dir(proj.path()) else { continue };
        for f in files.flatten() {
            let p = f.path();
            if p.extension().and_then(|e| e.to_str()) == Some("jsonl") {
                out.push(p);
            }
        }
    }
    Ok(out)
}

/// Session `id`'s transcript files (one, unless two projects share it).
fn transcripts_named(home: &Path, id: &str) -> Result<Vec<PathBuf>, CoreError> {
    let root = projects_root(home);
    if !root.is_dir() {
        return Ok(vec![]);
    }
    let name = format!("{id}.jsonl");
    Ok(std::fs::read_dir(&root)?.flatten().map(|p| p.path().join(&name)).filter(|p| p.is_file()).collect())
}

/// The out-of-band title records, by the same cheap text match the CLI uses.
fn is_title_record(line: &str) -> bool {
    line.contains(r#""type":"custom-title""#) || line.contains(r#""type":"ai-title""#)
}

/// `{ id, title, cwd, mtime }` for one session, from its head (cwd and
/// opening prompt) and its title records. `/rename` appends a
/// `custom-title` and the CLI's namer an `ai-title`, wherever in the file
/// that happened; the last of each wins, and a name the user chose beats a
/// generated one, which beats the prompt. No title at all is no row.
fn parse_session_head(id: &str, mtime: u64, head: &str, titles: &str) -> Option<Value> {
    let (mut prompt, mut cwd) = (None::<String>, None::<String>);
    for line in head.lines().take(HEAD_LINES) {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        if cwd.is_none() {
            cwd = v.get("cwd").and_then(|c| c.as_str()).map(String::from);
        }
        if prompt.is_none() && v.get("type").and_then(|t| t.as_str()) == Some("user") {
            if let Some(text) = v.pointer("/message/content").and_then(|c| c.as_str()) {
                prompt = Some(text.chars().take(90).collect());
            }
        }
        if prompt.is_some() && cwd.is_some() {
            break;
        }
    }
    let (mut custom, mut ai) = (None::<String>, None::<String>);
    for line in titles.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        let field = match v.get("type").and_then(|t| t.as_str()) {
            Some("custom-title") => "customTitle",
            Some("ai-title") => "aiTitle",
            _ => continue,
        };
        // An empty name is the CLI clearing one; the earlier value stands.
        let Some(name) = v.get(field).and_then(|t| t.as_str()).filter(|t| !t.is_empty()) else { continue };
        let slot = if field == "customTitle" { &mut custom } else { &mut ai };
        *slot = Some(name.chars().take(90).collect());
    }
    Some(json!({ "id": id, "title": custom.or(ai).or(prompt)?, "cwd": cwd, "mtime": mtime }))
}

/// The most recent sessions on this host, newest first.
pub fn list(home: &Path) -> Result<Vec<Value>, CoreError> {
    let mut sessions = vec![];
    for p in transcripts(home)? {
        let Ok(meta) = p.metadata() else { continue };
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let Ok(file) = std::fs::File::open(&p) else { continue };
        // One pass: the head, and the title records from the whole file.
        let (mut head, mut titles) = (String::new(), String::new());
        for (i, line) in std::io::BufReader::new(file).lines().map_while(Result::ok).enumerate() {
            if i < HEAD_LINES {
                head.push_str(&line);
                head.push('\n');
            }
            if is_title_record(&line) {
                titles.push_str(&line);
                titles.push('\n');
            }
        }
        let id = p.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        if let Some(v) = parse_session_head(&id, mtime, &head, &titles) {
            sessions.push(v);
        }
    }
    sessions.sort_by_key(|s| std::cmp::Reverse(s["mtime"].as_u64().unwrap_or(0)));
    sessions.truncate(LIST_CAP);
    Ok(sessions)
}

/// Delete every transcript; how many went.
pub fn clear(home: &Path) -> Result<usize, CoreError> {
    Ok(transcripts(home)?.into_iter().filter(|p| std::fs::remove_file(p).is_ok()).count())
}

/// Delete session `id`'s transcript; false when there was none.
pub fn delete(home: &Path, id: &str) -> Result<bool, CoreError> {
    check_session_id(id)?;
    Ok(transcripts_named(home, id)?.into_iter().filter(|p| std::fs::remove_file(p).is_ok()).count() > 0)
}

/// The main-thread user and assistant turns of `text`, as
/// `{ role, content, uuid }` (the uuid is a turn's rewind target), the
/// latest MAX_TURNS of them. Other records and sidechain turns are dropped.
fn parse_transcript(text: &str) -> Vec<Value> {
    let mut turns: Vec<Value> = Vec::new();
    for line in text.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        let Some(t) = v.get("type").and_then(|t| t.as_str()).filter(|t| matches!(*t, "user" | "assistant")) else {
            continue;
        };
        if v.get("isSidechain").and_then(|b| b.as_bool()) == Some(true) {
            continue;
        }
        let role = v.pointer("/message/role").and_then(|r| r.as_str()).unwrap_or(t);
        let Some(content) = v.pointer("/message/content") else { continue };
        turns.push(json!({ "role": role, "content": content, "uuid": v.get("uuid").cloned().unwrap_or(Value::Null) }));
    }
    if turns.len() > MAX_TURNS {
        turns.drain(0..turns.len() - MAX_TURNS);
    }
    turns
}

/// Session `id`'s turns, read from the tail of its transcript, for a
/// resume to show where it left off (`claude --resume` never re-emits
/// them).
pub fn transcript(home: &Path, id: &str) -> Result<Vec<Value>, CoreError> {
    check_session_id(id)?;
    let path = transcripts_named(home, id)?
        .into_iter()
        .next()
        .ok_or_else(|| CoreError::NotFound("session transcript not found".into()))?;
    let mut f = std::fs::File::open(&path)?;
    let len = f.metadata()?.len();
    if len > TRANSCRIPT_BYTE_CAP {
        f.seek(SeekFrom::End(-(TRANSCRIPT_BYTE_CAP as i64)))?;
    }
    let mut buf = Vec::with_capacity(len.min(TRANSCRIPT_BYTE_CAP) as usize);
    f.read_to_end(&mut buf)?;
    Ok(parse_transcript(&String::from_utf8_lossy(&buf)))
}
