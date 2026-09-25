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
/// only running the line prints (the shell echoes what is typed).
const FLOOD: &str = "sleep 1; seq 1 300000; echo END-$((1+1))-MARK\n";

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
    // dies: the flood's write, and a read.
    let write = c.send(request_with("pty_write", &json!({ "termId": "t1", "data": FLOOD })));
    let read = c.send(request_with("fs_read_text", &json!({ "path": file.to_string_lossy() })));
    c.kill_proxy();
    c.forget();
    std::thread::sleep(Duration::from_secs(4));

    // Resync by hand, to see exactly what is resent before the flush's Ack.
    c.proxy = Proxy::spawn(&home, "ws", true);
    let flush = c.s.flush_request(read + 1);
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
    c.send(request_with("pty_write", &json!({ "termId": "t1", "data": "sleep 1; seq 1 500; echo SMALL-$((1+1))-END\n" })));
    c.kill_proxy();
    c.forget();
    std::thread::sleep(Duration::from_secs(3));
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
