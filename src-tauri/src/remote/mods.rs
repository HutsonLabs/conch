// What a host's pane's Claude Code mods report, for a tab that shows the
// pane (`hut_proto::mods`; hut-server's mods.rs is the host's half; a pane on
// this machine is holders.rs' `Attachment::on_mods`).
//
// A tab's watch is a thread that says `mods.watch` over the workspace's
// session every `RENEW`, and at once when what the page shows changes or the
// session connects. The reports come back as `mods.changed`, through
// remote::term's tap, to the tab's `pty://mods`. While the session is down
// the tab is given an empty set: its cards could neither change nor answer,
// and the host, no longer hearing the watch, has the mods draw in the
// terminal again. A server without the `mods` capability is never asked.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};

use hut_proto::mods::{self, Act, Watch};

use super::term::{Cap, Screen, Sent};

struct State {
    shows: Option<Vec<String>>,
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
            state: Mutex::new(State { shows: None, ended: false, turn: 0 }),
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
        let act = Act { pane: self.pane.clone(), module, action, target };
        match self.cap.request(mods::ACT, serde_json::to_value(act).map_err(|e| e.to_string())?) {
            Sent::Done(_) => Ok(()),
            Sent::NotRun(why) | Sent::Failed(why) => Err(why),
            Sent::Unknown(why) => Err(format!("it may not have arrived: {why}")),
        }
    }

    fn say(&self, shows: Option<Vec<String>>, fresh: bool, gone: bool) -> bool {
        let w = Watch { pane: self.pane.clone(), client: self.client.clone(), shows, fresh, gone };
        serde_json::to_value(w).is_ok_and(|v| matches!(self.cap.request(mods::WATCH, v), Sent::Done(_)))
    }

    fn run(&self) {
        // The connection the watch was last said on, while it stands.
        let mut on: Option<u64> = None;
        loop {
            let (shows, ended, turn) = {
                let st = self.lock();
                (st.shows.clone(), st.ended, st.turn)
            };
            if ended {
                if on.is_some() && self.cap.mods_up() {
                    self.say(None, false, true);
                }
                return;
            }
            let epoch = self.cap.epoch();
            let said = self.cap.mods_up() && self.say(shows, on != Some(epoch), false);
            if said {
                on = Some(epoch);
            } else if on.take().is_some() {
                self.screen.mods(0, &[]);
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
        fn mods(&self, _: u64, mods: &[Value]) {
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
