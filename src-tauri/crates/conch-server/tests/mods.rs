//! What a pane's Claude Code mods report to Conch's own chrome, through real
//! holders, a real `conch mod link` in them, and real daemons and proxies.
//!
//! - A report reaches every client watching the pane as `mods.changed`, and
//!   one that watches later is told the set as it stands.
//! - A mod is told `shown` only while every client that knows what it draws
//!   has a card for it: a phone on the pane, a client that stops saying so,
//!   or a daemon that dies puts it back in the terminal.
//! - A card's button reaches that mod and no other.
//! - A session that ends takes its reports with it.
//! - A process in no pane gets no link, but a background session's (`--job`)
//!   is watched and acted on by its job, apart from every pane.

mod support;

use std::io::Write;
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use hut_proto::mods::LEASE;
use conch_server::holders::HoldersDir;
use serde_json::{json, Value};

use support::*;

const MAC: &str = "aa";
const PHONE: &str = "bb";
const PANE: &str = "hut_abcd_sh_mods01";
const GUARD: &str = "conch-collision-guard";
const SHIELD: &str = "conch-secret-shield";

/// Kills every holder left in the home's holders dir on drop.
struct Holders(HoldersDir);

impl Drop for Holders {
    fn drop(&mut self) {
        for rec in self.0.list().unwrap_or_default() {
            unsafe {
                libc::kill(-(rec.shell_pid as i32), libc::SIGKILL);
                libc::kill(rec.pid as i32, libc::SIGKILL);
            }
        }
    }
}

fn holders(home: &Home) -> Holders {
    Holders(HoldersDir::at(home.data_dir().join("holders")))
}

/// Mod `name`'s end of its link in a pane: what it writes and reads.
struct Mod {
    input: std::fs::File,
    out: PathBuf,
}

impl Mod {
    fn report(&mut self, v: Value) {
        writeln!(self.input, "{}", json!({ "report": v })).expect("the link takes a report");
    }

    fn lines(&self) -> Vec<Value> {
        let text = std::fs::read_to_string(&self.out).unwrap_or_default();
        text.lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
    }

    /// The last thing it was told of being shown.
    fn shown(&self) -> Option<bool> {
        self.lines().iter().rev().find_map(|l| l["shown"].as_bool())
    }

    fn acts(&self) -> Vec<Value> {
        self.lines().into_iter().filter_map(|l| l.get("act").cloned()).collect()
    }

    fn until_shown(&self, want: bool, within: Duration) {
        assert!(wait_until(within, || self.shown() == Some(want)), "never told shown={want}: {:?}", self.lines());
    }
}

/// A pane, started over `c`, whose shell holds a link for each of `names`,
/// as a Claude session does; and each mod's end of it.
fn pane_with(home: &Home, c: &mut Client, pane: &str, names: &[&str]) -> Vec<Mod> {
    let dir = home.scratch(pane);
    std::fs::create_dir_all(&dir).unwrap();
    let mut script = String::new();
    for n in names {
        script += &format!("mkfifo {n}.in; '{BIN}' conch mod link {n} <{n}.in >{n}.out 2>{n}.err &\n");
    }
    script += "touch up; exec sleep 60";
    c.ok("term.spawn", json!({ "pane": pane, "cwd": dir, "argv": ["/bin/sh", "-c", script], "cols": 80, "rows": 24 }));
    assert!(wait_until(WAIT, || dir.join("up").exists()));
    names
        .iter()
        .map(|n| {
            let input = std::fs::OpenOptions::new().write(true).open(dir.join(format!("{n}.in"))).unwrap();
            let m = Mod { input, out: dir.join(format!("{n}.out")) };
            m.until_shown(false, WAIT);
            m
        })
        .collect()
}

fn watch(c: &mut Client, client: &str, shows: Option<&[&str]>, fresh: bool) {
    c.ok("mods.watch", json!({ "pane": PANE, "client": client, "shows": shows, "fresh": fresh }));
}

/// The next `mods.changed` for the pane whose set passes `want`.
fn changed(c: &mut Client, want: impl Fn(&[Value]) -> bool) -> Vec<Value> {
    let e = c
        .wait_event(WAIT, |e| {
            e.name == "mods.changed" && e.payload["pane"] == PANE && want(e.payload["mods"].as_array().unwrap())
        })
        .expect("a mods.changed that says so");
    assert!(e.payload["now"].as_u64().unwrap() > 1_600_000_000_000);
    e.payload["mods"].as_array().unwrap().clone()
}

#[test]
fn mods_are_served() {
    assert!(conch_server::handlers::served_caps().contains(&"mods".to_string()));
    for row in hut_proto::caps::mods_requests() {
        conch_server::handlers::check(row.name).unwrap_or_else(|e| panic!("{}: {e:?}", row.name));
    }
}

#[test]
fn a_report_reaches_the_client_and_its_button_the_mod() {
    let home = Home::new();
    let _h = holders(&home);
    let mut c = Client::connect_as(&home, "ws", MAC, 1);
    let mut mods = pane_with(&home, &mut c, PANE, &[GUARD, SHIELD]);

    // Watched, and nothing known to draw it yet: the mods stay where they are.
    watch(&mut c, "mac-1", None, true);
    changed(&mut c, |m| m.is_empty());
    mods[0].report(json!({ "id": SHIELD, "pending": { "path": "a.rs\u{1b}[2J", "by": "other" } }));
    let set = changed(&mut c, |m| m.len() == 1);
    assert_eq!(set[0]["id"], GUARD, "a report is its own mod's, whatever it calls itself");
    assert_eq!(set[0]["pending"]["path"], "a.rs[2J");
    assert_eq!(mods[0].shown(), Some(false));

    // The page has a card for the guard, and none for the shield.
    watch(&mut c, "mac-1", Some(&[GUARD]), false);
    mods[0].until_shown(true, WAIT);
    mods[1].report(json!({ "blocked": 1 }));
    changed(&mut c, |m| m.len() == 2);
    assert_eq!(mods[1].shown(), Some(false));

    c.ok("mods.act", json!({ "pane": PANE, "mod": GUARD, "action": "deny", "target": null }));
    assert!(wait_until(WAIT, || !mods[0].acts().is_empty()));
    assert_eq!(mods[0].acts(), [json!({ "action": "deny", "target": null })]);
    assert_eq!(mods[1].acts(), [] as [Value; 0]);
    // A mod that isn't there, and an action no mod takes.
    for bad in [json!({ "pane": PANE, "mod": "conch-detach", "action": "deny" }), json!({ "pane": PANE, "mod": GUARD, "action": "a\nb" })] {
        let id = c.send(request_with("mods.act", &bad));
        let reply = c.wait_reply(id, WAIT);
        assert!(reply_result("mods.act", reply).is_err(), "{bad}");
    }

    // A client that comes later is told the set as it stands.
    let mut late = Client::connect_as(&home, "ws", "cc", 1);
    watch(&mut late, "ipad-1", Some(&[GUARD]), true);
    assert_eq!(changed(&mut late, |m| m.len() == 2)[0]["id"], GUARD);

    // The guard's session ends: its report goes.
    drop(mods.remove(0));
    assert_eq!(changed(&mut c, |m| m.len() == 1)[0]["id"], SHIELD);
}

#[test]
fn a_phone_on_the_pane_or_a_client_gone_quiet_puts_the_mod_back() {
    let home = Home::new();
    let _h = holders(&home);
    let mut mac = Client::connect_as(&home, "ws", MAC, 1);
    let mut phone = Client::connect_as(&home, "ws", PHONE, 1);
    let mods = pane_with(&home, &mut mac, PANE, &[GUARD]);
    watch(&mut mac, "mac-1", Some(&[GUARD]), true);
    mods[0].until_shown(true, WAIT);

    // The phone has no sidebar: whoever holds it sees only the terminal.
    watch(&mut phone, "phone-1", Some(&[]), true);
    mods[0].until_shown(false, WAIT);
    phone.ok("mods.watch", json!({ "pane": PANE, "client": "phone-1", "gone": true }));
    mods[0].until_shown(true, WAIT);

    // The Mac stops saying so (asleep, or its link is down).
    mods[0].until_shown(false, LEASE + Duration::from_secs(5));
    // And back, on a new connection (the daemon let the silent one go too).
    let mut mac = Client::connect_as(&home, "ws", MAC, 2);
    watch(&mut mac, "mac-1", Some(&[GUARD]), true);
    mods[0].until_shown(true, WAIT);
}

#[test]
fn a_daemon_that_dies_puts_the_mod_back_at_once() {
    let home = Home::new();
    let _h = holders(&home);
    let mut c = Client::connect_as(&home, "ws", MAC, 1);
    let mut mods = pane_with(&home, &mut c, PANE, &[GUARD]);
    mods[0].report(json!({ "last": null }));
    watch(&mut c, "mac-1", Some(&[GUARD]), true);
    mods[0].until_shown(true, WAIT);
    signal(home.daemon_pid("ws"), libc::SIGKILL);
    mods[0].until_shown(false, WAIT);
    // The link outlives it, as the shell does: the next daemon finds it.
    drop(c);
    let mut c = Client::connect_as(&home, "ws", MAC, 2);
    watch(&mut c, "mac-1", Some(&[GUARD]), true);
    changed(&mut c, |m| m.len() == 1);
    mods[0].until_shown(true, WAIT);
}

#[test]
fn a_process_in_no_pane_gets_no_link() {
    let home = Home::new();
    let _h = holders(&home);
    let mut c = Client::connect_as(&home, "ws", MAC, 1);
    pane_with(&home, &mut c, PANE, &[]);
    // This test runs in none of that home's panes, whatever it inherited.
    let mut cmd = home.command();
    let o = cmd.args(["conch", "mod", "link", GUARD]).env("HUT_PANE", PANE).stdin(Stdio::null()).output().unwrap();
    assert_eq!(o.status.code(), Some(2), "{}", String::from_utf8_lossy(&o.stderr));
    assert!(o.stdout.is_empty());
}

const JOB: &str = "d7fe4c93";

/// Kills the links it holds on drop.
struct Links(Vec<std::process::Child>);

impl Drop for Links {
    fn drop(&mut self) {
        for c in &mut self.0 {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

/// Links for `names` of background job `job`, held as its session's mods do:
/// by processes in no pane, whatever pane the environment names.
fn job_with(home: &Home, job: &str, names: &[&str]) -> (Links, Vec<Mod>) {
    let dir = home.scratch(&format!("job-{job}"));
    std::fs::create_dir_all(&dir).unwrap();
    let mut links = Links(Vec::new());
    let mods = names
        .iter()
        .map(|n| {
            let out = dir.join(format!("{n}.out"));
            let mut cmd = home.command();
            cmd.args(["conch", "mod", "link", n, "--job", job]).env("HUT_PANE", PANE);
            let mut child = cmd.stdin(Stdio::piped()).stdout(std::fs::File::create(&out).unwrap()).spawn().unwrap();
            let input = std::os::fd::OwnedFd::from(child.stdin.take().unwrap()).into();
            links.0.push(child);
            let m = Mod { input, out };
            m.until_shown(false, WAIT);
            m
        })
        .collect();
    (links, mods)
}

fn watch_of(c: &mut Client, of: &str, client: &str, shows: Option<&[&str]>) {
    c.ok("mods.watch", json!({ "pane": of, "client": client, "shows": shows, "fresh": true }));
}

/// The next set told for `of` that has `n` reports.
fn set_of(c: &mut Client, of: &str, n: usize) -> Vec<Value> {
    let e = c
        .wait_event(WAIT, |e| {
            e.name == "mods.changed" && e.payload["pane"] == of && e.payload["mods"].as_array().unwrap().len() == n
        })
        .unwrap_or_else(|| panic!("no set of {n} for {of}"));
    e.payload["mods"].as_array().unwrap().clone()
}

#[test]
fn a_background_sessions_mods_are_watched_by_its_job() {
    let home = Home::new();
    let _h = holders(&home);
    let mut c = Client::connect_as(&home, "ws", MAC, 1);
    let mut of_pane = pane_with(&home, &mut c, PANE, &[GUARD]);
    let (_l1, mut one) = job_with(&home, JOB, &[GUARD, SHIELD]);
    let (_l2, mut two) = job_with(&home, "0a1b2c3d", &[GUARD]);
    of_pane[0].report(json!({ "of": "pane" }));
    one[0].report(json!({ "of": "one" }));
    two[0].report(json!({ "of": "two" }));

    // Two tabs, each on its own session; neither hears the pane's, though
    // both sessions inherited its name.
    let (a, b) = (format!("job:{JOB}"), "job:0a1b2c3d");
    watch_of(&mut c, &a, "tab-1", Some(&[GUARD]));
    assert_eq!(set_of(&mut c, &a, 1)[0]["of"], "one");
    watch_of(&mut c, b, "tab-2", Some(&[GUARD]));
    assert_eq!(set_of(&mut c, b, 1)[0]["of"], "two");
    one[0].until_shown(true, WAIT);
    two[0].until_shown(true, WAIT);
    assert_eq!(of_pane[0].shown(), Some(false));

    // A button goes to the session its tab shows, and no other.
    c.ok("mods.act", json!({ "pane": a, "mod": GUARD, "action": "allow", "target": null }));
    assert!(wait_until(WAIT, || one[0].acts().len() == 1));
    assert!(two[0].acts().is_empty() && of_pane[0].acts().is_empty());

    // A second tab on the first session, with no card for it: one no is a no.
    watch_of(&mut c, &a, "tab-3", Some(&[]));
    one[0].until_shown(false, WAIT);
    c.ok("mods.watch", json!({ "pane": a, "client": "tab-3", "gone": true }));
    one[0].until_shown(true, WAIT);

    // The tab goes back to the list: the session's mods draw again, and a
    // session nobody watches takes no button.
    c.ok("mods.watch", json!({ "pane": a, "client": "tab-1", "gone": true }));
    one[0].until_shown(false, WAIT);
    for of in [a.as_str(), "job:ffffffff", "job:../../x"] {
        let id = c.send(request_with("mods.act", &json!({ "pane": of, "mod": GUARD, "action": "allow" })));
        let reply = c.wait_reply(id, WAIT);
        assert!(reply_result("mods.act", reply).is_err(), "{of}");
    }
    assert_eq!(one[0].acts().len(), 1);
}

#[test]
fn one_of_a_jobs_mods_has_the_beacon_and_hands_it_on() {
    let home = Home::new();
    let _h = holders(&home);
    let (mut links, mods) = job_with(&home, JOB, &[GUARD, SHIELD]);
    let has = |m: &Mod| m.lines().iter().rev().find_map(|l| l["beacon"].as_bool()).unwrap_or(false);
    assert!(wait_until(WAIT, || has(&mods[0]) != has(&mods[1])), "one has it");
    let first = usize::from(has(&mods[1]));
    links.0[first].kill().unwrap();
    links.0[first].wait().unwrap();
    assert!(wait_until(WAIT, || has(&mods[1 - first])), "the other takes it over");
}

#[test]
fn a_job_link_needs_a_jobs_id() {
    let home = Home::new();
    let _h = holders(&home);
    for bad in ["", "xyz", "../../etc", "D7FE4C93", "d7fe4c93a"] {
        let mut cmd = home.command();
        let o = cmd.args(["conch", "mod", "link", GUARD, "--job", bad]).stdin(Stdio::null()).output().unwrap();
        assert_eq!(o.status.code(), Some(2), "{bad:?}: {}", String::from_utf8_lossy(&o.stderr));
    }
}
