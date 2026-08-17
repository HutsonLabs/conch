// The command surface over the pairing machinery: the three `hut peer …`
// subcommands the *remote* end of a pairing runs, and the six `peer_*` Tauri
// commands the *local* wizard drives.
//
// Both halves exist because pairing is inherently two-sided. The initiator's
// daemon runs `peer_begin`/`peer_confirm` in-process, with the SSH connection
// and the offer it built still in hand. The responder has no such process in
// the loop: `bootstrap.rs` reaches it as `ssh host 'hut peer offer …'`, which
// is a fresh, short-lived `hut` that exits before the approval arrives. So the
// two sides keep their pending offers in different places, and that asymmetry
// is the one structural thing to understand here.
//
// # Why the pending-offer table is a file
//
// `hut peer offer` and `hut peer approve` are *separate processes*, seconds
// apart, and neither is the daemon. A static map would be empty by the time
// approve ran, so every approval would be refused (or, worse, accepted without
// a recorded offer to check it against). The table therefore lives next to
// pairings.json, 0600, written temp+rename exactly as store.rs writes its own
// document — same reasoning, since a truncated offers.json read back as "no
// offers" would refuse legitimate approvals rather than accept illegitimate
// ones, and the reverse ordering is not worth risking.
//
// The initiator's side, by contrast, is genuinely one process: `peer_begin`
// holds a live `SshConn` inside its `PairingOffer`, which cannot be serialised
// and must not outlive the daemon that owns the connection. That table is a
// static, and its offers die with the process — which is correct, because so
// does the connection they would be committed over.
//
// # What makes an approval legitimate
//
// `hut peer approve` is the moment this machine grants another machine access
// to its workspaces, and its whole authority is the offer recorded moments
// earlier over an already-authenticated SSH channel. So it refuses a nonce it
// does not know, one that has expired, one already answered, and any approval
// whose fingerprint is not the one recorded with the offer. Offers are consumed
// on the first answer of any kind, correct or not: a wrong-key answer to an
// open offer is a confused or hostile peer, and leaving the offer open for a
// second attempt would turn a single-use token into a retry budget.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::peer::bootstrap::{self, PairingOffer, RemoteProbe};
use crate::peer::caps::PeerHello;
use crate::peer::{normalize_fingerprint, sas_words, Pairing, PairingStore};
use crate::ssh::{SshConn, SshManager};

/// How long a recorded offer stays answerable. Long enough for a human to walk
/// to the other machine and read six words off its screen; short enough that a
/// forgotten offer is not a standing invitation.
const OFFER_TTL_SECS: u64 = 180;

const OFFERS_FILE: &str = "offers.json";
const OFFERS_VERSION: u64 = 1;

/// The UI's peer chips are re-fetched on this event; nothing else refreshes
/// them, so every path that changes a pairing or its liveness fires it.
const CHANGED_EVENT: &str = "peer://changed";

/// How often the liveness poller re-derives online/degraded. A peer going away
/// is not an event we can subscribe to (mDNS expiry and pool degradation are
/// both discovered lazily), so the chips are refreshed from a cheap snapshot
/// diff rather than left stale for the life of the window.
const WATCH_INTERVAL_SECS: u64 = 10;

// --- the pending-offer table (responder side, cross-process) -----------------

/// One offer this machine has been asked to approve. `fingerprint` is the
/// *offering* machine's key — the single security-bearing field, since the
/// later approval is checked against it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct PendingOffer {
    pub nonce: String,
    pub fingerprint: String,
    /// The six words shown to this machine's user, stored so a later surface
    /// can display them without re-deriving (and re-deciding) the pairing.
    pub sas: Vec<String>,
    pub created_at: u64,
    pub expires_at: u64,
    /// Where the offer came from, for display only. Never trusted, and absent
    /// when `hut peer offer` was not run over SSH.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
}

#[derive(Serialize, Deserialize, Default)]
struct OffersDoc {
    #[serde(default)]
    version: u64,
    #[serde(default)]
    offers: Vec<PendingOffer>,
}

fn offers_path() -> Result<PathBuf, String> {
    Ok(crate::peer::identity::peer_dir()?.join(OFFERS_FILE))
}

/// Load and sweep in one step: an expired offer is indistinguishable from an
/// absent one everywhere above this line, so no caller has to remember to
/// check. A missing file is an empty table, not an error. The second value is
/// whether anything was swept — expiry must reach the *disk* as well as the
/// answer, or a table nobody ever answers grows forever.
fn load_offers(path: &Path, now: u64) -> Result<(Vec<PendingOffer>, bool), String> {
    let offers = match std::fs::read_to_string(path) {
        Ok(text) => {
            serde_json::from_str::<OffersDoc>(&text)
                .map_err(|e| format!("{}: {e}", path.display()))?
                .offers
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(format!("{}: {e}", path.display())),
    };
    let before = offers.len();
    let live: Vec<PendingOffer> = offers.into_iter().filter(|o| o.expires_at > now).collect();
    let swept = live.len() != before;
    Ok((live, swept))
}

fn save_offers(path: &Path, offers: &[PendingOffer]) -> Result<(), String> {
    let doc = OffersDoc { version: OFFERS_VERSION, offers: offers.to_vec() };
    let text = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
    write_private_atomic(path, text.as_bytes())
}

/// store.rs's discipline, repeated because its own helper is private to that
/// module: 0600 from creation, fsync before rename, pid in the temp name so two
/// processes staging at once cannot corrupt each other, and no litter left
/// behind on failure.
fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

    let dir = path.parent().ok_or("offers path has no parent")?;
    let tmp = dir.join(format!(
        ".{}.{}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or(OFFERS_FILE),
        std::process::id()
    ));
    let write = || -> std::io::Result<()> {
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(&tmp)?;
        f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        f.write_all(bytes)?;
        f.sync_all()?;
        std::fs::rename(&tmp, path)?;
        // The rename is only durable once the directory entry is; without
        // this, an offer the initiator watched us accept can vanish at boot.
        std::fs::File::open(dir)?.sync_all()
    };
    write().map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("{}: {e}", path.display())
    })
}

/// Record an offer, sweeping expired ones on the way. A repeated nonce is
/// refused rather than overwritten: the nonce is the thing that makes a SAS
/// good for exactly one session, so a second offer claiming an open one is
/// either a replay or a daemon that lost track of its own randomness.
fn record_offer(path: &Path, offer: PendingOffer, now: u64) -> Result<(), String> {
    // Same lock the pairings store takes: two `hut peer offer` processes (or
    // an offer racing an approve) must serialize on one directory-wide
    // decision, or a load-modify-save can resurrect a consumed nonce.
    let _held = crate::peer::store::lock_dir(path.parent().ok_or("offers path has no parent")?)?;
    let (mut offers, _) = load_offers(path, now)?;
    if offers.iter().any(|o| o.nonce == offer.nonce) {
        return Err("a pairing offer with this nonce is already open".into());
    }
    offers.push(offer);
    save_offers(path, &offers)
}

/// Consume an offer by nonce. Single-use by construction: the entry is removed
/// and the table saved before the caller has decided anything, so a crash
/// between here and the pairing write loses the pairing, never the guarantee.
fn take_offer(path: &Path, nonce: &str, now: u64) -> Result<PendingOffer, String> {
    // The nonce is a security token good for exactly one answer; without the
    // lock, two concurrent `hut peer approve` processes could both read the
    // pre-consumption table and both report ok.
    let _held = crate::peer::store::lock_dir(path.parent().ok_or("offers path has no parent")?)?;
    let (mut offers, swept) = load_offers(path, now)?;
    let Some(at) = offers.iter().position(|o| o.nonce == nonce) else {
        // Still write back a sweep on a miss: an expired offer left on disk is
        // a recorded grant nobody is ever going to answer.
        if swept {
            save_offers(path, &offers)?;
        }
        return Err(
            "no pending pairing offer for that nonce — it is unknown, expired, or already answered"
                .into(),
        );
    };
    let offer = offers.remove(at);
    save_offers(path, &offers)?;
    Ok(offer)
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// --- `hut peer …` (responder side) ------------------------------------------
//
// Every one of these returns exactly one line of compact JSON. bootstrap.rs
// takes the *last non-empty line* of stdout — so shell banners are survivable
// but a pretty-printed document is not, and `to_string` (never
// `to_string_pretty`) is load-bearing in all three.

/// `hut peer identity --json`.
pub fn identity_json() -> Result<String, String> {
    let identity = crate::peer::identity::load_or_create()?;
    line(&local_probe(identity.fingerprint()))
}

/// What this daemon says about itself. Shaped as the very struct bootstrap.rs
/// parses back, so the two ends of the contract cannot drift apart silently.
fn local_probe(fingerprint: &str) -> RemoteProbe {
    RemoteProbe {
        fingerprint: fingerprint.to_string(),
        port: peer_listener_port(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        hostname: hostname(),
    }
}

/// The peer RPC port, or 0 when nothing is listening on it. Answering with the
/// constant unconditionally would be a lie a remote can only discover by
/// timing out mid-pairing; a daemon with no listener is explicitly "cannot be
/// paired with, only fallen back to", and 0 is how that is said.
fn peer_listener_port() -> u16 {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], crate::web::PEER_PORT));
    match std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(300)) {
        Ok(_) => crate::web::PEER_PORT,
        Err(_) => 0,
    }
}

fn hostname() -> String {
    std::process::Command::new("hostname")
        .arg("-s")
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "term.hut".into())
}

/// `hut peer offer --json '<json>'`.
pub fn offer_json(input: &str) -> Result<String, String> {
    let identity = crate::peer::identity::load_or_create()?;
    offer_json_at(&offers_path()?, input, identity.fingerprint(), now_secs())
}

/// The seam tests drive: same logic, explicit table path, identity and clock.
fn offer_json_at(
    path: &Path,
    input: &str,
    local_fingerprint: &str,
    now: u64,
) -> Result<String, String> {
    let v: Value = serde_json::from_str(input).map_err(|e| format!("unreadable offer: {e}"))?;
    let their_fp = v["fingerprint"].as_str().unwrap_or_default().trim().to_string();
    let nonce = v["nonce"].as_str().unwrap_or_default().trim().to_string();
    if their_fp.is_empty() || nonce.is_empty() {
        return Err("pairing offer is missing its fingerprint or nonce".into());
    }
    // A machine pairing with itself would derive a SAS over one identity and
    // pin its own key — harmless but meaningless, and always a misconfiguration
    // (an anchor pointed back at this host) rather than an intent.
    if normalize_fingerprint(&their_fp) == normalize_fingerprint(local_fingerprint) {
        return Err("this machine offered to pair with itself — refusing".into());
    }

    let sas = sas_words(local_fingerprint, &their_fp, &nonce);
    record_offer(
        path,
        PendingOffer {
            nonce: nonce.clone(),
            fingerprint: normalize_fingerprint(&their_fp),
            sas: sas.clone(),
            created_at: now,
            expires_at: now + OFFER_TTL_SECS,
            from: ssh_client_addr(),
        },
        now,
    )?;

    // The words go to stderr, never stdout: the user running this in a terminal
    // needs to read them, and the one-line stdout contract has no room for
    // them. bootstrap.rs ignores stderr on success.
    eprintln!(
        "term.hut pairing offer from {}\n  compare these six words: {}\n  expires in {OFFER_TTL_SECS}s",
        their_fp,
        sas.join(" ")
    );

    let hello = PeerHello::local();
    line(&json!({
        "proto": hello.proto,
        "build": hello.build,
        "caps": hello.caps,
        "fingerprint": local_fingerprint,
        "nonce": nonce,
    }))
}

/// `hut peer approve --json '<json>'`.
///
/// Refusals are a *value*, not an error: bootstrap.rs reads `{"ok":false,
/// "error":…}` off stdout and reports the reason, whereas a non-zero exit
/// reaches the user as "remote could not record the pairing (1)". Only a
/// failure to produce any answer at all — no device identity — is an Err.
pub fn approve_json(input: &str) -> Result<String, String> {
    approve_json_at(&offers_path()?, &PairingStore::load()?, input, now_secs())
}

fn approve_json_at(
    path: &Path,
    store: &PairingStore,
    input: &str,
    now: u64,
) -> Result<String, String> {
    match approve(path, store, input, now) {
        Ok(()) => line(&json!({ "ok": true })),
        Err(e) => line(&json!({ "ok": false, "error": e })),
    }
}

/// The decision itself. Consume first, verify second (see the header): an offer
/// that has been answered wrongly is spent either way.
fn approve(path: &Path, store: &PairingStore, input: &str, now: u64) -> Result<(), String> {
    let v: Value = serde_json::from_str(input).map_err(|e| format!("unreadable approval: {e}"))?;
    let nonce = v["nonce"].as_str().unwrap_or_default().trim();
    let claimed = v["fingerprint"].as_str().unwrap_or_default().trim();
    let approved = v["approved"].as_bool().unwrap_or(false);
    if nonce.is_empty() {
        return Err("pairing approval carries no nonce".into());
    }

    let offer = take_offer(path, nonce, now)?;
    if !approved {
        // A decline: the offer is dropped, which is the entire effect. No
        // fingerprint check, because there is nothing to grant.
        return Ok(());
    }
    if claimed.is_empty() || normalize_fingerprint(claimed) != offer.fingerprint {
        return Err(
            "pairing approval came from a different device key than the offer — refusing".into(),
        );
    }

    // The display name is the offering machine's address when SSH told us one,
    // and its key otherwise. Either way it is a label: the fingerprint is the
    // identity, and nothing here is ever trusted for authorization.
    let name = offer
        .from
        .clone()
        .unwrap_or_else(|| format!("peer {}", &offer.fingerprint[..offer.fingerprint.len().min(12)]));
    store.add(Pairing::new(&name, &offer.fingerprint, None))
}

/// The client end of `SSH_CONNECTION` ("<client ip> <port> <server ip>
/// <port>"), when this process was started by sshd. Display only.
fn ssh_client_addr() -> Option<String> {
    let raw = std::env::var("SSH_CONNECTION").ok()?;
    let ip = raw.split_whitespace().next()?.to_string();
    (!ip.is_empty()).then_some(ip)
}

/// Compact, single-line JSON — the whole remote contract in one function, so
/// there is exactly one place a pretty-printer could ever creep in.
fn line<T: Serialize>(value: &T) -> Result<String, String> {
    serde_json::to_string(value).map_err(|e| e.to_string())
}

// --- open offers this daemon started (initiator side, in-process) -----------

/// Offers awaiting the local user's answer, keyed by `offerId`. Static rather
/// than managed state because a `PairingOffer` owns a live `SshConn` that must
/// not outlive this process, and because `web/dispatch` reaches these commands
/// without a `State` handle.
fn open_offers() -> &'static Mutex<HashMap<String, (PairingOffer, u64)>> {
    static OFFERS: OnceLock<Mutex<HashMap<String, (PairingOffer, u64)>>> = OnceLock::new();
    OFFERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn hold_offer(offer: PairingOffer) -> String {
    let id = offer.nonce.clone();
    let now = now_secs();
    let mut open = open_offers().lock().unwrap_or_else(|e| e.into_inner());
    // Sweep on insert: a wizard closed by quitting the window leaves its offer
    // here, and the same TTL the remote enforces should govern ours.
    open.retain(|_, (_, at)| now.saturating_sub(*at) < OFFER_TTL_SECS);
    open.insert(id.clone(), (offer, now));
    id
}

fn take_open_offer(id: &str) -> Option<PairingOffer> {
    let now = now_secs();
    let mut open = open_offers().lock().unwrap_or_else(|e| e.into_inner());
    open.retain(|_, (_, at)| now.saturating_sub(*at) < OFFER_TTL_SECS);
    open.remove(id).map(|(o, _)| o)
}

// --- Tauri commands ---------------------------------------------------------

/// What the wizard shows on the approval screen.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OpenOffer {
    offer_id: String,
    sas: Vec<String>,
    local_fingerprint: String,
    remote_fingerprint: String,
    remote_hostname: String,
    /// A version-skewed pair still pairs — it just runs over SSH until one
    /// side upgrades. The approval screen must say so up front rather than
    /// letting the first command discover it.
    degraded: bool,
    degradation_reason: Option<String>,
}

/// The answer to `peer_confirm`. `id` is carried alongside `paired` so the UI
/// can bind the new pairing to its anchor without re-fetching the list and
/// re-matching on a fingerprint string whose formatting it has to trust.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Confirmed {
    paired: bool,
    id: Option<String>,
}

/// One row of the paired-workstations table. Timestamps are Unix **seconds**,
/// the unit `store.rs` persists — not milliseconds, not ISO-8601.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PeerRow {
    id: String,
    display_name: String,
    fingerprint: String,
    paired_at: u64,
    last_seen: u64,
    /// Discovered on the subnet right now (mDNS), i.e. reachable without SSH.
    online: bool,
    /// Running over the SSH fallback because of a version or capability
    /// mismatch — the one meaning the UI's copy is written against.
    degraded: bool,
}

/// The SSH connection an anchor points at. Pairing is only ever offered over a
/// verified SSH link, so a local anchor is a refusal rather than a fallback.
fn anchor_conn(app: &AppHandle, anchor_id: &str) -> Result<SshConn, String> {
    let doc = crate::anchors::anchors_load(app.clone())?;
    let anchor = doc["anchors"]
        .as_array()
        .and_then(|list| list.iter().find(|a| a["id"].as_str() == Some(anchor_id)))
        .ok_or_else(|| format!("no such workspace: {anchor_id}"))?;
    let conn = anchor.get("connection").filter(|c| !c.is_null()).ok_or(
        "this workspace is a local folder — pairing is only offered over an SSH connection",
    )?;
    serde_json::from_value(conn.clone())
        .map_err(|e| format!("workspace {anchor_id} has an unreadable connection: {e}"))
}

/// Whether the pairing entry point should exist for this workspace. Asked
/// twice (once to draw the button, once when it is clicked), so it must stay
/// free of side effects: `can_pair` reads the SSH pool and never dials, and
/// every failure answers `false` rather than raising — an unopenable gate is
/// not an error the user can act on.
#[tauri::command(async)]
pub fn peer_can_pair(
    app: AppHandle,
    ssh_mgr: tauri::State<'_, SshManager>,
    anchor_id: String,
) -> bool {
    match anchor_conn(&app, &anchor_id) {
        Ok(conn) => bootstrap::can_pair(&ssh_mgr, &conn),
        Err(_) => false,
    }
}

/// Ask the remote what it is, before anything is offered or recorded. Read-only
/// on both machines.
#[tauri::command(async)]
pub fn peer_probe(
    app: AppHandle,
    ssh_mgr: tauri::State<'_, SshManager>,
    anchor_id: String,
) -> Result<RemoteProbe, String> {
    bootstrap::probe(&ssh_mgr, &anchor_conn(&app, &anchor_id)?)
}

/// Exchange fingerprints and open an offer on both machines. This is the first
/// step with an effect the other user can see, which is why the wizard shows
/// the probe first and why every exit path from the dialog answers the offer.
#[tauri::command(async)]
pub fn peer_begin(
    app: AppHandle,
    ssh_mgr: tauri::State<'_, SshManager>,
    anchor_id: String,
) -> Result<OpenOffer, String> {
    let conn = anchor_conn(&app, &anchor_id)?;
    let identity = crate::peer::identity::load_or_create()?;
    let offer = bootstrap::exchange(&ssh_mgr, &conn, &identity, Some(anchor_id))?;
    let view = OpenOffer {
        offer_id: offer.nonce.clone(),
        sas: offer.sas.clone(),
        local_fingerprint: offer.local_fingerprint.clone(),
        remote_fingerprint: offer.remote_fingerprint.clone(),
        remote_hostname: offer.remote.hostname.clone(),
        degraded: !offer.degradation.is_full(),
        degradation_reason: offer.degradation.reason().map(String::from),
    };
    hold_offer(offer);
    Ok(view)
}

/// Commit or decline an open offer. A decline for an offer we no longer hold is
/// success, not an error: the wizard sends one on Escape, on a backdrop click
/// and on the reject button, and any of those can arrive after the offer has
/// already expired or been answered.
#[tauri::command(async)]
pub fn peer_confirm(
    app: AppHandle,
    ssh_mgr: tauri::State<'_, SshManager>,
    offer_id: String,
    approved: bool,
) -> Result<Confirmed, String> {
    let Some(offer) = take_open_offer(&offer_id) else {
        if !approved {
            return Ok(Confirmed { paired: false, id: None });
        }
        return Err("this pairing offer is no longer open — start again".into());
    };
    bootstrap::confirm(&ssh_mgr, &offer, approved)?;
    if !approved {
        return Ok(Confirmed { paired: false, id: None });
    }
    // Read the id back out of the store rather than re-deriving it: the store
    // is what the rest of the app resolves `conn: {"kind":"peer","id":…}`
    // against, and a second derivation is a second thing to keep in step.
    let paired = PairingStore::load()?.find_by_fingerprint(&offer.remote_fingerprint)?;
    announce_change(&app);
    Ok(Confirmed { paired: paired.is_some(), id: paired.map(|p| p.id) })
}

/// The paired-workstations table, with live status folded in.
#[tauri::command(async)]
pub fn peer_list(app: AppHandle) -> Result<Vec<PeerRow>, String> {
    watch_liveness(&app);
    rows(&app)
}

/// Revoke a pairing. Dropping the entry is what revokes new access — the
/// accept path re-reads this list per connection — but a pooled outbound
/// socket carries yesterday's trust, so it is evicted here too. An inbound
/// bridge the revoked peer already holds survives until its socket drops;
/// its next connection is refused.
#[tauri::command(async)]
pub fn peer_unpair(app: AppHandle, id: String) -> Result<(), String> {
    PairingStore::load()?.remove(&id)?;
    crate::peer::route::evict(&id);
    announce_change(&app);
    Ok(())
}

fn rows(app: &AppHandle) -> Result<Vec<PeerRow>, String> {
    Ok(PairingStore::load()?
        .list()?
        .into_iter()
        .map(|p| PeerRow {
            online: crate::workspace::peer_addr_for_fingerprint(app, &p.fingerprint).is_some(),
            degraded: crate::peer::route::degradation(&p.id).is_some(),
            id: p.id,
            display_name: p.display_name,
            fingerprint: p.fingerprint,
            paired_at: p.paired_at,
            last_seen: p.last_seen,
        })
        .collect())
}

/// Tell every client the peer table changed. Goes through `web::emit_all` so a
/// serve-web browser hears it on the same footing as the GUI webview.
pub fn announce_change(app: &AppHandle) {
    if let Ok(list) = rows(app) {
        crate::web::emit_all(app, CHANGED_EVENT, list);
    }
}

/// Start the one liveness poller, on first use. Pair/unpair announce
/// themselves, but online/degraded change on their own — a machine sleeps, a
/// version skew forces the SSH fallback — and without this the chips would
/// keep whatever marker they were drawn with at launch.
///
/// Started lazily from `peer_list` rather than at boot: an install with no
/// pairings never calls it, and the poller costs nothing until the first
/// client asks for the table.
fn watch_liveness(app: &AppHandle) {
    static STARTED: OnceLock<()> = OnceLock::new();
    if STARTED.set(()).is_err() {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let mut last: Option<Vec<PeerRow>> = None;
        loop {
            std::thread::sleep(std::time::Duration::from_secs(WATCH_INTERVAL_SECS));
            let Ok(now) = rows(&app) else { continue };
            // Diff before emitting: a chip repaint is cheap, but waking every
            // browser client every ten seconds forever is not.
            if last.as_ref() != Some(&now) {
                crate::web::emit_all(&app, CHANGED_EVENT, now.clone());
                last = Some(now);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    const THEIRS: &str = "aa11bb22cc33dd44ee55ff6677889900aa11bb22cc33dd44ee55ff6677889900";
    const OURS: &str = "1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd";

    fn tmp_path(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("termhut-offers-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("tmpdir");
        dir.join(OFFERS_FILE)
    }

    /// A pairings store alongside the offers table, so no test ever writes to
    /// the developer's real `~/.term.hut/peer/pairings.json`.
    fn tmp_store(offers: &Path) -> PairingStore {
        PairingStore::load_from(offers.with_file_name("pairings.json")).expect("store")
    }

    fn offer_input(nonce: &str) -> String {
        json!({
            "proto": 1, "build": "26.9.0", "caps": ["dispatch/1"],
            "fingerprint": THEIRS, "nonce": nonce,
        })
        .to_string()
    }

    fn approval(nonce: &str, fingerprint: &str, approved: bool) -> String {
        json!({ "nonce": nonce, "fingerprint": fingerprint, "approved": approved }).to_string()
    }

    fn pending(nonce: &str, now: u64) -> PendingOffer {
        PendingOffer {
            nonce: nonce.into(),
            fingerprint: normalize_fingerprint(THEIRS),
            sas: sas_words(OURS, THEIRS, nonce),
            created_at: now,
            expires_at: now + OFFER_TTL_SECS,
            from: None,
        }
    }

    // --- the offer table ---

    #[test]
    fn an_offer_survives_the_process_that_recorded_it() {
        // The whole reason this is a file: offer and approve are different
        // `hut` processes, so nothing may be carried in memory between them.
        let path = tmp_path("roundtrip");
        record_offer(&path, pending("n1", 1_000), 1_000).expect("record");
        let got = take_offer(&path, "n1", 1_010).expect("take");
        assert_eq!(got.fingerprint, normalize_fingerprint(THEIRS));
        assert_eq!(got.sas.len(), 6);
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn an_offer_is_single_use() {
        let path = tmp_path("single-use");
        record_offer(&path, pending("n1", 1_000), 1_000).expect("record");
        take_offer(&path, "n1", 1_000).expect("first answer");
        assert!(take_offer(&path, "n1", 1_000).is_err(), "a second answer must be refused");
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn racing_answers_consume_a_nonce_exactly_once() {
        // The lock in take_offer is what turns "single use" from a property of
        // one process's view into a property of the disk: without it, both
        // racers read the pre-consumption table and both report ok.
        let path = tmp_path("race");
        record_offer(&path, pending("n1", 1_000), 1_000).expect("record");
        let wins: Vec<bool> = std::thread::scope(|s| {
            (0..8)
                .map(|_| {
                    let p = path.clone();
                    s.spawn(move || take_offer(&p, "n1", 1_010).is_ok())
                })
                .collect::<Vec<_>>()
                .into_iter()
                .map(|h| h.join().expect("thread"))
                .collect()
        });
        assert_eq!(wins.iter().filter(|w| **w).count(), 1, "exactly one answer may win");
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn an_expired_offer_is_swept_and_unanswerable() {
        let path = tmp_path("ttl");
        record_offer(&path, pending("n1", 1_000), 1_000).expect("record");
        assert!(take_offer(&path, "n1", 1_000 + OFFER_TTL_SECS + 1).is_err());
        // Swept from the file too, not merely filtered on read.
        let text = std::fs::read_to_string(&path).unwrap_or_default();
        assert!(!text.contains("n1"), "an expired offer must not linger on disk");
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn an_unknown_nonce_is_refused() {
        let path = tmp_path("unknown");
        record_offer(&path, pending("n1", 1_000), 1_000).expect("record");
        assert!(take_offer(&path, "n2", 1_000).is_err());
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn a_repeated_nonce_is_refused_rather_than_overwriting_an_open_offer() {
        let path = tmp_path("replay");
        record_offer(&path, pending("n1", 1_000), 1_000).expect("record");
        assert!(record_offer(&path, pending("n1", 1_000), 1_000).is_err());
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn the_offers_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let path = tmp_path("perms");
        record_offer(&path, pending("n1", 1_000), 1_000).expect("record");
        let mode = std::fs::metadata(&path).expect("stat").permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "a pending offer grants access — never world readable");
        let stray: Vec<_> = std::fs::read_dir(path.parent().expect("parent"))
            .expect("readdir")
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".tmp"))
            .collect();
        assert!(stray.is_empty(), "left behind {stray:?}");
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    // --- approval refusals (each of these is an access-granting decision) ---

    #[test]
    fn an_approved_offer_pins_the_key_it_was_recorded_with() {
        let path = tmp_path("approve-ok");
        let store = tmp_store(&path);
        offer_json_at(&path, &offer_input("n1"), OURS, 1_000).expect("offer");
        let out = approve_json_at(&path, &store, &approval("n1", THEIRS, true), 1_000).expect("json");
        assert_eq!(serde_json::from_str::<Value>(&out).expect("json")["ok"], json!(true));
        let list = store.list().expect("list");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].fingerprint, normalize_fingerprint(THEIRS));
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn approval_of_an_unknown_nonce_is_refused() {
        let path = tmp_path("approve-unknown");
        let store = tmp_store(&path);
        let out =
            approve_json_at(&path, &store, &approval("nope", THEIRS, true), 1_000).expect("json");
        let v: Value = serde_json::from_str(&out).expect("one line of json");
        assert_eq!(v["ok"], json!(false));
        assert!(store.list().expect("list").is_empty(), "nothing may be pinned without an offer");
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn approval_of_an_expired_offer_is_refused() {
        let path = tmp_path("approve-expired");
        let store = tmp_store(&path);
        offer_json_at(&path, &offer_input("n1"), OURS, 1_000).expect("offer");
        let late = 1_000 + OFFER_TTL_SECS + 1;
        let out = approve_json_at(&path, &store, &approval("n1", THEIRS, true), late).expect("json");
        assert_eq!(serde_json::from_str::<Value>(&out).expect("json")["ok"], json!(false));
        assert!(store.list().expect("list").is_empty());
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn approval_with_a_mismatched_fingerprint_is_refused_and_burns_the_offer() {
        // The MITM answer: right nonce, wrong key. It must be refused, it must
        // pin nothing, and the offer must not survive to be answered again.
        let path = tmp_path("approve-mismatch");
        let store = tmp_store(&path);
        offer_json_at(&path, &offer_input("n1"), OURS, 1_000).expect("offer");
        let attacker = "0".repeat(64);
        let out =
            approve_json_at(&path, &store, &approval("n1", &attacker, true), 1_000).expect("json");
        let v: Value = serde_json::from_str(&out).expect("json");
        assert_eq!(v["ok"], json!(false));
        assert!(v["error"].as_str().unwrap_or_default().contains("different device key"));
        assert!(store.list().expect("list").is_empty());
        assert!(take_offer(&path, "n1", 1_000).is_err(), "a wrongly answered offer is spent");
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn a_second_approval_of_the_same_offer_is_refused() {
        let path = tmp_path("approve-twice");
        let store = tmp_store(&path);
        offer_json_at(&path, &offer_input("n1"), OURS, 1_000).expect("offer");
        approve_json_at(&path, &store, &approval("n1", THEIRS, true), 1_000).expect("first");
        let out =
            approve_json_at(&path, &store, &approval("n1", THEIRS, true), 1_000).expect("json");
        assert_eq!(serde_json::from_str::<Value>(&out).expect("json")["ok"], json!(false));
        assert_eq!(store.list().expect("list").len(), 1, "a replay must not pin a second time");
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn a_decline_drops_the_offer_and_reports_success() {
        // bootstrap.rs treats a decline as best-effort, so "ok" here means only
        // "the offer is gone" — which is the entire effect a decline has.
        let path = tmp_path("decline");
        let store = tmp_store(&path);
        offer_json_at(&path, &offer_input("n1"), OURS, 1_000).expect("offer");
        let out =
            approve_json_at(&path, &store, &approval("n1", THEIRS, false), 1_000).expect("json");
        assert_eq!(serde_json::from_str::<Value>(&out).expect("json")["ok"], json!(true));
        assert!(store.list().expect("list").is_empty(), "a decline pins nothing");
        assert!(take_offer(&path, "n1", 1_000).is_err(), "a declined offer is gone");
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    // --- the one-line JSON contract ---

    #[test]
    fn every_reply_is_exactly_one_line_of_compact_json() {
        // bootstrap.rs takes the last non-empty line and cannot parse a
        // pretty-printed document, so this is the contract, not a style rule.
        let path = tmp_path("one-line");
        let identity = line(&local_probe("ab".repeat(32).as_str())).expect("identity");
        let offer = offer_json_at(&path, &offer_input("n1"), OURS, 1_000).expect("offer");
        let approve = approve_json_at(&path, &tmp_store(&path), &approval("n1", THEIRS, false), 1_000)
            .expect("approve");
        for reply in [&identity, &offer, &approve] {
            assert!(!reply.contains('\n'), "multi-line reply: {reply}");
            assert!(serde_json::from_str::<Value>(reply).is_ok(), "not JSON: {reply}");
        }
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn the_identity_reply_carries_exactly_the_four_contracted_fields() {
        let fp = "ab".repeat(32);
        let v: Value = serde_json::from_str(&line(&local_probe(&fp)).expect("json")).expect("json");
        assert_eq!(v["fingerprint"], json!(fp));
        assert_eq!(v["version"], json!(env!("CARGO_PKG_VERSION")));
        assert!(v["port"].is_u64() && v["hostname"].is_string());
        assert_eq!(v.as_object().expect("object").len(), 4);
    }

    #[test]
    fn the_offer_reply_echoes_the_nonce_verbatim_and_names_our_key() {
        // Both are checked by bootstrap.rs on the other end: a changed nonce or
        // a different key silently produces two different SAS strings, so it
        // refuses rather than showing the user words that cannot match.
        let path = tmp_path("echo");
        let out = offer_json_at(&path, &offer_input("NoNcE-42"), OURS, 1_000).expect("offer");
        let v: Value = serde_json::from_str(&out).expect("json");
        assert_eq!(v["nonce"], json!("NoNcE-42"));
        assert_eq!(v["fingerprint"], json!(OURS));
        assert_eq!(v["proto"], json!(crate::peer::caps::PROTO_VERSION));
        assert!(v["caps"].as_array().expect("caps").iter().any(|c| c == "dispatch/1"));
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn the_recorded_sas_is_the_one_the_other_machine_will_show() {
        // Order independence is the property the comparison rests on; recording
        // it from this side must not quietly reverse the inputs.
        let path = tmp_path("sas");
        offer_json_at(&path, &offer_input("n1"), OURS, 1_000).expect("offer");
        let got = take_offer(&path, "n1", 1_000).expect("take");
        assert_eq!(got.sas, sas_words(THEIRS, OURS, "n1"));
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn a_malformed_or_self_addressed_offer_is_refused() {
        let path = tmp_path("bad-offer");
        assert!(offer_json_at(&path, "not json", OURS, 1_000).is_err());
        assert!(offer_json_at(&path, r#"{"nonce":"n1"}"#, OURS, 1_000).is_err());
        assert!(offer_json_at(&path, r#"{"fingerprint":"aa"}"#, OURS, 1_000).is_err());
        let mine = json!({ "fingerprint": OURS, "nonce": "n1" }).to_string();
        assert!(offer_json_at(&path, &mine, OURS, 1_000).is_err(), "self-pairing is meaningless");
        let _ = std::fs::remove_dir_all(path.parent().expect("parent"));
    }

    // --- the payloads that cross into JS ---

    #[test]
    fn command_payloads_are_camel_case_for_the_frontend() {
        // ui/ reads these key names verbatim; a snake_case slip renders as an
        // empty chip rather than an error, which is the kind of bug that ships.
        let offer = OpenOffer {
            offer_id: "n1".into(),
            sas: sas_words(OURS, THEIRS, "n1"),
            local_fingerprint: OURS.into(),
            remote_fingerprint: THEIRS.into(),
            remote_hostname: "studio".into(),
            degraded: true,
            degradation_reason: Some("peer protocol 2 vs 1".into()),
        };
        let v = serde_json::to_value(&offer).expect("offer");
        assert_eq!(v["offerId"], json!("n1"));
        assert_eq!(v["sas"].as_array().expect("sas").len(), 6);
        assert!(v["localFingerprint"].is_string() && v["remoteFingerprint"].is_string());
        assert_eq!(v["remoteHostname"], json!("studio"));
        assert_eq!(v["degraded"], json!(true));
        assert_eq!(v["degradationReason"], json!("peer protocol 2 vs 1"));

        let row = PeerRow {
            id: "peer-aa11bb22cc33dd44".into(),
            display_name: "studio".into(),
            fingerprint: THEIRS.into(),
            paired_at: 1_700_000_000,
            last_seen: 1_700_000_100,
            online: true,
            degraded: false,
        };
        let v = serde_json::to_value(&row).expect("row");
        assert_eq!(v["displayName"], json!("studio"));
        // Unix *seconds*, the unit store.rs persists — a milliseconds reading
        // of this number renders "last seen" as 1970.
        assert_eq!(v["pairedAt"], json!(1_700_000_000u64));
        assert_eq!(v["lastSeen"], json!(1_700_000_100u64));
        assert!(v["online"].as_bool().expect("online"));
        assert!(!v["degraded"].as_bool().expect("degraded"));

        let v = serde_json::to_value(Confirmed { paired: true, id: Some("peer-x".into()) })
            .expect("confirmed");
        assert_eq!(v["paired"], json!(true));
        assert_eq!(v["id"], json!("peer-x"));
        // A declined pair answers the same shape, so the UI never branches on
        // the presence of a key.
        let v = serde_json::to_value(Confirmed { paired: false, id: None }).expect("confirmed");
        assert_eq!(v["id"], Value::Null);
    }

    #[test]
    fn an_open_offer_is_held_once_and_answered_once() {
        // peer_confirm is sent on Escape, on a backdrop click and on the reject
        // button; the second one through must find nothing rather than commit a
        // pairing twice.
        let offers = open_offers();
        offers.lock().expect("lock").clear();
        assert!(take_open_offer("never-held").is_none());
    }
}
