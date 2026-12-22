// `conch-server doctor [--json] [--fix] [--lines N] [--identifier ID]` (CD20a,
// #91; docs/plans/conch-direct.html §5). Four checks, one line each (or one
// JSON object): `service` (installed, running, same version: the service
// state is `service.rs`'s own query), `log` (the last lines of the daemon's
// log), `port` (the direct port's bind state on 127.0.0.1) and `identity` (the
// key is present; its fingerprint, never the seed). Exit 0 when all pass, 1
// otherwise.
//
// `--fix` may do only three things, and only when the service is installed:
// start it when stopped, restart it when wedged, and reinstall THIS version
// (`service install`, as root, when the start or restart did not bring it up).
// It refuses when the installed binary's version differs from this binary's.
// It never writes `identity.key` or `authorized_devices`: the identity is read
// without creating or re-moding the key file.
//
// Every system touch goes through `service::Runner`, so the tests run against
// a fake and install nothing.

use std::net::TcpListener;
use std::path::PathBuf;
use std::process::ExitCode;

use serde_json::{json, Value};

use crate::identity;
use crate::paths::{self, PathEnv, ServerPaths};
use crate::service::{self, Os, Runner, State, System, Target};
use crate::tailnet::Settings;

/// The version this binary is; the installed one must match it exactly.
pub const THIS_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Log lines shown when `--lines` is not given.
pub const DEFAULT_LINES: usize = 20;

const LOOPBACK: &str = "127.0.0.1";

/// One check: its JSON name, whether it passed, a one-line summary, and the
/// details a JSON reader gets.
#[derive(Debug, Clone, PartialEq)]
pub struct Check {
    pub name: &'static str,
    pub ok: bool,
    pub summary: String,
    pub detail: Value,
}

/// One `--fix` step: the action (`start`, `restart`, `reinstall`, or `refuse`
/// when the fix was not allowed), whether it worked, and what happened.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fix {
    pub action: &'static str,
    pub ok: bool,
    pub detail: String,
}

/// The whole report: the checks as they stand after any fix, and the fixes.
#[derive(Debug, Clone, PartialEq)]
pub struct Report {
    pub checks: Vec<Check>,
    pub fixes: Vec<Fix>,
}

impl Report {
    pub fn all_ok(&self) -> bool {
        self.checks.iter().all(|c| c.ok)
    }

    /// 0 when every check passed, 1 otherwise.
    pub fn exit_code(&self) -> u8 {
        if self.all_ok() {
            0
        } else {
            1
        }
    }

    /// `{"ok", "checks": [{name, ok, summary, detail}], "fixes": [{action, ok, detail}]}`.
    pub fn to_json(&self) -> Value {
        json!({
            "ok": self.all_ok(),
            "checks": self.checks.iter().map(|c| json!({
                "name": c.name,
                "ok": c.ok,
                "summary": c.summary,
                "detail": c.detail,
            })).collect::<Vec<_>>(),
            "fixes": self.fixes.iter().map(|f| json!({
                "action": f.action,
                "ok": f.ok,
                "detail": f.detail,
            })).collect::<Vec<_>>(),
        })
    }
}

/// The service as this caller reaches it: the account's target, the unit or
/// plist file, and whether the caller is root (queries go through `runuser`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceCtx {
    pub target: Target,
    pub file: PathBuf,
    pub as_root: bool,
}

/// Everything a doctor run reads or does, passed in so tests can point it at
/// a scratch home and a fake system.
pub struct Env<'a> {
    pub path_env: PathEnv,
    /// The data dir: `identity.key`, the direct port's setting.
    pub data: PathBuf,
    /// `None` on a platform with no service.
    pub service: Option<ServiceCtx>,
    pub runner: &'a dyn Runner,
    /// Whether a reinstall may run (it needs root).
    pub is_root: bool,
    /// The daemon identifier: finds the log when no service is installed, and
    /// is what a reinstall installs.
    pub identifier: Option<String>,
    /// How many log lines to show.
    pub lines: usize,
}

/// What the service check learned that the other steps need.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Installed {
    exe: Option<PathBuf>,
    version: Option<String>,
    same_version: bool,
    log_file: Option<PathBuf>,
    state: State,
}

/// The daemon's argv as an installed file gives it: the systemd `ExecStart=`
/// words (unescaped as `service::systemd_word` escaped them) or the plist's
/// `ProgramArguments` strings (XML-unescaped).
pub fn installed_argv(os: Os, text: &str) -> Vec<String> {
    match os {
        Os::Linux => text
            .lines()
            .find_map(|l| l.strip_prefix("ExecStart="))
            .map(systemd_words)
            .unwrap_or_default(),
        Os::MacOs => {
            let Some(after) = text.split("<key>ProgramArguments</key>").nth(1) else {
                return Vec::new();
            };
            let body = after.split("</array>").next().unwrap_or("");
            body.split("<string>")
                .skip(1)
                .filter_map(|s| s.split("</string>").next())
                .map(xml_unescape)
                .collect()
        }
    }
}

/// The words of a systemd `ExecStart` value: double-quoted, with `\` escaping
/// and `%%` / `$$` standing for `%` and `$`.
fn systemd_words(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '"' {
            continue;
        }
        let mut word = String::new();
        while let Some(c) = chars.next() {
            match c {
                '"' => break,
                '\\' => {
                    if let Some(n) = chars.next() {
                        word.push(n);
                    }
                }
                '%' | '$' if chars.peek() == Some(&c) => {
                    chars.next();
                    word.push(c);
                }
                c => word.push(c),
            }
        }
        out.push(word);
    }
    out
}

fn xml_unescape(s: &str) -> String {
    s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&")
}

/// The value after `flag` in an argv.
fn argv_value(argv: &[String], flag: &str) -> Option<PathBuf> {
    argv.iter().position(|a| a == flag).and_then(|i| argv.get(i + 1)).map(PathBuf::from)
}

/// The last `n` lines of `text`.
pub fn tail(text: &str, n: usize) -> Vec<String> {
    let lines: Vec<&str> = text.lines().collect();
    lines[lines.len().saturating_sub(n)..].iter().map(|l| l.to_string()).collect()
}

/// How the direct port's loopback bind went.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PortState {
    Free,
    InUse,
    Error(String),
}

/// Try to bind 127.0.0.1:`port` and let go of it at once. Nothing listens
/// after this returns.
pub fn port_state(port: u16) -> PortState {
    match TcpListener::bind((LOOPBACK, port)) {
        Ok(_) => PortState::Free,
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => PortState::InUse,
        Err(e) => PortState::Error(e.to_string()),
    }
}

fn collect_service(env: &Env) -> (Check, Option<Installed>) {
    let Some(svc) = &env.service else {
        let check = Check {
            name: "service",
            ok: false,
            summary: "no service on this platform (Linux and macOS only)".into(),
            detail: json!({ "installed": false, "state": "unsupported" }),
        };
        return (check, None);
    };
    if !svc.file.exists() {
        let check = Check {
            name: "service",
            ok: false,
            summary: format!("not installed ({} missing)", svc.file.display()),
            detail: json!({ "installed": false, "state": "not_installed", "file": svc.file.display().to_string() }),
        };
        return (check, None);
    }
    let text = std::fs::read_to_string(&svc.file).unwrap_or_default();
    let argv = installed_argv(svc.target.os, &text);
    let exe = argv.first().map(PathBuf::from);
    let log_file = argv_value(&argv, "--log-file");
    let version = exe
        .as_ref()
        .and_then(|e| env.runner.run(&e.display().to_string(), &["version".to_string()]).ok())
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());
    let same_version = version.as_deref() == Some(THIS_VERSION);
    let st = service::service_state(env.runner, &svc.target, svc.as_root);
    let ok = st.state == State::Running && same_version;
    let version_text = match &version {
        Some(v) if same_version => format!("version {v} (matches this binary)"),
        Some(v) => format!("version {v} differs from this binary's {THIS_VERSION}"),
        None => "version unknown".to_string(),
    };
    let check = Check {
        name: "service",
        ok,
        summary: format!("installed, {}, {version_text}", st.state.name()),
        detail: json!({
            "installed": true,
            "file": svc.file.display().to_string(),
            "state": st.state.name(),
            "enabled": st.enabled,
            "exe": exe.as_ref().map(|e| e.display().to_string()),
            "version": version,
            "this_version": THIS_VERSION,
            "same_version": same_version,
        }),
    };
    let installed = Installed { exe, version, same_version, log_file, state: st.state };
    (check, Some(installed))
}

fn collect_log(env: &Env, installed: Option<&Installed>) -> Check {
    let path = installed
        .and_then(|i| i.log_file.clone())
        .or_else(|| env.identifier.as_deref().map(|id| ServerPaths::resolve_on_host(&env.path_env, id).log_file));
    let Some(path) = path else {
        return Check {
            name: "log",
            ok: false,
            summary: "no log path: no service installed and no --identifier given".into(),
            detail: json!({ "path": null, "exists": false, "lines": [] }),
        };
    };
    let shown = path.display().to_string();
    match std::fs::read(&path) {
        Ok(bytes) => {
            let lines = tail(&String::from_utf8_lossy(&bytes), env.lines);
            Check {
                name: "log",
                ok: true,
                summary: format!("last {} line(s) of {shown}", lines.len()),
                detail: json!({ "path": shown, "exists": true, "lines": lines }),
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Check {
            name: "log",
            ok: false,
            summary: format!("no log file yet ({shown})"),
            detail: json!({ "path": shown, "exists": false, "lines": [] }),
        },
        Err(e) => Check {
            name: "log",
            ok: false,
            summary: format!("log unreadable ({shown}): {e}"),
            detail: json!({ "path": shown, "exists": true, "lines": [] }),
        },
    }
}

fn collect_port(env: &Env) -> Check {
    let port = Settings::load(&env.data).port;
    let state = port_state(port);
    let (name, ok, summary) = match &state {
        PortState::Free => ("free", true, format!("{LOOPBACK}:{port} is free")),
        PortState::InUse => ("in_use", false, format!("{LOOPBACK}:{port} is in use")),
        PortState::Error(e) => ("error", false, format!("{LOOPBACK}:{port} bind failed: {e}")),
    };
    Check {
        name: "port",
        ok,
        summary,
        detail: json!({ "port": port, "address": LOOPBACK, "state": name }),
    }
}

fn collect_identity(env: &Env) -> Check {
    // Read only: a missing key is reported, never made here.
    match identity::existing_public_key(&env.data) {
        Ok(Some(key)) => {
            let fingerprint = key.fingerprint().to_string();
            Check {
                name: "identity",
                ok: true,
                summary: format!("present, fingerprint {fingerprint}"),
                detail: json!({ "present": true, "fingerprint": fingerprint }),
            }
        }
        Ok(None) => Check {
            name: "identity",
            ok: false,
            summary: "no identity key yet (made on first `identity` or first connect)".into(),
            detail: json!({ "present": false }),
        },
        Err(e) => Check {
            name: "identity",
            ok: false,
            summary: format!("identity key unreadable: {e}"),
            detail: json!({ "present": false, "error": e.to_string() }),
        },
    }
}

/// The four checks, in order, and what the service check found.
fn collect(env: &Env) -> (Vec<Check>, Option<Installed>) {
    let (service, installed) = collect_service(env);
    let checks = vec![service, collect_log(env, installed.as_ref()), collect_port(env), collect_identity(env)];
    (checks, installed)
}

/// The `--fix` steps for an installed service. Nothing runs unless the
/// installed binary is this version.
fn apply_fixes(env: &Env, installed: Option<&Installed>) -> Vec<Fix> {
    let (Some(svc), Some(inst)) = (&env.service, installed) else {
        return vec![Fix { action: "none", ok: true, detail: "no installed service; nothing to fix".into() }];
    };
    if !inst.same_version {
        let detail = match &inst.version {
            Some(v) => format!("installed version {v} differs from this binary's {THIS_VERSION}; nothing changed"),
            None => "could not read the installed binary's version; nothing changed".into(),
        };
        return vec![Fix { action: "refuse", ok: false, detail }];
    }
    let mut out = Vec::new();
    let step = match inst.state {
        State::Running => None,
        State::Stopped => Some(("start", service::start_actions(&svc.target, svc.as_root))),
        State::Wedged => Some(("restart", service::restart_actions(&svc.target, svc.as_root))),
    };
    if let Some((action, plan)) = step {
        out.push(match service::run_plan(env.runner, &plan) {
            Ok(()) => Fix { action, ok: true, detail: "done".into() },
            Err(e) => Fix { action, ok: false, detail: e },
        });
    }
    if service::service_state(env.runner, &svc.target, svc.as_root).state != State::Running {
        out.push(match (&env.identifier, env.is_root) {
            (Some(id), true) => match service::install(id) {
                Ok(()) => Fix { action: "reinstall", ok: true, detail: format!("reinstalled version {THIS_VERSION}") },
                Err(e) => Fix { action: "reinstall", ok: false, detail: e },
            },
            (None, _) => Fix { action: "reinstall", ok: false, detail: "pass --identifier to reinstall".into() },
            (Some(_), false) => Fix { action: "reinstall", ok: false, detail: "reinstall needs sudo".into() },
        });
    }
    out
}

/// Run the checks, and with `fix`, the allowed fixes first and then the checks
/// again so the report shows the result.
pub fn run(env: &Env, fix: bool) -> Report {
    let (mut checks, installed) = collect(env);
    let mut fixes = Vec::new();
    if fix {
        fixes = apply_fixes(env, installed.as_ref());
        checks = collect(env).0;
    }
    Report { checks, fixes }
}

/// The environment of a real run: this process's home and data dir, the real
/// system, and the caller's service account.
pub fn real_env<'a>(runner: &'a dyn Runner, identifier: Option<String>, lines: usize) -> Result<Env<'a>, String> {
    let path_env = PathEnv::from_process();
    let data = paths::data_dir(&path_env);
    let is_root = unsafe { libc::geteuid() } == 0;
    let service = match Os::current() {
        Some(os) => {
            let (target, as_root) = service::caller_target(os)?;
            let file = target.service_file();
            Some(ServiceCtx { target, file, as_root })
        }
        None => None,
    };
    Ok(Env { path_env, data, service, runner, is_root, identifier, lines })
}

/// `conch-server doctor`: print the report and return its exit code.
pub fn cli(json: bool, fix: bool, lines: usize, identifier: Option<String>) -> ExitCode {
    let env = match real_env(&System, identifier, lines) {
        Ok(env) => env,
        Err(e) => {
            eprintln!("conch-server: doctor: {e}");
            return ExitCode::FAILURE;
        }
    };
    let report = run(&env, fix);
    if json {
        println!("{}", report.to_json());
    } else {
        for c in &report.checks {
            println!("{}: {} {}", c.name, if c.ok { "ok" } else { "FAIL" }, c.summary);
            if c.name == "log" {
                if let Some(lines) = c.detail["lines"].as_array() {
                    for l in lines {
                        println!("  | {}", l.as_str().unwrap_or(""));
                    }
                }
            }
        }
        for f in &report.fixes {
            println!("fix {}: {} {}", f.action, if f.ok { "ok" } else { "FAILED" }, f.detail);
        }
    }
    ExitCode::from(report.exit_code())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::service::{systemd_unit, Account, Spec, UNIT_NAME};
    use std::cell::RefCell;
    use std::os::unix::process::ExitStatusExt;

    /// A fake system: `systemctl` answers from `unit_state`, which `start` and
    /// `restart` change to active; `conch-server version` answers `exe_version`.
    /// Every call is recorded, and nothing runs.
    struct Fake {
        exe: String,
        exe_version: String,
        unit_state: RefCell<&'static str>,
        /// False: `start` and `restart` fail and leave the unit as it was.
        starts: bool,
        calls: RefCell<Vec<Vec<String>>>,
    }

    impl Fake {
        fn new(exe: &str, exe_version: &str, unit_state: &'static str) -> Self {
            Fake {
                exe: exe.into(),
                exe_version: exe_version.into(),
                unit_state: RefCell::new(unit_state),
                starts: true,
                calls: RefCell::new(Vec::new()),
            }
        }

        fn ran(&self, word: &str) -> bool {
            self.calls.borrow().iter().any(|c| c.iter().any(|a| a == word))
        }
    }

    fn output(code: i32, stdout: &str) -> std::process::Output {
        std::process::Output {
            status: std::process::ExitStatus::from_raw(code << 8),
            stdout: stdout.as_bytes().to_vec(),
            stderr: Vec::new(),
        }
    }

    impl Runner for Fake {
        fn run(&self, program: &str, args: &[String]) -> std::io::Result<std::process::Output> {
            self.calls.borrow_mut().push(std::iter::once(program.to_string()).chain(args.iter().cloned()).collect());
            let has = |w: &str| args.iter().any(|a| a == w);
            Ok(if program == self.exe && args == ["version"] {
                output(0, &format!("{}\n", self.exe_version))
            } else if has("is-enabled") {
                output(0, "enabled\n")
            } else if has("is-active") {
                let state = *self.unit_state.borrow();
                output(if state == "active" { 0 } else { 3 }, &format!("{state}\n"))
            } else if has("start") || has("restart") {
                if self.starts {
                    *self.unit_state.borrow_mut() = "active";
                    output(0, "")
                } else {
                    output(1, "")
                }
            } else {
                output(1, "")
            })
        }
    }

    /// A scratch HOME with the service's unit file written (as `service
    /// install` would), an identity key and an `authorized_devices` file.
    struct Scratch {
        _dir: tempfile::TempDir,
        home: PathBuf,
        path_env: PathEnv,
        data: PathBuf,
        unit: PathBuf,
        exe: String,
        identifier: String,
    }

    impl Scratch {
        fn new(with_service: bool) -> Self {
            let dir = tempfile::tempdir().unwrap();
            let home = dir.path().join("home");
            std::fs::create_dir_all(&home).unwrap();
            let path_env = PathEnv { home: home.clone(), xdg_data_home: None, xdg_runtime_dir: None, uid: 501 };
            let data = paths::data_dir(&path_env);
            let identifier = "alice-test".to_string();
            let exe = dir.path().join("bin/conch-server").display().to_string();
            let spec = Spec {
                target: Target {
                    os: Os::Linux,
                    account: Account { name: "alice".into(), uid: 501, gid: 20, home: home.clone() },
                },
                exe: PathBuf::from(&exe),
                identifier: identifier.clone(),
                paths: ServerPaths::resolve_with(&path_env, &identifier, false),
                env: vec![("HOME".into(), home.display().to_string())],
            };
            let unit = home.join(".config/systemd/user").join(UNIT_NAME);
            if with_service {
                std::fs::create_dir_all(unit.parent().unwrap()).unwrap();
                std::fs::write(&unit, systemd_unit(&spec)).unwrap();
            }
            // The key and the device list, as a running server would have them.
            identity::public_key(&data).unwrap();
            std::fs::write(data.join("authorized_devices"), "ed25519:example device\n").unwrap();
            Scratch { _dir: dir, home, path_env, data, unit, exe, identifier }
        }

        fn env<'a>(&self, runner: &'a dyn Runner, is_root: bool) -> Env<'a> {
            Env {
                path_env: self.path_env.clone(),
                data: self.data.clone(),
                service: Some(ServiceCtx {
                    target: Target {
                        os: Os::Linux,
                        account: Account { name: "alice".into(), uid: 501, gid: 20, home: self.home.clone() },
                    },
                    file: self.unit.clone(),
                    as_root: false,
                }),
                runner,
                is_root,
                identifier: Some(self.identifier.clone()),
                lines: 20,
            }
        }

        fn log_path(&self) -> PathBuf {
            ServerPaths::resolve_on_host(&self.path_env, &self.identifier).log_file
        }
    }

    fn check<'a>(report: &'a Report, name: &str) -> &'a Check {
        report.checks.iter().find(|c| c.name == name).unwrap()
    }

    #[test]
    fn json_has_one_named_object_per_check_in_order() {
        let s = Scratch::new(true);
        let fake = Fake::new(&s.exe, THIS_VERSION, "active");
        let report = run(&s.env(&fake, false), false);
        let json = report.to_json();
        let checks = json["checks"].as_array().unwrap();
        let names: Vec<&str> = checks.iter().map(|c| c["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["service", "log", "port", "identity"]);
        for c in checks {
            assert!(c["ok"].is_boolean(), "{c}");
            assert!(c["summary"].is_string(), "{c}");
            assert!(c["detail"].is_object(), "{c}");
        }
        assert_eq!(check(&report, "service").detail["state"], "running");
        assert_eq!(check(&report, "service").detail["same_version"], true);
        assert_eq!(check(&report, "identity").detail["present"], true);
        assert!(check(&report, "identity").detail["fingerprint"].as_str().unwrap().starts_with("ed25519:SHA256:"));
        assert!(json["fixes"].as_array().unwrap().is_empty());
    }

    #[test]
    fn exit_code_is_zero_only_when_every_check_passes() {
        let ok = |name| Check { name, ok: true, summary: String::new(), detail: json!({}) };
        let bad = Check { name: "port", ok: false, summary: String::new(), detail: json!({}) };
        let all = Report { checks: vec![ok("service"), ok("log")], fixes: vec![] };
        assert_eq!(all.exit_code(), 0);
        let some = Report { checks: vec![ok("service"), bad], fixes: vec![] };
        assert_eq!(some.exit_code(), 1);
        assert_eq!(Report { checks: vec![], fixes: vec![] }.exit_code(), 0);
    }

    #[test]
    fn a_missing_service_fails_its_check_and_is_not_started() {
        let s = Scratch::new(false);
        let fake = Fake::new(&s.exe, THIS_VERSION, "active");
        let report = run(&s.env(&fake, true), true);
        let svc = check(&report, "service");
        assert!(!svc.ok);
        assert_eq!(svc.detail["state"], "not_installed");
        assert!(fake.calls.borrow().is_empty(), "nothing is run when no service is installed");
        assert_eq!(report.fixes[0].action, "none");
        assert_eq!(report.exit_code(), 1);
    }

    #[test]
    fn log_is_the_last_lines_and_missing_is_said_so() {
        let s = Scratch::new(true);
        let fake = Fake::new(&s.exe, THIS_VERSION, "active");
        let report = run(&s.env(&fake, false), false);
        let log = check(&report, "log");
        assert!(!log.ok);
        assert_eq!(log.detail["exists"], false);
        assert!(log.summary.starts_with("no log file yet"), "{}", log.summary);

        std::fs::create_dir_all(s.log_path().parent().unwrap()).unwrap();
        let text: String = (1..=30).map(|i| format!("line {i}\n")).collect();
        std::fs::write(s.log_path(), text).unwrap();
        let report = run(&s.env(&fake, false), false);
        let log = check(&report, "log");
        assert!(log.ok);
        let lines = log.detail["lines"].as_array().unwrap();
        assert_eq!(lines.len(), DEFAULT_LINES);
        assert_eq!(lines[0], "line 11");
        assert_eq!(lines[DEFAULT_LINES - 1], "line 30");
    }

    #[test]
    fn port_state_reports_free_and_in_use() {
        let held = TcpListener::bind((LOOPBACK, 0)).unwrap();
        let port = held.local_addr().unwrap().port();
        assert_eq!(port_state(port), PortState::InUse);
        drop(held);
        assert_eq!(port_state(port), PortState::Free);
    }

    #[test]
    fn identity_is_reported_without_being_made() {
        let s = Scratch::new(true);
        std::fs::remove_file(identity::key_path(&s.data)).unwrap();
        let fake = Fake::new(&s.exe, THIS_VERSION, "active");
        let report = run(&s.env(&fake, false), false);
        let id = check(&report, "identity");
        assert!(!id.ok);
        assert_eq!(id.detail["present"], false);
        assert!(!identity::key_path(&s.data).exists(), "doctor must not make the identity key");
    }

    #[test]
    fn installed_argv_reads_systemd_and_plist_back() {
        let spec = Spec {
            target: Target { os: Os::Linux, account: Account { name: "a".into(), uid: 1, gid: 1, home: "/h".into() } },
            exe: PathBuf::from("/opt/a b/conch-server"),
            identifier: "x".into(),
            paths: ServerPaths::resolve_with(&PathEnv { home: "/h".into(), xdg_data_home: None, xdg_runtime_dir: None, uid: 1 }, "x", false),
            env: vec![],
        };
        let argv = installed_argv(Os::Linux, &systemd_unit(&spec));
        assert_eq!(argv, spec.exec_argv());
        let plist = installed_argv(Os::MacOs, &service::launchd_plist(&spec));
        assert_eq!(plist, spec.exec_argv());
        assert_eq!(argv_value(&argv, "--log-file"), Some(spec.paths.log_file.clone()));
    }

    #[test]
    fn fix_starts_a_stopped_service_and_then_it_passes() {
        let s = Scratch::new(true);
        let fake = Fake::new(&s.exe, THIS_VERSION, "inactive");
        let report = run(&s.env(&fake, false), true);
        assert_eq!(report.fixes.len(), 1);
        assert_eq!(report.fixes[0].action, "start");
        assert!(report.fixes[0].ok);
        assert!(fake.ran("start"));
        assert!(!fake.ran("restart"));
        assert_eq!(check(&report, "service").detail["state"], "running");
    }

    #[test]
    fn fix_restarts_a_wedged_service() {
        let s = Scratch::new(true);
        let fake = Fake::new(&s.exe, THIS_VERSION, "failed");
        let report = run(&s.env(&fake, false), true);
        assert_eq!(report.fixes[0].action, "restart");
        assert!(fake.ran("restart"));
        assert!(!fake.ran("start"));
    }

    #[test]
    fn fix_refuses_a_version_mismatch_and_runs_nothing() {
        let s = Scratch::new(true);
        let fake = Fake::new(&s.exe, "0.0.1-other", "inactive");
        let report = run(&s.env(&fake, true), true);
        assert_eq!(report.fixes.len(), 1);
        assert_eq!(report.fixes[0].action, "refuse");
        assert!(!report.fixes[0].ok);
        assert!(report.fixes[0].detail.contains("differs"), "{}", report.fixes[0].detail);
        assert!(!fake.ran("start") && !fake.ran("restart") && !fake.ran("install"));
        assert_eq!(check(&report, "service").detail["same_version"], false);
        assert_eq!(report.exit_code(), 1);
    }

    #[test]
    fn reinstall_is_refused_without_root() {
        let s = Scratch::new(true);
        // The start does not bring it up, and this caller is not root.
        let mut fake = Fake::new(&s.exe, THIS_VERSION, "inactive");
        fake.starts = false;
        let report = run(&s.env(&fake, false), true);
        let last = report.fixes.last().unwrap();
        assert_eq!(last.action, "reinstall");
        assert!(!last.ok);
        assert_eq!(last.detail, "reinstall needs sudo");
    }

    #[test]
    fn fix_never_touches_identity_key_or_authorized_devices() {
        let s = Scratch::new(true);
        let key_before = std::fs::read(identity::key_path(&s.data)).unwrap();
        let devices_before = std::fs::read(s.data.join("authorized_devices")).unwrap();
        let fake = Fake::new(&s.exe, THIS_VERSION, "failed");
        let _ = run(&s.env(&fake, true), true);
        assert!(fake.ran("restart"), "the fix did run");
        assert_eq!(std::fs::read(identity::key_path(&s.data)).unwrap(), key_before, "identity.key is unchanged");
        assert_eq!(std::fs::read(s.data.join("authorized_devices")).unwrap(), devices_before, "authorized_devices is unchanged");
    }

    #[test]
    fn run_plan_fails_only_on_a_failed_required_step() {
        let fake = Fake::new("/nope/conch-server", THIS_VERSION, "inactive");
        let target = Target { os: Os::Linux, account: Account { name: "a".into(), uid: 1, gid: 1, home: "/h".into() } };
        // `start` answers, so the plan succeeds; an unknown verb (exit 1) fails.
        assert!(service::run_plan(&fake, &service::start_actions(&target, false)).is_ok());
        let bad = vec![service::Action::Run { program: "systemctl".into(), args: vec!["bogus".into()], required: true }];
        assert!(service::run_plan(&fake, &bad).is_err());
        let optional = vec![service::Action::Run { program: "systemctl".into(), args: vec!["bogus".into()], required: false }];
        assert!(service::run_plan(&fake, &optional).is_ok());
    }

    #[test]
    fn linux_states_from_is_active() {
        assert_eq!(service::linux_state("active\n"), State::Running);
        assert_eq!(service::linux_state("inactive"), State::Stopped);
        assert_eq!(service::linux_state("failed"), State::Wedged);
        assert_eq!(service::linux_state("auto-restart"), State::Wedged);
    }
}
