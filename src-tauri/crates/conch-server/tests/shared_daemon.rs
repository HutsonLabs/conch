//! #54: one daemon per host account × version (docs/hut-server-next.html,
//! "Mac and iPad on one daemon"). The app names the daemon by its version
//! and the SSH account, not by a random per-install id, so a Mac and an
//! iPad on one version reach the same identifier, and their fresh connects
//! must share it: a fresh connect that finds a live daemon holding another
//! client's session attaches to it instead of killing it. A daemon only this
//! client has used is still replaced, as before, and the #15 stray rules
//! (a fresh proxy of an older attempt leaves the daemon alone) still hold.
//! Different versions are different identifiers, so different daemons.
//!
//! An explicit Restart server (`proxy --replace`) is the one fresh connect
//! that replaces a shared daemon: holders keep every shell, and the other
//! clients recover through their normal reconnect (their resume is refused
//! by the new daemon, and they start a fresh session there). A stray of an
//! older attempt is refused first all the same (#15).

mod support;

use std::process::Command;
use std::time::Duration;

use hut_proto::proxy_exit::ProxyExit;
use serde_json::Value;
use support::*;

/// `conch-server status --identifier <id> --json` in `home`.
fn status(home: &Home, id: &str) -> Value {
    let mut cmd: Command = home.command();
    let out = cmd.args(["status", "--identifier", id, "--json"]).output().expect("run status");
    assert!(out.status.success(), "status failed: {}", String::from_utf8_lossy(&out.stderr));
    serde_json::from_slice(&out.stdout).unwrap_or_else(|e| panic!("{e}: {}", String::from_utf8_lossy(&out.stdout)))
}

/// The clients `status` lists, in its order.
fn clients(v: &Value) -> Vec<String> {
    v["clients"].as_array().map(|a| a.iter().filter_map(|c| c.as_str().map(str::to_string)).collect()).unwrap_or_default()
}

/// Client `client`'s fresh connect at `generation`, handshaken.
fn fresh(home: &Home, client: &str, generation: u64) -> (Proxy, Session) {
    let mut p = Proxy::spawn_attempt(home, "ws", false, Some(generation), Some(client));
    let mut s = Session::new();
    handshake(&mut p.link, &mut s);
    (p, s)
}

#[test]
fn two_clients_fresh_connects_share_one_daemon() {
    let home = Home::new();
    let (mut mac, mut mac_s) = fresh(&home, "aa", 1);
    let daemon = home.daemon_pid("ws");

    // The iPad's first connect: fresh, another client, a low generation.
    let (mut ipad, mut ipad_s) = fresh(&home, "bb", 1);
    assert_eq!(home.daemon_pid("ws"), daemon, "the iPad attached to the Mac's daemon");
    assert!(pid_alive(daemon));

    ping_ok(&mut mac.link, &mut mac_s);
    ping_ok(&mut ipad.link, &mut ipad_s);
    assert!(mac.child.try_wait().unwrap().is_none(), "the Mac's proxy is still running");

    let st = status(&home, "ws");
    assert_eq!(st["running"], true, "{st}");
    assert_eq!(st["pid"], daemon, "{st}");
    assert_eq!(clients(&st), vec!["00000000000000aa", "00000000000000bb"], "{st}");
}

/// Whoever connects fresh, at whatever generation, a daemon holding
/// another client's session is never killed: not by a third client, and
/// not by the first client's own fresh connect (Restart server, the
/// fresh-session fallback), which starts a new session of its own there.
#[test]
fn a_fresh_connect_never_kills_a_daemon_serving_someone_else() {
    let home = Home::new();
    let (mut mac, _) = fresh(&home, "aa", 1);
    let daemon = home.daemon_pid("ws");
    let (mut ipad, mut ipad_s) = fresh(&home, "bb", 1);

    // A third device, then the Mac again: a higher generation, its own id.
    let (mut third, mut third_s) = fresh(&home, "cc", 9);
    let (mut again, mut again_s) = fresh(&home, "aa", 5);
    assert_eq!(home.daemon_pid("ws"), daemon);
    assert!(pid_alive(daemon), "never killed");

    // The Mac's earlier connection gave way to its newer one; nobody
    // else's did.
    assert_eq!(mac.exit_code(WAIT), Some(ProxyExit::Forwarding.code()), "{}", mac.link.side_text());
    ping_ok(&mut again.link, &mut again_s);
    ping_ok(&mut ipad.link, &mut ipad_s);
    ping_ok(&mut third.link, &mut third_s);
    assert!(ipad.child.try_wait().unwrap().is_none(), "the iPad's proxy is still running");
}

/// The Mac's fresh connect is a new session even though its old one is
/// still in the daemon: its Hello (id 1 again) is answered, under a new
/// session nonce, rather than dropped as a duplicate of the old session's.
#[test]
fn a_fresh_connect_into_a_shared_daemon_starts_a_new_session() {
    let home = Home::new();
    let (mut mac, mut mac_s) = fresh(&home, "aa", 1);
    for _ in 0..3 {
        ping_ok(&mut mac.link, &mut mac_s);
    }
    let (_ipad, _) = fresh(&home, "bb", 1);

    let mut again = Proxy::spawn_attempt(&home, "ws", false, Some(2), Some("aa"));
    let mut s = Session::new();
    let ours = s.stamp(our_hello());
    again.link.send(&ours);
    let reply = again.link.expect("Hello to the new session");
    assert_eq!(reply.responding_to, Some(ours.id));
    assert_eq!(reply.id, 1, "a new session's first message");
    assert!(s.accept(&reply));
    ping_ok(&mut again.link, &mut s);
}

/// With nobody else's session in it, the daemon is still the client's own
/// to replace, as before #54.
#[test]
fn a_daemon_only_this_client_used_is_still_replaced() {
    let home = Home::new();
    let (mut mac, _) = fresh(&home, "aa", 1);
    let daemon = home.daemon_pid("ws");
    let (mut again, mut s) = fresh(&home, "aa", 2);
    assert!(wait_dead(daemon, WAIT), "replaced");
    assert_ne!(home.daemon_pid("ws"), daemon);
    assert_eq!(mac.exit_code(WAIT), Some(ProxyExit::ServerNotRunning.code()));
    ping_ok(&mut again.link, &mut s);
}

/// #15 still holds in a shared daemon: a late fresh proxy of one of the
/// Mac's abandoned attempts leaves everything alone and exits `Superseded`,
/// neither killing the daemon nor displacing the Mac's live connection.
#[test]
fn a_stray_fresh_proxy_into_a_shared_daemon_is_still_superseded() {
    let home = Home::new();
    let (_first, _) = fresh(&home, "aa", 1);
    let daemon = home.daemon_pid("ws");
    let (mut ipad, mut ipad_s) = fresh(&home, "bb", 1);
    let (mut live, mut live_s) = fresh(&home, "aa", 3);

    let mut stale = Proxy::spawn_attempt(&home, "ws", false, Some(2), Some("aa"));
    assert_eq!(stale.exit_code(WAIT), Some(ProxyExit::Superseded.code()), "{}", stale.link.side_text());
    assert_eq!(home.daemon_pid("ws"), daemon);
    std::thread::sleep(Duration::from_millis(300));
    assert!(live.child.try_wait().unwrap().is_none(), "the Mac's live proxy is still running");
    ping_ok(&mut live.link, &mut live_s);
    ping_ok(&mut ipad.link, &mut ipad_s);
}

/// Only sessions the daemon still holds count: once another client's has
/// been forgotten (detached for the idle timeout while this one stayed),
/// the record no longer names it, and this client's fresh connect may
/// replace the daemon again.
#[test]
fn a_forgotten_client_no_longer_holds_the_daemon() {
    let mut home = Home::new();
    home.set_env("CONCH_SERVER_IDLE_MS", "600");
    let (mut mac, mut mac_s) = fresh(&home, "aa", 1);
    let daemon = home.daemon_pid("ws");
    let (mut ipad, _) = fresh(&home, "bb", 1);
    ipad.link.close_writer();
    assert_eq!(clients(&status(&home, "ws")).len(), 2);

    // The Mac stays attached (pinging) while the iPad's session expires.
    assert!(
        wait_until(Duration::from_secs(5), || {
            ping_ok(&mut mac.link, &mut mac_s);
            clients(&status(&home, "ws")) == vec!["00000000000000aa"]
        }),
        "the iPad was forgotten: {}",
        status(&home, "ws")
    );
    let (_again, _) = fresh(&home, "aa", 2);
    assert!(wait_dead(daemon, WAIT), "the Mac's own daemon again, so replaced");
}

/// Client A's explicit Restart server replaces the daemon B also uses. B's
/// proxy sees the daemon go; B's `--reconnect` reaches the new one, whose
/// refusal of B's old session (an `Ack` naming the new one) sends B to a
/// fresh session there, which works.
#[test]
fn an_explicit_restart_replaces_a_shared_daemon_and_the_other_client_recovers() {
    let home = Home::new();
    let (_a, _) = fresh(&home, "aa", 1);
    let daemon = home.daemon_pid("ws");
    let mut b = Proxy::spawn_attempt(&home, "ws", false, Some(1), Some("bb"));
    let mut b_s = Session::new();
    let b_session = handshake(&mut b.link, &mut b_s).session;
    assert!(!b_session.is_empty());
    ping_ok(&mut b.link, &mut b_s);

    let mut restart = Proxy::spawn_with(&home, "ws", false, Some(2), Some("aa"), &["--replace"]);
    let mut a_s = Session::new();
    handshake(&mut restart.link, &mut a_s);
    assert!(wait_dead(daemon, WAIT), "the shared daemon was replaced");
    let replaced = home.daemon_pid("ws");
    assert_ne!(replaced, daemon);
    assert_eq!(b.exit_code(WAIT), Some(ProxyExit::ServerNotRunning.code()), "{}", b.link.side_text());

    // B resumes: refused, for the new daemon's session.
    let mut resume = Proxy::spawn_attempt(&home, "ws", true, Some(2), Some("bb"));
    let mut flush = b_s.flush_request(100);
    flush.payload = Some(hut_proto::envelope::Payload::FlushBufferedMessages(
        hut_proto::envelope::FlushBufferedMessages { session: b_session },
    ));
    resume.link.send(&flush);
    let refusal = resume.link.expect("the refusal");
    assert_eq!(refusal.id, 0, "out of sequence");
    assert!(matches!(refusal.payload, Some(hut_proto::envelope::Payload::Ack(ref a)) if !a.session.is_empty()));
    assert_eq!(resume.exit_code(WAIT), Some(ProxyExit::Forwarding.code()));

    // So B starts afresh, and joins: A's session is there now.
    let (mut b2, mut b2_s) = fresh(&home, "bb", 3);
    ping_ok(&mut b2.link, &mut b2_s);
    ping_ok(&mut restart.link, &mut a_s);
    assert_eq!(home.daemon_pid("ws"), replaced, "B joined, it didn't replace");
}

/// A stray of an older attempt never kills a newer one, `--replace` or not.
#[test]
fn a_stray_explicit_restart_is_still_superseded() {
    let home = Home::new();
    let (_first, _) = fresh(&home, "aa", 1);
    let daemon = home.daemon_pid("ws");
    let (mut b, mut b_s) = fresh(&home, "bb", 1);
    let (mut live, mut live_s) = fresh(&home, "aa", 3);

    let mut stale = Proxy::spawn_with(&home, "ws", false, Some(2), Some("aa"), &["--replace"]);
    assert_eq!(stale.exit_code(WAIT), Some(ProxyExit::Superseded.code()), "{}", stale.link.side_text());
    assert_eq!(home.daemon_pid("ws"), daemon);
    ping_ok(&mut live.link, &mut live_s);
    ping_ok(&mut b.link, &mut b_s);
}

#[test]
fn replace_and_reconnect_do_not_mix() {
    let home = Home::new();
    let out = home.command().args(["proxy", "--identifier", "ws", "--reconnect", "--replace"]).output().unwrap();
    assert!(!out.status.success());
}

#[test]
fn status_says_when_no_daemon_runs() {
    let home = Home::new();
    let st = status(&home, "ws");
    assert_eq!(st["running"], false, "{st}");
    assert_eq!(st["identifier"], "ws", "{st}");
    assert!(clients(&st).is_empty(), "{st}");
}
