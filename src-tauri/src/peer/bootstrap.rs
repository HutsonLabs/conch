// Pairing bootstrap over the existing SSH connection.
//
// The hard part of pairing two devices is not the crypto, it is the first
// exchange: something has to carry two fingerprints between machines before
// either trusts the other, and inventing a new trust root for that is how
// pairing flows grow QR codes, cloud brokers, and TOFU windows. We already have
// a better channel. `ssh.rs` verified the host key against known_hosts and
// authenticated the user via agent or key, so a pooled `SshConn` is a
// pre-authenticated, host-verified tunnel to a machine the user demonstrably
// controls. Fingerprints ride it, the SAS confirms it end-to-end, and we invent
// nothing.
//
// That is also why `can_pair` is a hard precondition inside `exchange` and not
// merely a UI hint: pairing is only ever offered on an anchor whose SSH link is
// currently *up*, because the peer link's whole safety net is being able to
// fall back to SSH (see caps.rs). Pairing a host we cannot reach over SSH would
// create exactly the un-fallback-able peer the design refuses to have.
//
// We deliberately do not install, upgrade, or bootstrap anything on the remote.
// An "install term.hut for you" step over an authenticated shell is a remote
// code execution feature wearing a convenience hat; a missing binary is a
// message, not an action.
//
// The remote CLI contract (all three are `hut` subcommands, JSON on stdout):
//
//   hut peer identity --json
//     -> {"fingerprint":…,"port":<u16>,"version":"26.8.38","hostname":…}
//
//   hut peer offer --json '<json>'
//     <- {"proto":1,"build":…,"caps":[…],"fingerprint":<ours>,"nonce":<hex>}
//     -> {"proto":1,"build":…,"caps":[…],"fingerprint":<theirs>,"nonce":<echo>}
//     The remote records a pending offer keyed by nonce and shows its SAS.
//
//   hut peer approve --json '<json>'
//     <- {"nonce":<hex>,"fingerprint":<ours>,"approved":<bool>}
//     -> {"ok":true}
//     approved:false is a decline — the remote drops the pending offer.

use crate::peer::caps::{self, Degradation, PeerHello};
use crate::ssh::{quote_arg, SshConn, SshManager};

// The first build shipping `hut peer …`. Older remotes fail the probe with a
// message naming this, since there is nothing else useful to say to them.
pub const MIN_REMOTE_BUILD: &str = "26.8.38";

// Non-interactive `ssh host cmd` gets a bare PATH — no login shell, so none of
// the places a package manager actually puts `hut` are on it. Prepending the
// usual three is the difference between "not installed" and "installed, and we
// looked in one directory".
const PATH_PREFIX: &str =
    "PATH=\"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\" ";

// What the remote daemon says about itself. `port` is where its peer/sync
// listener lives; `fingerprint` is the pinned SPKI identity that everything
// after this is about.
#[derive(serde::Deserialize, serde::Serialize, Clone, Debug, PartialEq, Eq)]
pub struct RemoteProbe {
    pub fingerprint: String,
    pub port: u16,
    pub version: String,
    pub hostname: String,
}

// A pairing awaiting mutual approval. Both users are looking at `sas`; if the
// two screens disagree, something sat in the middle and the answer is No.
#[derive(Clone, Debug)]
pub struct PairingOffer {
    pub conn: SshConn,
    pub remote: RemoteProbe,
    pub local_fingerprint: String,
    pub remote_fingerprint: String,
    // Shared per-session randomness. Without it the SAS is a pure function of
    // two long-lived keys, so it never changes and a shoulder-surfed value
    // stays valid forever.
    pub nonce: String,
    // The six words both users are asked to compare. Derived by `peer::sas_words`,
    // which sorts the two fingerprints, so neither side needs to know who
    // initiated for the screens to agree.
    pub sas: Vec<String>,
    // Recorded, not enforced. A version-skewed pair still pairs — it just runs
    // over SSH until one side upgrades, at which point the pinned certs are
    // already in place. Surfaced on the approval screen via `OpenOffer`;
    // steady-state renegotiation happens per-connect in `route.rs`, so no
    // negotiated-caps snapshot is kept here.
    pub degradation: Degradation,
    // The anchor we bootstrapped over, recorded on the pairing so the peer
    // transport knows which SSH link to fall back to.
    pub ssh_anchor_id: Option<String>,
}

// True only when this anchor has a live, succeeding SSH connection right now.
// Never dials: a pairing button that opens a connection to decide whether it
// may be shown would make merely rendering the UI an authentication event.
pub fn can_pair(mgr: &SshManager, conn: &SshConn) -> bool {
    mgr.is_live(conn)
}

// Confirm term.hut is installed on the remote and learn its identity. Returns a
// message naming the required build when `hut` is absent or too old — we never
// install anything (see the header).
pub fn probe(mgr: &SshManager, conn: &SshConn) -> Result<RemoteProbe, String> {
    let cmd = format!("{PATH_PREFIX}hut peer identity --json");
    let (out, err, code) = mgr.exec(conn, &cmd)?;
    parse_identity(&conn.host, &out, &err, code)
}

// Exchange fingerprints and a shared nonce over the same SSH channel, and
// handshake versions while we are here — a pair that will have to run degraded
// should say so on the approval screen, not discover it on the first command.
pub fn exchange(
    mgr: &SshManager,
    conn: &SshConn,
    local_identity: &crate::peer::DeviceIdentity,
    ssh_anchor_id: Option<String>,
) -> Result<PairingOffer, String> {
    // Hard precondition, not a UI hint: the SSH fallback is what makes a peer
    // link safe to degrade, so there is no such thing as pairing without one.
    if !can_pair(mgr, conn) {
        return Err(format!(
            "no live SSH connection to {} — pairing needs a working SSH \
             fallback before it can be offered",
            conn.host
        ));
    }

    let remote = probe(mgr, conn)?;
    let local_fingerprint = local_identity.fingerprint().to_string();
    // Generated here and shipped to the remote, so both sides derive the SAS
    // over the same randomness.
    let nonce = crate::peer::new_session_nonce()?;
    let hello = PeerHello::local();

    let offer = serde_json::json!({
        "proto": hello.proto,
        "build": hello.build,
        "caps": hello.caps,
        "fingerprint": local_fingerprint,
        "nonce": nonce,
    });
    let cmd = format!(
        "{PATH_PREFIX}hut peer offer --json {}",
        quote_arg(&offer.to_string())
    );
    let (out, err, code) = mgr.exec(conn, &cmd)?;
    let reply = parse_offer_reply(&out, &err, code)?;

    // The reply must come from the same key the identity probe named, and must
    // echo our nonce. Both are cheap checks against a remote that is confused
    // rather than malicious (a stale daemon, two daemons, a wrong host), and
    // either mismatch would silently produce two different SAS strings.
    if crate::peer::normalize_fingerprint(&reply.hello.0)
        != crate::peer::normalize_fingerprint(&remote.fingerprint)
    {
        return Err(format!(
            "remote answered the pairing offer with a different device key \
             ({} vs {}) — refusing",
            reply.hello.0, remote.fingerprint
        ));
    }
    if reply.nonce != nonce {
        return Err("remote echoed a different pairing nonce — refusing".to_string());
    }

    let negotiation = caps::negotiate(&hello, &reply.hello.1);
    let degradation = Degradation::from_negotiation(&negotiation);
    caps::log_once(&remote.fingerprint, &degradation);

    // Order-independent by construction on the callee side (it sorts the pair),
    // so both machines feed it the same two fingerprints and the same nonce and
    // must read out the same words — or someone is in the middle.
    let sas = crate::peer::sas_words(&local_fingerprint, &remote.fingerprint, &nonce);

    Ok(PairingOffer {
        conn: conn.clone(),
        remote_fingerprint: remote.fingerprint.clone(),
        remote,
        local_fingerprint,
        nonce,
        sas,
        degradation,
        ssh_anchor_id,
    })
}

// Commit (or decline) the offer on both sides. The remote write goes first: a
// local pairing whose peer never heard of us is a workspace that advertises a
// link nobody will accept, whereas a remote-only record is inert — it pins a
// key that will never call.
pub fn confirm(mgr: &SshManager, offer: &PairingOffer, approved: bool) -> Result<(), String> {
    let payload = serde_json::json!({
        "nonce": offer.nonce,
        "fingerprint": offer.local_fingerprint,
        "approved": approved,
    });
    let cmd = format!(
        "{PATH_PREFIX}hut peer approve --json {}",
        quote_arg(&payload.to_string())
    );
    let (out, err, code) = mgr.exec(&offer.conn, &cmd)?;
    if !approved {
        // A decline is best-effort: the pending offer expires on its own, so a
        // remote that has already forgotten it is not an error to report.
        return Ok(());
    }
    check_approved(&out, &err, code)?;

    // `add` is keyed on fingerprint, so re-pairing a machine replaces its entry
    // rather than pinning the same key twice. The display name is the remote's
    // own hostname: convenient, and never trusted for anything.
    crate::peer::PairingStore::load()?.add(crate::peer::Pairing::new(
        &offer.remote.hostname,
        &offer.remote_fingerprint,
        offer.ssh_anchor_id.clone(),
    ))
}

// --- Wire parsing (kept free of ssh types so it is testable) ----------------

// Distinguish "term.hut is not installed there" from "the command failed",
// because only the first has an answer the user can act on. 127 is the shell's
// not-found status; some shells report it only in stderr, hence both checks.
fn parse_identity(host: &str, out: &str, err: &str, code: i32) -> Result<RemoteProbe, String> {
    if is_missing_command(err, code) {
        return Err(format!(
            "{host} needs term.hut >= {MIN_REMOTE_BUILD}: no `hut` on its PATH. \
             Install term.hut there, then try pairing again."
        ));
    }
    if code != 0 {
        // A present-but-older build has no `peer` subcommand, so clap exits
        // non-zero with a usage error rather than 127.
        let detail = first_line(err).unwrap_or_else(|| first_line(out).unwrap_or_default());
        return Err(format!(
            "{host} needs term.hut >= {MIN_REMOTE_BUILD}: `hut peer identity` \
             failed ({code}){}",
            if detail.is_empty() {
                String::new()
            } else {
                format!(": {detail}")
            }
        ));
    }
    let probe: RemoteProbe = serde_json::from_str(json_line(out))
        .map_err(|e| format!("{host}: unreadable `hut peer identity` output: {e}"))?;
    if probe.fingerprint.is_empty() {
        return Err(format!("{host}: remote reported an empty device fingerprint"));
    }
    if probe.port == 0 {
        return Err(format!(
            "{host}: remote term.hut is not listening for peers (port 0)"
        ));
    }
    if !version_at_least(&probe.version, MIN_REMOTE_BUILD) {
        return Err(format!(
            "{host} needs term.hut >= {MIN_REMOTE_BUILD} to pair (it is running {})",
            probe.version
        ));
    }
    Ok(probe)
}

// The remote's half of the exchange: its hello plus the fingerprint and the
// echoed nonce.
struct OfferReply {
    // (fingerprint, hello) — paired because both come from the one frame and
    // neither is meaningful without the other.
    hello: (String, PeerHello),
    nonce: String,
}

fn parse_offer_reply(out: &str, err: &str, code: i32) -> Result<OfferReply, String> {
    if is_missing_command(err, code) || code != 0 {
        let detail = first_line(err).unwrap_or_default();
        return Err(format!(
            "remote rejected the pairing offer ({code}){}",
            if detail.is_empty() {
                String::new()
            } else {
                format!(": {detail}")
            }
        ));
    }
    let v: serde_json::Value = serde_json::from_str(json_line(out))
        .map_err(|e| format!("unreadable `hut peer offer` reply: {e}"))?;
    let fingerprint = v["fingerprint"].as_str().unwrap_or_default().to_string();
    let nonce = v["nonce"].as_str().unwrap_or_default().to_string();
    if fingerprint.is_empty() || nonce.is_empty() {
        return Err("remote pairing reply is missing its fingerprint or nonce".to_string());
    }
    // A hello we cannot read is a skew we can still name, so default rather
    // than fail: negotiate() will turn proto 0 into an SSH fallback.
    let hello = PeerHello {
        proto: v["proto"].as_u64().unwrap_or(0) as u32,
        build: v["build"].as_str().unwrap_or("unknown").to_string(),
        caps: v["caps"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|c| c.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default(),
    };
    Ok(OfferReply {
        hello: (fingerprint, hello),
        nonce,
    })
}

fn check_approved(out: &str, err: &str, code: i32) -> Result<(), String> {
    if code != 0 {
        let detail = first_line(err).unwrap_or_default();
        return Err(format!("remote could not record the pairing ({code}): {detail}"));
    }
    let v: serde_json::Value = serde_json::from_str(json_line(out))
        .map_err(|e| format!("unreadable `hut peer approve` reply: {e}"))?;
    if v["ok"].as_bool() == Some(true) {
        Ok(())
    } else {
        Err(format!(
            "remote declined to record the pairing: {}",
            v["error"].as_str().unwrap_or("no reason given")
        ))
    }
}

fn is_missing_command(err: &str, code: i32) -> bool {
    if code == 127 {
        return true;
    }
    let e = err.to_ascii_lowercase();
    e.contains("command not found") || e.contains("hut: not found") || e.contains("no such file")
}

// Shell profiles print banners on non-interactive execs more often than anyone
// expects, so take the last non-empty line — the JSON is what we wrote last.
// This is why every `--json` reply above is contracted to be a single line.
fn json_line(out: &str) -> &str {
    out.lines()
        .map(str::trim)
        .rfind(|l| !l.is_empty())
        .unwrap_or("")
}

fn first_line(s: &str) -> Option<String> {
    s.lines().map(str::trim).find(|l| !l.is_empty()).map(String::from)
}

// Numeric dot-compare, ignoring any `-rc1`-style suffix. Deliberately lenient:
// an unparseable component compares as 0 rather than failing the pairing, since
// the authoritative gate is the remote actually having the subcommand.
fn version_at_least(have: &str, want: &str) -> bool {
    let parts = |v: &str| -> Vec<u32> {
        v.split(['-', '+'])
            .next()
            .unwrap_or("")
            .split('.')
            .map(|p| p.parse::<u32>().unwrap_or(0))
            .collect()
    };
    let (h, w) = (parts(have), parts(want));
    for i in 0..h.len().max(w.len()) {
        let (a, b) = (h.get(i).copied().unwrap_or(0), w.get(i).copied().unwrap_or(0));
        if a != b {
            return a > b;
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    const OK_JSON: &str =
        r#"{"fingerprint":"SHA256:abc","port":8787,"version":"26.9.0","hostname":"studio"}"#;

    #[test]
    fn a_well_formed_identity_parses() {
        let p = parse_identity("box", OK_JSON, "", 0).expect("valid identity must parse");
        assert_eq!(p.fingerprint, "SHA256:abc");
        assert_eq!(p.port, 8787);
        assert_eq!(p.hostname, "studio");
    }

    // Non-interactive shells print motd/rc banners on stdout more often than
    // anyone expects; the JSON is the last thing we wrote, so it must win.
    #[test]
    fn a_chatty_login_shell_does_not_break_parsing() {
        let noisy = format!("Welcome to Ubuntu\n\n{OK_JSON}\n");
        assert!(parse_identity("box", &noisy, "", 0).is_ok());
    }

    // The whole point of the missing-command path: it must say "install
    // term.hut", not surface a shell error, and it must never try to install.
    #[test]
    fn a_missing_hut_asks_for_an_install_by_version() {
        for (err, code) in [
            ("bash: hut: command not found\n", 127),
            ("zsh: command not found: hut", 1),
            ("", 127),
        ] {
            let e = parse_identity("box", "", err, code)
                .expect_err("a missing `hut` must not parse as an identity");
            assert!(e.contains(MIN_REMOTE_BUILD), "{e}");
            assert!(e.contains("box"), "{e}");
            assert!(!e.to_lowercase().contains("install..."), "{e}");
        }
    }

    // A present but older build has no `peer` subcommand: clap exits non-zero
    // with a usage error, which must read as a version problem too.
    #[test]
    fn an_old_build_without_the_subcommand_reads_as_a_version_problem() {
        let e = parse_identity("box", "", "error: unrecognized subcommand 'peer'", 2)
            .expect_err("a usage error must not parse as an identity");
        assert!(e.contains(MIN_REMOTE_BUILD), "{e}");
        assert!(e.contains("unrecognized subcommand"), "{e}");
    }

    #[test]
    fn an_old_but_working_build_is_still_refused_by_version() {
        let old = r#"{"fingerprint":"SHA256:a","port":1,"version":"26.8.1","hostname":"h"}"#;
        let e = parse_identity("box", old, "", 0).expect_err("an old build must be refused");
        assert!(e.contains("26.8.1"), "{e}");
    }

    #[test]
    fn garbage_output_is_reported_not_panicked_on() {
        assert!(parse_identity("box", "not json at all", "", 0).is_err());
        assert!(parse_identity("box", "", "", 0).is_err());
        // A daemon with no listener cannot be paired with, only fallen back to.
        let no_port = r#"{"fingerprint":"SHA256:a","port":0,"version":"26.9.0","hostname":"h"}"#;
        assert!(parse_identity("box", no_port, "", 0).is_err());
    }

    #[test]
    fn version_comparison_handles_ragged_and_suffixed_versions() {
        assert!(version_at_least("26.8.38", "26.8.38"));
        assert!(version_at_least("26.9.0", "26.8.38"));
        assert!(version_at_least("27.0", "26.8.38"));
        assert!(version_at_least("26.8.38-rc1", "26.8.38"));
        assert!(!version_at_least("26.8.37", "26.8.38"));
        assert!(!version_at_least("26.8", "26.8.38"));
        assert!(!version_at_least("", "26.8.38"));
    }

    #[test]
    fn an_offer_reply_carries_the_hello_and_the_echoed_nonce() {
        let out = r#"{"proto":1,"build":"26.9.0","caps":["dispatch/1","fs/1"],"fingerprint":"SHA256:xyz","nonce":"deadbeef"}"#;
        let r = parse_offer_reply(out, "", 0).expect("a valid reply must parse");
        assert_eq!(r.hello.0, "SHA256:xyz");
        assert_eq!(r.nonce, "deadbeef");
        assert_eq!(r.hello.1.proto, 1);
        assert_eq!(r.hello.1.caps.len(), 2);
    }

    // An unreadable hello must degrade, not fail: proto 0 can never match
    // PROTO_VERSION, so negotiate turns it into an SSH fallback.
    #[test]
    fn an_offer_reply_without_a_hello_degrades_rather_than_erroring() {
        let out = r#"{"fingerprint":"SHA256:xyz","nonce":"beef"}"#;
        let r = parse_offer_reply(out, "", 0).expect("a hello-less reply must still parse");
        let d = Degradation::from_negotiation(&caps::negotiate(&PeerHello::local(), &r.hello.1));
        assert!(!d.is_full());
    }

    #[test]
    fn an_offer_reply_missing_its_identity_is_refused() {
        assert!(parse_offer_reply(r#"{"nonce":"beef"}"#, "", 0).is_err());
        assert!(parse_offer_reply(r#"{"fingerprint":"a"}"#, "", 0).is_err());
        assert!(parse_offer_reply("", "hut: command not found", 127).is_err());
    }

    #[test]
    fn approval_requires_an_explicit_ok() {
        assert!(check_approved(r#"{"ok":true}"#, "", 0).is_ok());
        let e = check_approved(r#"{"ok":false,"error":"unknown nonce"}"#, "", 0)
            .expect_err("ok:false must not read as success");
        assert!(e.contains("unknown nonce"), "{e}");
        assert!(check_approved("", "boom", 1).is_err());
    }

    // The nonce is what stops a shoulder-surfed SAS from authenticating a later
    // session, so a repeat here would quietly void the whole scheme.
    #[test]
    fn each_pairing_attempt_gets_a_fresh_nonce() {
        let a = crate::peer::new_session_nonce().expect("nonce");
        let b = crate::peer::new_session_nonce().expect("nonce");
        assert_ne!(a, b);
        assert!(a.len() >= 32 && a.chars().all(|c| c.is_ascii_hexdigit()));
    }

    // Pairing must be impossible without a live SSH fallback, and the check
    // lives here rather than only in the UI.
    #[test]
    fn can_pair_is_false_without_a_pooled_connection() {
        let mgr = SshManager::default();
        let conn = SshConn {
            host: "127.0.0.1".into(),
            user: Some("nobody".into()),
            port: Some(1),
        };
        assert!(!can_pair(&mgr, &conn));
    }
}
