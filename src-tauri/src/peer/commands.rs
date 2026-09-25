// The command surface over the pairing machinery: what a client calls to see
// the devices it trusts, to open a pairing window, to pair, and to revoke.
//
// Everything here is *device*-shaped. An earlier version of this file was
// workspace-shaped — pairing was offered from a workspace's SSH dialog, gated
// on that connection being live, and recorded the anchor it came from — which
// made "pair with my other machine" impossible to express without first
// building an SSH connection to it. Pairing is between two machines; a
// workspace is something you open *after* you have one.
//
// The protocol itself lives in `peer::invite`. This module is the thin layer
// that turns it into commands, plus the paired-device table and the poller that
// keeps its liveness honest.

use std::sync::OnceLock;

use serde::Serialize;

use tauri::AppHandle;

use hut_proto::{Kind, RemoteError, Stage};

use crate::peer::invite::{Outcome, SessionView};
use crate::peer::transport::PeerConn;
use crate::peer::{normalize_fingerprint, PairingStore};

/// The UI's device rows are re-fetched on this event; nothing else refreshes
/// them, so every path that changes a pairing or its liveness fires it.
const CHANGED_EVENT: &str = "peer://changed";

/// How often the liveness poller re-derives online/degraded. A device going
/// away is not an event we can subscribe to (mDNS expiry and a session's
/// refused handshake are both discovered lazily), so the rows are refreshed from a cheap snapshot
/// diff rather than left stale for the life of the window.
const WATCH_INTERVAL_SECS: u64 = 10;

// --- `th peer identity` -----------------------------------------------------

/// What this daemon says about itself, for a human running `th peer identity`
/// and for anything that needs our fingerprint without loading the identity
/// module itself.
#[derive(serde::Deserialize, serde::Serialize, Clone, Debug, PartialEq, Eq)]
pub struct LocalProbe {
    pub fingerprint: String,
    /// Where the RPC listener is, or 0 when there isn't one. Answering with the
    /// constant unconditionally would be a lie a peer can only discover by
    /// timing out.
    pub port: u16,
    pub version: String,
    pub hostname: String,
}

/// `th peer identity --json`. One line of compact JSON — `to_string`, never
/// `to_string_pretty`, since a caller takes the last non-empty line of stdout.
pub fn identity_json() -> Result<String, String> {
    let identity = crate::peer::identity::load_or_create()?;
    serde_json::to_string(&LocalProbe {
        fingerprint: identity.fingerprint().to_string(),
        port: peer_listener_port(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        hostname: hostname(),
    })
    .map_err(|e| e.to_string())
}

fn peer_listener_port() -> u16 {
    let port = crate::web::peer_port();
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    match std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(300)) {
        Ok(_) => port,
        Err(_) => 0,
    }
}

pub fn hostname() -> String {
    std::process::Command::new("hostname")
        .arg("-s")
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "term.hut".into())
}

// --- the device table --------------------------------------------------------

/// One paired device. Timestamps are Unix **seconds**, the unit `store.rs`
/// persists — not milliseconds, not ISO-8601.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PeerRow {
    id: String,
    display_name: String,
    fingerprint: String,
    paired_at: u64,
    last_seen: u64,
    /// Advertising itself on the subnet right now (mDNS), or reachable at the
    /// address it was paired at. Either way: commands sent to it will run.
    online: bool,
    /// The device's hut-server session can't carry commands — it ended on a
    /// handshake the device refused (a protocol mismatch, another certificate)
    /// — and the fix is on a machine, not in retrying. Distinct from offline,
    /// because the two have different answers.
    degraded: bool,
    /// The reason behind `degraded`, so the row can say the version to update
    /// rather than the word "degraded".
    degraded_reason: Option<String>,
    /// Where it was last reached. Display and last-resort dialing only — mDNS
    /// is the authority whenever it has an answer.
    address: Option<String>,
}

/// A device seen on the subnet that we have *not* paired with. The pane's
/// other half: these are what a "Pair" button acts on.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredDevice {
    name: String,
    host: String,
    /// Advertised in the mDNS TXT record. Never trusted for anything — it is a
    /// hint that lets the pane hide devices already paired, and the pairing
    /// handshake re-learns the real one from the TLS session.
    fingerprint: String,
}

fn rows(app: &AppHandle) -> Result<Vec<PeerRow>, String> {
    Ok(PairingStore::load()?
        .list()?
        .into_iter()
        .map(|p| {
            let degraded_reason = crate::peer::transport::started_sessions()
                .and_then(|sessions| degraded_reason(&sessions.state(&PeerConn { id: p.id.clone() })));
            PeerRow {
                online: crate::workspace::peer_addr_for_fingerprint(app, &p.fingerprint).is_some()
                    || reachable_at(p.address.as_deref()),
                degraded: degraded_reason.is_some(),
                degraded_reason,
                id: p.id,
                display_name: p.display_name,
                fingerprint: p.fingerprint,
                paired_at: p.paired_at,
                last_seen: p.last_seen,
                address: p.address,
            }
        })
        .collect())
}

/// Why the device's hut-server session can't carry commands, from its
/// `remote_state`, if the fix is on a machine rather than in retrying: the
/// session ended on a handshake the device refused (another peer protocol,
/// or a certificate other than the paired one), whose detail names what to
/// update or re-pair. A device that is merely offline or asleep is
/// `online: false`, not degraded.
fn degraded_reason(state: &serde_json::Value) -> Option<String> {
    let error: RemoteError = serde_json::from_value(state.get("error")?.clone()).ok()?;
    (error.stage == Stage::Handshake && error.kind == Kind::Fixable).then_some(error.detail)
}

/// How long a row's address probe may take. Short on purpose: this runs per
/// offline device on the liveness poller, and a device that needs longer than
/// this to answer a TCP SYN is not one commands will reach in time either.
const REACH_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(300);

/// The second half of `online`, and the half that was missing: is the peer RPC
/// port answering at the address this device was paired at?
///
/// `PeerRow::online` has always been documented as "advertising itself on the
/// subnet right now (mDNS), **or** reachable at the address it was paired at",
/// but only the mDNS half was implemented — so a device on a tailnet or a VPN,
/// exactly where `peer_pair_start` invites you to type an address because
/// multicast never arrives, could be pairable, dialable and perfectly healthy
/// and still read offline forever.
///
/// mDNS stays the authority: this is only consulted when it has no answer.
/// A bare connect is the whole test — whether the link is *usable* is what the
/// mTLS handshake decides and what `degraded` already reports.
fn reachable_at(address: Option<&str>) -> bool {
    use std::net::ToSocketAddrs;
    let Some((host, port)) = address.and_then(crate::peer::store::rpc_endpoint) else { return false };
    let Ok(candidates) = (host.as_str(), port).to_socket_addrs() else {
        return false;
    };
    candidates.take(4).any(|sa| std::net::TcpStream::connect_timeout(&sa, REACH_TIMEOUT).is_ok())
}

/// Tell every client the device table changed. Goes through `web::emit_all` so
/// a serve-web browser hears it on the same footing as the GUI webview.
pub fn announce_change(app: &AppHandle) {
    if let Ok(list) = rows(app) {
        crate::web::emit_all(app, CHANGED_EVENT, list);
    }
}

/// Start the one liveness poller, on first use. Pair/unpair announce
/// themselves, but online/degraded change on their own — a machine sleeps, a
/// version skew makes the link unusable — and without this the rows would keep
/// whatever marker they were drawn with at launch.
///
/// Started lazily from `peer_list` rather than at boot: an install with no
/// pairings never calls it, and the poller costs nothing until the first client
/// asks for the table.
fn watch_liveness(app: &AppHandle) {
    // Nothing ticks while pairing is off. This poller probes every offline
    // device's address on a timer and broadcasts the result to every client;
    // an experiment that is switched off must not do that even once.
    if !crate::peer::gate::enabled() {
        return;
    }
    static STARTED: OnceLock<()> = OnceLock::new();
    if STARTED.set(()).is_err() {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let mut last: Option<Vec<PeerRow>> = None;
        loop {
            std::thread::sleep(std::time::Duration::from_secs(WATCH_INTERVAL_SECS));
            // Re-checked every tick, not just at start: switching the
            // experiment off mid-session has to stop the probing, and this
            // thread outlives the toggle.
            if !crate::peer::gate::enabled() {
                continue;
            }
            let Ok(now) = rows(&app) else { continue };
            // Diff before emitting: a row repaint is cheap, but waking every
            // browser client every ten seconds forever is not.
            if last.as_ref() != Some(&now) {
                crate::web::emit_all(&app, CHANGED_EVENT, now.clone());
                last = Some(now);
            }
        }
    });
}

// --- Tauri commands ----------------------------------------------------------

/// The paired devices, with live status folded in.
#[tauri::command(async)]
pub fn peer_list(app: AppHandle) -> Result<Vec<PeerRow>, String> {
    watch_liveness(&app);
    rows(&app)
}

/// Devices advertising themselves on this subnet that we have not paired with,
/// and which are not this machine.
///
/// Self-exclusion is by fingerprint, not by address: a machine sees its own
/// advertisement, and an address comparison would miss it on every host with
/// more than one interface — which is every host on a VPN.
#[tauri::command(async)]
pub fn peer_discovered(app: AppHandle) -> Result<Vec<DiscoveredDevice>, String> {
    let mine = crate::peer::identity::load_or_create().map(|i| normalize_fingerprint(i.fingerprint()));
    let paired: Vec<String> = PairingStore::load()
        .and_then(|s| s.fingerprints())
        .unwrap_or_default()
        .iter()
        .map(|f| normalize_fingerprint(f))
        .collect();
    let hidden = dismissed();

    let mut out: Vec<DiscoveredDevice> = crate::workspace::discovered(&app)
        .into_iter()
        .filter_map(|p| {
            let fingerprint = normalize_fingerprint(p["fingerprint"].as_str().unwrap_or_default());
            // No fingerprint means an instance too old to have a device
            // identity. It cannot be paired with, so listing it would be an
            // offer we cannot honour.
            if fingerprint.is_empty() {
                return None;
            }
            if mine.as_deref() == Ok(fingerprint.as_str())
                || paired.contains(&fingerprint)
                || hidden.contains(&fingerprint)
            {
                return None;
            }
            Some(DiscoveredDevice {
                name: p["name"].as_str().unwrap_or_default().to_string(),
                host: p["ip"].as_str().unwrap_or_default().to_string(),
                fingerprint,
            })
        })
        .collect();
    // One row per *device*. dedup only removes adjacent duplicates, so the
    // grouping key has to be what the dedup compares — sorting by name and
    // deduping by fingerprint left a multi-homed device on the list twice
    // whenever its two records carried different names. Fingerprint first,
    // then name for the display order.
    out.sort_by(|a, b| a.fingerprint.cmp(&b.fingerprint));
    out.dedup_by(|a, b| a.fingerprint == b.fingerprint);
    out.sort_by(|a, b| a.name.cmp(&b.name).then_with(|| a.host.cmp(&b.host)));
    Ok(out)
}

// --- the experiment switch ---------------------------------------------------

/// Is pairing switched on? Read by the frontend at boot so its checkbox and
/// the daemon's behaviour cannot disagree about a subsystem the user thinks
/// they turned off.
#[tauri::command(async)]
pub fn pairing_enabled() -> bool {
    crate::peer::gate::enabled()
}

/// Switch pairing on or off.
///
/// Turning it ON starts the subsystem immediately — presence and the peer
/// listener — so the pane it reveals is not lying about being usable. Turning
/// it OFF stops everything that ticks (the liveness poller checks the flag on
/// every pass) and withdraws this machine's advertisement; a listener already
/// bound stays bound until the next launch, which accepts nothing once the
/// pairing store is the only thing that could authorise a peer.
#[tauri::command(async)]
pub fn pairing_set_enabled(app: AppHandle, enabled: bool) -> Result<(), String> {
    crate::peer::gate::set_enabled(enabled)?;
    if enabled {
        let opts = crate::cli::WebOpts::default_for_forwarded(&[]);
        crate::workspace::start_device_presence(&app, &opts);
        crate::web::ensure_peer_listener(&app);
    } else {
        crate::workspace::stop_device_presence(&app);
    }
    announce_change(&app);
    Ok(())
}

// --- dismissed discoveries ---------------------------------------------------

/// Where the dismissed-fingerprint list lives. Beside the pairings, because it
/// is the same kind of fact: a standing decision about another device.
fn dismissed_path() -> Result<std::path::PathBuf, String> {
    Ok(crate::peer::identity::peer_dir()?.join("dismissed.json"))
}

/// Fingerprints the user has told this pane to stop offering.
///
/// Dismissal is *persistent*, and persistence is the whole point: discovery
/// re-announces every few seconds, so a dismissal that lasted only until the
/// next poll would not be a dismissal at all. It is also not a block — nothing
/// about the other device changes, and pairing by address still reaches it —
/// which is why it costs nothing to be wrong about and needs no confirmation.
fn dismissed() -> Vec<String> {
    let Ok(path) = dismissed_path() else { return Vec::new() };
    let Ok(text) = std::fs::read_to_string(path) else { return Vec::new() };
    serde_json::from_str::<Vec<String>>(&text)
        .unwrap_or_default()
        .iter()
        .map(|f| normalize_fingerprint(f))
        .filter(|f| !f.is_empty())
        .collect()
}

fn save_dismissed(list: &[String]) -> Result<(), String> {
    let path = dismissed_path()?;
    let body = serde_json::to_vec(list).map_err(|e| e.to_string())?;
    std::fs::write(path, body).map_err(|e| e.to_string())
}

/// Stop offering a discovered device. Never a barrier to reaching it: pairing
/// by address still works, and a device that gets paired leaves the discovered
/// list by the paired filter regardless of what this says about it.
#[tauri::command(async)]
pub fn peer_dismiss(app: AppHandle, fingerprint: String) -> Result<(), String> {
    let fp = normalize_fingerprint(&fingerprint);
    if fp.is_empty() {
        return Err("no device fingerprint to dismiss".into());
    }
    let mut list = dismissed();
    if !list.contains(&fp) {
        list.push(fp);
        save_dismissed(&list)?;
    }
    announce_change(&app);
    Ok(())
}

/// How many devices are currently hidden, so the pane can offer the undo only
/// when there is something to undo.
#[tauri::command(async)]
pub fn peer_dismissed_count() -> usize {
    dismissed().len()
}

/// Undo every dismissal. The escape hatch for "where did it go" — offered by
/// the pane whenever anything is hidden, so a dismissal is never a one-way
/// door.
#[tauri::command(async)]
pub fn peer_undismiss_all(app: AppHandle) -> Result<(), String> {
    save_dismissed(&[])?;
    announce_change(&app);
    Ok(())
}

/// Throw the discovery cache away and query the network again, then report
/// what came back. The pane's Refresh button: a poll of the same stale map is
/// not what someone pressing it is asking for.
#[tauri::command(async)]
pub fn peer_rescan(app: AppHandle) -> Result<Vec<DiscoveredDevice>, String> {
    crate::workspace::rescan(&app);
    // The rescan answers asynchronously (mDNS is a query and a wait), so this
    // returns the map as it stands — cleared, plus whatever replied instantly.
    // The pane's poll and `workspace://peers` carry the rest in as it lands.
    peer_discovered(app)
}

/// Open this machine's pairing window: start accepting pairing connections for
/// a few minutes. Returns how long the window will stay open.
#[tauri::command(async)]
pub fn peer_arm(app: AppHandle) -> Result<u64, String> {
    // Defence in depth. The pane that offers this is hidden while the
    // experiment is off, but the command surface is reachable from the web
    // bridge too, and "switched off" has to mean the subsystem cannot be
    // started sideways — not merely that the button is out of sight.
    if !crate::peer::gate::enabled() {
        return Err("pairing is off — turn it on in Settings \u{25b8} Experiments".into());
    }
    crate::peer::invite::arm(&app)
}

/// Close it again. Idempotent — the pane calls this when it unmounts, which is
/// routinely after the window has already expired.
#[tauri::command(async)]
pub fn peer_disarm(app: AppHandle) -> Result<(), String> {
    crate::peer::invite::disarm(&app);
    Ok(())
}

/// Seconds left on the pairing window; 0 when it is closed. One number, so the
/// pane cannot render a state its two halves disagree about.
#[tauri::command(async)]
pub fn peer_armed() -> u64 {
    crate::peer::invite::armed_secs()
}

/// Dial a device and open a pairing session. `host` is an address — a
/// discovered device's, or one the user typed for a machine on a tailnet or
/// VPN, where multicast never arrives.
#[tauri::command(async)]
pub fn peer_pair_start(
    app: AppHandle,
    host: String,
    port: Option<u16>,
) -> Result<SessionView, String> {
    // Defence in depth. The pane that offers this is hidden while the
    // experiment is off, but the command surface is reachable from the web
    // bridge too, and "switched off" has to mean the subsystem cannot be
    // started sideways — not merely that the button is out of sight.
    if !crate::peer::gate::enabled() {
        return Err("pairing is off — turn it on in Settings \u{25b8} Experiments".into());
    }
    let host = host.trim();
    if host.is_empty() {
        return Err("no address to pair with".into());
    }
    // A pasted "host:port" is what a user types when they have been told a
    // port, and splitting it here is cheaper than a validation message.
    let (host, port) = match (port, host.rsplit_once(':')) {
        (None, Some((h, p))) if !h.contains(':') => match p.parse::<u16>() {
            Ok(n) => (h, Some(n)),
            Err(_) => (host, None),
        },
        _ => (host, port),
    };
    crate::peer::invite::start(&app, host, port)
}

/// Answer an open session — ours or one somebody opened against us. Resolves
/// once both sides have answered and the pairing has (or has not) been written.
#[tauri::command(async)]
pub fn peer_pair_answer(session_id: String, approved: bool) -> Result<Outcome, String> {
    crate::peer::invite::answer(&session_id, approved)
}

/// Every pairing session open on this machine right now. A client that
/// connected after the `peer://offer` event fired would otherwise never learn
/// there is someone waiting on the other end of a socket.
#[tauri::command(async)]
pub fn peer_sessions() -> Vec<SessionView> {
    crate::peer::invite::open_sessions()
}

/// Revoke a pairing. Dropping the entry is what revokes new access — the accept
/// path re-reads this list per connection, and our dial to the device reads
/// it per connect. Our own live session with the device is closed at once
/// (`Sessions::close`), so nothing keeps running there on a link made before
/// the unpair.
#[tauri::command(async)]
pub fn peer_unpair(app: AppHandle, id: String) -> Result<(), String> {
    PairingStore::load()?.remove(&id)?;
    if let Some(sessions) = crate::peer::transport::started_sessions() {
        crate::ssh::block_on(sessions.close(&crate::peer::transport::PeerConn { id }));
    }
    announce_change(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_local_probe_round_trips_as_one_line() {
        let probe = LocalProbe {
            fingerprint: "ab".repeat(32),
            port: 6769,
            version: "26.9.0".into(),
            hostname: "studio".into(),
        };
        let line = serde_json::to_string(&probe).expect("serialize");
        assert!(!line.contains('\n'), "the contract is one line: {line}");
        let back: LocalProbe = serde_json::from_str(&line).expect("parse");
        assert_eq!(back, probe);
    }
}

/// The address half of `online` (see `reachable_at`). The mDNS half needs an
/// AppHandle and a live subnet; this half is just a socket, so it can be
/// pinned properly.
#[cfg(test)]
mod reachable_tests {
    use super::*;

    #[test]
    fn an_address_with_something_listening_is_reachable() {
        let l = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = l.local_addr().expect("addr").port();
        assert!(reachable_at(Some(&format!("127.0.0.1:{port}"))));
        // Surrounding whitespace is a paste artifact, not a different address.
        assert!(reachable_at(Some(&format!("  127.0.0.1:{port}  "))));
    }

    #[test]
    fn a_closed_port_and_a_missing_address_are_both_offline() {
        // Bound then dropped: nothing is listening, and the port is one the
        // OS just confirmed is ours to name.
        let l = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = l.local_addr().expect("addr").port();
        drop(l);
        assert!(!reachable_at(Some(&format!("127.0.0.1:{port}"))));
        assert!(!reachable_at(None));
        assert!(!reachable_at(Some("")));
        assert!(!reachable_at(Some("   ")));
    }

    #[test]
    fn a_bare_host_is_probed_on_the_peer_rpc_port() {
        // The recorded address is usually just a host: the port it answers on
        // is ours to know, not the pairing's to remember.
        let l = std::net::TcpListener::bind(("127.0.0.1", crate::web::PEER_PORT));
        match l {
            Ok(_held) => assert!(reachable_at(Some("127.0.0.1"))),
            // Something on this machine already owns the port (a running
            // term.hut). Then the probe must succeed for that reason instead.
            Err(_) => assert!(reachable_at(Some("127.0.0.1"))),
        }
    }

    #[test]
    fn a_trailing_non_numeric_colon_field_is_not_a_port() {
        // "host:notaport" must not silently become "host" on a default port
        // *and* must not panic; it simply fails to resolve.
        assert!(!reachable_at(Some("127.0.0.1:notaport")));
    }
}

/// What the pane's `degraded` badge reads: the device's hut-server session.
#[cfg(test)]
mod degraded_tests {
    use super::*;
    use hut_proto::{ConnectStatus, Kind, Remedy, RemoteError, Stage};
    use serde_json::json;

    fn disconnected(error: RemoteError) -> serde_json::Value {
        json!({ "conn": { "kind": "peer", "id": "p" }, "state": "disconnected", "error": error })
    }

    /// A session that ended on a handshake the device refused (another
    /// protocol, another certificate) is degraded, and says why: the fix
    /// is on a machine, and retrying can't make it.
    #[test]
    fn a_session_the_device_refused_at_the_handshake_is_degraded_with_its_reason() {
        let refused = RemoteError::new(Stage::Handshake, Kind::Fixable, Remedy::CopyDiagnostics)
            .with_status(ConnectStatus::Handshaking)
            .with_detail("the device is on protocol 1: update the older machine");
        assert_eq!(
            degraded_reason(&disconnected(refused)).as_deref(),
            Some("the device is on protocol 1: update the older machine")
        );
    }

    /// An asleep or unreachable device is offline, which `online` says, not
    /// degraded; nor is a session that is connected, retrying or unused.
    #[test]
    fn an_offline_device_or_a_working_session_is_not_degraded() {
        let asleep = RemoteError::new(Stage::Connect, Kind::Transient, Remedy::Retry)
            .with_detail("the device is offline or asleep (no answer)");
        assert_eq!(degraded_reason(&disconnected(asleep)), None);
        for state in ["connected", "reconnecting", "connecting", "idle"] {
            assert_eq!(degraded_reason(&json!({ "state": state })), None, "{state}");
        }
    }
}
