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

use std::collections::HashSet;
use std::sync::mpsc;
use std::time::Duration;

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

// --- merge -------------------------------------------------------------------

/// Stamp one agents_list entry with its host's identity. Overwrites any
/// same-named fields the entry arrived with: a peer answering for itself says
/// `this mac`, and re-tagging is what turns that into *our* name for it.
fn tag_entry(mut e: Value, spec: &HostSpec, as_of: u64) -> Value {
    if let Some(o) = e.as_object_mut() {
        o.insert("host".into(), Value::String(spec.tag.clone()));
        o.insert("hostKind".into(), serde_json::to_value(spec.kind).unwrap_or(Value::Null));
        o.insert("hostKey".into(), Value::String(spec.key.clone()));
        o.insert("conn".into(), spec.conn.clone());
        o.insert("stale".into(), Value::Bool(false));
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
fn merge(reports: Vec<HostReport>) -> Value {
    let now = now_secs();
    let mut hosts = Vec::new();
    let mut agents = Vec::new();
    for report in reports {
        let spec = report.spec;
        match report.outcome {
            Ok(list) => {
                hosts.push(json!({
                    "key": spec.key, "tag": spec.tag, "kind": spec.kind,
                    "conn": spec.conn, "ok": true, "stale": false,
                    "error": Value::Null, "asOf": now,
                }));
                agents.extend(list.into_iter().map(|e| tag_entry(e, &spec, now)));
            }
            Err(why) => {
                hosts.push(json!({
                    "key": spec.key, "tag": spec.tag, "kind": spec.kind,
                    "conn": spec.conn, "ok": false, "stale": false,
                    "error": why, "asOf": Value::Null,
                }));
            }
        }
    }
    agents.sort_by_key(|a| std::cmp::Reverse(a["mtime"].as_u64().unwrap_or(0)));
    json!({ "hosts": hosts, "agents": agents })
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
        HostKind::Local => crate::agents::agents_list(app.state(), None),
        HostKind::Ssh => {
            let conn: SshConn = serde_json::from_value(spec.conn.clone())
                .map_err(|e| format!("bad ssh conn for {}: {e}", spec.tag))?;
            crate::agents::agents_list(app.state(), Some(conn))
        }
        HostKind::Peer => {
            let peer_id = spec.conn["id"].as_str().ok_or("peer spec carries no id")?;
            fetch_peer(app, peer_id, &spec.tag)
        }
    }
}

/// Forward `agents_list` to a paired peer; on a degraded link, run the same
/// command over the pairing's bootstrap SSH anchor instead — the fleet must
/// keep seeing that machine's agents across a version-skewed upgrade.
fn fetch_peer(app: &tauri::AppHandle, peer_id: &str, tag: &str) -> Result<Vec<Value>, String> {
    let forwarded =
        crate::peer::route::forward(app, peer_id, "agents_list", json!({ "conn": Value::Null }));
    match forwarded {
        Ok(v) => v
            .as_array()
            .cloned()
            .ok_or_else(|| format!("{tag}: agents_list returned a non-list")),
        Err(e) if e.starts_with(crate::peer::route::DEGRADED_PREFIX) => {
            let reason = e
                .strip_prefix(crate::peer::route::DEGRADED_PREFIX)
                .unwrap_or(&e)
                .to_string();
            let ssh = crate::peer::route::ssh_fallback_conn(app, peer_id)
                .map_err(|f| format!("peer unavailable ({reason}); SSH fallback unavailable ({f})"))?;
            let conn: SshConn = serde_json::from_value(ssh)
                .map_err(|f| format!("peer unavailable ({reason}); fallback conn unreadable ({f})"))?;
            crate::agents::agents_list(app.state(), Some(conn))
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
        let tagged = tag_entry(e, &spec, 123);
        assert_eq!(tagged["host"], "studio");
        assert_eq!(tagged["conn"]["kind"], "peer");
        assert_eq!(tagged["asOf"], 123);
    }

    #[test]
    fn a_failed_host_never_blocks_or_fails_the_merged_list() {
        let reports = vec![
            HostReport { spec: local_spec(), outcome: Ok(vec![agent("ag_a", 1)]) },
            HostReport { spec: deck(), outcome: Err("dial timed out".into()) },
        ];
        let v = merge(reports);
        assert_eq!(v["agents"].as_array().map(Vec::len), Some(1), "the healthy host answers");
        let hosts = v["hosts"].as_array().expect("hosts");
        assert_eq!(hosts.len(), 2, "the silent host is still reported, not lost");
        let down = hosts.iter().find(|h| h["tag"] == "ssh deck.local").expect("deck row");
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
