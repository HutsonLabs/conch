//! hut-core notch: the PermissionRequest hook's settings entry, and a
//! request's round trip from the hook through a broker and back.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use hut_core::notch::{self, Broker, HOOK_COMMAND};
use serde_json::{json, Value};

/// A home short enough that the broker binds under it, not in the shared
/// /tmp fallback.
struct Home(PathBuf);

impl Home {
    fn new(tag: &str) -> Home {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().subsec_nanos();
        let dir = PathBuf::from(format!("/tmp/hn-{tag}-{}-{nanos}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        Home(std::fs::canonicalize(&dir).unwrap())
    }
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

type Events = Arc<Mutex<Vec<(String, Value)>>>;

fn broker(live: bool) -> (Broker, Events) {
    let events: Events = Arc::default();
    let sink = {
        let events = events.clone();
        move |name: &str, payload: Value| events.lock().unwrap().push((name.to_string(), payload))
    };
    (Broker::new(Arc::new(sink), move || live), events)
}

fn wait_for(events: &Events, name: &str) -> Value {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some((_, p)) = events.lock().unwrap().iter().find(|(n, _)| n == name) {
            return p.clone();
        }
        assert!(Instant::now() < deadline, "no {name} event");
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn request(tool: &str, input: Value) -> String {
    json!({
        "hook_event_name": "PermissionRequest",
        "session_id": "s-1",
        "cwd": "/w/repo",
        "tool_name": tool,
        "tool_input": input,
    })
    .to_string()
}

fn hook(home: &Path, input: String) -> std::thread::JoinHandle<Option<String>> {
    let home = home.to_path_buf();
    std::thread::spawn(move || notch::run_hook(&home, &input))
}

#[test]
fn an_allow_from_the_notch_is_the_hooks_answer() {
    let home = Home::new("allow");
    let (broker, events) = broker(true);
    broker.listen(&home.0).unwrap();
    let run = hook(&home.0, request("Bash", json!({ "command": "rm -rf build\nls", "description": "Clean" })));
    let ask = wait_for(&events, notch::ASK_EVENT);
    assert_eq!(ask["tool"], "Bash");
    assert_eq!(ask["target"], "rm -rf build");
    assert_eq!(ask["description"], "Clean");
    assert_eq!(ask["sessionId"], "s-1");
    assert_eq!(broker.asks().len(), 1);
    assert!(broker.decide(ask["id"].as_str().unwrap(), true));
    let out: Value = serde_json::from_str(&run.join().unwrap().expect("a decision")).unwrap();
    assert_eq!(out["hookSpecificOutput"]["hookEventName"], "PermissionRequest");
    assert_eq!(out["hookSpecificOutput"]["decision"]["behavior"], "allow");
    assert_eq!(wait_for(&events, notch::GONE_EVENT)["by"], "allow");
    assert!(broker.asks().is_empty());
    assert!(!broker.decide(ask["id"].as_str().unwrap(), false), "a settled ask can't be answered again");
}

#[test]
fn a_deny_carries_a_message() {
    let home = Home::new("deny");
    let (broker, events) = broker(true);
    broker.listen(&home.0).unwrap();
    let run = hook(&home.0, request("Write", json!({ "file_path": "/w/repo/a.txt", "content": "x" })));
    let ask = wait_for(&events, notch::ASK_EVENT);
    assert_eq!(ask["target"], "/w/repo/a.txt");
    broker.decide(ask["id"].as_str().unwrap(), false);
    let out: Value = serde_json::from_str(&run.join().unwrap().unwrap()).unwrap();
    assert_eq!(out["hookSpecificOutput"]["decision"]["behavior"], "deny");
    assert!(out["hookSpecificOutput"]["decision"]["message"].as_str().unwrap().contains("term.hut"));
}

#[test]
fn nobody_watching_means_no_decision() {
    let home = Home::new("idle");
    let (broker, events) = broker(false);
    broker.listen(&home.0).unwrap();
    let started = Instant::now();
    assert_eq!(hook(&home.0, request("Bash", json!({ "command": "ls" }))).join().unwrap(), None);
    assert!(started.elapsed() < Duration::from_secs(3), "a detached broker declines at once");
    assert!(events.lock().unwrap().is_empty());
}

#[test]
fn no_broker_means_no_decision() {
    let home = Home::new("none");
    assert_eq!(notch::run_hook(&home.0, &request("Bash", json!({ "command": "ls" }))), None);
}

#[test]
fn other_events_and_questions_pass_through() {
    let home = Home::new("other");
    let (broker, events) = broker(true);
    broker.listen(&home.0).unwrap();
    let stop = json!({ "hook_event_name": "Stop", "session_id": "s" }).to_string();
    assert_eq!(notch::run_hook(&home.0, &stop), None);
    assert_eq!(notch::run_hook(&home.0, &request("AskUserQuestion", json!({ "questions": [] }))), None);
    assert_eq!(notch::run_hook(&home.0, "not json"), None);
    assert!(events.lock().unwrap().is_empty());
}

#[test]
fn a_hook_that_goes_away_retires_its_ask() {
    let home = Home::new("gone");
    let (broker, events) = broker(true);
    broker.listen(&home.0).unwrap();
    // A hook killed mid-wait (Esc in the terminal): connect, ask, hang up.
    let dir = home.0.join(".term-hut/notch");
    let sock = std::fs::read_dir(&dir).unwrap().flatten().next().unwrap().path();
    let mut s = std::os::unix::net::UnixStream::connect(sock).unwrap();
    use std::io::Write;
    writeln!(s, "{}", request("Bash", json!({ "command": "ls" }))).unwrap();
    wait_for(&events, notch::ASK_EVENT);
    drop(s);
    assert_eq!(wait_for(&events, notch::GONE_EVENT)["by"], "terminal");
    assert!(broker.asks().is_empty());
}

#[test]
fn the_first_answer_wins_and_the_other_notch_lets_go() {
    let home = Home::new("two");
    let (a, a_events) = broker(true);
    a.listen(&home.0).unwrap();
    // A second broker on the same host: another client's daemon. One
    // process can bind only one name per dir (its pid), so b listens under
    // a second home and a relay socket in this home's dir reaches it.
    let (b, b_events) = broker(true);
    let other = home.0.join(".term-hut/notch");
    let second = other.join("second.sock");
    let listener = std::os::unix::net::UnixListener::bind(&second).unwrap();
    // Relay the second socket into broker b's own (bound under another home).
    let home_b = Home::new("two-b");
    let b_sock = b.listen(&home_b.0).unwrap();
    std::thread::spawn(move || {
        let (mut client, _) = listener.accept().unwrap();
        let mut upstream = std::os::unix::net::UnixStream::connect(b_sock).unwrap();
        let mut c2 = client.try_clone().unwrap();
        let mut u2 = upstream.try_clone().unwrap();
        std::thread::spawn(move || {
            let _ = std::io::copy(&mut c2, &mut upstream);
            let _ = upstream.shutdown(std::net::Shutdown::Both);
        });
        let _ = std::io::copy(&mut u2, &mut client);
    });
    let run = hook(&home.0, request("Bash", json!({ "command": "make" })));
    let ask_a = wait_for(&a_events, notch::ASK_EVENT);
    wait_for(&b_events, notch::ASK_EVENT);
    a.decide(ask_a["id"].as_str().unwrap(), true);
    assert!(run.join().unwrap().unwrap().contains("allow"));
    assert_eq!(wait_for(&b_events, notch::GONE_EVENT)["by"], "terminal");
    assert!(b.asks().is_empty());
}

#[test]
fn the_settings_entry_goes_in_once_and_comes_out_clean() {
    let text = r#"{ "model": "opus", "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": "say done" } ] } ] } }"#;
    let on = notch::settings_with_hook(text, true).unwrap().unwrap();
    let v: Value = serde_json::from_str(&on).unwrap();
    assert_eq!(v["model"], "opus");
    assert_eq!(v["hooks"]["Stop"][0]["hooks"][0]["command"], "say done");
    let ours = &v["hooks"]["PermissionRequest"][0];
    assert_eq!(ours["matcher"], "*");
    assert_eq!(ours["hooks"][0]["command"], HOOK_COMMAND);
    assert!(ours["hooks"][0]["timeout"].as_u64().unwrap() >= 600);
    assert_eq!(notch::settings_with_hook(&on, true).unwrap(), None, "already in: nothing to write");
    let off = notch::settings_with_hook(&on, false).unwrap().unwrap();
    let v: Value = serde_json::from_str(&off).unwrap();
    assert!(v["hooks"].get("PermissionRequest").is_none());
    assert_eq!(v["hooks"]["Stop"][0]["hooks"][0]["command"], "say done");
}

#[test]
fn an_empty_settings_file_gets_just_the_hook_and_loses_it_again() {
    let on = notch::settings_with_hook("", true).unwrap().unwrap();
    assert_eq!(serde_json::from_str::<Value>(&on).unwrap()["hooks"]["PermissionRequest"].as_array().unwrap().len(), 1);
    let off = notch::settings_with_hook(&on, false).unwrap().unwrap();
    assert_eq!(serde_json::from_str::<Value>(&off).unwrap()["hooks"], json!({}));
    assert_eq!(notch::settings_with_hook("{}", false).unwrap(), None);
}

#[test]
fn unreadable_settings_are_never_rewritten() {
    assert!(notch::settings_with_hook("{ nope", true).is_err());
    assert!(notch::settings_with_hook("[]", true).is_err());
    assert!(notch::settings_with_hook(r#"{ "hooks": [] }"#, true).is_err());
}

#[test]
fn install_links_the_binary_and_remove_undoes_both() {
    let home = Home::new("install");
    std::fs::create_dir_all(home.0.join(".claude")).unwrap();
    std::fs::write(home.0.join(".claude/settings.json"), r#"{ "theme": "dark" }"#).unwrap();
    let exe = Path::new("/bin/echo");
    notch::install_hook(&home.0, exe).unwrap();
    assert!(notch::hook_installed(&home.0));
    assert_eq!(std::fs::read_link(home.0.join(notch::HOOK_LINK)).unwrap(), exe);
    notch::install_hook(&home.0, exe).unwrap();
    notch::remove_hook(&home.0).unwrap();
    assert!(!notch::hook_installed(&home.0));
    assert!(!home.0.join(notch::HOOK_LINK).exists());
    let v: Value = serde_json::from_str(&std::fs::read_to_string(home.0.join(".claude/settings.json")).unwrap()).unwrap();
    assert_eq!(v["theme"], "dark");
}
