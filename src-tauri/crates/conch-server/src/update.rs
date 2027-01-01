// `server.update` (hut_proto::update): This Mac's own server replaces itself
// with the release its app belongs to. There is no SSH to This Mac to install
// over, and the app is sandboxed, so the server does it, and only when launchd
// runs it as This Mac's agent (agent.rs): any other server is its client's to
// install, and refuses.
//
// In order, each step leaving the running server as it is should it fail:
// 1. the request is checked: a release version, its hashes, and no older than
//    this one;
// 2. that release's asset is fetched from Conch's own release address, built
//    here from the version, unless the verified binary is already installed;
// 3. both hashes are checked before anything of it runs, then the binary is
//    asked its version, so one this Mac can't run is never switched to;
// 4. it takes the agent's place by rename (`agent::place`);
// 5. once the answer is out, this server exits and launchd starts the new one.
//    Shells are in their holders and don't notice.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use hut_proto::install::{asset_url, binary_name, prune_candidates, Channel, Target};
use hut_proto::manifest::asset_name;
use hut_proto::update::{Reply, Request, Wanted};
use hut_proto::{Kind, Remedy, RemoteError, Stage};
use serde_json::Value;

use crate::agent;
use crate::log::{log, Level};

/// How long the answer gets to reach the app before this server goes.
const ANSWER_TIME: Duration = Duration::from_secs(1);

static OFFERED: AtomicBool = AtomicBool::new(false);
static BUSY: Mutex<()> = Mutex::new(());

/// This process is This Mac's agent: serve `server.update` (daemon.rs).
pub fn offer() {
    OFFERED.store(true, Ordering::Relaxed);
}

/// Whether this server updates itself: the `update` capability.
pub fn offered() -> bool {
    OFFERED.load(Ordering::Relaxed)
}

/// Answer `server.update`, and restart if it put a new version in place.
pub fn run(args: &Value) -> Result<Value, RemoteError> {
    let failed = |why: String| {
        log(Level::Warn, format_args!("update: {why}"));
        RemoteError::new(Stage::Command, Kind::Fixable, Remedy::Retry)
            .with_detail(format!("conch-server {} wasn't updated: {why}", env!("CARGO_PKG_VERSION")))
    };
    let request: Request = serde_json::from_value(args.clone()).map_err(|e| failed(format!("a malformed request: {e}")))?;
    let Ok(_busy) = BUSY.try_lock() else { return Err(failed("an update is already under way".into())) };
    let home = std::env::home_dir().ok_or_else(|| failed("no home directory".into()))?;
    let reply = install(&request, env!("CARGO_PKG_VERSION"), &agent::server_dir(&home), &download).map_err(failed)?;
    if reply.restarting {
        log(Level::Info, format_args!("update: {} is in place; exiting for launchd to start it", reply.version));
        std::thread::spawn(|| {
            std::thread::sleep(ANSWER_TIME);
            std::process::exit(0);
        });
    }
    serde_json::to_value(reply).map_err(|e| failed(e.to_string()))
}

/// Fetches an address into a file.
type Fetch<'a> = &'a dyn Fn(&str, &Path) -> Result<(), String>;

/// Put the release `request` names in place of the agent's binary in `dir`.
fn install(request: &Request, current: &str, dir: &Path, fetch: Fetch<'_>) -> Result<Reply, String> {
    let channel = match request.check(current)? {
        Wanted::Current => return Ok(Reply { version: current.into(), restarting: false }),
        Wanted::Newer(channel) => channel,
    };
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let installed = dir.join(binary_name(channel, &request.version));
    if sha256(&installed).ok().as_ref() != Some(&request.binary_sha256) {
        bring(request, channel, dir, &installed, fetch)?;
    }
    let says = Command::new(&installed).arg("version").output().map_err(|e| format!("the new server doesn't run: {e}"))?;
    let says = String::from_utf8_lossy(&says.stdout).trim().to_string();
    if says != request.version {
        return Err(format!("the new server says it is {says:?}, not {}", request.version));
    }
    agent::place(&installed, &dir.join(agent::BINARY)).map_err(|e| format!("putting the new server in place: {e}"))?;
    prune(dir, channel, &request.version);
    Ok(Reply { version: request.version.clone(), restarting: true })
}

/// Download the release, check it, and leave its binary at `installed`.
fn bring(request: &Request, channel: Channel, dir: &Path, installed: &Path, fetch: Fetch<'_>) -> Result<(), String> {
    let tmp = Partial(dir.join(format!(".conch-server-update-{}", std::process::id())));
    let gz = Partial(tmp.0.with_extension("gz"));
    fetch(&asset_url(&request.version, &asset_name(channel, &request.version, Target::Aarch64Darwin)), &gz.0)?;
    verify(&gz.0, &request.sha256, "the download")?;
    let out = std::fs::File::create(&tmp.0).map_err(|e| format!("{}: {e}", tmp.0.display()))?;
    let unpacked = Command::new("/usr/bin/gunzip").arg("-c").arg(&gz.0).stdout(out).output();
    let unpacked = unpacked.map_err(|e| format!("unpacking the download: {e}"))?;
    if !unpacked.status.success() {
        return Err(format!("unpacking the download: {}", String::from_utf8_lossy(&unpacked.stderr).trim()));
    }
    verify(&tmp.0, &request.binary_sha256, "the unpacked server")?;
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&tmp.0, std::fs::Permissions::from_mode(0o755))
        .and_then(|()| std::fs::rename(&tmp.0, installed))
        .map_err(|e| format!("{}: {e}", installed.display()))
}

/// A file on its way, removed if it is still there at the end.
struct Partial(PathBuf);

impl Drop for Partial {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn download(url: &str, to: &Path) -> Result<(), String> {
    let out = Command::new("/usr/bin/curl")
        .args(["-fsSL", "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "20", "--max-time", "540", "-o"])
        .arg(to)
        .arg(url)
        .output()
        .map_err(|e| format!("running curl: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    Err(format!("downloading {url}: {}", String::from_utf8_lossy(&out.stderr).trim()))
}

fn verify(file: &Path, want: &str, what: &str) -> Result<(), String> {
    let got = sha256(file).map_err(|e| format!("reading {what}: {e}"))?;
    if got == want {
        return Ok(());
    }
    Err(format!("{what} isn't the release the app knows (SHA-256 {got}, expected {want})"))
}

fn sha256(file: &Path) -> std::io::Result<String> {
    use std::io::Read;
    let mut file = std::fs::File::open(file)?;
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        match file.read(&mut buf)? {
            0 => break,
            n => hash.update(&buf[..n]),
        }
    }
    Ok(hash.finish().as_ref().iter().map(|b| format!("{b:02x}")).collect())
}

/// Delete older installed versions, by the installers' own rule. Best effort.
fn prune(dir: &Path, channel: Channel, version: &str) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    let names: Vec<String> = entries.flatten().filter_map(|e| e.file_name().into_string().ok()).collect();
    for old in prune_candidates(&names, channel, version) {
        let _ = std::fs::remove_file(dir.join(old));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    const OLD: &str = "261229.2221.363";
    const NEW: &str = "261231.100.370";

    struct Release {
        dir: tempfile::TempDir,
        gz: Vec<u8>,
        request: Request,
        asked: RefCell<Vec<String>>,
    }

    impl Release {
        /// A server dir whose agent runs `OLD`, and a release `NEW` whose
        /// server says it is `says`.
        fn new(says: &str) -> Release {
            let dir = tempfile::tempdir().unwrap();
            let script = dir.path().join("new");
            std::fs::write(&script, format!("#!/bin/sh\necho {says}\n")).unwrap();
            let binary_sha256 = sha256(&script).unwrap();
            let gz = Command::new("gzip").args(["-9", "-n", "-c"]).arg(&script).output().unwrap().stdout;
            let packed = dir.path().join("gz");
            std::fs::write(&packed, &gz).unwrap();
            let request = Request { version: NEW.into(), channel: "stable".into(), sha256: sha256(&packed).unwrap(), binary_sha256 };
            let release = Release { gz, request, asked: RefCell::default(), dir };
            std::fs::create_dir(release.server()).unwrap();
            std::fs::write(release.server().join(format!("conch-server-stable-{OLD}")), "old").unwrap();
            std::fs::write(release.agent(), "old").unwrap();
            release
        }

        fn server(&self) -> PathBuf {
            self.dir.path().join("server")
        }

        fn agent(&self) -> PathBuf {
            self.server().join(agent::BINARY)
        }

        fn install(&self, request: &Request) -> Result<Reply, String> {
            install(request, OLD, &self.server(), &|url, to| {
                self.asked.borrow_mut().push(url.into());
                std::fs::write(to, &self.gz).map_err(|e| e.to_string())
            })
        }

        /// The agent still is the old one, and nothing half done is left.
        fn untouched(&self) {
            assert_eq!(std::fs::read_to_string(self.agent()).unwrap(), "old");
            let hidden = std::fs::read_dir(self.server()).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().starts_with('.'));
            assert_eq!(hidden.count(), 0);
        }
    }

    #[test]
    fn a_newer_release_is_fetched_checked_and_put_in_the_agents_place() {
        let r = Release::new(NEW);
        assert_eq!(r.install(&r.request).unwrap(), Reply { version: NEW.into(), restarting: true });
        assert_eq!(
            *r.asked.borrow(),
            [format!("https://hutsonlabs.com/conch/releases/download/v{NEW}/conch-server-stable-{NEW}-aarch64-apple-darwin.gz")]
        );
        assert_eq!(sha256(&r.agent()).unwrap(), r.request.binary_sha256);
        // Only the latest version stays; asked again, it isn't downloaded again.
        assert!(!r.server().join(format!("conch-server-stable-{OLD}")).exists());
        r.install(&r.request).unwrap();
        assert_eq!(r.asked.borrow().len(), 1);
    }

    #[test]
    fn a_release_that_is_not_the_one_the_app_knows_never_runs() {
        let r = Release::new(NEW);
        let wrong = "0".repeat(64);
        let e = r.install(&Request { sha256: wrong.clone(), ..r.request.clone() }).unwrap_err();
        assert!(e.contains("the download isn't the release"), "{e}");
        r.untouched();
        let e = r.install(&Request { binary_sha256: wrong, ..r.request.clone() }).unwrap_err();
        assert!(e.contains("the unpacked server isn't the release"), "{e}");
        r.untouched();
        assert!(!r.server().join(format!("conch-server-stable-{NEW}")).exists());
    }

    #[test]
    fn one_that_does_not_run_here_is_not_switched_to() {
        let r = Release::new("something else");
        let e = r.install(&r.request).unwrap_err();
        assert!(e.contains("says it is"), "{e}");
        r.untouched();
    }

    #[test]
    fn an_older_or_odd_version_is_refused_before_anything_is_fetched() {
        let r = Release::new(NEW);
        for version in ["261229.2105.359", "1.2.3/../..", ""] {
            assert!(r.install(&Request { version: version.into(), ..r.request.clone() }).is_err());
        }
        let same = r.install(&Request { version: OLD.into(), ..r.request.clone() }).unwrap();
        assert_eq!(same, Reply { version: OLD.into(), restarting: false });
        assert!(r.asked.borrow().is_empty());
        r.untouched();
    }

    #[test]
    fn a_failed_download_is_said() {
        let r = Release::new(NEW);
        let e = install(&r.request, OLD, &r.server(), &|_, _| Err("no network".into())).unwrap_err();
        assert!(e.contains("no network"), "{e}");
        r.untouched();
    }

    #[test]
    fn only_this_macs_agent_offers_it() {
        // This process isn't one.
        assert!(!agent::is_this_process() && !offered());
        assert!(!crate::handlers::served_caps().contains(&"update".to_string()));
        assert!(crate::handlers::check(hut_proto::update::UPDATE).is_err());
    }
}
