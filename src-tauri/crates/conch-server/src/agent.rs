// This Mac's conch-server as a LaunchAgent: what `conch-server link` installs
// so the app on this same Mac (docs/this-mac.md) always has its server, with
// no Terminal window to keep open. `conch-server unlink` takes it away again.
//
// It is the account's own (`gui/<uid>`, a plist in ~/Library/LaunchAgents), so
// nothing here needs sudo: it runs while the person is logged in, which is
// when the app can. service.rs's LaunchDaemon, for hosts reached from other
// devices, is another job with another label; the two don't touch.
//
// The plist names one path for every version, `~/.hutsonlabs/conch/server/
// conch-server-this-mac`: the installed binary itself, hard-linked (so pruning
// old versions can't take it away) and replaced by rename. An update
// (update.rs) swaps that file and exits, and launchd, which keeps the job
// alive, starts the new one. Shells live in their holders and outlast both
// (`AbandonProcessGroup`).
//
// Every launchctl goes through `service::Runner`, and the port is asked about
// through closures, so the tests run all of it without launchd.

use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use hut_proto::install::SERVER_DIR;

use crate::paths::ServerPaths;
use crate::pid_file;
use crate::service::{self, plist, Job, Runner, Spec};

/// The LaunchAgent's label; its plist is `~/Library/LaunchAgents/<label>.plist`.
pub const LABEL: &str = "dev.hutsonlabs.conch-server.this-mac";

/// The binary the agent runs, in the server dir. No version in it, so neither
/// the installers' pruning nor their version checks take it for theirs.
pub const BINARY: &str = "conch-server-this-mac";

/// How long launchd gets to let go of the old agent, and the old server to exit.
const STOP_WAIT: Duration = Duration::from_secs(10);

/// How long the new server gets to listen.
const START_WAIT: Duration = Duration::from_secs(20);

/// The directory releases are installed in.
pub fn server_dir(home: &Path) -> PathBuf {
    home.join(SERVER_DIR)
}

/// The binary the agent runs.
pub fn binary(home: &Path) -> PathBuf {
    server_dir(home).join(BINARY)
}

/// The agent's plist.
pub fn plist_file(home: &Path) -> PathBuf {
    home.join("Library/LaunchAgents").join(format!("{LABEL}.plist"))
}

/// Whether launchd started this very process as the agent. Its variable is
/// inherited by every shell under it, so the parent has to be launchd too.
pub fn is_this_process() -> bool {
    std::env::var("XPC_SERVICE_NAME").is_ok_and(|name| name == LABEL) && unsafe { libc::getppid() } == 1
}

/// Put `from` in place as the binary at `to`, whole or not at all: a hard link
/// of it (a copy where that can't be), renamed over what was there. A server
/// running from the old file keeps it.
pub fn place(from: &Path, to: &Path) -> io::Result<()> {
    let from = std::fs::canonicalize(from)?;
    if same_file(&from, to) {
        return Ok(());
    }
    let dir = to.parent().ok_or_else(|| io::Error::other("no directory"))?;
    std::fs::create_dir_all(dir)?;
    let tmp = dir.join(format!(".{BINARY}.{}", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    let placed = std::fs::hard_link(&from, &tmp)
        .or_else(|_| std::fs::copy(&from, &tmp).map(drop))
        .and_then(|()| std::fs::rename(&tmp, to));
    // Still there after a failure, and when `to` became the same file
    // meanwhile: a rename between two links of one file does nothing.
    let _ = std::fs::remove_file(&tmp);
    placed
}

fn same_file(a: &Path, b: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    match (std::fs::metadata(a), std::fs::metadata(b)) {
        (Ok(a), Ok(b)) => (a.dev(), a.ino()) == (b.dev(), b.ino()),
        _ => false,
    }
}

/// The agent's plist. `Interactive`: without it launchd throttles the CPU and
/// disk of the job, and so of every shell started from it.
pub fn launch_agent(spec: &Spec) -> String {
    plist(&Job { label: LABEL, user: None, always: true, interactive: true }, spec)
}

/// The account whose launchd runs the agent: the caller, as itself, in its own
/// home. launchd knows no other `HOME`: with one set (a test's, a sandbox's)
/// the agent would be the real account's, serving other data than was set up.
pub fn account(home: &Path) -> Result<service::Target, String> {
    let (target, as_root) = service::caller_target(service::Os::MacOs)?;
    if as_root {
        return Err("run it as yourself, without sudo".into());
    }
    own_home(home, &target.account.home)?;
    Ok(target)
}

fn own_home(home: &Path, account: &Path) -> Result<(), String> {
    if home == account {
        return Ok(());
    }
    Err(format!(
        "HOME is {}, but this account's home is {}, where macOS would start the server. Use --foreground with another HOME.",
        home.display(),
        account.display()
    ))
}

/// The system as the agent's install sees it.
pub struct Host<'a> {
    pub runner: &'a dyn Runner,
    /// Whether the server's port can be had, or why not.
    pub port_free: &'a dyn Fn() -> io::Result<()>,
    /// Whether something listens there now.
    pub answers: &'a dyn Fn() -> bool,
    /// How long between looks.
    pub pace: Duration,
}

impl Host<'_> {
    fn launchctl(&self, args: &[&str]) -> Result<(), String> {
        let args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
        let out = self.runner.run("launchctl", &args).map_err(|e| format!("running launchctl: {e}"))?;
        if out.status.success() {
            return Ok(());
        }
        let said = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(if said.is_empty() { format!("launchctl {}: {}", args[0], out.status) } else { said })
    }

    /// Look every `pace` until `done`, for `limit` at most.
    fn wait(&self, limit: Duration, done: impl Fn() -> bool) -> bool {
        let deadline = Instant::now() + limit;
        loop {
            if done() {
                return true;
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(self.pace);
        }
    }

    /// Take the agent out of launchd and wait until it is gone: a bootstrap
    /// while the old one is still being torn down fails.
    fn unload(&self, uid: u32) -> Result<(), String> {
        let job = format!("gui/{uid}/{LABEL}");
        let _ = self.launchctl(&["bootout", &job]);
        if self.wait(STOP_WAIT, || self.launchctl(&["print", &job]).is_err()) {
            Ok(())
        } else {
            Err("macOS didn't stop the conch-server that was running. Run the command again.".into())
        }
    }

    /// Stop a This Mac server launchd doesn't run: one `link --foreground`
    /// left in a Terminal. Its shells are in their holders and stay.
    fn stop_stray(&self, paths: &ServerPaths) -> Result<(), String> {
        let running = || pid_file::holder(&paths.pid_file).ok().flatten();
        let Some(pid) = running() else { return Ok(()) };
        unsafe { libc::kill(pid as i32, libc::SIGTERM) };
        if self.wait(STOP_WAIT, || running().is_none()) {
            Ok(())
        } else {
            Err(format!("another conch-server (pid {pid}) is running for This Mac and didn't stop. Quit it and run the command again."))
        }
    }

    /// Install the agent for `spec` and start it, replacing one already
    /// there. Done once its server listens; on an error no agent is left.
    pub fn start(&self, spec: &Spec, port: u16) -> Result<(), String> {
        let account = &spec.target.account;
        self.unload(account.uid)?;
        self.stop_stray(&spec.paths)?;
        (self.port_free)().map_err(|e| {
            format!(
                "port {port} isn't free ({e}), so conch-server can't listen there. \
                 `lsof -nP -iTCP:{port} -sTCP:LISTEN` names the program using it. \
                 Quit that, or run the command again with --port and another number."
            )
        })?;
        spec.paths.prepare().map_err(|e| format!("preparing {}: {e}", spec.paths.state_dir.display()))?;
        let file = plist_file(&account.home);
        let dir = file.parent().expect("a file in LaunchAgents");
        std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        std::fs::write(&file, launch_agent(spec)).map_err(|e| format!("writing {}: {e}", file.display()))?;

        let started = self.load(account.uid, &file).and_then(|()| {
            let up = || (self.answers)() && pid_file::holder(&spec.paths.pid_file).ok().flatten().is_some();
            if self.wait(START_WAIT, up) {
                return Ok(());
            }
            Err(format!("conch-server was started but doesn't answer on port {port}. Its log is {}", spec.paths.log_file.display()))
        });
        if started.is_err() {
            // launchd would go on starting a server that can't run.
            let _ = self.unload(account.uid);
            let _ = std::fs::remove_file(&file);
        }
        started
    }

    fn load(&self, uid: u32, file: &Path) -> Result<(), String> {
        let domain = format!("gui/{uid}");
        // Once switched off (Login Items, `launchctl disable`) it would not load.
        let _ = self.launchctl(&["enable", &format!("{domain}/{LABEL}")]);
        self.launchctl(&["bootstrap", &domain, &file.display().to_string()]).map_err(|e| {
            format!("macOS didn't start conch-server: {e}. Run the command in Terminal on this Mac itself, logged in, not over SSH.")
        })
    }

    /// Stop the agent and remove what `link` installed for it. The shells
    /// keep running in their holders.
    pub fn remove(&self, home: &Path, uid: u32, paths: &ServerPaths) -> Result<(), String> {
        self.unload(uid)?;
        self.stop_stray(paths)?;
        for file in [plist_file(home), binary(home)] {
            match std::fs::remove_file(&file) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(format!("removing {}: {e}", file.display())),
                _ => {}
            }
        }
        Ok(())
    }
}

/// The agent's [`Spec`]: this account, the binary at its one path, and what of
/// this Terminal's environment a shell started by launchd would miss (the
/// locale; a login shell sets up the rest).
pub fn spec(target: service::Target, paths: ServerPaths, lang: Option<String>) -> Spec {
    let home = target.account.home.clone();
    let mut env = vec![("HOME".to_string(), home.display().to_string())];
    env.extend(lang.filter(|l| !l.is_empty()).map(|l| ("LANG".to_string(), l)));
    Spec { target, exe: binary(&home), identifier: crate::link::IDENTIFIER.into(), paths, env }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paths::PathEnv;
    use crate::pid_file::PidLock;
    use crate::service::{Account, Os, Target};
    use std::cell::{Cell, RefCell};
    use std::os::unix::process::ExitStatusExt;
    use std::process::{ExitStatus, Output};

    /// launchd with one job: what it was told, and whether the job is loaded.
    #[derive(Default)]
    struct Launchd {
        log: RefCell<Vec<String>>,
        loaded: Cell<bool>,
        /// `bootstrap` fails with this.
        refuses: Option<&'static str>,
        /// How many looks a bootout takes to come through.
        lingers: Cell<u32>,
    }

    impl Runner for Launchd {
        fn run(&self, program: &str, args: &[String]) -> io::Result<Output> {
            assert_eq!(program, "launchctl");
            self.log.borrow_mut().push(args.join(" "));
            let (ok, stderr) = match args[0].as_str() {
                "bootout" if self.lingers.get() == 0 => (self.loaded.replace(false), ""),
                "bootout" => (true, ""),
                "print" if self.lingers.get() > 0 => {
                    self.lingers.set(self.lingers.get() - 1);
                    self.loaded.set(self.lingers.get() > 0);
                    (true, "")
                }
                "print" => (self.loaded.get(), ""),
                "bootstrap" if self.loaded.get() => (false, "Bootstrap failed: 5: Input/output error"),
                "bootstrap" => {
                    self.loaded.set(self.refuses.is_none());
                    (self.refuses.is_none(), self.refuses.unwrap_or(""))
                }
                _ => (true, ""),
            };
            Ok(Output { status: ExitStatus::from_raw(if ok { 0 } else { 256 }), stdout: vec![], stderr: stderr.into() })
        }
    }

    struct Home {
        dir: tempfile::TempDir,
    }

    impl Home {
        fn new() -> Home {
            // Short, so the state dir stays under it.
            Home { dir: tempfile::Builder::new().prefix("ag").tempdir_in("/tmp").unwrap() }
        }

        fn spec(&self) -> Spec {
            let home = self.dir.path().to_path_buf();
            let env = PathEnv { home: home.clone(), xdg_data_home: None, xdg_runtime_dir: None, uid: 501 };
            let paths = ServerPaths::resolve_with(&env, crate::link::IDENTIFIER, false);
            let account = Account { name: "alice".into(), uid: 501, gid: 20, home };
            spec(Target { os: Os::MacOs, account }, paths, Some("en_US.UTF-8".into()))
        }
    }

    fn start(launchd: &Launchd, spec: &Spec, free: bool) -> Result<(), String> {
        // The server "listens" and holds its pid file while the job is loaded.
        let lock = RefCell::new(None);
        let answers = || {
            if launchd.loaded.get() && lock.borrow().is_none() {
                *lock.borrow_mut() = PidLock::acquire(&spec.paths.pid_file).unwrap();
            }
            launchd.loaded.get()
        };
        let port_free = || if free { Ok(()) } else { Err(io::Error::from(io::ErrorKind::AddrInUse)) };
        Host { runner: launchd, port_free: &port_free, answers: &answers, pace: Duration::from_millis(1) }.start(spec, 7488)
    }

    #[test]
    fn the_agent_is_the_accounts_own_stays_up_and_leaves_shells_alone() {
        let home = Home::new();
        let spec = home.spec();
        let text = launch_agent(&spec);
        assert!(text.contains(&format!("<string>{LABEL}</string>")));
        assert_ne!(LABEL, service::LABEL);
        assert!(!text.contains("UserName"), "only a LaunchDaemon may name a user");
        assert!(text.contains("<key>RunAtLoad</key>\n  <true/>"));
        assert!(text.contains("<key>KeepAlive</key>\n  <true/>"));
        assert!(text.contains("<key>AbandonProcessGroup</key>\n  <true/>"));
        assert!(text.contains("<key>ProcessType</key>\n  <string>Interactive</string>"));
        assert!(text.contains("<key>LANG</key>\n    <string>en_US.UTF-8</string>"));
        assert!(text.contains(&format!("<string>{}</string>\n    <string>run</string>", binary(home.dir.path()).display())));
    }

    #[test]
    fn another_home_never_reaches_the_accounts_launchd() {
        assert!(own_home(Path::new("/Users/alice"), Path::new("/Users/alice")).is_ok());
        assert!(own_home(Path::new("/tmp/x"), Path::new("/Users/alice")).unwrap_err().contains("--foreground"));
        let dir = tempfile::tempdir().unwrap();
        assert!(account(dir.path()).is_err());
    }

    #[test]
    fn link_installs_loads_and_waits_for_the_server() {
        let home = Home::new();
        let (spec, launchd) = (home.spec(), Launchd::default());
        start(&launchd, &spec, true).unwrap();
        let file = plist_file(home.dir.path());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), launch_agent(&spec));
        let job = format!("gui/501/{LABEL}");
        assert_eq!(
            *launchd.log.borrow(),
            [
                format!("bootout {job}"),
                format!("print {job}"),
                format!("enable {job}"),
                format!("bootstrap gui/501 {}", file.display()),
            ]
        );
    }

    #[test]
    fn running_it_again_waits_for_the_old_agent_to_go_first() {
        let home = Home::new();
        let (spec, launchd) = (home.spec(), Launchd::default());
        launchd.loaded.set(true);
        launchd.lingers.set(3);
        start(&launchd, &spec, true).unwrap();
        let log = launchd.log.borrow();
        assert_eq!(log.iter().filter(|l| l.starts_with("bootstrap")).count(), 1, "{log:?}");
        assert!(log.iter().filter(|l| l.starts_with("print")).count() > 1, "{log:?}");
        assert!(launchd.loaded.get());
    }

    #[test]
    fn a_taken_port_is_said_and_nothing_is_installed() {
        let home = Home::new();
        let (spec, launchd) = (home.spec(), Launchd::default());
        let e = start(&launchd, &spec, false).unwrap_err();
        assert!(e.contains("port 7488 isn't free") && e.contains("--port"), "{e}");
        assert!(!plist_file(home.dir.path()).exists());
        assert!(!launchd.log.borrow().iter().any(|l| l.starts_with("bootstrap")));
    }

    #[test]
    fn what_launchd_refuses_is_said_and_taken_back() {
        let home = Home::new();
        let spec = home.spec();
        let launchd = Launchd { refuses: Some("Bootstrap failed: 125: Domain does not support specified action"), ..Default::default() };
        let e = start(&launchd, &spec, true).unwrap_err();
        assert!(e.contains("Domain does not support") && e.contains("not over SSH"), "{e}");
        assert!(!plist_file(home.dir.path()).exists());
    }

    #[test]
    fn unlink_stops_the_agent_and_removes_its_files_only() {
        let home = Home::new();
        let (spec, launchd) = (home.spec(), Launchd::default());
        let installed = server_dir(home.dir.path()).join("conch-server-stable-1.2.3");
        std::fs::create_dir_all(installed.parent().unwrap()).unwrap();
        std::fs::write(&installed, "x").unwrap();
        place(&installed, &spec.exe).unwrap();
        start(&launchd, &spec, true).unwrap();
        let host = Host { runner: &launchd, port_free: &|| Ok(()), answers: &|| false, pace: Duration::from_millis(1) };
        host.remove(home.dir.path(), 501, &spec.paths).unwrap();
        assert!(!launchd.loaded.get() && !spec.exe.exists() && !plist_file(home.dir.path()).exists());
        assert!(installed.exists());
        // Nothing there is nothing to do.
        host.remove(home.dir.path(), 501, &spec.paths).unwrap();
    }

    #[test]
    fn the_binary_is_swapped_whole_and_outlives_the_installed_one() {
        let dir = tempfile::tempdir().unwrap();
        let (old, new, at) = (dir.path().join("old"), dir.path().join("new"), dir.path().join("s").join(BINARY));
        std::fs::write(&old, "old").unwrap();
        std::fs::write(&new, "new").unwrap();
        place(&old, &at).unwrap();
        place(&old, &at).unwrap();
        // From the placed binary itself (link run by that path).
        place(&at, &at).unwrap();
        place(&new, &at).unwrap();
        std::fs::remove_file(&new).unwrap();
        assert_eq!(std::fs::read_to_string(&at).unwrap(), "new");
        assert_eq!(std::fs::read_to_string(&old).unwrap(), "old");
        assert!(place(&dir.path().join("gone"), &at).is_err());
        assert_eq!(std::fs::read_to_string(&at).unwrap(), "new");
        assert_eq!(std::fs::read_dir(at.parent().unwrap()).unwrap().count(), 1, "nothing left beside it");
    }
}
