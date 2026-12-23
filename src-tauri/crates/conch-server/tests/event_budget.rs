//! Phase 6 follow-up from the coordinator log: bound the replay buffer by
//! bytes once watch/lsp push output (docs/plans/remote-server.md).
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
//! The flood is a language server's diagnostics: a test server (below)
//! that, handed a document whose text is a flood spec, publishes one
//! `textDocument/publishDiagnostics` per number and then a marker, each of
//! which the daemon pushes as an `lsp://diagnostics` event. That is what a
//! server re-checking a big workspace does to a detached daemon. (These
//! cases flooded a shell's output until conch-server stopped serving
//! terminals, 2026-09-26: an SSH terminal keeps its own channel, and the
//! daemon's `pty` capability had served only paired devices.)

mod support;

use std::path::Path;
use std::time::Duration;

use hut_proto::codec::encode_frame;
use hut_proto::envelope::{Event, Payload};
use serde_json::{json, Value};

use support::*;

const BUDGET: usize = 64 * 1024;

/// The flooding language server. It answers `initialize` and every other
/// request with an empty result, and on `didOpen`/`didChange` of a document
/// whose text is a JSON flood spec `{ sleep, count, mark, started, done }`
/// it answers at once and then, on its own thread: sleeps `sleep` seconds,
/// touches `started`, publishes diagnostics `"1"` … `"<count>"` and then
/// `mark` for the document (one message per publish), and touches `done`.
const FLOOD_LSP: &str = r#"
import json, sys, threading, time

lock = threading.Lock()

def send(msg):
    body = json.dumps(msg).encode()
    with lock:
        sys.stdout.buffer.write(b"Content-Length: %d\r\n\r\n" % len(body) + body)
        sys.stdout.buffer.flush()

def read_message(stream):
    length = None
    while True:
        line = stream.readline()
        if not line:
            return None
        line = line.strip()
        if not line:
            break
        name, _, value = line.decode("ascii").partition(":")
        if name.lower() == "content-length":
            length = int(value.strip())
    return json.loads(stream.read(length or 0))

def publish(uri, message):
    zero = {"line": 0, "character": 0}
    send({"jsonrpc": "2.0", "method": "textDocument/publishDiagnostics", "params": {
        "uri": uri, "diagnostics": [{"range": {"start": zero, "end": zero}, "message": message}]}})

def flood(uri, spec):
    time.sleep(spec["sleep"])
    open(spec["started"], "w").close()
    for n in range(1, spec["count"] + 1):
        publish(uri, str(n))
    publish(uri, spec["mark"])
    open(spec["done"], "w").close()

def main():
    stdin = sys.stdin.buffer
    while True:
        msg = read_message(stdin)
        if msg is None or msg.get("method") == "exit":
            return
        method = msg.get("method")
        if method in ("textDocument/didOpen", "textDocument/didChange"):
            params = msg["params"]
            text = params["textDocument"].get("text")
            if text is None:
                text = params["contentChanges"][-1]["text"]
            try:
                spec = json.loads(text)
            except ValueError:
                continue
            uri = params["textDocument"]["uri"]
            threading.Thread(target=flood, args=(uri, spec), daemon=True).start()
        elif "id" in msg and method is not None:
            result = {"capabilities": {"textDocumentSync": 1, "hoverProvider": True}} if method == "initialize" else None
            send({"jsonrpc": "2.0", "id": msg["id"], "result": result})

main()
"#;

/// A flood spec: `count` diagnostics after `sleep` seconds, then `mark`.
struct Flood<'a> {
    sleep: u32,
    count: u32,
    mark: &'a str,
    started: &'a Path,
    done: &'a Path,
}

/// One test's daemon and client, with the flooding server's launch command
/// and a document root to hand it.
struct Fx {
    home: Home,
    c: Client,
    cmd: Vec<String>,
    root: String,
}

impl Fx {
    /// The flood's `lsp_hover`: syncing the spec as the document's text is
    /// what starts it; the hover itself is answered at once.
    fn trigger(&self, flood: &Flood) -> Payload {
        let spec = json!({
            "sleep": flood.sleep, "count": flood.count, "mark": flood.mark,
            "started": flood.started.to_string_lossy(), "done": flood.done.to_string_lossy(),
        });
        request_with(
            "lsp_hover",
            &json!({
                "root": self.root, "path": format!("{}/flood.rs", self.root), "langId": "rust",
                "cmd": self.cmd, "line": 0, "character": 0, "text": spec.to_string(),
            }),
        )
    }
}

fn fx() -> Fx {
    let mut home = Home::new();
    home.set_env(conch_server::EVENT_BUDGET_ENV, BUDGET.to_string());
    let server = home.scratch("lsp").join("flood-lsp.py");
    std::fs::write(&server, FLOOD_LSP).unwrap();
    let root = std::fs::canonicalize(home.scratch("ws")).unwrap().to_string_lossy().into_owned();
    let cmd = vec!["python3".to_string(), server.to_string_lossy().into_owned()];
    let mut c = Client::connect(&home, "ws");
    c.ok("lsp_start", json!({ "root": root, "cmd": cmd }));
    Fx { home, c, cmd, root }
}

/// The diagnostics' messages among `events`, in order, each on its own
/// line: "\n1\n2\n…\n<mark>\n".
fn diagnostics_text(events: &[Pushed]) -> String {
    let mut text = String::from("\n");
    for e in events.iter().filter(|e| e.name == "lsp://diagnostics") {
        for d in e.payload["diagnostics"].as_array().unwrap_or_else(|| panic!("diagnostics without a list: {}", e.payload)) {
            text.push_str(d["message"].as_str().unwrap_or_else(|| panic!("a diagnostic without a message: {d}")));
            text.push('\n');
        }
    }
    text
}

#[test]
fn the_default_budget_is_8_mib() {
    assert_eq!(conch_server::EVENT_BUDGET, 8 * 1024 * 1024);
    assert_eq!(conch_server::EVENT_BUDGET_ENV, "CONCH_SERVER_EVENT_BUDGET");
}

/// About 4 MB of diagnostics, published a second after the trigger, then
/// the marker. The flood touches `started` as it begins and `done` once the
/// marker is out, so a case waits on the server, never on a guess at how
/// long it takes.
fn flood<'a>(started: &'a Path, done: &'a Path) -> Flood<'a> {
    Flood { sleep: 1, count: 20_000, mark: "END-2-MARK", started, done }
}

/// Wait up to a minute for `path` to exist.
fn wait_for_file(path: &Path) {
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
    let mut f = fx();
    let file = f.home.scratch("f").join("a.txt");
    std::fs::write(&file, "still here").unwrap();
    f.c.settle(Duration::from_millis(300));

    // Two requests whose replies the client never reads before the proxy
    // dies: a read, and the flood's trigger. The proxy dies only once the
    // daemon has both (the flood started, and the read was ahead of it on
    // the stream), and the resync waits for the flood's marker to be out
    // and pushed.
    let marks = f.home.scratch("marks");
    let (started, done) = (marks.join("started"), marks.join("done"));
    let read = f.c.send(request_with("fs_read_text", &json!({ "path": file.to_string_lossy() })));
    let trigger = f.trigger(&flood(&started, &done));
    let write = f.c.send(trigger);
    wait_for_file(&started);
    f.c.kill_proxy();
    f.c.forget();
    wait_for_file(&done);
    std::thread::sleep(Duration::from_secs(1));

    // Resync by hand, to see exactly what is resent behind the flush's Ack.
    f.c.proxy = Proxy::spawn(&f.home, "ws", true);
    let (resent, ack) = resync_by_hand(&mut f.c, write + 1);
    let Some(Payload::Ack(ack_payload)) = &ack.payload else { panic!("the flush is answered with Ack: {ack:?}") };

    // Gap-free from the client's ack, the Ack first.
    let ids: Vec<u32> = std::iter::once(&ack).chain(&resent).map(|e| e.id).collect();
    let from = f.c.s.replay.max_received() + 1;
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
    let (bytes, text) = resent_events(&resent);
    assert!(bytes <= BUDGET, "{bytes} bytes of events resent over a {BUDGET}-byte budget");
    assert!(ack_payload.lost_events > 0, "events were dropped but the Ack says none were");
    assert!(text.contains("\nEND-2-MARK\n"), "the newest output was dropped; kept {} bytes", text.len());
    assert!(!text.contains("\n1\n2\n3\n"), "the oldest output was kept over the newest");

    // Deliver it all, then the next resync reports nothing lost.
    for env in resent.iter().chain(std::iter::once(&ack)) {
        f.c.s.accept(env);
    }
    let p = f.c.send(ping());
    f.c.wait_reply(p, WAIT);
    f.c.kill_proxy();
    let again = f.c.reconnect(&f.home, "ws");
    assert_eq!(again.lost_events, 0, "the loss is reported once");
    assert!(f.c.gaps.is_empty(), "holes in the server's ids: {:?}", f.c.gaps);
}

/// Under the budget nothing is lost: a small burst while detached is
/// replayed whole, and the Ack reports 0.
#[test]
fn a_detached_burst_under_budget_is_replayed_whole() {
    let mut f = fx();
    f.c.settle(Duration::from_millis(300));
    let marks = f.home.scratch("marks");
    let (started, done) = (marks.join("started"), marks.join("done"));
    let burst = Flood { sleep: 1, count: 100, mark: "SMALL-2-END", started: &started, done: &done };
    let trigger = f.trigger(&burst);
    let write = f.c.send(trigger);
    f.c.wait_reply(write, WAIT);
    wait_for_file(&started);
    f.c.kill_proxy();
    f.c.forget();
    wait_for_file(&done);
    std::thread::sleep(Duration::from_secs(1));
    let ack = f.c.reconnect(&f.home, "ws");
    assert_eq!(ack.lost_events, 0);
    f.c.settle(Duration::from_millis(500));
    let text = diagnostics_text(&f.c.events);
    for n in [1, 50, 100] {
        assert!(text.contains(&format!("\n{n}\n")), "diagnostic {n} lost: {text:?}");
    }
    assert!(text.contains("\nSMALL-2-END\n"));
}

/// While a client is attached nothing is dropped, even with its acks far
/// behind (this client only acks when it sends, and it sends nothing while
/// the diagnostics stream).
#[test]
fn nothing_is_dropped_while_a_client_is_attached() {
    let mut f = fx();
    let marks = f.home.scratch("marks");
    let (started, done) = (marks.join("started"), marks.join("done"));
    let all = Flood { sleep: 0, count: 20_000, mark: "ATTACHED-2-END", started: &started, done: &done };
    let trigger = f.trigger(&all);
    let write = f.c.send(trigger);
    f.c.wait_reply(write, WAIT);
    assert!(
        wait_until(Duration::from_secs(30), || {
            f.c.settle(Duration::from_millis(100));
            diagnostics_text(&f.c.events).contains("\nATTACHED-2-END\n")
        }),
        "the diagnostics never finished"
    );
    let text = diagnostics_text(&f.c.events);
    let numbers: std::collections::BTreeSet<u32> =
        text.lines().filter_map(|l| l.parse().ok()).filter(|n| (1..=20_000).contains(n)).collect();
    assert_eq!(numbers.len(), 20_000, "{} of 20000 diagnostics arrived", numbers.len());
    assert!(f.c.gaps.is_empty(), "holes in the server's ids: {:?}", f.c.gaps);
}

/// Resync `c` over a fresh `proxy --reconnect` by hand: the flush's `Ack`
/// (which comes first) and what the daemon resends behind it, ending with
/// the answer to a `Ping` sent after the flush, which marks the resend's
/// end.
fn resync_by_hand(c: &mut Client, next_id: u32) -> (Vec<hut_proto::Envelope>, hut_proto::Envelope) {
    let flush = c.s.flush_request(next_id);
    c.proxy.link.send(&flush);
    for resend in c.s.replay.flush() {
        c.proxy.link.send(&resend);
    }
    let ack = c.proxy.link.expect("the flush's Ack");
    assert_eq!(ack.responding_to, Some(flush.id), "the flush's Ack comes before the resend: {ack:?}");
    let barrier = c.s.stamp(ping());
    c.proxy.link.send(&barrier);
    let mut resent = Vec::new();
    loop {
        let env = c.proxy.link.expect("the resend and the Ping's answer");
        let end = env.responding_to == Some(barrier.id);
        resent.push(env);
        if end {
            return (resent, ack);
        }
    }
}

/// The events among `resent`: their total encoded bytes, and the
/// diagnostics text they carry.
fn resent_events(resent: &[hut_proto::Envelope]) -> (usize, String) {
    let events: Vec<&hut_proto::Envelope> =
        resent.iter().filter(|e| matches!(e.payload, Some(Payload::Event(_)))).collect();
    // An envelope's encoded length is its frame less the 4-byte prefix.
    let bytes = events.iter().map(|e| encode_frame(e).unwrap().len() - 4).sum();
    let pushed: Vec<Pushed> = events
        .iter()
        .map(|e| {
            let Some(Payload::Event(Event { name, payload })) = &e.payload else { unreachable!() };
            let payload: Value = serde_json::from_slice(payload).unwrap();
            Pushed { name: name.clone(), payload, at: std::time::Instant::now() }
        })
        .collect();
    (bytes, diagnostics_text(&pushed))
}

/// Start the flood, and stop the proxy (SIGSTOP) as soon as its trigger is
/// answered: the proxy stays attached but reads nothing, as after a sleep
/// or a Wi-Fi change, so the daemon's writes to it block while the output
/// piles up. Returns the id the client's flush takes, and the file the
/// flood touches once its marker is out.
fn flood_into_a_stalled_proxy(f: &mut Fx) -> (u32, std::path::PathBuf) {
    f.c.settle(Duration::from_millis(300));
    let marks = f.home.scratch("marks");
    let done = marks.join("done");
    let trigger = f.trigger(&flood(&marks.join("started"), &done));
    let write = f.c.send(trigger);
    f.c.wait_reply(write, WAIT);
    signal(f.c.proxy.pid(), libc::SIGSTOP);
    f.c.forget();
    (write + 1, done)
}

/// The plan's §2 sleep/Wi-Fi case: the old proxy is still attached to a
/// dead link when the `--reconnect` proxy takes over. What piled up while
/// it was stalled is held to the budget like any detached output: the
/// resend fits the budget, keeps the newest output, and the Ack reports
/// the loss.
#[test]
fn overflow_behind_a_stalled_proxy_is_trimmed_at_the_takeover() {
    let mut f = fx();
    let (next, done) = flood_into_a_stalled_proxy(&mut f);
    wait_for_file(&done);
    std::thread::sleep(Duration::from_secs(1));

    // The stopped proxy is still attached when the new one arrives.
    let mut stalled = std::mem::replace(&mut f.c.proxy, Proxy::spawn(&f.home, "ws", true));
    let (resent, ack) = resync_by_hand(&mut f.c, next);
    let Some(Payload::Ack(ack_payload)) = &ack.payload else { panic!("the flush is answered with Ack: {ack:?}") };
    let (bytes, text) = resent_events(&resent);
    assert!(bytes <= BUDGET, "{bytes} bytes of events resent over a {BUDGET}-byte budget after a takeover");
    assert!(ack_payload.lost_events > 0, "events were dropped but the Ack says none were");
    assert!(text.contains("\nEND-2-MARK\n"), "the newest output was dropped; kept {} bytes", text.len());
    assert!(pid_alive(stalled.pid()), "the stalled proxy was still attached at the takeover");
    stalled.kill9();
}

/// A connection whose writes make no progress for `STALL_LIMIT` counts as
/// gone: the daemon drops it (the stopped proxy exits once it runs again)
/// and holds what piles up to the budget, without waiting for a reconnect.
#[test]
fn a_connection_stalled_past_the_limit_is_dropped_and_budgeted() {
    let mut f = fx();
    let (next, done) = flood_into_a_stalled_proxy(&mut f);
    std::thread::sleep(conch_server::STALL_LIMIT + Duration::from_secs(4));
    wait_for_file(&done);
    std::thread::sleep(Duration::from_secs(1));

    signal(f.c.proxy.pid(), libc::SIGCONT);
    assert!(f.c.proxy.wait(WAIT).is_some(), "the daemon kept the stalled connection past STALL_LIMIT");

    f.c.proxy = Proxy::spawn(&f.home, "ws", true);
    let (resent, ack) = resync_by_hand(&mut f.c, next);
    let Some(Payload::Ack(ack_payload)) = &ack.payload else { panic!("the flush is answered with Ack: {ack:?}") };
    let (bytes, text) = resent_events(&resent);
    assert!(bytes <= BUDGET, "{bytes} bytes of events resent over a {BUDGET}-byte budget");
    assert!(ack_payload.lost_events > 0, "events were dropped but the Ack says none were");
    assert!(text.contains("\nEND-2-MARK\n"), "the newest output was dropped; kept {} bytes", text.len());
}

/// A connection that attaches but says nothing (the laptop slept between
/// the proxy's connect and the client's first frame, and sshd keeps the
/// session open) can't be written to until the client speaks, so what the
/// services push meanwhile is held to the budget exactly as when nothing is
/// attached: the eventual resync resends within budget, keeps the newest
/// output, and reports the loss.
#[test]
fn a_silent_new_connection_is_held_to_the_budget() {
    let mut f = fx();
    f.c.settle(Duration::from_millis(300));
    let marks = f.home.scratch("marks");
    let (started, done) = (marks.join("started"), marks.join("done"));
    let late = Flood { sleep: 2, ..flood(&started, &done) };
    let trigger = f.trigger(&late);
    let write = f.c.send(trigger);
    f.c.wait_reply(write, WAIT);
    f.c.kill_proxy();
    f.c.forget();
    // Attached before the flood starts, and silent until it is over.
    f.c.proxy = Proxy::spawn(&f.home, "ws", true);
    wait_for_file(&done);
    std::thread::sleep(Duration::from_secs(1));

    let (resent, ack) = resync_by_hand(&mut f.c, write + 1);
    let Some(Payload::Ack(ack_payload)) = &ack.payload else { panic!("the flush is answered with Ack: {ack:?}") };
    let (bytes, text) = resent_events(&resent);
    assert!(bytes <= BUDGET, "{bytes} bytes of events resent over a {BUDGET}-byte budget to a silent connection");
    assert!(ack_payload.lost_events > 0, "events were dropped but the Ack says none were");
    assert!(text.contains("\nEND-2-MARK\n"), "the newest output was dropped; kept {} bytes", text.len());
}
