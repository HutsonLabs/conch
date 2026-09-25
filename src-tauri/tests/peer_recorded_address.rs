//! A paired device that is offline, but has a recorded address.
//!
//! When mDNS has no answer for a paired device, the peer link dials the
//! address the device was paired at. That is what makes a device on a tailnet
//! or a VPN reachable at all, but it also means a device that is simply off
//! now costs a dial on the first command, where it used to fail at once with
//! "not on the subnet". These cases pin what that costs and what the user is
//! told, for the two ways an offline device answers:
//!
//! - **Refused**: the machine is up but the daemon isn't, so the port is
//!   closed. The dial fails at once, and says where it tried.
//! - **Silent**: nothing answers at all (a sleeping laptop, a dropped VPN).
//!   The dial gives up after the peer link's 10 s dial timeout, and says so.
//!
//! Either way, the failure is remembered: the next command inside the redial
//! backoff fails at once with the same reason instead of dialing again.
//!
//! These pin the legacy `dispatch/1` link (`HUT_PEER_LEGACY=1`), whose
//! messages they quote; the hut-server link says "the device is offline or
//! asleep" instead, and `remote_peer.rs` pins that.
//!
//! Both cases run the two-daemon peer harness (`support/peer.rs`) and then
//! take the remote away. The silent case points local's pairing at a
//! listener that accepts connections and never speaks. Gated behind
//! `HUT_SSH_IT=1` with the rest of the peer suites:
//!
//! ```sh
//! HUT_SSH_IT=1 cargo test --test peer_recorded_address
//! ```

mod support;

use std::io::Write;
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use support::peer::PeerPair;

/// The peer link's dial timeout (`DIAL_TIMEOUT` in src/peer/route.rs).
const DIAL_TIMEOUT: Duration = Duration::from_secs(10);

/// Whether the suite should run. Otherwise it says why, once.
fn enabled() -> bool {
    static NOTED: std::sync::Once = std::sync::Once::new();
    if std::env::var("HUT_SSH_IT").as_deref() == Ok("1") {
        return true;
    }
    NOTED.call_once(|| {
        let _ = writeln!(
            std::io::stderr(),
            "peer_recorded_address: skipped. These cases start two daemons; run with HUT_SSH_IT=1."
        );
    });
    false
}

/// Local's pairings file, where the remote's recorded address lives.
fn pairings(home: &Path) -> std::path::PathBuf {
    home.join(".term.hut/peer/pairings.json")
}

/// The address local recorded for its one pairing.
fn recorded_address(home: &Path) -> String {
    let doc: Value = serde_json::from_str(&std::fs::read_to_string(pairings(home)).unwrap()).unwrap();
    doc["pairings"][0]["address"].as_str().expect("the pairing has a recorded address").to_string()
}

/// Point local's one pairing at `address`, as if the device had been paired
/// there.
fn set_recorded_address(home: &Path, address: &str) {
    let path = pairings(home);
    let mut doc: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    doc["pairings"][0]["address"] = json!(address);
    std::fs::write(&path, doc.to_string()).unwrap();
}

/// One command at the peer: its error, and how long it took to come back.
fn timed_failure(client: &mut support::daemon::WsClient, conn: &Value) -> (String, Duration) {
    let started = Instant::now();
    let result = client.call("fs_list", json!({ "path": "/", "conn": conn }));
    let took = started.elapsed();
    (result.expect_err("a command at an offline peer succeeded"), took)
}

#[test]
fn a_refused_recorded_address_fails_at_once() {
    if !enabled() {
        return;
    }
    let pair = PeerPair::start_legacy("offline-refused");
    let conn = pair.conn();
    let PeerPair { local, remote, peer_id } = pair;
    let address = recorded_address(&local.home);
    // Closing the remote's stdin makes its wrapper kill it; wait until its
    // port refuses.
    drop(remote);
    let deadline = Instant::now() + Duration::from_secs(20);
    while TcpStream::connect(&address).is_ok() {
        assert!(Instant::now() < deadline, "the remote daemon never stopped listening on {address}");
        std::thread::sleep(Duration::from_millis(50));
    }

    let mut client = local.client();
    let (err, took) = timed_failure(&mut client, &conn);
    let prefix = format!("cannot reach {address}: Connection refused");
    assert!(err.starts_with(&prefix), "{err:?} does not start with {prefix:?}");
    assert!(took < Duration::from_secs(2), "a refused dial took {took:?}");

    let (again, took) = timed_failure(&mut client, &conn);
    assert_eq!(again, err, "the second command did not fail with the remembered reason");
    assert!(took < Duration::from_secs(1), "the remembered failure took {took:?}");
}

#[test]
fn a_silent_recorded_address_degrades_after_the_dial_timeout() {
    if !enabled() {
        return;
    }
    let pair = PeerPair::start_legacy("offline-silent");
    let conn = pair.conn();
    let PeerPair { local, remote, peer_id } = pair;
    drop(remote);
    // The kernel completes the TCP handshake from the backlog; nothing ever
    // answers the TLS hello.
    let silent = TcpListener::bind("127.0.0.1:0").unwrap();
    set_recorded_address(&local.home, &silent.local_addr().unwrap().to_string());

    let mut client = local.client();
    let (err, took) = timed_failure(&mut client, &conn);
    assert_eq!(err, format!("peer {peer_id} did not answer within {DIAL_TIMEOUT:?}"));
    assert!(
        took >= DIAL_TIMEOUT && took < DIAL_TIMEOUT + Duration::from_secs(3),
        "a silent peer degraded after {took:?}"
    );

    let (again, took) = timed_failure(&mut client, &conn);
    assert_eq!(again, err, "the second command did not fail with the remembered reason");
    assert!(took < Duration::from_secs(1), "the remembered failure took {took:?}");
}
