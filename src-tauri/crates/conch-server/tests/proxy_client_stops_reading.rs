//! T2.x: the client stops reading (the proxy's stdout closes) while its
//! stdin stays open. Zed's proxy fails with code 1, and so must ours,
//! promptly and without keeping the daemon attached, so the next
//! `--reconnect` gets answered rather than queued behind a dead connection.
//!
//! A test binary of its own: on macOS a child spawned by a sibling test
//! thread between `pipe()` and `FD_CLOEXEC` inherits the read end of the
//! proxy's stdout pipe and keeps it open, and the proxy would then never see
//! EPIPE. Here nothing else spawns while the pipe exists.

mod support;

use std::io::{Read, Write};
use std::process::Stdio;
use std::time::Instant;

use hut_proto::envelope::Payload;
use hut_proto::proxy_exit::ProxyExit;
use support::*;

#[test]
fn a_client_that_stops_reading_ends_the_proxy_and_frees_the_daemon() {
    let home = Home::new();
    let mut child = home
        .command()
        .args(["proxy", "--identifier", "ws"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn proxy");
    drop(child.stdout.take());
    let mut stderr = child.stderr.take().unwrap();
    let stderr_text = std::thread::spawn(move || {
        let mut text = String::new();
        let _ = stderr.read_to_string(&mut text);
        text
    });
    let mut stdin = child.stdin.take().unwrap();
    let mut s = Session::new();
    let hello = s.stamp(our_hello());
    stdin.write_all(&hut_proto::codec::encode_frame(&hello).unwrap()).unwrap();
    stdin.flush().unwrap();

    // The daemon's Hello reply has nowhere to go. `wait_child` kills a
    // proxy that hangs, so its stderr always closes.
    let status = wait_child(&mut child, WAIT);
    drop(stdin);
    let text = stderr_text.join().unwrap();
    let code = status.and_then(|s| s.code());
    assert_eq!(code, Some(ProxyExit::Forwarding.code()), "exits 1 once stdout is gone; stderr: {text:?}");
    let daemon = home.daemon_pid("ws");
    assert!(pid_alive(daemon), "the daemon is still there to reattach to");

    let mut again = Proxy::spawn(&home, "ws", true);
    let flush = s.flush_request(1000);
    again.link.send(&flush);
    let deadline = Instant::now() + WAIT;
    let ack = loop {
        let env = again.link.recv(deadline.saturating_duration_since(Instant::now())).unwrap_or_else(|| {
            panic!("no Ack to FlushBufferedMessages after the reconnect; stderr: {}", again.link.side_text())
        });
        if env.responding_to == Some(flush.id) {
            break env;
        }
    };
    assert!(matches!(ack.payload, Some(Payload::Ack(_))), "{ack:?}");
    assert_eq!(home.daemon_pid("ws"), daemon, "the same daemon answered");
}
