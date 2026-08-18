// Fleet aggregation: every agent on every known host, in one list.
//
// `fleet_list` fans the `agents_list` question across three kinds of host —
// this machine, every paired peer (over the peer dispatch link, degrading to
// the pairing's bootstrap SSH anchor exactly like any forwarded command), and
// every *live* pooled SSH connection — and merges the answers into one flat
// list, each entry tagged with the host it lives on in the mockup's
// vocabulary: `this mac`, `ssh deck.local`, the peer's display name.
//
// The fan-out is deliberately seamed: `collect` runs an injected fetch closure
// per host under a bounded per-host deadline, so one wedged host can neither
// block nor fail the merged list, and tests drive the merge with fake per-host
// results instead of live transports. Agent-dir knowledge stays in agents.rs —
// every leg goes through `agents_list` (locally, conn-parameterized over SSH,
// or as a forwarded frame to a peer); this module only merges and tags.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::mpsc;
use std::time::Duration;

use base64::Engine;
use serde_json::{json, Value};
use tauri::Manager;

use crate::peer::store::{Pairing, PairingStore};
use crate::ssh::SshConn;

/// How long one host may take to answer before the merged list moves on
/// without it. Generous enough for a cold SSH dial or a peer handshake;
/// bounded so ⌘⇧A over a fleet with one powered-off box stays interactive.
/// Hosts run in parallel, so this bounds the *whole* fan-out, not a sum.
const HOST_TIMEOUT: Duration = Duration::from_secs(10);

/// The host tag for this machine, straight from the mockup.
const LOCAL_TAG: &str = "this mac";

/// How much of out.ndjson's tail state derivation reads. The signals live at
/// the end of the stream (the pending permission, the closing result); 64 KiB
/// holds the last few turns of any real session without shipping megabytes of
/// transcript per agent over SSH.
const OUT_TAIL_CAP: u64 = 64 * 1024;
/// err.log tail cap — only the last line is surfaced, the rest is context.
const ERR_TAIL_CAP: u64 = 8 * 1024;
/// Bound on the per-host snapshot exec over SSH; a host that answered
/// agents_list but stalls on the tails still yields (coarse) states.
const SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(5);

// --- hosts -------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
enum HostKind {
    Local,
    Ssh,
    Peer,
}

/// One host the fan-out asks. `conn` is the exact value the UI passes back to
/// the agent commands (`agent_attach`, `agent_send`, …) to reach an agent on
/// this host: `null`, `{host,user?,port?}`, or `{kind:"peer",id}` — the three
/// shapes dispatch already routes.
#[derive(Clone, Debug)]
struct HostSpec {
    /// Stable identity for caching and merging: `local`, `ssh:user@host:port`,
    /// `peer:<pairing id>`. Never shown; the tag is the display form.
    key: String,
    /// Mockup vocabulary: `this mac`, `ssh deck.local`, the peer's name.
    tag: String,
    kind: HostKind,
    conn: Value,
}

fn local_spec() -> HostSpec {
    HostSpec {
        key: "local".into(),
        tag: LOCAL_TAG.into(),
        kind: HostKind::Local,
        conn: Value::Null,
    }
}

/// The same identity `SshConn::key()` derives, from the public fields — the
/// pool key is private to ssh.rs and duplicating its *format* here is the
/// smallest coupling that lets fleet cache entries line up with connections.
fn ssh_key(conn: &SshConn) -> String {
    format!(
        "{}@{}:{}",
        conn.user.clone().unwrap_or_default(),
        conn.host,
        conn.port.unwrap_or(0)
    )
}

fn ssh_spec(conn: &SshConn) -> HostSpec {
    HostSpec {
        key: format!("ssh:{}", ssh_key(conn)),
        tag: format!("ssh {}", conn.host),
        kind: HostKind::Ssh,
        conn: json!({ "host": conn.host, "user": conn.user, "port": conn.port }),
    }
}

fn peer_spec(p: &Pairing) -> HostSpec {
    let tag = if p.display_name.trim().is_empty() {
        p.id.clone()
    } else {
        p.display_name.clone()
    };
    HostSpec {
        key: format!("peer:{}", p.id),
        tag,
        kind: HostKind::Peer,
        conn: json!({ "kind": "peer", "id": p.id }),
    }
}

/// The SSH legs worth asking, deduped by connection identity and minus every
/// connection a peer pairing was bootstrapped over: that host answers through
/// its peer daemon (or through this very connection as the peer's *fallback*),
/// and listing it twice would show every one of its agents twice.
fn ssh_specs_excluding(conns: Vec<SshConn>, claimed: &HashSet<String>) -> Vec<HostSpec> {
    let mut seen = HashSet::new();
    conns
        .into_iter()
        .filter(|c| {
            let key = ssh_key(c);
            !claimed.contains(&key) && seen.insert(key)
        })
        .map(|c| ssh_spec(&c))
        .collect()
}

/// The SSH connection keys claimed by peer pairings — each pairing's bootstrap
/// anchor connection, resolved against the anchors document.
fn peer_claimed_keys(pairings: &[Pairing], anchors: &Value) -> HashSet<String> {
    let empty = Vec::new();
    let list = anchors["anchors"].as_array().unwrap_or(&empty);
    pairings
        .iter()
        .filter_map(|p| p.ssh_anchor_id.as_deref())
        .filter_map(|aid| {
            list.iter()
                .find(|a| a["id"].as_str() == Some(aid))
                .and_then(|a| a.get("connection"))
                .and_then(|c| serde_json::from_value::<SshConn>(c.clone()).ok())
        })
        .map(|c| ssh_key(&c))
        .collect()
}

// --- fan-out -----------------------------------------------------------------

/// One host's answer: its agents (agents_list-shaped entries), or why it
/// couldn't be asked. A failure here is an input to the merge, never an error
/// the caller sees.
struct HostReport {
    spec: HostSpec,
    outcome: Result<Vec<Value>, String>,
}

/// What one worker thread hands back over its channel.
type Fetched = Result<Vec<Value>, String>;

/// Ask every host in parallel, each bounded by `timeout`. A host that doesn't
/// answer in time is reported as failed; its worker thread is left to finish
/// (and be discarded) in the background rather than blocking the list.
fn collect(
    specs: Vec<HostSpec>,
    fetch: impl Fn(&HostSpec) -> Result<Vec<Value>, String> + Send + Sync + 'static,
    timeout: Duration,
) -> Vec<HostReport> {
    let fetch = std::sync::Arc::new(fetch);
    let handles: Vec<(HostSpec, mpsc::Receiver<Fetched>)> = specs
        .into_iter()
        .map(|spec| {
            let (tx, rx) = mpsc::channel();
            let fetch = fetch.clone();
            let worker_spec = spec.clone();
            std::thread::spawn(move || {
                // A receiver gone (the deadline passed) makes this send a
                // no-op, which is exactly right: the answer arrived too late
                // to be this call's business.
                let _ = tx.send(fetch(&worker_spec));
            });
            (spec, rx)
        })
        .collect();

    let deadline = std::time::Instant::now() + timeout;
    handles
        .into_iter()
        .map(|(spec, rx)| {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            let outcome = match rx.recv_timeout(left) {
                Ok(r) => r,
                Err(_) => Err(format!(
                    "{} did not answer within {timeout:?}",
                    spec.tag
                )),
            };
            HostReport { spec, outcome }
        })
        .collect()
}

// --- last-known cache --------------------------------------------------------
//
// Per-host snapshot of the last successful answer, so a host that stops
// answering — asleep, unplugged, mid-reboot — keeps showing its last-known
// agents, tagged stale for the UI to dim, instead of vanishing or erroring.
// "Vitals are last-known" is the cards' contract; this is where last-known
// lives. In-memory only: after an app restart the first fleet_list simply has
// nothing cached, which renders as a silent host — the same honest answer.

struct CachedHost {
    agents: Vec<Value>,
    /// When this answer was fresh (unix seconds) — the `asOf` a stale entry
    /// carries so the UI can say how old "last-known" is.
    at: u64,
}

fn cache() -> &'static std::sync::Mutex<HashMap<String, CachedHost>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<HashMap<String, CachedHost>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn record_success(key: &str, agents: &[Value], at: u64) {
    cache()
        .lock()
        .unwrap()
        .insert(key.to_string(), CachedHost { agents: agents.to_vec(), at });
}

fn last_known(key: &str) -> Option<(Vec<Value>, u64)> {
    cache().lock().unwrap().get(key).map(|c| (c.agents.clone(), c.at))
}

// --- merge -------------------------------------------------------------------

/// Stamp one agents_list entry with its host's identity. Overwrites any
/// same-named fields the entry arrived with: a peer answering for itself says
/// `this mac`, and re-tagging is what turns that into *our* name for it.
fn tag_entry(mut e: Value, spec: &HostSpec, stale: bool, as_of: u64) -> Value {
    if let Some(o) = e.as_object_mut() {
        o.insert("host".into(), Value::String(spec.tag.clone()));
        o.insert("hostKind".into(), serde_json::to_value(spec.kind).unwrap_or(Value::Null));
        o.insert("hostKey".into(), Value::String(spec.key.clone()));
        o.insert("conn".into(), spec.conn.clone());
        o.insert("stale".into(), Value::Bool(stale));
        o.insert("asOf".into(), Value::from(as_of));
    }
    e
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Merge the per-host reports into the wire shape:
/// `{ hosts: [...], agents: [...] }` — `agents` is the one flat list, newest
/// activity first across all hosts; `hosts` says which legs answered, so the
/// UI can render a host that is present-but-silent instead of losing it.
///
/// This is also where staleness is decided: a fresh answer replaces the
/// host's cached snapshot; a failure serves the snapshot back, every entry
/// tagged `stale:true` with the `asOf` of the answer it came from. Either
/// way the merge succeeds — an unreachable host is a dimmed group, never an
/// error dialog.
fn merge(reports: Vec<HostReport>) -> Value {
    let now = now_secs();
    let mut hosts = Vec::new();
    let mut agents = Vec::new();
    for report in reports {
        let spec = report.spec;
        match report.outcome {
            Ok(list) => {
                record_success(&spec.key, &list, now);
                hosts.push(json!({
                    "key": spec.key, "tag": spec.tag, "kind": spec.kind,
                    "conn": spec.conn, "ok": true, "stale": false,
                    "error": Value::Null, "asOf": now,
                }));
                agents.extend(list.into_iter().map(|e| tag_entry(e, &spec, false, now)));
            }
            Err(why) => match last_known(&spec.key) {
                Some((list, at)) => {
                    hosts.push(json!({
                        "key": spec.key, "tag": spec.tag, "kind": spec.kind,
                        "conn": spec.conn, "ok": false, "stale": true,
                        "error": why, "asOf": at,
                    }));
                    agents.extend(list.into_iter().map(|e| tag_entry(e, &spec, true, at)));
                }
                None => {
                    hosts.push(json!({
                        "key": spec.key, "tag": spec.tag, "kind": spec.kind,
                        "conn": spec.conn, "ok": false, "stale": false,
                        "error": why, "asOf": Value::Null,
                    }));
                }
            },
        }
    }
    agents.sort_by_key(|a| std::cmp::Reverse(a["mtime"].as_u64().unwrap_or(0)));
    json!({ "hosts": hosts, "agents": agents })
}

// --- state derivation --------------------------------------------------------
//
// The five states of the fleet vocabulary — working / waiting-on-you /
// finished / error / exited — read from the agent dir alone, no attach. The
// inputs are the tail of out.ndjson (the CLI's own stream: with
// `--permission-prompt-tool stdio` a pending tool approval is a
// `control_request {subtype:"can_use_tool"}` line sitting unanswered at the
// end; a completed turn is a `result` record carrying the closing text), the
// tail of err.log, and liveness from agents_list. The derivation works on
// *content*, not paths, so the same function serves a local dir read and a
// tail shipped over SSH.

/// What a state derivation reads: the two file tails plus the optional
/// heartbeat stamp (unix seconds) an agent-side writer may keep next to them.
#[derive(Default, Debug)]
struct DirSnapshot {
    out_tail: String,
    err_tail: String,
    heartbeat: Option<u64>,
}

/// The classification of the last significant line of out.ndjson.
enum Sig {
    /// Nothing parseable yet — a freshly spawned agent.
    None,
    /// Mid-turn activity: assistant output, tool results, session init.
    Activity,
    /// A completed turn: the CLI's closing record, with its text.
    Result { is_error: bool, text: String },
    /// An unanswered `can_use_tool` request — the agent is stalled on you.
    Permission { tool: String, command: String },
}

/// What one pass over the tail yields: the last significant line's class, the
/// last assistant text seen anywhere in the window (the question / summary
/// candidate), and the recent tool calls the card's activity window draws.
struct TailRead {
    sig: Sig,
    last_assistant: String,
    tools: Vec<ToolCall>,
}

/// One tool call seen in the window: what was called, its one-line gist, and
/// whether its result had come back by the end of the tail. `id` is the
/// stream's own tool_use id, kept only long enough to match the result.
#[derive(Debug, Clone, PartialEq)]
struct ToolCall {
    id: String,
    tool: String,
    arg: String,
    running: bool,
}

/// How many recent tool calls ride along on a fleet entry — the card's
/// activity window is five lines (agentCard.js TAIL_LINES), and the overlay
/// reads the agent dir itself for anything older.
const TOOL_TAIL_LINES: usize = 5;

/// The one-line gist of a tool input, mirroring the frontend's `toolHint` so
/// the palette sub-row and the chat's tool chips describe a call identically.
fn tool_hint(input: &Value) -> String {
    for key in ["command", "file_path", "path", "pattern", "url", "description"] {
        if let Some(s) = input.get(key).and_then(|v| v.as_str()) {
            return clip(s, 200);
        }
    }
    String::new()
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

/// One pass over the out.ndjson tail. Unparseable lines (including the
/// partial first line a byte-count tail can produce) are skipped; so are the
/// line types that say nothing about where the *conversation* stands —
/// per-token `stream_event` deltas, and `control_response` acks, which a mere
/// re-attach appends (initialize) and which must not flip a finished agent
/// back to working.
fn read_tail(out_tail: &str) -> TailRead {
    let mut sig = Sig::None;
    let mut last_assistant = String::new();
    let mut tools: Vec<ToolCall> = vec![];
    for line in out_tail.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        match v["type"].as_str() {
            Some("assistant") => {
                let text = assistant_text(&v);
                if !text.is_empty() {
                    last_assistant = text;
                }
                collect_tool_uses(&v, &mut tools);
                sig = Sig::Activity;
            }
            Some("user") => {
                settle_tool_results(&v, &mut tools);
                sig = Sig::Activity;
            }
            Some("system") => sig = Sig::Activity,
            Some("result") => {
                // The turn is over: nothing can still be in flight, whatever
                // the stream did or didn't say about the last result block.
                for t in tools.iter_mut() {
                    t.running = false;
                }
                sig = Sig::Result {
                    is_error: v["is_error"].as_bool().unwrap_or(false)
                        || v["subtype"].as_str().is_some_and(|s| s != "success"),
                    text: v["result"].as_str().unwrap_or_default().to_string(),
                }
            }
            Some("control_request") => {
                if v["request"]["subtype"] == "can_use_tool" {
                    sig = Sig::Permission {
                        tool: v["request"]["tool_name"].as_str().unwrap_or("tool").to_string(),
                        command: tool_hint(&v["request"]["input"]),
                    };
                } else {
                    sig = Sig::Activity;
                }
            }
            // stream_event, control_response, control_cancel_request, unknown:
            // not a statement about the conversation's position.
            _ => {}
        }
    }
    if tools.len() > TOOL_TAIL_LINES {
        tools.drain(..tools.len() - TOOL_TAIL_LINES);
    }
    TailRead { sig, last_assistant, tools }
}

/// Append the tool_use blocks of one assistant message, oldest first. A call
/// starts out running: the tail is read forwards, so the result that settles
/// it (if any) is still ahead of us.
fn collect_tool_uses(v: &Value, tools: &mut Vec<ToolCall>) {
    let Some(blocks) = v["message"]["content"].as_array() else { return };
    for b in blocks {
        if b["type"] != "tool_use" {
            continue;
        }
        tools.push(ToolCall {
            id: b["id"].as_str().unwrap_or_default().to_string(),
            tool: b["name"].as_str().unwrap_or("tool").to_string(),
            arg: tool_hint(&b["input"]),
            running: true,
        });
    }
}

/// Settle the calls a user message carries results for. A result whose
/// tool_use landed before the window starts has nothing to settle — the id
/// simply doesn't match, and the line is dropped.
fn settle_tool_results(v: &Value, tools: &mut [ToolCall]) {
    let Some(blocks) = v["message"]["content"].as_array() else { return };
    for b in blocks {
        if b["type"] != "tool_result" {
            continue;
        }
        let Some(id) = b["tool_use_id"].as_str() else { continue };
        for t in tools.iter_mut().filter(|t| t.id == id) {
            t.running = false;
        }
    }
}

/// The last non-empty stderr line, verbatim — the error card's headline.
fn last_stderr_line(err_tail: &str) -> Option<String> {
    err_tail.lines().rev().map(str::trim).find(|l| !l.is_empty()).map(str::to_string)
}

/// Derive the state and its detail. Liveness outranks the transcript: a dead
/// process can no longer wait on anyone or work, however its stream ends —
/// only a closing result (finished) or an error survives death, everything
/// else is `exited` ("process gone — transcript kept").
fn derive_state(live: bool, snap: &DirSnapshot, tail: TailRead) -> (&'static str, Value) {
    if live {
        match tail.sig {
            Sig::Permission { tool, command } => (
                "waiting-on-you",
                json!({ "reason": "permission", "tool": tool, "command": command }),
            ),
            Sig::Result { is_error: true, text } => ("error", error_detail(text, snap)),
            Sig::Result { is_error: false, text } => {
                if tail.last_assistant.trim_end().ends_with('?') {
                    (
                        "waiting-on-you",
                        json!({ "reason": "question", "question": clip(&tail.last_assistant, 500) }),
                    )
                } else {
                    let summary = if text.is_empty() { tail.last_assistant } else { text };
                    ("finished", json!({ "summary": clip(&summary, 500) }))
                }
            }
            Sig::Activity | Sig::None => ("working", Value::Null),
        }
    } else {
        match tail.sig {
            Sig::Result { is_error: false, text } => {
                let summary = if text.is_empty() { tail.last_assistant } else { text };
                ("finished", json!({ "summary": clip(&summary, 500) }))
            }
            Sig::Result { is_error: true, text } => ("error", error_detail(text, snap)),
            _ => match last_stderr_line(&snap.err_tail) {
                Some(line) => ("error", json!({ "message": line })),
                None => ("exited", json!({ "note": "process gone — transcript kept" })),
            },
        }
    }
}

/// The error card's message: the result's own text when it has one, else the
/// last stderr line, else a generic note.
fn error_detail(result_text: String, snap: &DirSnapshot) -> Value {
    let message = if !result_text.is_empty() {
        clip(&result_text, 500)
    } else {
        last_stderr_line(&snap.err_tail).unwrap_or_else(|| "agent reported an error".into())
    };
    json!({ "message": message })
}

/// Stamp one agents_list entry with its derived state. Without a snapshot
/// (a host that answered the listing but not the tails) the state is coarse —
/// live is working, dead is exited — and the heartbeat falls back to the
/// stream's mtime, which is the last moment the agent demonstrably wrote.
fn enrich_entry(e: &mut Value, snap: Option<&DirSnapshot>) {
    let live = e["live"].as_bool().unwrap_or(false);
    let mtime = e["mtime"].as_u64().unwrap_or(0);
    let (state, detail, heartbeat, tools) = match snap {
        Some(s) => {
            let tail = read_tail(&s.out_tail);
            let tools = tool_tail_json(&tail.tools);
            let (state, detail) = derive_state(live, s, tail);
            (state, detail, s.heartbeat.unwrap_or(mtime), tools)
        }
        None if live => ("working", Value::Null, mtime, Value::Array(vec![])),
        None => (
            "exited",
            json!({ "note": "process gone — transcript kept" }),
            mtime,
            Value::Array(vec![]),
        ),
    };
    if let Some(o) = e.as_object_mut() {
        o.insert("state".into(), Value::String(state.into()));
        o.insert("stateDetail".into(), detail);
        o.insert("processGone".into(), Value::Bool(!live));
        o.insert("lastHeartbeat".into(), Value::from(heartbeat));
        o.insert("toolTail".into(), tools);
    }
}

/// The tool tail as the card reads it: `[{tool, arg, running}…]`, oldest
/// first. The stream's tool_use ids stay on this side of the wire — the card
/// has no use for them.
fn tool_tail_json(tools: &[ToolCall]) -> Value {
    Value::Array(
        tools
            .iter()
            .map(|t| json!({ "tool": t.tool, "arg": t.arg, "running": t.running }))
            .collect(),
    )
}

// --- snapshots: local dir reads and the SSH tail script ----------------------

/// Read the tail of `path`, at most `cap` bytes, lossily. A missing file is an
/// empty tail — err.log may not exist yet, and absence is not an error here.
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

/// Snapshot one local agent dir for derivation.
fn local_snapshot(dir: &Path) -> Option<DirSnapshot> {
    if !dir.is_dir() {
        return None;
    }
    let heartbeat = std::fs::read_to_string(dir.join("heartbeat"))
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok());
    Some(DirSnapshot {
        out_tail: read_tail_of(&dir.join("out.ndjson"), OUT_TAIL_CAP),
        err_tail: read_tail_of(&dir.join("err.log"), ERR_TAIL_CAP),
        heartbeat,
    })
}

/// The id shape agents.rs enforces, re-checked before an id is interpolated
/// into a shell script here. Same rule, deliberately: anything else must not
/// reach a path expression.
fn safe_id(id: &str) -> bool {
    id.starts_with("ag_")
        && id.len() <= 64
        && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// One script that prints every listed agent's derivation inputs, framed and
/// base64-armored so arbitrary transcript bytes survive the shell round trip:
///   HUT_AGENT <id> / HUT_HB <secs?> / HUT_OUT <b64> / HUT_ERR <b64>
/// `base64` is in POSIX-adjacent coreutils on macOS and Linux both; GNU wraps
/// its output, hence the `tr -d '\n'`.
fn snapshot_script(ids: &[String]) -> String {
    let list = ids.iter().map(|i| crate::agents::q(i)).collect::<Vec<_>>().join(" ");
    format!(
        r#"root="$HOME/.term-hut/agents"
for id in {list}; do
  d="$root/$id"
  [ -d "$d" ] || continue
  printf 'HUT_AGENT %s\n' "$id"
  printf 'HUT_HB %s\n' "$(cat "$d/heartbeat" 2>/dev/null | tr -cd '0-9')"
  printf 'HUT_OUT '
  tail -c {out_cap} "$d/out.ndjson" 2>/dev/null | base64 | tr -d '\n'
  printf '\nHUT_ERR '
  tail -c {err_cap} "$d/err.log" 2>/dev/null | base64 | tr -d '\n'
  printf '\n'
done
"#,
        out_cap = OUT_TAIL_CAP,
        err_cap = ERR_TAIL_CAP,
    )
}

/// Parse snapshot_script output back into per-agent snapshots.
fn parse_snapshots(out: &str) -> HashMap<String, DirSnapshot> {
    fn b64(s: &str) -> String {
        base64::engine::general_purpose::STANDARD
            .decode(s.trim())
            .map(|b| String::from_utf8_lossy(&b).into_owned())
            .unwrap_or_default()
    }
    let mut snaps = HashMap::new();
    let mut current: Option<(String, DirSnapshot)> = None;
    for line in out.lines() {
        if let Some(id) = line.strip_prefix("HUT_AGENT ") {
            if let Some((id, snap)) = current.take() {
                snaps.insert(id, snap);
            }
            current = Some((id.trim().to_string(), DirSnapshot::default()));
        } else if let Some((_, snap)) = current.as_mut() {
            if let Some(hb) = line.strip_prefix("HUT_HB ") {
                snap.heartbeat = hb.trim().parse::<u64>().ok();
            } else if let Some(b) = line.strip_prefix("HUT_OUT ") {
                snap.out_tail = b64(b);
            } else if let Some(b) = line.strip_prefix("HUT_ERR ") {
                snap.err_tail = b64(b);
            }
        }
    }
    if let Some((id, snap)) = current.take() {
        snaps.insert(id, snap);
    }
    snaps
}

// --- production legs ---------------------------------------------------------

/// One host's agents over the real transports. Local and SSH go through
/// `agents_list` — the same function the agents view calls, so the entry shape
/// cannot drift. A peer gets the whole frame forwarded over the paired link
/// (it runs `agents_list` on the machine that owns the dirs); a degraded link
/// falls back to the pairing's bootstrap SSH anchor, the same contract every
/// forwarded command honors.
fn fetch_host(app: &tauri::AppHandle, spec: &HostSpec) -> Result<Vec<Value>, String> {
    match spec.kind {
        HostKind::Local => {
            let mut agents = crate::agents::agents_list(app.state(), None)?;
            let home = std::env::var("HOME").unwrap_or_default();
            for e in &mut agents {
                let snap = e["id"]
                    .as_str()
                    .filter(|id| safe_id(id))
                    .and_then(|id| {
                        local_snapshot(Path::new(&format!("{home}/.term-hut/agents/{id}")))
                    });
                enrich_entry(e, snap.as_ref());
            }
            Ok(agents)
        }
        HostKind::Ssh => {
            let conn: SshConn = serde_json::from_value(spec.conn.clone())
                .map_err(|e| format!("bad ssh conn for {}: {e}", spec.tag))?;
            fetch_ssh(app, &conn)
        }
        HostKind::Peer => {
            let peer_id = spec.conn["id"].as_str().ok_or("peer spec carries no id")?;
            fetch_peer(app, peer_id, &spec.tag)
        }
    }
}

/// One SSH host: the listing, then one bounded exec for the derivation tails.
/// A host that answers the listing but stalls (or errors) on the tails still
/// yields its agents with coarse states — the second exec is an upgrade, not
/// a dependency.
fn fetch_ssh(app: &tauri::AppHandle, conn: &SshConn) -> Result<Vec<Value>, String> {
    let ssh_mgr = app.state::<crate::ssh::SshManager>();
    let mut agents = crate::agents::agents_list(app.state(), Some(conn.clone()))?;
    let ids: Vec<String> = agents
        .iter()
        .filter_map(|e| e["id"].as_str())
        .filter(|id| safe_id(id))
        .map(str::to_string)
        .collect();
    let snaps = if ids.is_empty() {
        HashMap::new()
    } else {
        let cmd = format!("\"$SHELL\" -lc {}", crate::agents::q(&snapshot_script(&ids)));
        match ssh_mgr.exec_deadline(conn, &cmd, SNAPSHOT_TIMEOUT) {
            Ok(Some((out, _, _))) => parse_snapshots(&out),
            _ => HashMap::new(),
        }
    };
    for e in &mut agents {
        let snap = e["id"].as_str().and_then(|id| snaps.get(id));
        enrich_entry(e, snap);
    }
    Ok(agents)
}

/// One paired peer. Preferred: forward `fleet_list {scope:"local"}` — the peer
/// derives its own states from its own dirs and can never recurse into *its*
/// peers. A daemon too old to know the command gets a plain `agents_list`
/// forward (coarse states); a degraded link falls back to the pairing's
/// bootstrap SSH anchor, the same contract every forwarded command honors.
fn fetch_peer(app: &tauri::AppHandle, peer_id: &str, tag: &str) -> Result<Vec<Value>, String> {
    let forwarded = crate::peer::route::forward(
        app,
        peer_id,
        "fleet_list",
        json!({ "scope": "local", "conn": Value::Null }),
    );
    match forwarded {
        Ok(v) => v["agents"]
            .as_array()
            .cloned()
            .ok_or_else(|| format!("{tag}: fleet_list returned no agents array")),
        Err(e) if e.starts_with(crate::peer::route::DEGRADED_PREFIX) => {
            let reason = e
                .strip_prefix(crate::peer::route::DEGRADED_PREFIX)
                .unwrap_or(&e)
                .to_string();
            let ssh = crate::peer::route::ssh_fallback_conn(app, peer_id)
                .map_err(|f| format!("peer unavailable ({reason}); SSH fallback unavailable ({f})"))?;
            let conn: SshConn = serde_json::from_value(ssh)
                .map_err(|f| format!("peer unavailable ({reason}); fallback conn unreadable ({f})"))?;
            fetch_ssh(app, &conn)
        }
        Err(e) if e.contains("unknown command") => {
            // Version skew the healthy way around: the link is fine, the peer
            // just predates fleet_list. Its plain listing still merges, with
            // coarse states.
            let v = crate::peer::route::forward(
                app,
                peer_id,
                "agents_list",
                json!({ "conn": Value::Null }),
            )?;
            let mut agents = v
                .as_array()
                .cloned()
                .ok_or_else(|| format!("{tag}: agents_list returned a non-list"))?;
            for e in &mut agents {
                enrich_entry(e, None);
            }
            Ok(agents)
        }
        Err(e) => Err(e),
    }
}

/// Every host the fleet should ask right now: this machine, every paired peer,
/// and every *live* pooled SSH connection that is not already represented by a
/// peer (its bootstrap anchor). Liveness is read from the pool without
/// dialing — merely opening the fleet view must not become an authentication
/// event on every anchor.
fn enumerate_hosts(app: &tauri::AppHandle) -> Vec<HostSpec> {
    let mut specs = vec![local_spec()];

    let pairings = PairingStore::load()
        .and_then(|s| s.list())
        .unwrap_or_default();
    let anchors = crate::anchors::anchors_load(app.clone()).unwrap_or(Value::Null);
    let claimed = peer_claimed_keys(&pairings, &anchors);
    specs.extend(pairings.iter().map(peer_spec));

    let ssh_mgr = app.state::<crate::ssh::SshManager>();
    let empty = Vec::new();
    let candidates: Vec<SshConn> = anchors["anchors"]
        .as_array()
        .unwrap_or(&empty)
        .iter()
        .filter_map(|a| a.get("connection"))
        .filter(|c| !c.is_null())
        .filter_map(|c| serde_json::from_value::<SshConn>(c.clone()).ok())
        .filter(|c| ssh_mgr.is_live(c))
        .collect();
    specs.extend(ssh_specs_excluding(candidates, &claimed));
    specs
}

// --- command -----------------------------------------------------------------

/// Every agent on every known host, merged and host-tagged — the data behind
/// the fleet palette (⌘⇧A) and the dashboard. Never fails as a whole: a host
/// that won't answer is reported in `hosts` and simply contributes no agents.
///
/// `scope: "local"` restricts the fan-out to this machine — the shape a peer
/// forwards, so two paired machines asking each other can never recurse.
#[tauri::command(async)]
pub fn fleet_list(app: tauri::AppHandle, scope: Option<String>) -> Result<Value, String> {
    let specs = if scope.as_deref() == Some("local") {
        vec![local_spec()]
    } else {
        enumerate_hosts(&app)
    };
    let fetch_app = app.clone();
    let reports = collect(
        specs,
        move |spec| fetch_host(&fetch_app, spec),
        HOST_TIMEOUT,
    );
    Ok(merge(reports))
}

// --- tests -------------------------------------------------------------------

#[cfg(test)]
mod merge_tests {
    use super::*;

    fn agent(id: &str, mtime: u64) -> Value {
        json!({
            "id": id, "live": true, "pid": 4242, "bytes": 10, "mtime": mtime,
            "meta": { "agent_id": id, "label": id },
        })
    }

    fn deck() -> HostSpec {
        ssh_spec(&SshConn { host: "deck.local".into(), user: Some("hutson".into()), port: None })
    }

    fn studio_peer() -> HostSpec {
        peer_spec(&Pairing::new("studio", &"ab".repeat(32), None))
    }

    #[test]
    fn host_tags_speak_the_mockup_vocabulary() {
        assert_eq!(local_spec().tag, "this mac");
        assert_eq!(deck().tag, "ssh deck.local");
        assert_eq!(studio_peer().tag, "studio", "a peer is called by its display name");
        // A pairing with no name falls back to its id rather than an empty tag.
        let anon = peer_spec(&Pairing::new("  ", &"cd".repeat(32), None));
        assert!(anon.tag.starts_with("peer-"), "unnamed pairing tags by id: {}", anon.tag);
    }

    #[test]
    fn merged_list_is_flat_and_every_entry_names_its_host() {
        let reports = vec![
            HostReport { spec: local_spec(), outcome: Ok(vec![agent("ag_a", 30)]) },
            HostReport { spec: deck(), outcome: Ok(vec![agent("ag_b", 10), agent("ag_c", 50)]) },
            HostReport { spec: studio_peer(), outcome: Ok(vec![agent("ag_d", 40)]) },
        ];
        let v = merge(reports);
        let agents = v["agents"].as_array().expect("flat agents array");
        assert_eq!(agents.len(), 4, "one flat list across every host");
        let by_id = |id: &str| {
            agents
                .iter()
                .find(|a| a["id"] == id)
                .unwrap_or_else(|| panic!("no entry {id}"))
        };
        assert_eq!(by_id("ag_a")["host"], "this mac");
        assert_eq!(by_id("ag_a")["hostKind"], "local");
        assert_eq!(by_id("ag_a")["conn"], Value::Null);
        assert_eq!(by_id("ag_b")["host"], "ssh deck.local");
        assert_eq!(by_id("ag_b")["hostKind"], "ssh");
        assert_eq!(by_id("ag_b")["conn"]["host"], "deck.local");
        assert_eq!(by_id("ag_d")["host"], "studio");
        assert_eq!(by_id("ag_d")["hostKind"], "peer");
        assert_eq!(by_id("ag_d")["conn"]["kind"], "peer");
        assert!(agents.iter().all(|a| a["stale"] == false));
        // Newest activity first, across hosts, like agents_list within one.
        let ids: Vec<&str> = agents.iter().filter_map(|a| a["id"].as_str()).collect();
        assert_eq!(ids, vec!["ag_c", "ag_d", "ag_a", "ag_b"]);
    }

    #[test]
    fn re_tagging_overwrites_what_a_peer_said_about_itself() {
        // A peer answering for itself would say `this mac`/`conn:null`; those
        // fields must become OUR name and conn for that host on the way in.
        let mut e = agent("ag_p", 5);
        e["host"] = json!("this mac");
        e["conn"] = Value::Null;
        let spec = studio_peer();
        let tagged = tag_entry(e, &spec, false, 123);
        assert_eq!(tagged["host"], "studio");
        assert_eq!(tagged["conn"]["kind"], "peer");
        assert_eq!(tagged["asOf"], 123);
    }

    #[test]
    fn a_failed_host_never_blocks_or_fails_the_merged_list() {
        // A host name no other test succeeds against: the cache is
        // process-global, and this test is about the no-cache failure path.
        let down_spec =
            ssh_spec(&SshConn { host: "downbox.local".into(), user: None, port: None });
        let reports = vec![
            HostReport { spec: local_spec(), outcome: Ok(vec![agent("ag_a", 1)]) },
            HostReport { spec: down_spec, outcome: Err("dial timed out".into()) },
        ];
        let v = merge(reports);
        assert_eq!(v["agents"].as_array().map(Vec::len), Some(1), "the healthy host answers");
        let hosts = v["hosts"].as_array().expect("hosts");
        assert_eq!(hosts.len(), 2, "the silent host is still reported, not lost");
        let down = hosts.iter().find(|h| h["tag"] == "ssh downbox.local").expect("down row");
        assert_eq!(down["ok"], false);
        assert_eq!(down["error"], "dial timed out");
        let up = hosts.iter().find(|h| h["tag"] == "this mac").expect("local row");
        assert_eq!(up["ok"], true);
    }

    #[test]
    fn ssh_legs_dedupe_and_yield_to_peer_claimed_connections() {
        let deck = SshConn { host: "deck.local".into(), user: Some("hutson".into()), port: None };
        let gpu = SshConn { host: "gpu-box".into(), user: None, port: Some(2222) };
        let claimed: HashSet<String> = [ssh_key(&deck)].into_iter().collect();
        let specs = ssh_specs_excluding(
            vec![deck.clone(), gpu.clone(), gpu.clone(), deck],
            &claimed,
        );
        let tags: Vec<&str> = specs.iter().map(|s| s.tag.as_str()).collect();
        assert_eq!(
            tags,
            vec!["ssh gpu-box"],
            "the peer-claimed host lists once (through its peer), duplicates collapse"
        );
    }

    #[test]
    fn claimed_keys_resolve_pairings_through_the_anchors_doc() {
        let mut p = Pairing::new("studio", &"ef".repeat(32), Some("anchor-9".into()));
        p.id = "peer-ef".into();
        let anchors = json!({ "anchors": [
            { "id": "anchor-9", "connection": { "host": "studio.local", "user": "hutson" } },
            { "id": "anchor-2", "connection": { "host": "other.local" } },
        ]});
        let keys = peer_claimed_keys(&[p], &anchors);
        assert_eq!(keys.len(), 1);
        assert!(keys.contains("hutson@studio.local:0"), "got {keys:?}");
        // A pairing without an anchor, or an anchor without a connection,
        // claims nothing.
        let orphan = Pairing::new("floaty", &"01".repeat(32), Some("gone".into()));
        assert!(peer_claimed_keys(&[orphan], &anchors).is_empty());
    }

    #[test]
    fn collect_bounds_a_wedged_host_and_keeps_the_fast_ones() {
        let specs = vec![local_spec(), deck()];
        let reports = collect(
            specs,
            |spec| {
                if spec.kind == HostKind::Ssh {
                    std::thread::sleep(Duration::from_secs(5));
                }
                Ok(vec![json!({ "id": format!("ag_{}", spec.key), "mtime": 1 })])
            },
            Duration::from_millis(200),
        );
        assert_eq!(reports.len(), 2);
        let local = reports.iter().find(|r| r.spec.kind == HostKind::Local).expect("local");
        assert!(local.outcome.is_ok(), "a fast host answers inside the deadline");
        let ssh = reports.iter().find(|r| r.spec.kind == HostKind::Ssh).expect("ssh");
        let err = ssh.outcome.as_ref().expect_err("the wedged host is bounded");
        assert!(err.contains("did not answer"), "the failure names the timeout: {err}");
    }

    #[test]
    fn hosts_run_in_parallel_not_in_sequence() {
        // Four hosts each taking ~120ms must finish in about one host's time;
        // a serial fan-out would blow well past the shared deadline.
        let specs: Vec<HostSpec> = ["a", "b", "c", "d"]
            .iter()
            .map(|h| ssh_spec(&SshConn { host: (*h).into(), user: None, port: None }))
            .collect();
        let started = std::time::Instant::now();
        let reports = collect(
            specs,
            |_| {
                std::thread::sleep(Duration::from_millis(120));
                Ok(vec![])
            },
            Duration::from_millis(400),
        );
        assert!(reports.iter().all(|r| r.outcome.is_ok()), "all four answer inside the window");
        assert!(
            started.elapsed() < Duration::from_millis(400),
            "the legs overlapped: {:?}",
            started.elapsed()
        );
    }
}

#[cfg(test)]
mod state_tests {
    use super::*;
    use std::path::PathBuf;

    /// A scratch agent dir, unique per test, shaped like agents.rs makes them.
    fn fixture_dir(test: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "hut_fleet_{}_{}_{}",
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

    fn write_out(dir: &Path, lines: &[Value]) {
        let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
        std::fs::write(dir.join("out.ndjson"), text).unwrap();
    }

    fn derive_dir(dir: &Path, live: bool) -> (String, Value) {
        let snap = local_snapshot(dir).expect("fixture dir snapshots");
        let (state, detail) = derive_state(live, &snap, read_tail(&snap.out_tail));
        let _ = std::fs::remove_dir_all(dir);
        (state.to_string(), detail)
    }

    fn assistant(text: &str) -> Value {
        json!({ "type": "assistant", "message": { "role": "assistant",
            "content": [ { "type": "text", "text": text } ] } })
    }

    fn tool_use() -> Value {
        json!({ "type": "assistant", "message": { "role": "assistant",
            "content": [ { "type": "tool_use", "name": "Bash",
                           "input": { "command": "git log --oneline" } } ] } })
    }

    fn result_ok(text: &str) -> Value {
        json!({ "type": "result", "subtype": "success", "is_error": false, "result": text })
    }

    // --- the tool tail the card's activity window draws ---------------------

    fn tool_call(id: &str, name: &str, cmd: &str) -> Value {
        json!({ "type": "assistant", "message": { "role": "assistant",
            "content": [ { "type": "tool_use", "id": id, "name": name,
                           "input": { "command": cmd } } ] } })
    }

    fn tool_done(id: &str) -> Value {
        json!({ "type": "user", "message": { "role": "user",
            "content": [ { "type": "tool_result", "tool_use_id": id, "content": "ok" } ] } })
    }

    #[test]
    fn the_tool_tail_carries_the_gist_of_each_call_and_marks_the_unsettled_one() {
        let lines = [tool_call("t1", "Bash", "cargo test"), tool_done("t1"),
                     tool_call("t2", "Bash", "cargo clippy")];
        let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
        let tail = read_tail(&text);
        assert_eq!(tail.tools.len(), 2);
        assert_eq!(tail.tools[0].tool, "Bash");
        assert_eq!(tail.tools[0].arg, "cargo test");
        assert!(!tail.tools[0].running, "a settled call is not running");
        assert!(tail.tools[1].running, "the call with no result is still in flight");
    }

    #[test]
    fn a_closing_result_settles_every_call_and_the_tail_keeps_only_the_last_five() {
        let mut lines: Vec<Value> =
            (0..8).map(|i| tool_call(&format!("t{i}"), "Read", &format!("f{i}.rs"))).collect();
        lines.push(result_ok("done"));
        let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
        let tail = read_tail(&text);
        assert_eq!(tail.tools.len(), TOOL_TAIL_LINES);
        assert_eq!(tail.tools[0].arg, "f3.rs", "oldest lines slide out the top");
        assert!(tail.tools.iter().all(|t| !t.running), "a finished turn has nothing in flight");
    }

    #[test]
    fn an_entry_without_a_snapshot_still_carries_an_empty_tool_tail() {
        let mut e = json!({ "id": "ag_x", "live": true, "mtime": 5 });
        enrich_entry(&mut e, None);
        assert_eq!(e["toolTail"], json!([]), "the card reads toolTail unconditionally");
    }

    // --- the five states, from fixture dirs ---------------------------------

    #[test]
    fn mid_turn_activity_is_working() {
        let d = fixture_dir("working");
        write_out(&d, &[
            json!({ "type": "system", "subtype": "init", "session_id": "s1" }),
            assistant("Reading the release history first."),
            tool_use(),
            json!({ "type": "user", "message": { "role": "user",
                "content": [ { "type": "tool_result", "content": "ok" } ] } }),
        ]);
        let (state, detail) = derive_dir(&d, true);
        assert_eq!(state, "working");
        assert_eq!(detail, Value::Null);
    }

    #[test]
    fn an_unanswered_permission_request_is_waiting_on_you_with_tool_and_command() {
        let d = fixture_dir("perm");
        write_out(&d, &[
            assistant("Applying the migration next."),
            json!({ "type": "control_request", "request_id": 7, "request": {
                "subtype": "can_use_tool", "tool_name": "Bash",
                "input": { "command": "cargo sqlx migrate run" } } }),
        ]);
        let (state, detail) = derive_dir(&d, true);
        assert_eq!(state, "waiting-on-you");
        assert_eq!(detail["reason"], "permission");
        // The palette sub-row composes exactly these two fields:
        // "Bash cargo sqlx migrate run is waiting for permission".
        assert_eq!(detail["tool"], "Bash");
        assert_eq!(detail["command"], "cargo sqlx migrate run");
    }

    #[test]
    fn an_answered_permission_request_is_no_longer_waiting() {
        // The answer rides stdin (invisible here), but the tool's execution is
        // not: any activity after the request means it was dealt with.
        let d = fixture_dir("perm_answered");
        write_out(&d, &[
            json!({ "type": "control_request", "request_id": 7, "request": {
                "subtype": "can_use_tool", "tool_name": "Bash",
                "input": { "command": "cargo sqlx migrate run" } } }),
            json!({ "type": "user", "message": { "role": "user",
                "content": [ { "type": "tool_result", "content": "20 rows" } ] } }),
        ]);
        let (state, _) = derive_dir(&d, true);
        assert_eq!(state, "working");
    }

    #[test]
    fn a_closing_question_is_waiting_on_you_as_a_question() {
        let d = fixture_dir("question");
        let q = "Rotate the prod-shaped fixtures too, or staging only?";
        write_out(&d, &[assistant(q), result_ok(q)]);
        let (state, detail) = derive_dir(&d, true);
        assert_eq!(state, "waiting-on-you");
        assert_eq!(detail["reason"], "question");
        assert_eq!(detail["question"], q);
    }

    #[test]
    fn a_closing_summary_is_finished() {
        let d = fixture_dir("finished");
        let summary = "Deduped the overnight crash reports into 3 findings.";
        write_out(&d, &[assistant(summary), result_ok(summary)]);
        let (state, detail) = derive_dir(&d, true);
        assert_eq!(state, "finished");
        assert_eq!(detail["summary"], summary);
    }

    #[test]
    fn an_error_result_is_error_with_its_text() {
        let d = fixture_dir("err_result");
        write_out(&d, &[
            assistant("Running shard 3."),
            json!({ "type": "result", "subtype": "error_during_execution",
                    "is_error": true, "result": "stopped on an error in shard 3" }),
        ]);
        let (state, detail) = derive_dir(&d, true);
        assert_eq!(state, "error");
        assert_eq!(detail["message"], "stopped on an error in shard 3");
    }

    #[test]
    fn a_dead_agent_with_stderr_is_error_with_the_last_line_verbatim() {
        let d = fixture_dir("err_stderr");
        write_out(&d, &[assistant("Launching the eval."), tool_use()]);
        std::fs::write(
            d.join("err.log"),
            "warning: something benign\nCUDA error: out of memory (allocating 4.2 GiB on device 0)\n",
        )
        .unwrap();
        let (state, detail) = derive_dir(&d, false);
        assert_eq!(state, "error");
        assert_eq!(
            detail["message"],
            "CUDA error: out of memory (allocating 4.2 GiB on device 0)",
            "the last stderr line, verbatim"
        );
    }

    #[test]
    fn a_dead_agent_with_a_clean_transcript_is_exited_not_alarming() {
        let d = fixture_dir("exited");
        write_out(&d, &[assistant("Editing the webhooks guide."), tool_use()]);
        let (state, detail) = derive_dir(&d, false);
        assert_eq!(state, "exited");
        assert_eq!(detail["note"], "process gone — transcript kept");
    }

    #[test]
    fn a_dead_agent_that_finished_stays_finished() {
        // The process exiting after its closing summary is the happy path of
        // a one-shot agent, not an "exited" alarm.
        let d = fixture_dir("dead_finished");
        write_out(&d, &[result_ok("All 41 files triaged.")]);
        let (state, detail) = derive_dir(&d, false);
        assert_eq!(state, "finished");
        assert_eq!(detail["summary"], "All 41 files triaged.");
    }

    #[test]
    fn a_dead_agent_cannot_be_waiting_on_you() {
        // A pending permission on a dead process can never be answered;
        // showing "waiting on you" would invite a click that goes nowhere.
        let d = fixture_dir("dead_perm");
        write_out(&d, &[
            json!({ "type": "control_request", "request_id": 3, "request": {
                "subtype": "can_use_tool", "tool_name": "Bash",
                "input": { "command": "rm -rf build" } } }),
        ]);
        let (state, _) = derive_dir(&d, false);
        assert_eq!(state, "exited");
    }

    // --- robustness ----------------------------------------------------------

    #[test]
    fn a_reattach_control_response_does_not_flip_finished_back_to_working() {
        // Re-attaching sends initialize; the CLI's control_response ack lands
        // in out.ndjson AFTER the closing result. It is not conversation.
        let d = fixture_dir("ctrl_resp");
        write_out(&d, &[
            result_ok("Done."),
            json!({ "type": "control_response", "response": {
                "subtype": "success", "request_id": 1, "response": {} } }),
        ]);
        let (state, _) = derive_dir(&d, true);
        assert_eq!(state, "finished");
    }

    #[test]
    fn a_tail_cut_mid_line_still_derives() {
        let d = fixture_dir("cut");
        let mut text = String::from(r#"ge","content":[{"type":"text","te"#);
        text.push('\n');
        text.push_str(&format!("{}\n", result_ok("Survived the cut.")));
        std::fs::write(d.join("out.ndjson"), text).unwrap();
        let (state, detail) = derive_dir(&d, true);
        assert_eq!(state, "finished");
        assert_eq!(detail["summary"], "Survived the cut.");
    }

    #[test]
    fn an_empty_or_missing_stream_is_working_while_live() {
        // Freshly spawned: the dir exists, out.ndjson is empty.
        let d = fixture_dir("fresh");
        std::fs::write(d.join("out.ndjson"), "").unwrap();
        let (state, _) = derive_dir(&d, true);
        assert_eq!(state, "working");
    }

    #[test]
    fn permission_hint_falls_back_through_the_tool_input_keys() {
        assert_eq!(tool_hint(&json!({ "command": "cargo test" })), "cargo test");
        assert_eq!(tool_hint(&json!({ "file_path": "src/main.rs" })), "src/main.rs");
        assert_eq!(tool_hint(&json!({ "questions": [] })), "", "unknown shapes stay empty");
    }

    // --- heartbeat liveness ---------------------------------------------------

    #[test]
    fn the_heartbeat_file_wins_and_mtime_is_the_fallback() {
        let d = fixture_dir("hb");
        write_out(&d, &[assistant("hi")]);
        std::fs::write(d.join("heartbeat"), "1755300000\n").unwrap();
        let snap = local_snapshot(&d).expect("snapshot");
        assert_eq!(snap.heartbeat, Some(1755300000));

        let mut e = json!({ "id": "ag_hb", "live": false, "mtime": 1700000000 });
        enrich_entry(&mut e, Some(&snap));
        assert_eq!(e["lastHeartbeat"], 1755300000, "the recorded heartbeat wins");
        assert_eq!(e["processGone"], true);

        let mut e2 = json!({ "id": "ag_hb2", "live": true, "mtime": 1700000000 });
        let no_hb = DirSnapshot { heartbeat: None, ..local_snapshot(&d).unwrap() };
        enrich_entry(&mut e2, Some(&no_hb));
        let _ = std::fs::remove_dir_all(&d);
        assert_eq!(e2["lastHeartbeat"], 1700000000, "no heartbeat file: the stream's mtime");
        assert_eq!(e2["processGone"], false);
    }

    #[test]
    fn coarse_enrichment_without_a_snapshot_maps_liveness_only() {
        let mut live = json!({ "id": "ag_c1", "live": true, "mtime": 5 });
        enrich_entry(&mut live, None);
        assert_eq!(live["state"], "working");
        assert_eq!(live["stateDetail"], Value::Null);

        let mut dead = json!({ "id": "ag_c2", "live": false, "mtime": 5 });
        enrich_entry(&mut dead, None);
        assert_eq!(dead["state"], "exited");
        assert_eq!(dead["stateDetail"]["note"], "process gone — transcript kept");
        assert_eq!(dead["lastHeartbeat"], 5);
    }

    // --- the SSH snapshot round trip -----------------------------------------

    #[test]
    fn the_snapshot_script_round_trips_through_a_real_shell() {
        // Run the actual script under a scratch $HOME, exactly as the SSH leg
        // would on the remote, and parse what comes back.
        let home = fixture_dir("script_home");
        let d = home.join(".term-hut/agents/ag_rt1");
        std::fs::create_dir_all(&d).unwrap();
        write_out(&d, &[result_ok("Round-tripped — naïve UTF-8 too. ✓")]);
        std::fs::write(d.join("err.log"), "boom: last line\n").unwrap();
        std::fs::write(d.join("heartbeat"), "1755301234\n").unwrap();

        let out = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(snapshot_script(&["ag_rt1".into(), "ag_missing".into()]))
            .env("HOME", &home)
            .output()
            .expect("run snapshot script");
        let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
        let snaps = parse_snapshots(&stdout);
        let _ = std::fs::remove_dir_all(&home);

        assert_eq!(snaps.len(), 1, "a missing dir contributes nothing: {stdout:?}");
        let snap = snaps.get("ag_rt1").expect("ag_rt1 snapshot");
        assert_eq!(snap.heartbeat, Some(1755301234));
        assert_eq!(last_stderr_line(&snap.err_tail).as_deref(), Some("boom: last line"));
        let (state, detail) = derive_state(false, snap, read_tail(&snap.out_tail));
        assert_eq!(state, "finished");
        assert_eq!(detail["summary"], "Round-tripped — naïve UTF-8 too. ✓");
    }

    #[test]
    fn only_safe_ids_reach_the_script() {
        assert!(safe_id("ag_x2c81mfq0d"));
        assert!(!safe_id("ag_$(reboot)"));
        assert!(!safe_id("notagent"));
        assert!(!safe_id(&format!("ag_{}", "a".repeat(80))));
    }
}

#[cfg(test)]
mod stale_tests {
    use super::*;

    // The cache is process-global and the test binary is parallel: every test
    // here fans out against host names no other test uses.

    fn agent(id: &str, mtime: u64) -> Value {
        json!({ "id": id, "live": true, "pid": 1, "bytes": 2, "mtime": mtime,
                "meta": { "agent_id": id } })
    }

    fn host(name: &str) -> HostSpec {
        ssh_spec(&SshConn { host: name.into(), user: Some("hutson".into()), port: None })
    }

    #[test]
    fn an_unreachable_host_serves_its_last_known_agents_tagged_stale() {
        let spec = host("stale-one.local");

        // Round 1: the host answers; the merge records its snapshot.
        let fresh = merge(vec![HostReport {
            spec: spec.clone(),
            outcome: Ok(vec![agent("ag_s1", 100), agent("ag_s2", 90)]),
        }]);
        assert!(fresh["agents"].as_array().unwrap().iter().all(|a| a["stale"] == false));
        let fresh_as_of = fresh["agents"][0]["asOf"].as_u64().expect("asOf stamped");

        // Round 2: the host is gone. Its agents must still be there — dimmed,
        // never an error.
        let v = merge(vec![HostReport {
            spec: spec.clone(),
            outcome: Err("stale-one.local did not answer within 10s".into()),
        }]);
        let agents = v["agents"].as_array().expect("merged list still produced");
        assert_eq!(agents.len(), 2, "last-known entries are served, not dropped");
        for a in agents {
            assert_eq!(a["stale"], true, "every served entry is tagged for dimming: {a}");
            assert_eq!(a["host"], "ssh stale-one.local");
            assert_eq!(
                a["asOf"].as_u64(),
                Some(fresh_as_of),
                "asOf says when last-known was actually known"
            );
        }
        let h = &v["hosts"][0];
        assert_eq!(h["ok"], false);
        assert_eq!(h["stale"], true);
        assert!(
            h["error"].as_str().unwrap_or_default().contains("did not answer"),
            "the reason is reported, quietly, on the host row: {h}"
        );
    }

    #[test]
    fn an_unreachable_host_with_no_history_is_silent_not_an_error() {
        let spec = host("never-seen.local");
        let v = merge(vec![HostReport {
            spec,
            outcome: Err("connection refused".into()),
        }]);
        assert_eq!(v["agents"].as_array().map(Vec::len), Some(0));
        let h = &v["hosts"][0];
        assert_eq!(h["ok"], false);
        assert_eq!(h["stale"], false, "nothing cached means nothing to dim");
        assert_eq!(h["asOf"], Value::Null);
    }

    #[test]
    fn a_recovered_host_replaces_its_snapshot_and_sheds_the_stale_tag() {
        let spec = host("flappy.local");
        let _ = merge(vec![HostReport {
            spec: spec.clone(),
            outcome: Ok(vec![agent("ag_old", 10)]),
        }]);
        let _ = merge(vec![HostReport {
            spec: spec.clone(),
            outcome: Err("asleep".into()),
        }]);
        // The host wakes with a different roster; the fresh answer wins whole.
        let v = merge(vec![HostReport {
            spec: spec.clone(),
            outcome: Ok(vec![agent("ag_new", 20)]),
        }]);
        let agents = v["agents"].as_array().unwrap();
        assert_eq!(agents.len(), 1);
        assert_eq!(agents[0]["id"], "ag_new");
        assert_eq!(agents[0]["stale"], false);
        // …and the next failure serves the NEW snapshot, not the old one.
        let v = merge(vec![HostReport { spec, outcome: Err("asleep again".into()) }]);
        let agents = v["agents"].as_array().unwrap();
        assert_eq!(agents.len(), 1);
        assert_eq!(agents[0]["id"], "ag_new", "last-known means the latest success");
        assert_eq!(agents[0]["stale"], true);
    }

    #[test]
    fn one_dead_host_dims_only_itself_in_a_mixed_fleet() {
        let up = host("mixed-up.local");
        let down = host("mixed-down.local");
        let _ = merge(vec![HostReport {
            spec: down.clone(),
            outcome: Ok(vec![agent("ag_d", 50)]),
        }]);

        let v = merge(vec![
            HostReport { spec: up, outcome: Ok(vec![agent("ag_u", 99)]) },
            HostReport { spec: down, outcome: Err("powered off".into()) },
        ]);
        let agents = v["agents"].as_array().unwrap();
        assert_eq!(agents.len(), 2, "the merged list carries both hosts");
        let by_id = |id: &str| agents.iter().find(|a| a["id"] == id).expect(id);
        assert_eq!(by_id("ag_u")["stale"], false, "the live host is untouched");
        assert_eq!(by_id("ag_d")["stale"], true, "only the dead host's entries dim");
    }

    #[test]
    fn the_whole_fan_out_stays_bounded_and_stale_through_collect() {
        // End to end through the seam: a host that hangs past the deadline is
        // cut off by collect and served from cache by merge — the acceptance
        // path of an unreachable host, minus only the real transport.
        let spec = host("wedged.local");
        let _ = merge(vec![HostReport {
            spec: spec.clone(),
            outcome: Ok(vec![agent("ag_w", 7)]),
        }]);

        let reports = collect(
            vec![spec],
            |_| {
                std::thread::sleep(Duration::from_secs(5));
                Ok(vec![])
            },
            Duration::from_millis(150),
        );
        let v = merge(reports);
        let agents = v["agents"].as_array().unwrap();
        assert_eq!(agents.len(), 1, "the wedged host serves last-known");
        assert_eq!(agents[0]["id"], "ag_w");
        assert_eq!(agents[0]["stale"], true);
        assert_eq!(v["hosts"][0]["ok"], false);
    }
}
