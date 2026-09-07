// Automatic language-server installs: what a workspace's files need, and
// running the install for it on the workspace's own host.
//
// Stub: the tests below pin the behavior; the bodies follow.

use std::collections::BTreeMap;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::Value;

/// Directory names never worth counting: dependency trees, build output,
/// git's own store, vendored copies.
pub const SKIP_DIRS: &[&str] = &["node_modules", "target", ".git", "vendor"];

/// The non-git walk's ceiling, local or remote.
pub const WALK_CAP: usize = 20_000;

/// Extension → file count over `paths`, skipping anything under a SKIP_DIRS
/// component and files with no extension.
pub fn tally_exts<'a>(_paths: impl IntoIterator<Item = &'a str>) -> BTreeMap<String, usize> {
    todo!()
}

/// The local install's argv: a login shell, so brew and bun are on PATH.
pub fn local_argv(_command: &str) -> Vec<String> {
    todo!()
}

/// The same for a remote host, as one ssh exec line.
pub fn remote_command(_command: &str) -> String {
    todo!()
}

/// `find` for a remote non-git workspace, pruned and capped.
pub fn find_command(_root: &str, _cap: usize) -> String {
    todo!()
}

/// Shell line answering "is each of `names` runnable" on a remote host, one
/// 1/0 line per name.
pub fn probe_script(_names: &[String]) -> String {
    todo!()
}

/// The 1/0 lines back into bools, padded with false when the script died early.
pub fn parse_probe_output(_out: &str, _n: usize) -> Vec<bool> {
    todo!()
}

pub enum InstallState<'a> {
    Running { line: &'a str },
    Done { code: i32 },
    Failed { code: Option<i32>, detail: Option<&'a str> },
}

/// The `lsp://install` payload.
pub fn install_event(_id: &str, _server: &str, _state: InstallState) -> Value {
    todo!()
}

/// At most one line per `gap`; a line arriving inside the gap waits as the
/// pending one (replacing any earlier pending), so the last line always gets out.
pub struct LineThrottle {
    _gap: Duration,
}

impl LineThrottle {
    pub fn new(gap: Duration) -> Self {
        Self { _gap: gap }
    }

    pub fn push(&mut self, _line: String, _now: Instant) -> Option<String> {
        todo!()
    }

    /// The pending line if the gap has passed.
    pub fn due(&mut self, _now: Instant) -> Option<String> {
        todo!()
    }

    /// Whatever is pending, unconditionally (the command is over).
    pub fn flush(&mut self) -> Option<String> {
        todo!()
    }
}

/// One install in flight: which host it's on, how to stop it.
pub struct Running {
    pub host: String,
    pub cancelled: bool,
    pub pgid: Option<i32>,
    pub notify: Option<Arc<tokio::sync::Notify>>,
}

/// The installs in flight, by id. Managed by tauri; cloned into the threads
/// that watch each child.
#[derive(Clone, Default)]
pub struct Installs(Arc<Mutex<HashMap<String, Running>>>);

impl Installs {
    /// Reserve `id` on `host`: refused when the id is already running or
    /// another install is running on that host.
    pub fn claim(&self, _id: &str, _host: &str) -> Result<(), String> {
        todo!()
    }

    pub fn release(&self, _id: &str) {
        todo!()
    }

    pub fn is_running(&self, _id: &str) -> bool {
        todo!()
    }

    /// Kill the install; false when there is none by that id.
    pub fn cancel(&self, _id: &str) -> bool {
        todo!()
    }
}

pub type Sink = Arc<dyn Fn(Value) + Send + Sync>;

/// Spawn `argv` locally and stream its output through `sink` as
/// lsp://install events until it exits. The returned handle joins when the
/// final done/failed event has been sent.
pub fn run_local(
    _installs: &Installs,
    _id: &str,
    _server: &str,
    _argv: Vec<String>,
    _sink: Sink,
) -> Result<std::thread::JoinHandle<()>, String> {
    todo!()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tally(paths: &[&str]) -> BTreeMap<String, usize> {
        tally_exts(paths.iter().copied())
    }

    #[test]
    fn tally_counts_extensions_and_skips_the_noise_dirs() {
        let got = tally(&[
            "a/b.py",
            "c.RS",
            "src/lib.rs",
            "node_modules/x/index.js",
            "target/debug/y.rs",
            "vendor/z.go",
            ".git/hooks/pre-commit.sh",
            "deep/vendor/w.py",
            "Makefile",
            ".gitignore",
            "d/.hidden.py",
            "",
        ]);
        let mut want = BTreeMap::new();
        want.insert("py".to_string(), 2);
        want.insert("rs".to_string(), 2);
        assert_eq!(got, want);
    }

    #[test]
    fn tally_does_not_confuse_a_skip_name_in_a_file_with_a_directory() {
        // vendor.rs is a file; only a *directory* component prunes.
        let got = tally(&["vendor.rs", "x/target.py"]);
        assert_eq!(got.get("rs"), Some(&1));
        assert_eq!(got.get("py"), Some(&1));
    }

    #[test]
    fn local_argv_is_a_login_zsh() {
        assert_eq!(
            local_argv("brew install pyright"),
            vec!["/bin/zsh", "-lc", "brew install pyright"]
        );
    }

    #[test]
    fn remote_command_runs_the_login_shell_and_quotes() {
        let cmd = remote_command("brew install pyright && echo it's");
        assert_eq!(cmd, r#""$SHELL" -lc 'brew install pyright && echo it'\''s'"#);
    }

    #[test]
    fn find_command_prunes_and_caps() {
        let cmd = find_command("/srv/it's", 20_000);
        assert!(cmd.starts_with("find '/srv/it'\\''s' "), "{cmd}");
        for d in SKIP_DIRS {
            assert!(cmd.contains(&format!("-name '{d}'")), "{cmd} lacks {d}");
        }
        assert!(cmd.contains("-prune"));
        assert!(cmd.contains("-type f"));
        assert!(cmd.ends_with("| head -n 20000"), "{cmd}");
    }

    #[test]
    fn probe_script_and_its_parse() {
        let s = probe_script(&["bun".into(), "xcrun:clangd".into()]);
        assert!(s.contains("'bun'"), "{s}");
        assert!(s.contains("'xcrun:clangd'"), "{s}");
        assert!(s.contains("xcrun --find"), "{s}");
        assert_eq!(parse_probe_output("1\n0\n", 2), vec![true, false]);
        assert_eq!(parse_probe_output("1\n", 3), vec![true, false, false]);
        assert_eq!(parse_probe_output("", 1), vec![false]);
    }

    #[test]
    fn event_payload_shapes() {
        let running = install_event("i1", "python", InstallState::Running { line: "Pouring…" });
        assert_eq!(
            running,
            serde_json::json!({ "id": "i1", "server": "python", "state": "running", "line": "Pouring…" })
        );
        let done = install_event("i1", "python", InstallState::Done { code: 0 });
        assert_eq!(
            done,
            serde_json::json!({ "id": "i1", "server": "python", "state": "done", "code": 0, "detail": null })
        );
        let failed = install_event(
            "i1",
            "python",
            InstallState::Failed { code: Some(1), detail: Some("no bottle") },
        );
        assert_eq!(
            failed,
            serde_json::json!({ "id": "i1", "server": "python", "state": "failed", "code": 1, "detail": "no bottle" })
        );
        let killed = install_event("i1", "python", InstallState::Failed { code: None, detail: None });
        assert_eq!(killed["code"], Value::Null);
    }

    #[test]
    fn throttle_lets_ten_a_second_through_and_keeps_the_last() {
        let mut t = LineThrottle::new(Duration::from_millis(100));
        let t0 = Instant::now();
        let mut out = Vec::new();
        for i in 0..25 {
            if let Some(l) = t.push(format!("l{i}"), t0) {
                out.push(l);
            }
        }
        assert_eq!(out, vec!["l0"]);
        assert_eq!(t.flush(), Some("l24".to_string()));
        assert_eq!(t.flush(), None);
    }

    #[test]
    fn throttle_spaces_lines_by_the_gap_and_releases_a_pending_one_when_due() {
        let mut t = LineThrottle::new(Duration::from_millis(100));
        let t0 = Instant::now();
        assert_eq!(t.push("a".into(), t0), Some("a".into()));
        assert_eq!(t.push("b".into(), t0 + Duration::from_millis(50)), None);
        assert_eq!(t.due(t0 + Duration::from_millis(60)), None);
        // At 100ms the newest line goes out; b is superseded, never shown.
        assert_eq!(t.push("c".into(), t0 + Duration::from_millis(100)), Some("c".into()));
        assert_eq!(t.push("d".into(), t0 + Duration::from_millis(120)), None);
        assert_eq!(t.due(t0 + Duration::from_millis(200)), Some("d".into()));
        assert_eq!(t.flush(), None);
    }

    #[test]
    fn claim_refuses_a_duplicate_id_and_a_second_install_per_host() {
        let inst = Installs::default();
        inst.claim("a", "local").unwrap();
        assert!(inst.claim("a", "local").is_err());
        assert!(inst.claim("b", "local").is_err(), "one install per host");
        inst.claim("c", "u@h:22").unwrap();
        assert!(inst.is_running("a"));
        inst.release("a");
        assert!(!inst.is_running("a"));
        inst.claim("b", "local").unwrap();
        assert!(!inst.cancel("nope"));
    }

    fn collect(argv: &[&str], id: &str) -> Vec<Value> {
        let inst = Installs::default();
        let got: Arc<Mutex<Vec<Value>>> = Arc::default();
        let sink_got = got.clone();
        let sink: Sink = Arc::new(move |v| sink_got.lock().unwrap().push(v));
        let h = run_local(&inst, id, "sh", argv.iter().map(|s| s.to_string()).collect(), sink)
            .expect("spawn");
        h.join().unwrap();
        assert!(!inst.is_running(id), "released after exit");
        let v = got.lock().unwrap().clone();
        v
    }

    #[test]
    fn a_failing_command_reports_failed_with_its_exit_code_and_last_line() {
        let events = collect(&["/bin/sh", "-c", "echo hi; echo last; exit 3"], "t-fail");
        let last = events.last().expect("a final event");
        assert_eq!(last["state"], "failed");
        assert_eq!(last["code"], 3);
        assert_eq!(last["detail"], "last");
        assert_eq!(last["id"], "t-fail");
        assert_eq!(last["server"], "sh");
        // Every line got out (the throttle flushes the pending one at exit).
        let lines: Vec<&str> = events
            .iter()
            .filter(|e| e["state"] == "running")
            .map(|e| e["line"].as_str().unwrap())
            .collect();
        assert!(lines.contains(&"last"), "{lines:?}");
    }

    #[test]
    fn a_clean_exit_reports_done_with_code_zero() {
        let events = collect(&["/bin/sh", "-c", "echo ok"], "t-ok");
        let last = events.last().unwrap();
        assert_eq!(last["state"], "done");
        assert_eq!(last["code"], 0);
    }

    #[test]
    fn a_duplicate_id_is_refused_while_the_first_runs() {
        let inst = Installs::default();
        let sink: Sink = Arc::new(|_| {});
        let argv = |s: &str| vec!["/bin/sh".to_string(), "-c".to_string(), s.to_string()];
        let h = run_local(&inst, "dup", "sh", argv("sleep 0.3"), sink.clone()).unwrap();
        assert!(run_local(&inst, "dup", "sh", argv("true"), sink.clone()).is_err());
        assert!(inst.cancel("dup"));
        h.join().unwrap();
        assert!(!inst.is_running("dup"));
    }
}
