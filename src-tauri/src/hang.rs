// Freezes, written down while they are still happening.
//
// A freeze leaves nothing behind. No panic reaches panic.log, macOS files no
// crash report for an app that is quit (or quits itself) after hanging, and
// once the process is gone the stacks that would have said why are gone with
// it. "The whole app froze after a project switch, then closed" arrived with
// exactly that much evidence: none.
//
// So a watchdog thread watches both halves of the app, once a second:
//
// - the main thread, by posting it a no-op (run_on_main_thread) and noting
//   when it last ran one. AppKit, every window's events and every
//   `#[tauri::command]` without `(async)` run there; when it stops, the
//   whole app beachballs.
// - each window's page, by the heartbeat ui/src/hangWatch.js sends every
//   second with the page's last few breadcrumbs (workspace switches, shell
//   spawns, dead links). A page stuck in a script stops beating while the
//   main thread is fine — the window paints nothing and takes no keys.
//
// A stall past its threshold writes `<logs>/hang-<utc>.txt` (crash.rs's
// `<logs>`): which half stopped, the breadcrumbs, and on macOS three seconds
// of `sample` of this process, taken while the stall is live — the main
// thread's stack at that moment is the answer. Its end is appended to the same
// file, so a stall that clears reads as one, with its length.
//
// A page only counts as stalled while it said it was focused: WebKit throttles
// the timers of a window you aren't looking at, and a slow heartbeat there is
// not a freeze.

use hut_core::sync::LockExt;
use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

/// The main thread hasn't run a posted no-op for this long: report it.
const MAIN_STALL: Duration = Duration::from_secs(4);
/// A focused page hasn't sent a heartbeat for this long: report it.
const PAGE_STALL: Duration = Duration::from_secs(6);
/// How often the watchdog looks.
const TICK: Duration = Duration::from_secs(1);

/// The latest heartbeat from each window's page.
#[derive(Default)]
pub struct Pulse(Mutex<HashMap<String, Beat>>);

struct Beat {
    at: Instant,
    focused: bool,
    crumbs: Vec<String>,
}

/// The page's heartbeat (ui/src/hangWatch.js): it is alive, whether it has
/// focus, and what it did last.
#[tauri::command(async)]
pub fn ui_heartbeat(pulse: tauri::State<'_, Pulse>, webview: tauri::Webview, focused: bool, crumbs: Vec<String>) {
    let beat = Beat { at: Instant::now(), focused, crumbs };
    pulse.0.lock_unpoisoned().insert(webview.label().to_string(), beat);
}

/// What one look found.
#[derive(Debug, PartialEq)]
enum Finding {
    /// A half of the app stopped (`who` is "main thread" or "page <label>").
    Stalled { who: String, for_: Duration },
    /// A half reported stalled is back.
    Recovered { who: String, after: Duration },
}

/// The watchdog's memory between looks: which stalls are already on file.
#[derive(Default)]
struct Judge {
    main: bool,
    pages: HashMap<String, bool>,
}

impl Judge {
    /// One look: the main thread last ran a no-op `main_idle` ago; `pages`
    /// is each window's (label, time since its heartbeat, focused). The main
    /// thread stalling is the whole story — a page can't beat through it —
    /// so pages are only judged while it runs.
    fn look(&mut self, main_idle: Duration, pages: &[(String, Duration, bool)]) -> Vec<Finding> {
        let mut out = Vec::new();
        let main_stalled = main_idle >= MAIN_STALL;
        if main_stalled != self.main {
            self.main = main_stalled;
            let who = "main thread".to_string();
            out.push(if main_stalled {
                Finding::Stalled { who, for_: main_idle }
            } else {
                Finding::Recovered { who, after: main_idle }
            });
        }
        if main_stalled {
            return out;
        }
        self.pages.retain(|label, _| pages.iter().any(|(l, ..)| l == label));
        for (label, idle, focused) in pages {
            let was = self.pages.get(label).copied().unwrap_or(false);
            // Back means a fresh beat; losing focus mid-stall is not.
            let stalled = if was { *idle >= TICK * 2 } else { *focused && *idle >= PAGE_STALL };
            if stalled != was {
                self.pages.insert(label.clone(), stalled);
                let who = format!("page {label}");
                out.push(if stalled {
                    Finding::Stalled { who, for_: *idle }
                } else {
                    Finding::Recovered { who, after: *idle }
                });
            }
        }
        out
    }
}

/// Start the watchdog. Once, at setup; desktop only (a phone has no logs).
pub fn start(app: tauri::AppHandle) {
    let Some(dir) = crate::crash::logs_dir() else { return };
    let ran = Arc::new(Mutex::new(Instant::now()));
    let spawned = std::thread::Builder::new().name("hang-watch".into()).spawn(move || {
        let mut judge = Judge::default();
        // The file the current stall is being written to, per half.
        let mut open: HashMap<String, PathBuf> = HashMap::new();
        loop {
            std::thread::sleep(TICK);
            let mark = ran.clone();
            let _ = app.run_on_main_thread(move || *mark.lock_unpoisoned() = Instant::now());
            let main_idle = ran.lock_unpoisoned().elapsed();
            let (pages, crumbs) = {
                use tauri::Manager;
                let beats = app.state::<Pulse>();
                let beats = beats.0.lock_unpoisoned();
                let pages: Vec<_> = beats.iter().map(|(l, b)| (l.clone(), b.at.elapsed(), b.focused)).collect();
                let crumbs: Vec<_> = beats.iter().map(|(l, b)| (l.clone(), b.crumbs.clone())).collect();
                (pages, crumbs)
            };
            for finding in judge.look(main_idle, &pages) {
                match finding {
                    Finding::Stalled { who, for_ } => {
                        let path = dir.join(format!("hang-{}.txt", crate::crash::utc(SystemTime::now()).replace(':', "")));
                        let _ = write_report(&path, &who, for_, &crumbs, sample);
                        eprintln!("term.hut: {who} stalled; see {}", path.display());
                        open.insert(who, path);
                    }
                    Finding::Recovered { who, after } => {
                        if let Some(path) = open.remove(&who) {
                            let line = format!("\n{} {who} is back, after {:.1}s\n", crate::crash::utc(SystemTime::now()), after.as_secs_f32());
                            let _ = append(&path, &line);
                        }
                    }
                }
            }
        }
    });
    if let Err(e) = spawned {
        eprintln!("hang watchdog failed to start: {e}");
    }
}

fn write_report(
    path: &PathBuf,
    who: &str,
    for_: Duration,
    crumbs: &[(String, Vec<String>)],
    sample: impl FnOnce() -> String,
) -> std::io::Result<()> {
    let mut text = format!(
        "{} term.hut {} pid {}\n{who} stalled ({:.1}s without a response)\n",
        crate::crash::utc(SystemTime::now()),
        env!("CARGO_PKG_VERSION"),
        std::process::id(),
        for_.as_secs_f32(),
    );
    for (label, list) in crumbs {
        text.push_str(&format!("\nbreadcrumbs, window {label} (oldest first):\n"));
        for c in list {
            text.push_str(&format!("  {c}\n"));
        }
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    // The header first, so a sample that never returns still leaves it.
    std::fs::write(path, &text)?;
    append(path, &format!("\n{}\n", sample()))
}

/// Three seconds of this process's stacks, every thread — taken while the
/// stall is live. macOS only (`sample` ships with the OS).
fn sample() -> String {
    if !cfg!(target_os = "macos") {
        return "(no sampler on this platform)".into();
    }
    let out = std::process::Command::new("/usr/bin/sample")
        .args([&std::process::id().to_string(), "3", "-mayDie"])
        .output();
    match out {
        Ok(o) => String::from_utf8_lossy(&o.stdout).into_owned(),
        Err(e) => format!("(sample failed: {e})"),
    }
}

fn append(path: &PathBuf, text: &str) -> std::io::Result<()> {
    std::fs::OpenOptions::new().append(true).open(path)?.write_all(text.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    const S: fn(u64) -> Duration = Duration::from_secs;

    fn page(label: &str, idle: u64, focused: bool) -> (String, Duration, bool) {
        (label.into(), S(idle), focused)
    }

    #[test]
    fn a_main_thread_stall_is_reported_once_and_its_end_once() {
        let mut j = Judge::default();
        assert_eq!(j.look(S(1), &[]), vec![]);
        assert_eq!(j.look(S(4), &[]), vec![Finding::Stalled { who: "main thread".into(), for_: S(4) }]);
        assert_eq!(j.look(S(9), &[]), vec![]);
        assert_eq!(j.look(S(0), &[]), vec![Finding::Recovered { who: "main thread".into(), after: S(0) }]);
        assert_eq!(j.look(S(1), &[]), vec![]);
    }

    #[test]
    fn a_focused_page_that_stops_beating_is_a_stall() {
        let mut j = Judge::default();
        assert_eq!(j.look(S(0), &[page("main", 5, true)]), vec![]);
        assert_eq!(
            j.look(S(0), &[page("main", 6, true)]),
            vec![Finding::Stalled { who: "page main".into(), for_: S(6) }]
        );
        assert_eq!(j.look(S(0), &[page("main", 20, false)]), vec![], "losing focus mid-stall is not recovery");
        assert_eq!(
            j.look(S(0), &[page("main", 0, true)]),
            vec![Finding::Recovered { who: "page main".into(), after: S(0) }]
        );
    }

    #[test]
    fn an_unfocused_page_beating_slowly_is_throttled_not_stalled() {
        let mut j = Judge::default();
        assert_eq!(j.look(S(0), &[page("main", 30, false)]), vec![]);
    }

    #[test]
    fn pages_are_not_judged_while_the_main_thread_is_stalled() {
        let mut j = Judge::default();
        let found = j.look(S(5), &[page("main", 10, true)]);
        assert_eq!(found, vec![Finding::Stalled { who: "main thread".into(), for_: S(5) }]);
    }

    #[test]
    fn a_closed_window_is_forgotten() {
        let mut j = Judge::default();
        j.look(S(0), &[page("w2", 7, true)]);
        assert_eq!(j.look(S(0), &[]), vec![]);
        assert!(j.pages.is_empty());
    }

    #[test]
    fn the_report_holds_who_the_crumbs_and_a_sample() {
        let dir = std::env::temp_dir().join(format!("termhut-hang-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("hang-test.txt");
        let crumbs = vec![("main".to_string(), vec!["12:00:01.000 switch drift".to_string()])];
        write_report(&path, "page main", S(6), &crumbs, || "SAMPLE".into()).unwrap();
        append(&path, "\nback\n").unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert!(text.contains("page main stalled (6.0s without a response)"));
        assert!(text.contains("breadcrumbs, window main (oldest first):\n  12:00:01.000 switch drift\n"));
        assert!(text.contains("\nSAMPLE\n"));
        assert!(text.ends_with("\nback\n"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
