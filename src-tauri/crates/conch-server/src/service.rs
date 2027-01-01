// `conch-server service install|uninstall|status`: keeps the server running
// across reboots (plan D4). Linux: a `systemd --user` unit, and lingering
// enabled for the account so its user manager starts at boot. macOS: a
// LaunchDaemon with `UserName` set to the account, because a LaunchAgent
// only starts after a login.
//
// Install and uninstall must run as root, through sudo from the caller; with
// no root there is no service and no degraded mode. The account is the one
// sudo was run from (`SUDO_USER`). Nothing here reads, takes or stores a
// password.
//
// The text generators (`systemd_unit`, `launchd_plist`) and the plans
// (`install_actions`, `uninstall_actions`, `status_actions`) are pure: they
// return data, and only `execute` touches the system. The tests check the
// text and the plans; nothing in them installs a service.

use crate::paths::{PathEnv, ServerPaths};
use std::ffi::{CStr, CString, OsStr};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command as Process, ExitCode};

/// The unit's file name under `~/.config/systemd/user`.
pub const UNIT_NAME: &str = "conch-server.service";

/// The LaunchDaemon label; its plist is `/Library/LaunchDaemons/<label>.plist`.
pub const LABEL: &str = "dev.hutsonlabs.conch-server";

/// Where the daemon's files go in service mode, and the identifier it serves.
/// The identifier comes from the caller (the app knows its own, per host
/// account and version); the service doesn't guess it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Os {
    Linux,
    MacOs,
}

impl Os {
    pub fn current() -> Option<Os> {
        if cfg!(target_os = "linux") {
            Some(Os::Linux)
        } else if cfg!(target_os = "macos") {
            Some(Os::MacOs)
        } else {
            None
        }
    }
}

/// The account the service runs as.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Account {
    pub name: String,
    pub uid: u32,
    pub gid: u32,
    pub home: PathBuf,
}

/// Which service, for which account. Enough to uninstall or to query it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Target {
    pub os: Os,
    pub account: Account,
}

/// What an install writes: the target plus the daemon's command and files.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Spec {
    pub target: Target,
    pub exe: PathBuf,
    pub identifier: String,
    pub paths: ServerPaths,
    /// The daemon's environment: `HOME`, and `XDG_DATA_HOME` when set.
    pub env: Vec<(String, String)>,
}

impl Target {
    /// The unit file on Linux, the plist on macOS.
    pub fn service_file(&self) -> PathBuf {
        match self.os {
            Os::Linux => self.account.home.join(".config/systemd/user").join(UNIT_NAME),
            Os::MacOs => PathBuf::from(format!("/Library/LaunchDaemons/{LABEL}.plist")),
        }
    }
}

impl Spec {
    /// The daemon's argv after the executable: the same `run` a proxy starts,
    /// with its files given explicitly, and `--service` (no idle exit).
    pub fn run_args(&self) -> Vec<String> {
        let p = &self.paths;
        [
            "run".to_string(),
            "--service".to_string(),
            "--log-file".to_string(),
            p.log_file.display().to_string(),
            "--pid-file".to_string(),
            p.pid_file.display().to_string(),
            "--stdin-socket".to_string(),
            p.stdin_socket.display().to_string(),
            "--stdout-socket".to_string(),
            p.stdout_socket.display().to_string(),
            "--stderr-socket".to_string(),
            p.stderr_socket.display().to_string(),
        ]
        .into()
    }

    /// The full command the service runs.
    pub fn exec_argv(&self) -> Vec<String> {
        std::iter::once(self.exe.display().to_string()).chain(self.run_args()).collect()
    }
}

/// One step of an install, uninstall or status. Data, so a plan can be
/// tested without running it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    /// Create `path` and any missing parents, owned by `owner` (uid, gid).
    Mkdir { path: PathBuf, owner: (u32, u32) },
    /// Write `contents` to `path` with `mode`, owned by `owner`.
    WriteFile { path: PathBuf, contents: String, mode: u32, owner: (u32, u32) },
    /// Remove `path`; a missing file is fine.
    Remove { path: PathBuf },
    /// Run `program args`. A failure stops the plan when `required`.
    Run { program: String, args: Vec<String>, required: bool },
}

// ---- generators (pure) ----

/// Quote one systemd word for an `ExecStart=` or `Environment=` line: in
/// double quotes, with `\`, `"`, `%` (a specifier) and `$` (a variable)
/// escaped, so the value reaches the process as given.
fn systemd_word(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '%' => out.push_str("%%"),
            '$' => out.push_str("$$"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// The `systemd --user` unit: it runs the daemon in the foreground, restarts
/// it on failure, and leaves holders (the shells, which outlive the daemon)
/// running when it stops.
pub fn systemd_unit(spec: &Spec) -> String {
    let exec = spec.exec_argv().iter().map(|a| systemd_word(a)).collect::<Vec<_>>().join(" ");
    let mut out = String::new();
    out.push_str("[Unit]\n");
    out.push_str("Description=Conch server (conch-server)\n");
    out.push_str("After=network-online.target\n");
    out.push_str("Wants=network-online.target\n\n");
    out.push_str("[Service]\n");
    out.push_str("Type=simple\n");
    out.push_str(&format!("ExecStart={exec}\n"));
    for (k, v) in &spec.env {
        out.push_str(&format!("Environment={}\n", systemd_word(&format!("{k}={v}"))));
    }
    out.push_str("KillMode=process\n");
    out.push_str("Restart=on-failure\n");
    out.push_str("RestartSec=5\n\n");
    out.push_str("[Install]\n");
    out.push_str("WantedBy=default.target\n");
    out
}

/// Escape text for an XML element.
fn xml(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            c => out.push(c),
        }
    }
    out
}

/// The LaunchDaemon plist. `UserName` makes launchd run the daemon as the
/// account, from boot.
pub fn launchd_plist(spec: &Spec) -> String {
    plist(&Job { label: LABEL, user: Some(&spec.target.account.name), always: false, interactive: false }, spec)
}

/// What sets one launchd job apart from another.
pub(crate) struct Job<'a> {
    pub label: &'a str,
    /// The account a LaunchDaemon runs as; a LaunchAgent is its account's.
    pub user: Option<&'a str>,
    /// Start it again however it ended, not only after a failure.
    pub always: bool,
    /// Without launchd's limits on a background job's CPU and disk.
    pub interactive: bool,
}

/// A launchd plist that runs `spec`'s daemon. `AbandonProcessGroup` keeps the
/// holders alive when the daemon is stopped or restarted.
pub(crate) fn plist(job: &Job, spec: &Spec) -> String {
    let mut out = String::new();
    out.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    out.push_str("<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n");
    out.push_str("<plist version=\"1.0\">\n<dict>\n");
    out.push_str(&format!("  <key>Label</key>\n  <string>{}</string>\n", xml(job.label)));
    if let Some(user) = job.user {
        out.push_str(&format!("  <key>UserName</key>\n  <string>{}</string>\n", xml(user)));
    }
    out.push_str(&format!("  <key>WorkingDirectory</key>\n  <string>{}</string>\n", xml(&spec.target.account.home.display().to_string())));
    out.push_str("  <key>ProgramArguments</key>\n  <array>\n");
    for a in spec.exec_argv() {
        out.push_str(&format!("    <string>{}</string>\n", xml(&a)));
    }
    out.push_str("  </array>\n");
    out.push_str("  <key>EnvironmentVariables</key>\n  <dict>\n");
    for (k, v) in &spec.env {
        out.push_str(&format!("    <key>{}</key>\n    <string>{}</string>\n", xml(k), xml(v)));
    }
    out.push_str("  </dict>\n");
    out.push_str("  <key>RunAtLoad</key>\n  <true/>\n");
    out.push_str(if job.always {
        "  <key>KeepAlive</key>\n  <true/>\n"
    } else {
        "  <key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>\n  </dict>\n"
    });
    if job.interactive {
        out.push_str("  <key>ProcessType</key>\n  <string>Interactive</string>\n");
    }
    out.push_str("  <key>AbandonProcessGroup</key>\n  <true/>\n");
    out.push_str("</dict>\n</plist>\n");
    out
}

// ---- plans (pure) ----

/// `systemctl --user <args>` for the account. As root it goes through
/// `runuser` with the account's runtime dir and bus; as the account it runs
/// as is.
fn user_systemctl(target: &Target, as_root: bool, args: &[&str], required: bool) -> Action {
    let mut words: Vec<String> = Vec::new();
    let program = if as_root {
        let uid = target.account.uid;
        words.extend([
            "-u".into(),
            target.account.name.clone(),
            "--".into(),
            "env".into(),
            format!("XDG_RUNTIME_DIR=/run/user/{uid}"),
            format!("DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/{uid}/bus"),
            "systemctl".into(),
        ]);
        "runuser"
    } else {
        "systemctl"
    };
    words.push("--user".into());
    words.extend(args.iter().map(|a| a.to_string()));
    Action::Run { program: program.into(), args: words, required }
}

fn owner(target: &Target) -> (u32, u32) {
    (target.account.uid, target.account.gid)
}

/// The directories the daemon writes to, created for the account: the daemon
/// does not make them itself when a service starts it.
fn daemon_dirs(spec: &Spec) -> Vec<Action> {
    let own = owner(&spec.target);
    let mut dirs = vec![Action::Mkdir { path: spec.paths.state_dir.clone(), owner: own }];
    if let Some(parent) = spec.paths.log_file.parent() {
        dirs.push(Action::Mkdir { path: parent.to_path_buf(), owner: own });
    }
    dirs
}

/// Everything an install does, in order. Needs root (the caller's sudo).
pub fn install_actions(spec: &Spec) -> Vec<Action> {
    let mut plan = daemon_dirs(spec);
    let t = &spec.target;
    match t.os {
        Os::Linux => {
            let unit_dir = t.account.home.join(".config/systemd/user");
            plan.insert(0, Action::Mkdir { path: unit_dir, owner: owner(t) });
            plan.push(Action::WriteFile {
                path: t.service_file(),
                contents: systemd_unit(spec),
                mode: 0o644,
                owner: owner(t),
            });
            plan.push(Action::Run {
                program: "loginctl".into(),
                args: vec!["enable-linger".into(), t.account.name.clone()],
                required: true,
            });
            plan.push(user_systemctl(t, true, &["daemon-reload"], true));
            plan.push(user_systemctl(t, true, &["enable", UNIT_NAME], true));
            plan.push(user_systemctl(t, true, &["restart", UNIT_NAME], true));
        }
        Os::MacOs => {
            plan.push(Action::WriteFile {
                path: t.service_file(),
                contents: launchd_plist(spec),
                mode: 0o644,
                owner: (0, 0),
            });
            // Replace a loaded one (a reinstall), then load and enable it.
            plan.push(launchctl(&["bootout", &format!("system/{LABEL}")], false));
            plan.push(launchctl(&["bootstrap", "system", &t.service_file().display().to_string()], true));
            plan.push(launchctl(&["enable", &format!("system/{LABEL}")], true));
        }
    }
    plan
}

/// Everything an uninstall does. Lingering stays on, and the data dirs stay:
/// other user services may rely on linger, and the holders' state is not the
/// service's to delete.
pub fn uninstall_actions(target: &Target) -> Vec<Action> {
    match target.os {
        Os::Linux => vec![
            user_systemctl(target, true, &["disable", "--now", UNIT_NAME], false),
            Action::Remove { path: target.service_file() },
            user_systemctl(target, true, &["daemon-reload"], false),
        ],
        Os::MacOs => vec![
            launchctl(&["bootout", &format!("system/{LABEL}")], false),
            Action::Remove { path: target.service_file() },
        ],
    }
}

/// Status queries: whether the service is enabled and running. `as_root`
/// says whether the caller is root (then the account's user manager is
/// queried through `runuser`).
pub fn status_actions(target: &Target, as_root: bool) -> Vec<Action> {
    match target.os {
        Os::Linux => vec![
            user_systemctl(target, as_root, &["is-enabled", UNIT_NAME], false),
            user_systemctl(target, as_root, &["is-active", UNIT_NAME], false),
        ],
        Os::MacOs => vec![launchctl(&["print", &format!("system/{LABEL}")], false)],
    }
}

fn launchctl(args: &[&str], required: bool) -> Action {
    Action::Run {
        program: "launchctl".into(),
        args: args.iter().map(|a| a.to_string()).collect(),
        required,
    }
}

/// Who may install: root, through sudo, and not as `root` itself. Returns the
/// account name the service runs as. A pure function of its inputs.
pub fn account_for_install(euid: u32, sudo_user: Option<&str>) -> Result<String, String> {
    if euid != 0 {
        return Err(
            "service install needs root: run it through sudo, as `sudo conch-server service install --identifier <id>`. \
             Nothing was changed; there is no service without sudo and no degraded mode."
                .into(),
        );
    }
    match sudo_user.filter(|u| !u.is_empty()) {
        None => Err("service install must run via sudo from your own account (SUDO_USER is unset). Nothing was changed.".into()),
        Some("root") => Err("service install must run via sudo from a user account, not from root. Nothing was changed.".into()),
        Some(name) => Ok(name.to_string()),
    }
}

// ---- execution (touches the system) ----

/// How the service's queries and commands reach the system. `System` runs
/// them; `doctor`'s tests substitute a fake, so no test touches a service.
pub trait Runner {
    fn run(&self, program: &str, args: &[String]) -> std::io::Result<std::process::Output>;
}

/// The real system: each command is run and its output captured.
pub struct System;

impl Runner for System {
    fn run(&self, program: &str, args: &[String]) -> std::io::Result<std::process::Output> {
        Process::new(program).args(args).output()
    }
}


/// Look up an account by name.
fn account_by_name(name: &str) -> Result<Account, String> {
    let c = CString::new(name).map_err(|_| format!("bad account name {name:?}"))?;
    let pw = unsafe { libc::getpwnam(c.as_ptr()) };
    account_from(pw, name)
}

/// Look up an account by uid.
fn account_by_uid(uid: u32) -> Result<Account, String> {
    let pw = unsafe { libc::getpwuid(uid) };
    account_from(pw, &format!("uid {uid}"))
}

fn account_from(pw: *mut libc::passwd, what: &str) -> Result<Account, String> {
    if pw.is_null() {
        return Err(format!("no account for {what}"));
    }
    // SAFETY: getpwnam/getpwuid returned a non-null pointer to a passwd whose
    // strings stay valid until the next lookup, and we copy them out here.
    let pw = unsafe { &*pw };
    let name = unsafe { CStr::from_ptr(pw.pw_name) }.to_string_lossy().into_owned();
    let home = PathBuf::from(OsStr::from_bytes(unsafe { CStr::from_ptr(pw.pw_dir) }.to_bytes()));
    Ok(Account { name, uid: pw.pw_uid, gid: pw.pw_gid, home })
}

fn chown(path: &Path, owner: (u32, u32)) -> Result<(), String> {
    let c = CString::new(path.as_os_str().as_bytes()).map_err(|_| format!("bad path {}", path.display()))?;
    if unsafe { libc::chown(c.as_ptr(), owner.0, owner.1) } != 0 {
        return Err(format!("chown {}: {}", path.display(), std::io::Error::last_os_error()));
    }
    Ok(())
}

/// Run one action, reporting it on stderr.
fn execute_one(action: &Action) -> Result<(), String> {
    match action {
        Action::Mkdir { path, owner } => {
            // Chown only the directories this call creates.
            let mut missing = Vec::new();
            let mut cur = path.as_path();
            while !cur.exists() {
                missing.push(cur.to_path_buf());
                match cur.parent() {
                    Some(p) => cur = p,
                    None => break,
                }
            }
            std::fs::create_dir_all(path).map_err(|e| format!("mkdir {}: {e}", path.display()))?;
            for dir in missing.iter().rev() {
                chown(dir, *owner)?;
            }
            Ok(())
        }
        Action::WriteFile { path, contents, mode, owner } => {
            std::fs::write(path, contents).map_err(|e| format!("writing {}: {e}", path.display()))?;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(*mode))
                .map_err(|e| format!("mode of {}: {e}", path.display()))?;
            chown(path, *owner)
        }
        Action::Remove { path } => match std::fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("removing {}: {e}", path.display())),
        },
        Action::Run { program, args, required } => {
            eprintln!("conch-server: {program} {}", args.join(" "));
            let status = Process::new(program)
                .args(args)
                .status()
                .map_err(|e| format!("running {program}: {e}"))?;
            if status.success() || !required {
                Ok(())
            } else {
                Err(format!("{program} {}: {status}", args.join(" ")))
            }
        }
    }
}

/// Run a plan in order, stopping at the first required failure. Earlier steps
/// are not undone; the message names the step that failed.
fn execute(plan: &[Action]) -> Result<(), String> {
    plan.iter().try_for_each(execute_one)
}

fn current_exe() -> Result<PathBuf, String> {
    std::env::current_exe().map_err(|e| format!("current_exe: {e}"))
}

/// `conch-server service install --identifier <id>`.
pub fn install(identifier: &str) -> Result<(), String> {
    let os = Os::current().ok_or("service install supports Linux and macOS only")?;
    let euid = unsafe { libc::geteuid() };
    let sudo_user = std::env::var("SUDO_USER").ok();
    let name = account_for_install(euid, sudo_user.as_deref())?;
    let account = account_by_name(&name)?;
    let env = PathEnv { home: account.home.clone(), xdg_data_home: None, xdg_runtime_dir: None, uid: account.uid };
    let spec = Spec {
        target: Target { os, account: account.clone() },
        exe: current_exe()?,
        identifier: identifier.to_string(),
        paths: ServerPaths::resolve_on_host(&env, identifier),
        env: vec![("HOME".into(), account.home.display().to_string())],
    };
    execute(&install_actions(&spec))?;
    eprintln!("conch-server: installed for {} ({})", account.name, spec.target.service_file().display());
    Ok(())
}

/// `conch-server service uninstall`.
pub fn uninstall() -> Result<(), String> {
    let os = Os::current().ok_or("service uninstall supports Linux and macOS only")?;
    let euid = unsafe { libc::geteuid() };
    let sudo_user = std::env::var("SUDO_USER").ok();
    let name = account_for_install(euid, sudo_user.as_deref())?;
    let target = Target { os, account: account_by_name(&name)? };
    execute(&uninstall_actions(&target))?;
    eprintln!("conch-server: uninstalled for {}", target.account.name);
    Ok(())
}

/// The account this caller acts for, and whether it is root: root acts for
/// the `SUDO_USER` account (through `runuser`), anyone else for itself.
pub fn caller_target(os: Os) -> Result<(Target, bool), String> {
    let euid = unsafe { libc::geteuid() };
    if euid == 0 {
        let name = account_for_install(euid, std::env::var("SUDO_USER").ok().as_deref())?;
        Ok((Target { os, account: account_by_name(&name)? }, true))
    } else {
        Ok((Target { os, account: account_by_uid(euid)? }, false))
    }
}

/// Whether the service is running. `Wedged` is installed and not running
/// when it should be: systemd `failed`, `activating`, or a restart loop, or a
/// loaded LaunchDaemon that isn't running (it has KeepAlive).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Running,
    Stopped,
    Wedged,
}

impl State {
    pub fn name(self) -> &'static str {
        match self {
            State::Running => "running",
            State::Stopped => "stopped",
            State::Wedged => "wedged",
        }
    }
}

/// What `systemctl --user is-active` printed, as a state.
pub fn linux_state(active: &str) -> State {
    match active.trim() {
        "active" | "reloading" => State::Running,
        "failed" | "activating" | "auto-restart" | "deactivating" => State::Wedged,
        _ => State::Stopped,
    }
}

/// The service's answer to `status_actions`: whether it is enabled (Linux
/// only; `None` on macOS) and its state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ServiceState {
    pub enabled: Option<bool>,
    pub state: State,
}

/// Run one action and capture its output; `None` if it could not be run.
/// Only `Run` actions are queries or commands; anything else gives `None`.
fn run_capture(runner: &dyn Runner, action: &Action) -> Option<std::process::Output> {
    match action {
        Action::Run { program, args, .. } => runner.run(program, args).ok(),
        _ => None,
    }
}

/// Ask the system for the service's state, through `status_actions`. A
/// failing query is an answer (stopped), not an error. Used by `service
/// status` and by `doctor`.
pub fn service_state(runner: &dyn Runner, target: &Target, as_root: bool) -> ServiceState {
    let answers: Vec<Option<std::process::Output>> =
        status_actions(target, as_root).iter().map(|a| run_capture(runner, a)).collect();
    let stdout = |o: &Option<std::process::Output>| o.as_ref().map(|o| String::from_utf8_lossy(&o.stdout).into_owned()).unwrap_or_default();
    let ok = |o: &Option<std::process::Output>| o.as_ref().is_some_and(|o| o.status.success());
    match target.os {
        Os::Linux => ServiceState {
            enabled: Some(ok(&answers[0])),
            state: linux_state(&stdout(&answers[1])),
        },
        Os::MacOs => {
            let state = if !ok(&answers[0]) {
                State::Stopped
            } else if stdout(&answers[0]).contains("state = running") {
                State::Running
            } else {
                State::Wedged
            };
            ServiceState { enabled: None, state }
        }
    }
}

/// Start an installed service that is stopped. Linux: `systemctl --user start`;
/// macOS: bootstrap the LaunchDaemon (it is not loaded when stopped).
pub fn start_actions(target: &Target, as_root: bool) -> Vec<Action> {
    match target.os {
        Os::Linux => vec![user_systemctl(target, as_root, &["start", UNIT_NAME], true)],
        Os::MacOs => vec![launchctl(&["bootstrap", "system", &target.service_file().display().to_string()], true)],
    }
}

/// Restart a service that is wedged: `systemctl --user restart`, or
/// `launchctl kickstart -k` on macOS.
pub fn restart_actions(target: &Target, as_root: bool) -> Vec<Action> {
    match target.os {
        Os::Linux => vec![user_systemctl(target, as_root, &["restart", UNIT_NAME], true)],
        Os::MacOs => vec![launchctl(&["kickstart", "-k", &format!("system/{LABEL}")], true)],
    }
}

/// Run a plan of `Run` actions through `runner`, stopping at the first failed
/// required one. Any other kind of action is refused: this path only starts
/// and restarts.
pub fn run_plan(runner: &dyn Runner, plan: &[Action]) -> Result<(), String> {
    for action in plan {
        match action {
            Action::Run { program, args, required } => {
                let out = runner.run(program, args).map_err(|e| format!("running {program}: {e}"))?;
                if !out.status.success() && *required {
                    return Err(format!("{program} {}: {}", args.join(" "), out.status));
                }
            }
            other => return Err(format!("unsupported step in a service plan: {other:?}")),
        }
    }
    Ok(())
}

/// `conch-server service status`: the service's own report. Root is not
/// needed when run as the account itself.
pub fn status() -> Result<(), String> {
    let os = Os::current().ok_or("service status supports Linux and macOS only")?;
    let (target, as_root) = caller_target(os)?;
    let file = target.service_file();
    eprintln!("conch-server: service file {} {}", file.display(), if file.exists() { "present" } else { "missing" });
    let st = service_state(&System, &target, as_root);
    let enabled = match st.enabled {
        Some(true) => "enabled",
        Some(false) => "not enabled",
        None => "loaded when present",
    };
    eprintln!("conch-server: service {} ({enabled})", st.state.name());
    Ok(())
}

/// The `service` subcommand's entry point: prints the error and picks the exit code.
pub fn cli(result: Result<(), String>) -> ExitCode {
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("conch-server: {e}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account() -> Account {
        Account { name: "alice".into(), uid: 501, gid: 20, home: PathBuf::from("/home/alice") }
    }

    fn spec(os: Os) -> Spec {
        let home = PathBuf::from("/home/alice");
        let env = PathEnv { home: home.clone(), xdg_data_home: None, xdg_runtime_dir: None, uid: 501 };
        Spec {
            target: Target { os, account: account() },
            exe: PathBuf::from("/opt/conch/conch-server"),
            identifier: "alice-261222".into(),
            paths: ServerPaths::resolve_with(&env, "alice-261222", false),
            env: vec![("HOME".into(), home.display().to_string())],
        }
    }

    #[test]
    fn unit_runs_the_daemon_in_service_mode_with_explicit_paths() {
        let s = spec(Os::Linux);
        let unit = systemd_unit(&s);
        let exec = unit.lines().find(|l| l.starts_with("ExecStart=")).unwrap();
        assert_eq!(
            exec,
            format!(
                "ExecStart=\"/opt/conch/conch-server\" \"run\" \"--service\" \"--log-file\" \"{}\" \"--pid-file\" \"{}\" \"--stdin-socket\" \"{}\" \"--stdout-socket\" \"{}\" \"--stderr-socket\" \"{}\"",
                s.paths.log_file.display(),
                s.paths.pid_file.display(),
                s.paths.stdin_socket.display(),
                s.paths.stdout_socket.display(),
                s.paths.stderr_socket.display(),
            )
        );
        assert!(unit.contains("Environment=\"HOME=/home/alice\"\n"));
        assert!(unit.contains("KillMode=process\n"));
        assert!(unit.contains("Restart=on-failure\n"));
        assert!(unit.contains("WantedBy=default.target\n"));
    }

    #[test]
    fn systemd_quoting_escapes_specifiers_and_variables() {
        assert_eq!(systemd_word(r#"a"b\c%d$e"#), r#""a\"b\\c%%d$$e""#);
        assert_eq!(systemd_word("/plain/path"), "\"/plain/path\"");
    }

    #[test]
    fn plist_names_the_account_and_is_well_formed() {
        let s = spec(Os::MacOs);
        let plist = launchd_plist(&s);
        assert!(plist.starts_with("<?xml version=\"1.0\""));
        assert!(plist.contains("<key>UserName</key>\n  <string>alice</string>"));
        assert!(plist.contains(&format!("<key>Label</key>\n  <string>{LABEL}</string>")));
        assert!(plist.contains("<key>AbandonProcessGroup</key>"));
        assert!(plist.contains("<string>--service</string>"));
        assert!(plist.contains("<key>HOME</key>\n    <string>/home/alice</string>"));
        assert!(plist.trim_end().ends_with("</plist>"));
        let opens = plist.matches("<dict>").count();
        assert_eq!(opens, plist.matches("</dict>").count());
    }

    #[test]
    fn xml_escapes_hostile_text() {
        assert_eq!(xml("a&b<c>\"'"), "a&amp;b&lt;c&gt;&quot;&apos;");
        let mut s = spec(Os::MacOs);
        s.identifier = "x".into();
        s.exe = PathBuf::from("/tmp/a&b/conch-server");
        assert!(launchd_plist(&s).contains("/tmp/a&amp;b/conch-server"));
    }

    #[test]
    fn linux_install_plan_is_in_order_and_needs_root_steps() {
        let s = spec(Os::Linux);
        let plan = install_actions(&s);
        let unit = Target { os: Os::Linux, account: account() }.service_file();
        assert_eq!(unit, PathBuf::from("/home/alice/.config/systemd/user/conch-server.service"));
        assert_eq!(
            plan.iter().filter(|a| matches!(a, Action::WriteFile { .. })).count(),
            1,
            "one unit file"
        );
        assert!(plan.contains(&Action::WriteFile {
            path: unit.clone(),
            contents: systemd_unit(&s),
            mode: 0o644,
            owner: (501, 20),
        }));
        let runs: Vec<(&str, Vec<&str>)> = plan
            .iter()
            .filter_map(|a| match a {
                Action::Run { program, args, .. } => Some((program.as_str(), args.iter().map(|x| x.as_str()).collect())),
                _ => None,
            })
            .collect();
        assert_eq!(runs[0], ("loginctl", vec!["enable-linger", "alice"]));
        assert_eq!(runs[1].0, "runuser");
        assert!(runs[1].1.ends_with(&["systemctl", "--user", "daemon-reload"]));
        assert!(runs[2].1.ends_with(&["systemctl", "--user", "enable", UNIT_NAME]));
        assert!(runs[3].1.ends_with(&["systemctl", "--user", "restart", UNIT_NAME]));
        assert!(runs[1].1.contains(&"XDG_RUNTIME_DIR=/run/user/501"));
        // Lingering comes before the user manager is asked to do anything.
        assert!(plan.iter().position(|a| matches!(a, Action::Run { program, .. } if program == "loginctl"))
            < plan.iter().position(|a| matches!(a, Action::Run { program, .. } if program == "runuser")));
        // Every Run here is required: a failed step stops the install.
        assert!(plan.iter().all(|a| !matches!(a, Action::Run { required: false, .. })));
    }

    #[test]
    fn linux_install_creates_the_daemon_dirs_for_the_account() {
        let s = spec(Os::Linux);
        let plan = install_actions(&s);
        for want in [s.paths.state_dir.clone(), s.paths.log_file.parent().unwrap().to_path_buf()] {
            assert!(plan.contains(&Action::Mkdir { path: want, owner: (501, 20) }));
        }
        assert!(plan.contains(&Action::Mkdir { path: PathBuf::from("/home/alice/.config/systemd/user"), owner: (501, 20) }));
    }

    #[test]
    fn macos_install_writes_a_root_owned_daemon_plist_and_loads_it() {
        let s = spec(Os::MacOs);
        let plan = install_actions(&s);
        let plist = PathBuf::from(format!("/Library/LaunchDaemons/{LABEL}.plist"));
        assert!(plan.contains(&Action::WriteFile { path: plist.clone(), contents: launchd_plist(&s), mode: 0o644, owner: (0, 0) }));
        let tail: Vec<&Action> = plan.iter().rev().take(3).collect();
        assert_eq!(
            tail[2],
            &Action::Run { program: "launchctl".into(), args: vec!["bootout".into(), format!("system/{LABEL}")], required: false }
        );
        assert_eq!(
            tail[1],
            &Action::Run {
                program: "launchctl".into(),
                args: vec!["bootstrap".into(), "system".into(), plist.display().to_string()],
                required: true,
            }
        );
        assert_eq!(
            tail[0],
            &Action::Run { program: "launchctl".into(), args: vec!["enable".into(), format!("system/{LABEL}")], required: true }
        );
    }

    #[test]
    fn uninstall_plans_remove_the_service_and_keep_linger_and_data() {
        let lin = uninstall_actions(&Target { os: Os::Linux, account: account() });
        assert!(lin.iter().any(|a| matches!(a, Action::Run { args, .. } if args.ends_with(&["disable".into(), "--now".into(), UNIT_NAME.into()]))));
        assert!(lin.contains(&Action::Remove { path: PathBuf::from("/home/alice/.config/systemd/user/conch-server.service") }));
        assert!(lin.iter().all(|a| !matches!(a, Action::Run { program, .. } if program == "loginctl")));
        assert!(lin.iter().all(|a| !matches!(a, Action::Remove { path } if path.starts_with("/home/alice/.local"))));

        let mac = uninstall_actions(&Target { os: Os::MacOs, account: account() });
        assert_eq!(mac[1], Action::Remove { path: PathBuf::from(format!("/Library/LaunchDaemons/{LABEL}.plist")) });
    }

    #[test]
    fn status_queries_do_not_stop_on_failure() {
        let t = Target { os: Os::Linux, account: account() };
        for a in status_actions(&t, false) {
            assert!(matches!(a, Action::Run { required: false, ref program, .. } if program == "systemctl"));
        }
        for a in status_actions(&t, true) {
            assert!(matches!(a, Action::Run { required: false, ref program, .. } if program == "runuser"));
        }
        let m = status_actions(&Target { os: Os::MacOs, account: account() }, true);
        assert_eq!(m, vec![Action::Run { program: "launchctl".into(), args: vec!["print".into(), format!("system/{LABEL}")], required: false }]);
    }

    #[test]
    fn no_sudo_is_a_clear_error_and_changes_nothing() {
        let err = account_for_install(501, Some("alice")).unwrap_err();
        assert!(err.contains("needs root"), "{err}");
        assert!(err.contains("Nothing was changed"));
        assert!(account_for_install(0, None).unwrap_err().contains("SUDO_USER is unset"));
        assert!(account_for_install(0, Some("")).unwrap_err().contains("SUDO_USER is unset"));
        assert!(account_for_install(0, Some("root")).unwrap_err().contains("not from root"));
        assert_eq!(account_for_install(0, Some("alice")).unwrap(), "alice");
    }

    #[test]
    fn run_args_carry_service_mode_and_the_identifier_paths() {
        let s = spec(Os::Linux);
        let args = s.run_args();
        assert_eq!(&args[..2], &["run".to_string(), "--service".to_string()]);
        assert!(s.exec_argv()[0].ends_with("conch-server"));
        assert!(!args.iter().any(|a| a.contains("idle")));
    }
}
