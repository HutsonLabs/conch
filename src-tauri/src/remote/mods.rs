// What a host's pane's Claude Code mods report, for a tab that shows the
// pane (`hut_proto::mods`; conch-server's mods.rs is the host's half; a pane on
// this machine is holders.rs' `Attachment::on_mods`).
//
// A tab's watch is a thread that says `mods.watch` over the workspace's
// session every `RENEW`, and at once when what the page shows changes or the
// session connects. The reports come back as `mods.changed`, through
// remote::term's tap, to the tab's `pty://mods`. While the session is down
// the tab is given an empty set: its cards could neither change nor answer,
// and the host, no longer hearing the watch, has the mods draw in the
// terminal again. While the pane shows a background session (`viewing`, what
// the page read off its screen) the watch is of that job's links
// (`hut_proto::mods::job_pane`) and not the pane's. A server without the `mods` capability is never asked.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

use hut_proto::mods::{self, Act, Watch};

use super::term::{Cap, Screen, Sent};

struct State {
    /// The background session the pane shows.
    job: Option<String>,
    shows: Option<Vec<String>>,
    /// The page has no reports of what it shows now: the next watch asks for
    /// the whole set.
    fresh: bool,
    ended: bool,
    /// Bumped by whatever wants the next `mods.watch` said now.
    turn: u64,
}

/// One tab's watch of one pane.
pub(crate) struct ModsWatch {
    pane: String,
    client: String,
    cap: Arc<dyn Cap>,
    screen: Arc<dyn Screen>,
    state: Mutex<State>,
    wake: Condvar,
}

/// A name no other tab on any machine has: the host tells its viewers apart
/// by it.
fn client_name() -> String {
    use std::hash::{BuildHasher, Hasher};
    static NEXT: AtomicU64 = AtomicU64::new(0);
    static APP: std::sync::LazyLock<u64> =
        std::sync::LazyLock::new(|| std::collections::hash_map::RandomState::new().build_hasher().finish());
    format!("{:016x}-{}-{}", *APP, std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed))
}

impl ModsWatch {
    pub(crate) fn start(pane: String, cap: Arc<dyn Cap>, screen: Arc<dyn Screen>) -> Arc<Self> {
        let me = Arc::new(ModsWatch {
            pane,
            client: client_name(),
            cap,
            screen,
            state: Mutex::new(State { job: None, shows: None, fresh: false, ended: false, turn: 0 }),
            wake: Condvar::new(),
        });
        let run = me.clone();
        std::thread::spawn(move || run.run());
        me
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn change(&self, f: impl FnOnce(&mut State)) {
        let mut st = self.lock();
        f(&mut st);
        st.turn += 1;
        self.wake.notify_all();
    }

    /// The mods the page draws a card for (None: it doesn't know yet).
    pub(crate) fn shows(&self, shows: Option<Vec<String>>) {
        if self.lock().shows != shows {
            self.change(|st| st.shows = shows);
        }
    }

    /// The pane shows background session `job` (None: none, its own). The
    /// page dropped its reports before it said so, so the set is asked for
    /// again even where the job is the one last heard of: a page that lost a
    /// session and found it again may say both within one request.
    pub(crate) fn viewing(&self, job: Option<String>) {
        self.change(|st| {
            st.job = job;
            st.fresh = true;
        });
    }

    /// What the watch is of: the job the pane shows, else the pane.
    fn target(&self, job: Option<&str>) -> String {
        job.and_then(mods::job_pane).unwrap_or_else(|| self.pane.clone())
    }

    /// The host's word on a pane or a job: the tab's, if it is what the tab
    /// watches now.
    pub(crate) fn heard(&self, c: &mods::Changed) {
        let st = self.lock();
        if !st.ended && self.target(st.job.as_deref()) == c.pane {
            self.screen.mods(c.now, st.job.as_deref(), &c.mods);
        }
    }

    /// The session's link changed.
    pub(crate) fn poke(&self) {
        self.change(|_| {});
    }

    /// The tab is gone.
    pub(crate) fn end(&self) {
        self.change(|st| st.ended = true);
    }

    /// A card's button, to its mod.
    pub(crate) fn act(&self, module: String, action: String, target: Option<String>) -> Result<(), String> {
        if !self.cap.mods_up() {
            return Err("the host isn't connected".into());
        }
        let act = Act { pane: self.target(self.lock().job.as_deref()), module, action, target };
        match self.cap.request(mods::ACT, serde_json::to_value(act).map_err(|e| e.to_string())?) {
            Sent::Done(_) => Ok(()),
            Sent::NotRun(why) | Sent::Failed(why) => Err(why),
            Sent::Unknown(why) => Err(format!("it may not have arrived: {why}")),
        }
    }

    fn say(&self, pane: &str, shows: Option<Vec<String>>, fresh: bool, gone: bool) -> bool {
        let w = Watch { pane: pane.into(), client: self.client.clone(), shows, fresh, gone };
        serde_json::to_value(w).is_ok_and(|v| matches!(self.cap.request(mods::WATCH, v), Sent::Done(_)))
    }

    fn run(&self) {
        // The connection the watch was last said on, while it stands, and
        // what it was of.
        let mut on: Option<(u64, String)> = None;
        loop {
            let (job, shows, fresh, ended, turn) = {
                let mut st = self.lock();
                (st.job.clone(), st.shows.clone(), std::mem::take(&mut st.fresh), st.ended, st.turn)
            };
            if ended {
                if let Some((_, was)) = on.filter(|_| self.cap.mods_up()) {
                    self.say(&was, None, false, true);
                }
                return;
            }
            let now = (self.cap.epoch(), self.target(job.as_deref()));
            // Another session on the screen: the last one's mods are let go.
            if let Some((_, was)) = on.take_if(|(_, was)| *was != now.1) {
                if self.cap.mods_up() {
                    self.say(&was, None, false, true);
                }
            }
            let said = self.cap.mods_up() && self.say(&now.1, shows, fresh || on.as_ref() != Some(&now), false);
            if said {
                on = Some(now);
            } else if on.take().is_some() {
                self.screen.mods(0, job.as_deref(), &[]);
            }
            let st = self.lock();
            let _ = self.wake.wait_timeout_while(st, mods::RENEW, |st| st.turn == turn);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::sync::atomic::AtomicBool;
    use std::time::{Duration, Instant};

    #[derive(Default)]
    struct Host {
        up: AtomicBool,
        old: AtomicBool,
        epoch: AtomicU64,
        got: Mutex<Vec<(String, Value)>>,
        /// Held by a test: requests wait on their way (`waiting`).
        gate: Mutex<()>,
        waiting: AtomicBool,
    }

    impl Cap for Host {
        fn up(&self) -> bool {
            self.up.load(Ordering::SeqCst)
        }
        fn mods_up(&self) -> bool {
            self.up() && !self.old.load(Ordering::SeqCst)
        }
        fn epoch(&self) -> u64 {
            self.epoch.load(Ordering::SeqCst)
        }
        fn request(&self, cmd: &str, args: Value) -> Sent {
            self.waiting.store(true, Ordering::SeqCst);
            drop(self.gate.lock().unwrap());
            self.waiting.store(false, Ordering::SeqCst);
            self.got.lock().unwrap().push((cmd.into(), args));
            Sent::Done(json!({}))
        }
    }

    impl Host {
        fn last(&self) -> Value {
            self.got.lock().unwrap().last().map(|(_, v)| v.clone()).unwrap_or_default()
        }
        fn count(&self) -> usize {
            self.got.lock().unwrap().len()
        }
    }

    #[derive(Default)]
    struct Tab(Mutex<Vec<Vec<Value>>>);
    impl Screen for Tab {
        fn output(&self, _: &[u8]) {}
        fn exit(&self, _: bool) {}
        fn mods(&self, _: u64, _: Option<&str>, mods: &[Value]) {
            self.0.lock().unwrap().push(mods.to_vec());
        }
    }

    fn wait_for(what: &str, f: impl Fn() -> bool) {
        let until = Instant::now() + Duration::from_secs(3);
        while !f() {
            assert!(Instant::now() < until, "timed out: {what}");
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    #[test]
    fn a_watch_follows_the_page_and_the_session() {
        let (host, tab) = (Arc::new(Host::default()), Arc::new(Tab::default()));
        let w = ModsWatch::start("p1".into(), host.clone(), tab.clone());
        std::thread::sleep(Duration::from_millis(50));
        assert_eq!(host.count(), 0, "nothing said while the session is down");

        host.up.store(true, Ordering::SeqCst);
        w.poke();
        wait_for("the first watch", || host.count() == 1);
        assert_eq!((&host.last()["shows"], &host.last()["fresh"]), (&Value::Null, &json!(true)));
        w.shows(Some(vec!["conch-a".into()]));
        wait_for("what the page shows", || host.last()["shows"] == json!(["conch-a"]));
        assert_eq!(host.last()["fresh"], false);
        w.act("conch-a".into(), "allow".into(), None).unwrap();
        assert_eq!(host.last(), json!({ "pane": "p1", "mod": "conch-a", "action": "allow", "target": null }));

        // The session goes: the cards do too, and a button says why not.
        host.up.store(false, Ordering::SeqCst);
        w.poke();
        wait_for("an empty set", || tab.0.lock().unwrap().last() == Some(&vec![]));
        assert!(w.act("conch-a".into(), "allow".into(), None).is_err());
        // Back: the same say, and the set anew.
        host.epoch.store(1, Ordering::SeqCst);
        host.up.store(true, Ordering::SeqCst);
        w.poke();
        wait_for("a fresh watch", || host.last()["fresh"] == true && host.last()["shows"] == json!(["conch-a"]));

        w.end();
        wait_for("the end", || host.last()["gone"] == true);
    }

    #[test]
    fn a_watch_moves_to_the_session_on_the_screen_and_back() {
        let (host, tab) = (Arc::new(Host::default()), Arc::new(Tab::default()));
        host.up.store(true, Ordering::SeqCst);
        let w = ModsWatch::start("p1".into(), host.clone(), tab.clone());
        w.shows(Some(vec!["conch-a".into()]));
        wait_for("the pane's watch", || host.last()["shows"] == json!(["conch-a"]));
        let of = |pane: &str, n: u64| mods::Changed { pane: pane.into(), now: n, mods: vec![json!({ "id": "conch-a", "n": n })] };

        w.viewing(Some("d7fe4c93".into()));
        wait_for("the job's watch", || host.last()["pane"] == "job:d7fe4c93");
        assert_eq!((&host.last()["fresh"], &host.last()["shows"]), (&json!(true), &json!(["conch-a"])));
        let said = host.got.lock().unwrap().clone();
        let (_, gone) = &said[said.len() - 2];
        assert_eq!((&gone["pane"], &gone["gone"]), (&json!("p1"), &json!(true)), "the pane's was let go first");
        // Only what is on the screen is heard, and acted on.
        w.heard(&of("p1", 1));
        w.heard(&of("job:00000000", 2));
        w.heard(&of("job:d7fe4c93", 3));
        assert_eq!(*tab.0.lock().unwrap(), [vec![json!({ "id": "conch-a", "n": 3 })]]);
        w.act("conch-a".into(), "allow".into(), None).unwrap();
        assert_eq!(host.last()["pane"], "job:d7fe4c93");

        w.viewing(None);
        wait_for("the pane's again", || host.last()["pane"] == "p1" && host.last()["fresh"] == true);
        w.end();
        wait_for("the end", || host.last()["gone"] == true);
        assert_eq!(host.last()["pane"], "p1");
        w.heard(&of("p1", 4));
        assert_eq!(tab.0.lock().unwrap().len(), 1, "nothing once the tab has ended");
    }

    /// A reconnect replays the screen, so the page loses the session it shows
    /// and finds it again, maybe all while one `mods.watch` is on its way. It
    /// dropped the reports with it, and must be sent them again.
    #[test]
    fn a_session_lost_and_found_during_a_request_is_told_anew() {
        let (host, tab) = (Arc::new(Host::default()), Arc::new(Tab::default()));
        host.up.store(true, Ordering::SeqCst);
        let w = ModsWatch::start("p1".into(), host.clone(), tab.clone());
        w.viewing(Some("d7fe4c93".into()));
        wait_for("the job's watch", || host.last()["pane"] == "job:d7fe4c93");
        std::thread::sleep(Duration::from_millis(50));

        let said = host.count();
        {
            let _slow = host.gate.lock().unwrap();
            w.poke();
            wait_for("a request on its way", || host.waiting.load(Ordering::SeqCst));
            w.viewing(None);
            w.viewing(Some("d7fe4c93".into()));
        }
        let fresh = || {
            let got = host.got.lock().unwrap();
            got[said..].iter().any(|(_, v)| v["pane"] == "job:d7fe4c93" && v["fresh"] == true)
        };
        wait_for("the set asked for again", fresh);
        // And once: the watch then goes on as before.
        w.poke();
        wait_for("a plain renewal", || host.last()["fresh"] == false);
        w.end();
    }

    #[test]
    fn a_server_without_mods_is_never_asked() {
        let (host, tab) = (Arc::new(Host::default()), Arc::new(Tab::default()));
        host.up.store(true, Ordering::SeqCst);
        host.old.store(true, Ordering::SeqCst);
        let w = ModsWatch::start("p1".into(), host.clone(), tab.clone());
        w.shows(Some(vec!["conch-a".into()]));
        std::thread::sleep(Duration::from_millis(80));
        w.end();
        assert_eq!(host.count(), 0);
        assert!(tab.0.lock().unwrap().is_empty());
    }
}
