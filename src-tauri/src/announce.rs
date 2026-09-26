// Agent lifecycle announcements (E7): the unattended surface's data source.
//
// A cron-started agent (or one spawned from a plain shell with `th agent
// run`) never announces itself to any window — the agent dir it writes under
// ~/.term-hut/agents is the announcement. This module watches that directory
// and turns its changes into two events any client can render without
// attaching:
//
//   announce://event  { kind: "appeared", agentId, label, cwd, startedBy,
//                       startedAt }
//   announce://event  { kind: "finished", agentId, label, cwd, startedBy,
//                       startedAt, finishedAt, summary, isError, filesRead,
//                       durationSecs, costUsd, numTurns }
//
// Every fact is read from the dir alone — the spawn-time meta.jsonl (label,
// cwd, started_by, started_at; see agents.rs spawn_meta) and the CLI's own
// out.ndjson stream (the closing `result` record carries the summary text,
// duration_ms, total_cost_usd and num_turns; Read tool_use blocks yield the
// files-read count). Which agents deserve a notification is the CLIENT's
// question: the GUI knows which agents its own conversations spawned and
// filters those out (ui/src/notify.js); this module reports every change.
//
// Structured as a pure derivation layer — two directory snapshots in, events
// out — under a thin poller. A poll, not an fs watcher, on purpose: the
// existing notify-rs machinery (main.rs TreeWatch) is per-client and
// per-workspace, and a recursive watcher on the agents root would fire on
// every out.ndjson append a working agent makes, which is constantly. One
// cheap stat pass every few seconds costs less than debouncing that
// firehose, and the transcript tail is only re-read when out.ndjson's
// size/mtime actually moved.

use std::collections::{BTreeMap, HashSet};
use std::path::Path;
use std::time::Duration;

use serde_json::Value;

/// How often the poller re-snapshots the agents dir.
const POLL: Duration = Duration::from_secs(2);

/// How much of out.ndjson's tail a snapshot reads. The finish signal lives in
/// the last records; the files-read count is derived from the same window, so
/// a transcript longer than this undercounts (reported honestly as a floor —
/// the mockup's "41 files read" class of number, not an audit).
const TAIL_CAP: u64 = 512 * 1024;

/// Summary clip, matching fleet.rs's card discipline.
const SUMMARY_CAP: usize = 500;

// --- facts read from one agent dir ------------------------------------------

/// What one agent dir says at one moment: spawn-time identity from
/// meta.jsonl, the out.ndjson change stamp, and the facts derived from its
/// tail. Two of these, from two moments, are what `derive_events` compares.
#[derive(Clone, Debug, PartialEq)]
pub struct AgentSnap {
    pub id: String,
    pub label: String,
    pub cwd: String,
    pub started_by: String,
    pub started_at: u64,
    /// out.ndjson size + mtime — the cheap "did anything happen" stamp that
    /// also gates re-reading the tail.
    pub out_len: u64,
    pub out_mtime: u64,
    pub facts: TranscriptFacts,
}

/// What one pass over the transcript tail yields.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TranscriptFacts {
    /// Set when the LAST significant record is a closing `result` — the same
    /// "finished" reading fleet.rs derives, so the bell and the fleet cards
    /// cannot disagree about whether a run ended.
    pub finish: Option<Finish>,
    /// Distinct file_paths the agent's Read tool touched in the window.
    pub files_read: u64,
}

/// The closing result record's story.
#[derive(Clone, Debug, PartialEq)]
pub struct Finish {
    pub is_error: bool,
    pub summary: String,
    pub duration_ms: Option<u64>,
    pub cost_usd: Option<f64>,
    pub num_turns: Option<u64>,
}

/// Front-clip to at most `max` characters, on a char boundary.
fn clip(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max).collect();
        out.push('…');
        out
    }
}

/// The text blocks of an assistant message, concatenated.
fn assistant_text(v: &Value) -> String {
    let mut text = String::new();
    if let Some(blocks) = v["message"]["content"].as_array() {
        for b in blocks {
            if b["type"] == "text" {
                if let Some(t) = b["text"].as_str() {
                    if !text.is_empty() {
                        text.push('\n');
                    }
                    text.push_str(t);
                }
            }
        }
    }
    text
}

/// One pass over an out.ndjson window. The finish rule mirrors
/// fleet.rs::read_tail: activity after a result (a new user turn, tool
/// results, a fresh permission ask) clears it, while the records that say
/// nothing about the conversation's position — per-token stream_event deltas
/// and the control_response acks a mere re-attach appends — are skipped, so
/// re-attaching cannot flip a finished agent back to working. Unparseable
/// lines (including the partial first line a byte-count tail produces) are
/// skipped too.
pub fn transcript_facts(tail: &str) -> TranscriptFacts {
    let mut finish: Option<Finish> = None;
    let mut last_assistant = String::new();
    let mut read_paths: HashSet<String> = HashSet::new();
    for line in tail.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        match v["type"].as_str() {
            Some("assistant") => {
                let text = assistant_text(&v);
                if !text.is_empty() {
                    last_assistant = text;
                }
                if let Some(blocks) = v["message"]["content"].as_array() {
                    for b in blocks {
                        if b["type"] == "tool_use" && b["name"] == "Read" {
                            if let Some(p) = b["input"]["file_path"].as_str() {
                                read_paths.insert(p.to_string());
                            }
                        }
                    }
                }
                finish = None;
            }
            Some("user") | Some("system") => finish = None,
            Some("control_request") => finish = None,
            Some("result") => {
                let text = v["result"].as_str().unwrap_or_default();
                let summary = if text.is_empty() { last_assistant.clone() } else { text.to_string() };
                finish = Some(Finish {
                    is_error: v["is_error"].as_bool().unwrap_or(false)
                        || v["subtype"].as_str().is_some_and(|s| s != "success"),
                    summary: clip(&summary, SUMMARY_CAP),
                    duration_ms: v["duration_ms"].as_u64(),
                    cost_usd: v["total_cost_usd"].as_f64(),
                    num_turns: v["num_turns"].as_u64(),
                });
            }
            // stream_event, control_response, control_cancel_request, unknown:
            // not a statement about where the run stands.
            _ => {}
        }
    }
    TranscriptFacts { finish, files_read: read_paths.len() as u64 }
}

// --- snapshots ---------------------------------------------------------------

/// meta.jsonl merged the way agents_list serves it: later patches win per key
/// (the spawn line first, then e.g. the script's host patch).
fn merged_meta(text: &str) -> serde_json::Map<String, Value> {
    let mut acc = serde_json::Map::new();
    for line in text.lines() {
        if let Ok(Value::Object(obj)) = serde_json::from_str::<Value>(line) {
            for (k, v) in obj {
                acc.insert(k, v);
            }
        }
    }
    acc
}

/// (len, mtime secs) of a file; a missing file is (0, 0).
fn file_stamp(path: &Path) -> (u64, u64) {
    match std::fs::metadata(path) {
        Ok(m) => {
            let mtime = m
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_secs())
                .unwrap_or(0);
            (m.len(), mtime)
        }
        Err(_) => (0, 0),
    }
}

/// Read the tail of `path`, at most `cap` bytes, lossily. Missing file →
/// empty (a freshly spawned agent may not have written yet).
fn read_tail_of(path: &Path, cap: u64) -> String {
    use std::io::{Read, Seek, SeekFrom};
    let Ok(mut f) = std::fs::File::open(path) else { return String::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    if len > cap {
        let _ = f.seek(SeekFrom::Start(len - cap));
    }
    let mut buf = Vec::new();
    let _ = f.take(cap).read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

/// Snapshot every agent dir under `root` (the ~/.term-hut/agents layout —
/// only subdirs holding a meta.jsonl count, same rule as hut_core::agents's
/// list script). `prev` is the previous snapshot: an agent whose out.ndjson
/// stamp hasn't moved keeps its derived facts without re-reading the
/// transcript, so the steady-state poll is one readdir plus a stat per agent.
pub fn snapshot(root: &Path, prev: Option<&BTreeMap<String, AgentSnap>>) -> BTreeMap<String, AgentSnap> {
    let mut map = BTreeMap::new();
    let Ok(rd) = std::fs::read_dir(root) else { return map };
    for entry in rd.flatten() {
        let dir = entry.path();
        if !dir.is_dir() {
            continue;
        }
        let Ok(meta_text) = std::fs::read_to_string(dir.join("meta.jsonl")) else { continue };
        let id = entry.file_name().to_string_lossy().into_owned();
        let meta = merged_meta(&meta_text);
        let s = |k: &str| meta.get(k).and_then(|v| v.as_str()).unwrap_or_default().to_string();
        let out = dir.join("out.ndjson");
        let (out_len, out_mtime) = file_stamp(&out);
        let facts = match prev
            .and_then(|p| p.get(&id))
            .filter(|p| p.out_len == out_len && p.out_mtime == out_mtime)
        {
            Some(p) => p.facts.clone(),
            None => transcript_facts(&read_tail_of(&out, TAIL_CAP)),
        };
        map.insert(
            id.clone(),
            AgentSnap {
                id,
                label: s("label"),
                cwd: s("cwd"),
                started_by: {
                    let v = s("started_by");
                    if v.is_empty() { "user".into() } else { v }
                },
                started_at: meta.get("started_at").and_then(|v| v.as_u64()).unwrap_or(0),
                out_len,
                out_mtime,
                facts,
            },
        );
    }
    map
}

// --- events ------------------------------------------------------------------

/// The wire shape of announce://event. camelCase keys, `kind` as the tag —
/// pinned by tests below so ui/src/notify.js and this module cannot drift.
#[derive(Clone, Debug, PartialEq, serde::Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Event {
    /// An agent dir this snapshot has and the last one didn't — someone
    /// (cron, a shell, another device) started an agent here.
    #[serde(rename = "appeared", rename_all = "camelCase")]
    Appeared {
        agent_id: String,
        label: String,
        cwd: String,
        started_by: String,
        started_at: u64,
    },
    /// An agent's transcript now ends in a closing result it didn't end in
    /// before. `finished_at` is the stream's mtime — the last moment the
    /// agent demonstrably wrote.
    #[serde(rename = "finished", rename_all = "camelCase")]
    Finished {
        agent_id: String,
        label: String,
        cwd: String,
        started_by: String,
        started_at: u64,
        finished_at: u64,
        summary: String,
        is_error: bool,
        files_read: u64,
        duration_secs: Option<u64>,
        cost_usd: Option<f64>,
        num_turns: Option<u64>,
    },
}

fn appeared(s: &AgentSnap) -> Event {
    Event::Appeared {
        agent_id: s.id.clone(),
        label: s.label.clone(),
        cwd: s.cwd.clone(),
        started_by: s.started_by.clone(),
        started_at: s.started_at,
    }
}

fn finished(s: &AgentSnap, f: &Finish) -> Event {
    // Wall-clock run length when the spawn meta allows it; the result
    // record's own duration_ms (per-run in `-p` mode) as the fallback.
    let duration_secs = if s.started_at > 0 && s.out_mtime >= s.started_at {
        Some(s.out_mtime - s.started_at)
    } else {
        f.duration_ms.map(|ms| ms / 1000)
    };
    Event::Finished {
        agent_id: s.id.clone(),
        label: s.label.clone(),
        cwd: s.cwd.clone(),
        started_by: s.started_by.clone(),
        started_at: s.started_at,
        finished_at: s.out_mtime,
        summary: f.summary.clone(),
        is_error: f.is_error,
        files_read: s.facts.files_read,
        duration_secs,
        cost_usd: f.cost_usd,
        num_turns: f.num_turns,
    }
}

/// The pure heart: two snapshots in, events out. A new dir is `appeared`
/// (plus `finished` right away when it already ends in a result — a run can
/// start and finish inside one poll interval); a finish is emitted exactly
/// once per closing result (equality on the Finish, so an unchanged
/// transcript re-polled forever stays silent, and each turn of a multi-turn
/// session closes at most once). A vanished dir is housekeeping, not news.
pub fn derive_events(
    old: &BTreeMap<String, AgentSnap>,
    new: &BTreeMap<String, AgentSnap>,
) -> Vec<Event> {
    let mut events = Vec::new();
    for (id, snap) in new {
        let prev = old.get(id);
        if prev.is_none() {
            events.push(appeared(snap));
        }
        if let Some(f) = &snap.facts.finish {
            if prev.and_then(|p| p.facts.finish.as_ref()) != Some(f) {
                events.push(finished(snap, f));
            }
        }
    }
    events
}

// --- the thin watcher ---------------------------------------------------------

/// Start the poller. The FIRST snapshot is the baseline and announces
/// nothing: everything already in the dir at boot is old news the fleet view
/// serves better (and the daemon topology means the app is normally running
/// while cron fires, so overnight finishes are observed live).
pub fn start(app: tauri::AppHandle) {
    let Ok(home) = std::env::var("HOME") else { return };
    let root = std::path::PathBuf::from(home).join(".term-hut/agents");
    std::thread::spawn(move || {
        let mut prev = snapshot(&root, None);
        loop {
            std::thread::sleep(POLL);
            let next = snapshot(&root, Some(&prev));
            for ev in derive_events(&prev, &next) {
                if let Ok(payload) = serde_json::to_value(&ev) {
                    crate::web::emit_all(&app, "announce://event", payload);
                }
            }
            prev = next;
        }
    });
}

// --- tests --------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::path::PathBuf;

    /// A scratch agents root, unique per test.
    fn temp_root(test: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "hut_announce_{}_{}_{}",
            test,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    /// One agent dir shaped like agents.rs makes them: the spawn-time meta
    /// line plus the script's host patch, then whatever the run appended.
    fn mk_agent(root: &Path, id: &str, label: &str, started_by: &str, started_at: u64) -> PathBuf {
        let d = root.join(id);
        std::fs::create_dir_all(&d).unwrap();
        let spawn = json!({
            "agent_id": id, "cwd": "/Users/x/work/term.hut", "label": label,
            "permission_mode": "acceptEdits", "model": "",
            "started_by": started_by, "started_at": started_at,
        });
        std::fs::write(
            d.join("meta.jsonl"),
            format!("{spawn}\n{}\n", json!({ "host": "deck" })),
        )
        .unwrap();
        std::fs::write(d.join("out.ndjson"), "").unwrap();
        d
    }

    fn write_out(dir: &Path, lines: &[Value]) {
        let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
        std::fs::write(dir.join("out.ndjson"), text).unwrap();
    }

    fn assistant(text: &str) -> Value {
        json!({ "type": "assistant", "message": { "role": "assistant",
            "content": [ { "type": "text", "text": text } ] } })
    }

    fn read_call(path: &str) -> Value {
        json!({ "type": "assistant", "message": { "role": "assistant",
            "content": [ { "type": "tool_use", "name": "Read",
                           "input": { "file_path": path } } ] } })
    }

    fn result_line(text: &str) -> Value {
        json!({ "type": "result", "subtype": "success", "is_error": false,
                "result": text, "duration_ms": 1320000_u64,
                "total_cost_usd": 1.84, "num_turns": 12 })
    }

    // --- transcript facts ------------------------------------------------------

    #[test]
    fn a_closing_result_yields_finish_with_cost_duration_and_turns() {
        let text = format!(
            "{}\n{}\n",
            assistant("Deduped the overnight reports."),
            result_line("3 findings, diff in the inbox")
        );
        let facts = transcript_facts(&text);
        let f = facts.finish.expect("finished");
        assert_eq!(f.summary, "3 findings, diff in the inbox");
        assert!(!f.is_error);
        assert_eq!(f.duration_ms, Some(1320000));
        assert_eq!(f.cost_usd, Some(1.84));
        assert_eq!(f.num_turns, Some(12));
    }

    #[test]
    fn files_read_counts_distinct_read_paths() {
        let text = format!(
            "{}\n{}\n{}\n{}\n",
            read_call("/a/one.rs"),
            read_call("/a/two.rs"),
            read_call("/a/one.rs"), // re-read: same file, not a new count
            result_line("done")
        );
        assert_eq!(transcript_facts(&text).files_read, 2);
    }

    #[test]
    fn activity_after_a_result_clears_the_finish() {
        // A new user turn re-opens the conversation: the earlier result must
        // not read as this poll's finish.
        let text = format!(
            "{}\n{}\n",
            result_line("first turn done"),
            json!({ "type": "user", "message": { "role": "user",
                "content": [ { "type": "text", "text": "keep going" } ] } })
        );
        assert!(transcript_facts(&text).finish.is_none());
    }

    #[test]
    fn a_reattach_control_response_does_not_clear_the_finish() {
        let text = format!(
            "{}\n{}\n",
            result_line("Done."),
            json!({ "type": "control_response", "response": {
                "subtype": "success", "request_id": 1, "response": {} } })
        );
        assert!(transcript_facts(&text).finish.is_some());
    }

    #[test]
    fn an_empty_result_text_falls_back_to_the_last_assistant_message() {
        let text = format!(
            "{}\n{}\n",
            assistant("All 41 files triaged."),
            json!({ "type": "result", "subtype": "success", "is_error": false, "result": "" })
        );
        let f = transcript_facts(&text).finish.expect("finished");
        assert_eq!(f.summary, "All 41 files triaged.");
    }

    #[test]
    fn an_error_result_is_flagged() {
        let text = format!(
            "{}\n",
            json!({ "type": "result", "subtype": "error_during_execution",
                    "is_error": true, "result": "stopped on an error" })
        );
        let f = transcript_facts(&text).finish.expect("finish present");
        assert!(f.is_error);
        assert_eq!(f.summary, "stopped on an error");
    }

    #[test]
    fn garbage_and_partial_lines_are_skipped() {
        let text = format!(
            "ge\",\"content\":[{{\"type\":\"text\"\n{}\n",
            result_line("Survived the cut.")
        );
        let f = transcript_facts(&text).finish.expect("finished");
        assert_eq!(f.summary, "Survived the cut.");
    }

    // --- snapshots + pure derivation, from fixture agent dirs ------------------

    #[test]
    fn a_cron_agent_appearing_between_snapshots_announces_itself() {
        let root = temp_root("appear");
        let before = snapshot(&root, None);
        mk_agent(&root, "ag_nightly1", "nightly triage", "cron", 1755324720);
        let after = snapshot(&root, Some(&before));
        let events = derive_events(&before, &after);
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(events.len(), 1, "{events:?}");
        match &events[0] {
            Event::Appeared { agent_id, label, cwd, started_by, started_at } => {
                assert_eq!(agent_id, "ag_nightly1");
                assert_eq!(label, "nightly triage");
                assert_eq!(cwd, "/Users/x/work/term.hut");
                assert_eq!(started_by, "cron", "the provenance the row's line renders");
                assert_eq!(*started_at, 1755324720);
            }
            other => panic!("expected appeared, got {other:?}"),
        }
    }

    #[test]
    fn a_finish_between_snapshots_emits_once_with_the_run_story() {
        let root = temp_root("finish");
        let d = mk_agent(&root, "ag_nightly2", "nightly triage", "cron", 100);
        write_out(&d, &[assistant("working on it")]);
        let before = snapshot(&root, None);
        write_out(
            &d,
            &[
                read_call("/repo/a.rs"),
                read_call("/repo/b.rs"),
                result_line("3 findings, diff in the inbox"),
            ],
        );
        let after = snapshot(&root, Some(&before));
        let events = derive_events(&before, &after);

        assert_eq!(events.len(), 1, "{events:?}");
        match &events[0] {
            Event::Finished {
                agent_id, label, summary, is_error, files_read,
                duration_secs, cost_usd, num_turns, started_by, ..
            } => {
                assert_eq!(agent_id, "ag_nightly2");
                assert_eq!(label, "nightly triage");
                assert_eq!(summary, "3 findings, diff in the inbox");
                assert!(!is_error);
                assert_eq!(*files_read, 2);
                assert_eq!(started_by, "cron");
                assert_eq!(*cost_usd, Some(1.84));
                assert_eq!(*num_turns, Some(12));
                // started_at=100 is long before the file's real mtime, so the
                // wall-clock span is used and is emphatically nonzero.
                assert!(duration_secs.is_some());
            }
            other => panic!("expected finished, got {other:?}"),
        }

        // Re-polling an unchanged dir must stay silent: no duplicate banner.
        let again = snapshot(&root, Some(&after));
        let silent = derive_events(&after, &again);
        let _ = std::fs::remove_dir_all(&root);
        assert!(silent.is_empty(), "{silent:?}");
    }

    #[test]
    fn a_run_that_starts_and_finishes_inside_one_poll_emits_both() {
        let root = temp_root("fast");
        let before = snapshot(&root, None);
        let d = mk_agent(&root, "ag_fast1", "fixtures", "user", 0);
        write_out(&d, &[result_line("rotated the fixtures")]);
        let after = snapshot(&root, Some(&before));
        let events = derive_events(&before, &after);
        let _ = std::fs::remove_dir_all(&root);
        let kinds: Vec<&str> = events
            .iter()
            .map(|e| match e {
                Event::Appeared { .. } => "appeared",
                Event::Finished { .. } => "finished",
            })
            .collect();
        assert_eq!(kinds, vec!["appeared", "finished"]);
        // With no usable started_at, duration falls back to the result's own
        // duration_ms (1320000 → 1320s).
        match &events[1] {
            Event::Finished { duration_secs, .. } => assert_eq!(*duration_secs, Some(1320)),
            _ => unreachable!(),
        }
    }

    #[test]
    fn a_vanished_dir_and_a_meta_less_dir_are_not_news() {
        let root = temp_root("quiet");
        let d = mk_agent(&root, "ag_gone1", "x", "user", 0);
        // A stray non-agent dir (no meta.jsonl) must never enter a snapshot.
        std::fs::create_dir_all(root.join("not_an_agent")).unwrap();
        let before = snapshot(&root, None);
        assert_eq!(before.len(), 1);
        std::fs::remove_dir_all(&d).unwrap();
        let after = snapshot(&root, Some(&before));
        let events = derive_events(&before, &after);
        let _ = std::fs::remove_dir_all(&root);
        assert!(after.is_empty());
        assert!(events.is_empty(), "removal is housekeeping, not a banner: {events:?}");
    }

    #[test]
    fn later_meta_patches_win_and_missing_provenance_reads_as_user() {
        let root = temp_root("meta");
        let d = root.join("ag_legacy1");
        std::fs::create_dir_all(&d).unwrap();
        // A pre-E1 agent dir: no started_by/started_at, label patched later.
        std::fs::write(
            d.join("meta.jsonl"),
            format!(
                "{}\n{}\n",
                json!({ "agent_id": "ag_legacy1", "label": "old", "cwd": "/w" }),
                json!({ "label": "renamed" })
            ),
        )
        .unwrap();
        std::fs::write(d.join("out.ndjson"), "").unwrap();
        let snap = snapshot(&root, None);
        let _ = std::fs::remove_dir_all(&root);
        let a = snap.get("ag_legacy1").expect("listed");
        assert_eq!(a.label, "renamed", "later patches overwrite per key");
        assert_eq!(a.started_by, "user", "no recorded provenance defaults to user");
        assert_eq!(a.started_at, 0);
    }

    #[test]
    fn an_unchanged_stamp_reuses_the_previous_facts_without_rereading() {
        let root = temp_root("reuse");
        let d = mk_agent(&root, "ag_reuse1", "x", "user", 0);
        write_out(&d, &[result_line("done")]);
        let first = snapshot(&root, None);
        // Doctor the previous snapshot's facts: if the second pass re-read the
        // file the marker would be overwritten; reuse keeps it.
        let mut doctored = first.clone();
        doctored.get_mut("ag_reuse1").unwrap().facts.files_read = 424242;
        let second = snapshot(&root, Some(&doctored));
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(
            second.get("ag_reuse1").unwrap().facts.files_read,
            424242,
            "same out.ndjson len+mtime → facts carried over, no transcript read"
        );
    }

    // --- the wire shape --------------------------------------------------------

    #[test]
    fn the_event_wire_shape_is_camel_cased_and_kind_tagged() {
        // ui/src/notify.js reads exactly these keys off announce://event.
        let ap = serde_json::to_value(Event::Appeared {
            agent_id: "ag_a".into(),
            label: "fixtures".into(),
            cwd: "/w".into(),
            started_by: "user".into(),
            started_at: 7,
        })
        .unwrap();
        assert_eq!(ap["kind"], "appeared");
        assert_eq!(ap["agentId"], "ag_a");
        assert_eq!(ap["startedBy"], "user");
        assert_eq!(ap["startedAt"], 7);

        let fi = serde_json::to_value(Event::Finished {
            agent_id: "ag_b".into(),
            label: "nightly triage".into(),
            cwd: "/w".into(),
            started_by: "cron".into(),
            started_at: 100,
            finished_at: 1420,
            summary: "3 findings".into(),
            is_error: false,
            files_read: 41,
            duration_secs: Some(1320),
            cost_usd: Some(1.84),
            num_turns: Some(12),
        })
        .unwrap();
        assert_eq!(fi["kind"], "finished");
        assert_eq!(fi["agentId"], "ag_b");
        assert_eq!(fi["finishedAt"], 1420);
        assert_eq!(fi["filesRead"], 41);
        assert_eq!(fi["durationSecs"], 1320);
        assert_eq!(fi["costUsd"], 1.84);
        assert_eq!(fi["numTurns"], 12);
        assert_eq!(fi["isError"], false);
    }
}
