//! Phase 6 follow-up from the coordinator log: bound the replay buffer by
//! bytes once pty/watch/lsp push output (docs/plans/remote-server.md).
//!
//! While no client is attached, the daemon keeps at most `EVENT_BUDGET`
//! bytes of pushed events for replay (`HUT_SERVER_EVENT_BUDGET` overrides
//! it; these tests use 64 KiB). Past it, the OLDEST events are dropped:
//! never a response, which the client is waiting on. The next resync's
//! `Ack` reports how many were dropped (`lost_events`) so the client can
//! refresh what they would have told it, and the one after reports 0.
//! What is resent is gap-free from the client's ack: hut-client reads a hole
//! in the ids as a lost frame and drops the link.
//!
//! While a client IS attached nothing is dropped, however far behind its
//! acks are: losing a connected session's output is worse than buffering.
//!
//! The flood is a shell's output (a plain pty, `/bin/sh`), which is what a
//! build or a `cat` of a big file does to a detached daemon.

mod support;

use std::time::Duration;

use hut_proto::codec::encode_frame;
use hut_proto::envelope::{Event, Payload};
use serde_json::json;

use support::*;

const BUDGET: usize = 64 * 1024;

fn fx() -> (Home, Client) {
    let mut home = Home::new();
    home.set_env(hut_server::EVENT_BUDGET_ENV, BUDGET.to_string());
    home.set_env("SHELL", "/bin/sh");
    let mut client = Client::connect(&home, "ws");
    let cwd = home.scratch("cwd");
    client.ok("pty_spawn", json!({ "termId": "t1", "cwd": cwd.to_string_lossy(), "cols": 200, "rows": 50 }));
    (home, client)
}

#[test]
fn the_default_budget_is_8_mib() {
    assert_eq!(hut_server::EVENT_BUDGET, 8 * 1024 * 1024);
    assert_eq!(hut_server::EVENT_BUDGET_ENV, "HUT_SERVER_EVENT_BUDGET");
}

/// About 1.9 MB of output, produced after the proxy is gone, then a marker
/// only running the line prints (the shell echoes what is typed). The line
/// touches `started` as it begins and `done` once the marker is out, so the
/// case waits on the shell, never on a guess at how long it takes.
fn flood(started: &std::path::Path, done: &std::path::Path) -> String {
    marked(started, "sleep 1; seq 1 300000; echo END-$((1+1))-MARK", done)
}

/// `line` for the shell, touching `started` before it and `done` after.
fn marked(started: &std::path::Path, line: &str, done: &std::path::Path) -> String {
    format!(": > '{}'; {line}; : > '{}'\n", started.display(), done.display())
}

/// Wait up to a minute for `path` to exist.
fn wait_for_file(path: &std::path::Path) {
    let deadline = std::time::Instant::now() + Duration::from_secs(60);
    while !path.exists() {
        assert!(std::time::Instant::now() < deadline, "{} never appeared", path.display());
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Detached overflow: the oldest events go, every response survives, the
/// newest output (the marker) is kept, the resend is within budget and
/// gap-free, and the resync reports the loss once.
#[test]
fn overflow_while_detached_drops_the_oldest_events_only() {
    let (home, mut c) = fx();
    let file = home.scratch("f").join("a.txt");
    std::fs::write(&file, "still here").unwrap();
    c.settle(Duration::from_millis(300));

    // Two requests whose replies the client never reads before the proxy
    // dies: a read, and the flood's write. The proxy dies only once the
    // daemon has both (the flood started, and the read was ahead of it on
    // the stream), and the resync waits for the flood's marker to be out
    // and pushed.
    let marks = home.scratch("marks");
    let (started, done) = (marks.join("started"), marks.join("done"));
    let read = c.send(request_with("fs_read_text", &json!({ "path": file.to_string_lossy() })));
    let write = c.send(request_with("pty_write", &json!({ "termId": "t1", "data": flood(&started, &done) })));
    wait_for_file(&started);
    c.kill_proxy();
    c.forget();
    wait_for_file(&done);
    std::thread::sleep(Duration::from_secs(1));

    // Resync by hand, to see exactly what is resent before the flush's Ack.
    c.proxy = Proxy::spawn(&home, "ws", true);
    let flush = c.s.flush_request(write + 1);
    c.proxy.link.send(&flush);
    for resend in c.s.replay.flush() {
        c.proxy.link.send(&resend);
    }
    let mut resent = Vec::new();
    let ack = loop {
        let env = c.proxy.link.expect("the resend and the flush's Ack");
        if env.responding_to == Some(flush.id) {
            break env;
        }
        resent.push(env);
    };
    let Some(Payload::Ack(ack_payload)) = &ack.payload else { panic!("the flush is answered with Ack: {ack:?}") };

    // Gap-free from the client's ack, the Ack included.
    let mut ids: Vec<u32> = resent.iter().map(|e| e.id).collect();
    ids.push(ack.id);
    let from = c.s.replay.max_received() + 1;
    let want: Vec<u32> = (from..from + ids.len() as u32).collect();
    assert_eq!(ids, want, "the resend must be consecutive from the client's ack");

    // Every response survived.
    for to in [write, read] {
        let n = resent.iter().filter(|e| e.responding_to == Some(to)).count();
        assert_eq!(n, 1, "the reply to {to} must be resent exactly once");
    }
    let read_reply = resent.iter().find(|e| e.responding_to == Some(read)).unwrap().clone();
    assert_eq!(reply_result("fs_read_text", read_reply).unwrap(), json!("still here"));

    // Events within budget, the newest kept, the loss reported.
    let events: Vec<&hut_proto::Envelope> =
        resent.iter().filter(|e| matches!(e.payload, Some(Payload::Event(_)))).collect();
    // An envelope's encoded length is its frame less the 4-byte prefix.
    let bytes: usize = events.iter().map(|e| encode_frame(e).unwrap().len() - 4).sum();
    assert!(bytes <= BUDGET, "{bytes} bytes of events resent over a {BUDGET}-byte budget");
    assert!(ack_payload.lost_events > 0, "events were dropped but the Ack says none were");
    let pushed: Vec<Pushed> = events
        .iter()
        .map(|e| {
            let Some(Payload::Event(Event { name, payload })) = &e.payload else { unreachable!() };
            Pushed { name: name.clone(), payload: serde_json::from_slice(payload).unwrap(), at: std::time::Instant::now() }
        })
        .collect();
    let text = pty_text(&pushed, "t1");
    assert!(text.contains("END-2-MARK"), "the newest output was dropped; kept {} bytes", text.len());
    assert!(!text.contains("\n1\r\n2\r\n3\r\n"), "the oldest output was kept over the newest");

    // Deliver it all, then the next resync reports nothing lost.
    for env in resent.iter().chain(std::iter::once(&ack)) {
        c.s.accept(env);
    }
    let p = c.send(ping());
    c.wait_reply(p, WAIT);
    c.kill_proxy();
    let again = c.reconnect(&home, "ws");
    assert_eq!(again.lost_events, 0, "the loss is reported once");
    assert!(c.gaps.is_empty(), "holes in the server's ids: {:?}", c.gaps);
}

/// Under the budget nothing is lost: a small burst while detached is
/// replayed whole, and the Ack reports 0.
#[test]
fn a_detached_burst_under_budget_is_replayed_whole() {
    let (home, mut c) = fx();
    c.settle(Duration::from_millis(300));
    let marks = home.scratch("marks");
    let (started, done) = (marks.join("started"), marks.join("done"));
    let burst = marked(&started, "sleep 1; seq 1 500; echo SMALL-$((1+1))-END", &done);
    c.send(request_with("pty_write", &json!({ "termId": "t1", "data": burst })));
    wait_for_file(&started);
    c.kill_proxy();
    c.forget();
    wait_for_file(&done);
    std::thread::sleep(Duration::from_secs(1));
    let ack = c.reconnect(&home, "ws");
    assert_eq!(ack.lost_events, 0);
    c.settle(Duration::from_millis(500));
    let text = pty_text(&c.events, "t1");
    for n in [1, 250, 500] {
        assert!(text.contains(&format!("\n{n}\r\n")), "line {n} lost: {text:?}");
    }
    assert!(text.contains("SMALL-2-END"));
}

/// While a client is attached nothing is dropped, even with its acks far
/// behind (this client only acks when it sends, and it sends nothing while
/// the output streams).
#[test]
fn nothing_is_dropped_while_a_client_is_attached() {
    let (_home, mut c) = fx();
    c.ok("pty_write", json!({ "termId": "t1", "data": "seq 1 100000; echo ATTACHED-$((1+1))-END\n" }));
    assert!(
        wait_until(Duration::from_secs(30), || {
            c.settle(Duration::from_millis(100));
            pty_text(&c.events, "t1").contains("ATTACHED-2-END\r\n")
        }),
        "the output never finished"
    );
    let text = pty_text(&c.events, "t1");
    let lines: std::collections::BTreeSet<u32> =
        text.split("\r\n").filter_map(|l| l.trim().parse().ok()).filter(|n| (1..=100000).contains(n)).collect();
    assert_eq!(lines.len(), 100000, "{} of 100000 lines arrived", lines.len());
    assert!(c.gaps.is_empty(), "holes in the server's ids: {:?}", c.gaps);
}

/// Resync `c` over a fresh `proxy --reconnect` by hand, as the overflow test
/// does: what the daemon resends before the flush's `Ack`, and the `Ack`.
fn resync_by_hand(c: &mut Client, next_id: u32) -> (Vec<hut_proto::Envelope>, hut_proto::Envelope) {
    let flush = c.s.flush_request(next_id);
    c.proxy.link.send(&flush);
    for resend in c.s.replay.flush() {
        c.proxy.link.send(&resend);
    }
    let mut resent = Vec::new();
    loop {
        let env = c.proxy.link.expect("the resend and the flush's Ack");
        if env.responding_to == Some(flush.id) {
            return (resent, env);
        }
        resent.push(env);
    }
}

/// The events among `resent`: their total encoded bytes, and the terminal
/// text they carry for `t1`.
fn resent_events(resent: &[hut_proto::Envelope]) -> (usize, String) {
    let events: Vec<&hut_proto::Envelope> =
        resent.iter().filter(|e| matches!(e.payload, Some(Payload::Event(_)))).collect();
    let bytes = events.iter().map(|e| encode_frame(e).unwrap().len() - 4).sum();
    let pushed: Vec<Pushed> = events
        .iter()
        .map(|e| {
            let Some(Payload::Event(Event { name, payload })) = &e.payload else { unreachable!() };
            Pushed { name: name.clone(), payload: serde_json::from_slice(payload).unwrap(), at: std::time::Instant::now() }
        })
        .collect();
    (bytes, pty_text(&pushed, "t1"))
}

/// Start the flood, and stop the proxy (SIGSTOP) as soon as its write is
/// answered: the proxy stays attached but reads nothing, as after a sleep
/// or a Wi-Fi change, so the daemon's writes to it block while the output
/// piles up. Returns the id the client's flush takes, and the file the
/// flood touches once its marker is out.
fn flood_into_a_stalled_proxy(c: &mut Client, home: &Home) -> (u32, std::path::PathBuf) {
    c.settle(Duration::from_millis(300));
    let marks = home.scratch("marks");
    let done = marks.join("done");
    let write = c.send(request_with("pty_write", &json!({ "termId": "t1", "data": flood(&marks.join("started"), &done) })));
    c.wait_reply(write, WAIT);
    signal(c.proxy.pid(), libc::SIGSTOP);
    c.forget();
    (write + 1, done)
}

/// The plan's §2 sleep/Wi-Fi case: the old proxy is still attached to a
/// dead link when the `--reconnect` proxy takes over. What piled up while
/// it was stalled is held to the budget like any detached output: the
/// resend fits the budget, keeps the newest output, and the Ack reports
/// the loss.
#[test]
fn overflow_behind_a_stalled_proxy_is_trimmed_at_the_takeover() {
    let (home, mut c) = fx();
    let (next, done) = flood_into_a_stalled_proxy(&mut c, &home);
    wait_for_file(&done);
    std::thread::sleep(Duration::from_secs(1));

    // The stopped proxy is still attached when the new one arrives.
    let mut stalled = std::mem::replace(&mut c.proxy, Proxy::spawn(&home, "ws", true));
    let (resent, ack) = resync_by_hand(&mut c, next);
    let Some(Payload::Ack(ack_payload)) = &ack.payload else { panic!("the flush is answered with Ack: {ack:?}") };
    let (bytes, text) = resent_events(&resent);
    assert!(bytes <= BUDGET, "{bytes} bytes of events resent over a {BUDGET}-byte budget after a takeover");
    assert!(ack_payload.lost_events > 0, "events were dropped but the Ack says none were");
    assert!(text.contains("END-2-MARK"), "the newest output was dropped; kept {} bytes", text.len());
    assert!(pid_alive(stalled.pid()), "the stalled proxy was still attached at the takeover");
    stalled.kill9();
}

/// A connection whose writes make no progress for `STALL_LIMIT` counts as
/// gone: the daemon drops it (the stopped proxy exits once it runs again)
/// and holds what piles up to the budget, without waiting for a reconnect.
#[test]
fn a_connection_stalled_past_the_limit_is_dropped_and_budgeted() {
    let (home, mut c) = fx();
    let (next, done) = flood_into_a_stalled_proxy(&mut c, &home);
    std::thread::sleep(hut_server::STALL_LIMIT + Duration::from_secs(4));
    wait_for_file(&done);
    std::thread::sleep(Duration::from_secs(1));

    signal(c.proxy.pid(), libc::SIGCONT);
    assert!(c.proxy.wait(WAIT).is_some(), "the daemon kept the stalled connection past STALL_LIMIT");

    c.proxy = Proxy::spawn(&home, "ws", true);
    let (resent, ack) = resync_by_hand(&mut c, next);
    let Some(Payload::Ack(ack_payload)) = &ack.payload else { panic!("the flush is answered with Ack: {ack:?}") };
    let (bytes, text) = resent_events(&resent);
    assert!(bytes <= BUDGET, "{bytes} bytes of events resent over a {BUDGET}-byte budget");
    assert!(ack_payload.lost_events > 0, "events were dropped but the Ack says none were");
    assert!(text.contains("END-2-MARK"), "the newest output was dropped; kept {} bytes", text.len());
}

/// A connection that attaches but says nothing (the laptop slept between
/// the proxy's connect and the client's first frame, and sshd keeps the
/// session open) can't be written to until the client speaks, so what the
/// services push meanwhile is held to the budget exactly as when nothing is
/// attached: the eventual resync resends within budget, keeps the newest
/// output, and reports the loss.
#[test]
fn a_silent_new_connection_is_held_to_the_budget() {
    let (home, mut c) = fx();
    c.settle(Duration::from_millis(300));
    let marks = home.scratch("marks");
    let (started, done) = (marks.join("started"), marks.join("done"));
    let line = marked(&started, "sleep 2; seq 1 300000; echo END-$((1+1))-MARK", &done);
    let write = c.send(request_with("pty_write", &json!({ "termId": "t1", "data": line })));
    c.wait_reply(write, WAIT);
    c.kill_proxy();
    c.forget();
    // Attached before the flood starts, and silent until it is over.
    c.proxy = Proxy::spawn(&home, "ws", true);
    wait_for_file(&done);
    std::thread::sleep(Duration::from_secs(1));

    let (resent, ack) = resync_by_hand(&mut c, write + 1);
    let Some(Payload::Ack(ack_payload)) = &ack.payload else { panic!("the flush is answered with Ack: {ack:?}") };
    let (bytes, text) = resent_events(&resent);
    assert!(bytes <= BUDGET, "{bytes} bytes of events resent over a {BUDGET}-byte budget to a silent connection");
    assert!(ack_payload.lost_events > 0, "events were dropped but the Ack says none were");
    assert!(text.contains("END-2-MARK"), "the newest output was dropped; kept {} bytes", text.len());
}
