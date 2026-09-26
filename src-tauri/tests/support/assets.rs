//! A release of `hut-server` for THIS machine, and a local HTTP server laid
//! out like GitHub releases to publish it on (docs/plans/remote-server.md,
//! T7.2): what a paired device downloads when it lacks the client's exact
//! hut-server.
//!
//! The docker fixture's asset server (`support::install`) serves Linux
//! builds to containers; a paired device in the two-daemon harness is this
//! machine, so its release is the `hut-server` built from this checkout
//! (`support::server`), gzipped and listed in a test manifest for the host's
//! target. The server is in-process (std only), so the peer suites need no
//! docker: it serves `{base}/v{version}/{asset}`, logs every request path,
//! and can be told to answer every request with an error status, the way a
//! rate-limited or forbidden GitHub does, or to send slowly, the way a poor
//! link does.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use hut_proto::install::Target;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

/// The binary hash a wrong manifest expects.
pub const WRONG_SHA: &str = "2222222222222222222222222222222222222222222222222222222222222222";

/// The host's hut-server release.
pub struct HostRelease {
    /// hut-server's Cargo.toml version, which is also the app's.
    pub version: String,
    /// This machine's target.
    pub target: Target,
    /// `hut-server-stable-{version}-{target}.gz`.
    pub asset: String,
    pub gz: PathBuf,
    pub gz_sha256: String,
    pub binary_sha256: String,
    /// A manifest listing the published binary's real hashes.
    pub manifest: PathBuf,
    /// A manifest whose `binary_sha256` for the host is [`WRONG_SHA`].
    pub wrong_manifest: PathBuf,
}

impl HostRelease {
    /// `hut-server-stable-{version}`: the installed binary's file name.
    pub fn binary_name(&self) -> String {
        format!("hut-server-stable-{}", self.version)
    }

    /// A manifest for another release, `version`, that vouches for nothing
    /// real: what a device on another build carries as its own.
    pub fn other_version_manifest(&self, version: &str) -> PathBuf {
        let path = self.gz.with_file_name(format!("manifest-other-{version}.json"));
        std::fs::write(&path, manifest_json(version, self.target, WRONG_SHA, WRONG_SHA)).unwrap();
        path
    }
}

/// Build (once per process) and describe the host's release.
pub fn host_release() -> &'static HostRelease {
    static RELEASE: OnceLock<HostRelease> = OnceLock::new();
    RELEASE.get_or_init(|| {
        let target = Target::host().expect("this machine is not a hut-server target");
        let bin = super::server::server_bin();
        let version = {
            let out = std::process::Command::new(&bin).arg("version").output().expect("hut-server version");
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        let work = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("hut-peer-release-{}", std::process::id()));
        std::fs::create_dir_all(&work).unwrap();
        let asset = format!("hut-server-stable-{version}-{}.gz", target.triple());
        let gz = work.join(&asset);
        let status = std::process::Command::new("sh")
            .args(["-c", "gzip -1 -n -c \"$0\" > \"$1\""])
            .arg(&bin)
            .arg(&gz)
            .status()
            .unwrap();
        assert!(status.success(), "gzip failed");
        let gz_sha256 = sha256_hex(&std::fs::read(&gz).unwrap());
        let binary_sha256 = sha256_hex(&std::fs::read(&bin).unwrap());
        let manifest = work.join("manifest.json");
        let wrong_manifest = work.join("wrong-manifest.json");
        std::fs::write(&manifest, manifest_json(&version, target, &gz_sha256, &binary_sha256)).unwrap();
        std::fs::write(&wrong_manifest, manifest_json(&version, target, &gz_sha256, WRONG_SHA)).unwrap();
        HostRelease { version, target, asset, gz, gz_sha256, binary_sha256, manifest, wrong_manifest }
    })
}

/// A manifest in `hut_proto::manifest`'s format: `target` gets the given
/// hashes, the others placeholders.
fn manifest_json(version: &str, target: Target, gz_sha: &str, bin_sha: &str) -> String {
    let assets: Vec<Value> = Target::ALL
        .iter()
        .map(|t| {
            let zero = "0".repeat(64);
            let (sha, binary) = if *t == target { (gz_sha, bin_sha) } else { (zero.as_str(), zero.as_str()) };
            json!({
                "target": t.triple(),
                "name": format!("hut-server-stable-{version}-{}.gz", t.triple()),
                "sha256": sha,
                "binary_sha256": binary,
            })
        })
        .collect();
    json!({ "version": version, "channel": "stable", "assets": assets }).to_string()
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// A release base nothing listens on: every download from it fails at
/// once, as from a device with no route to GitHub.
pub fn dead_base() -> String {
    let port = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    format!("http://127.0.0.1:{port}/releases/download")
}

/// A local release-asset server, stopped when dropped.
pub struct AssetServer {
    url: String,
    root: PathBuf,
    state: Arc<Mutex<ServerState>>,
}

#[derive(Default)]
struct ServerState {
    /// Every request path, in order.
    log: Vec<String>,
    /// Answer every request with this status instead of the file.
    fail_with: Option<u16>,
    /// Spread each file's first bytes over this long before the rest.
    trickle: Option<Duration>,
    stopped: bool,
}

impl AssetServer {
    /// Start serving an empty tree.
    pub fn start() -> AssetServer {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let root = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
            .join(format!("hut-peer-assets-{}-{}", std::process::id(), listener.local_addr().unwrap().port()));
        std::fs::create_dir_all(&root).unwrap();
        let state = Arc::new(Mutex::new(ServerState::default()));
        let (serve_root, serve_state) = (root.clone(), state.clone());
        listener.set_nonblocking(true).unwrap();
        std::thread::spawn(move || loop {
            if serve_state.lock().unwrap().stopped {
                return;
            }
            match listener.accept() {
                Ok((stream, _)) => {
                    let (root, state) = (serve_root.clone(), serve_state.clone());
                    std::thread::spawn(move || serve(stream, &root, &state));
                }
                Err(_) => std::thread::sleep(Duration::from_millis(10)),
            }
        });
        AssetServer { url, root, state }
    }

    /// Start serving `release` at `{base}/v{version}/{asset}`.
    pub fn with(release: &HostRelease) -> AssetServer {
        let server = AssetServer::start();
        server.publish(release);
        server
    }

    /// Publish `release`'s asset.
    pub fn publish(&self, release: &HostRelease) {
        let dir = self.root.join("releases/download").join(format!("v{}", release.version));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::copy(&release.gz, dir.join(&release.asset)).unwrap();
    }

    /// The download base: `{url}/releases/download`.
    pub fn base(&self) -> String {
        format!("{}/releases/download", self.url)
    }

    /// Answer every request with `status` from now on (403, 429, ...).
    pub fn fail_with(&self, status: u16) {
        self.state.lock().unwrap().fail_with = Some(status);
    }

    /// Send each file slowly from now on: its first bytes a few at a time,
    /// spread over `over`, then the rest. A download that is alive (fast
    /// enough for curl's stall limit) but takes at least `over`.
    pub fn trickle(&self, over: Duration) {
        self.state.lock().unwrap().trickle = Some(over);
    }

    /// Send every file at full speed again, after [`AssetServer::trickle`].
    pub fn steady(&self) {
        self.state.lock().unwrap().trickle = None;
    }

    /// Every request path so far.
    pub fn requests(&self) -> Vec<String> {
        self.state.lock().unwrap().log.clone()
    }
}

impl Drop for AssetServer {
    fn drop(&mut self) {
        self.state.lock().unwrap().stopped = true;
    }
}

/// One HTTP/1.x request: GET only, `Connection: close`.
fn serve(stream: TcpStream, root: &Path, state: &Mutex<ServerState>) {
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let mut reader = BufReader::new(match stream.try_clone() {
        Ok(s) => s,
        Err(_) => return,
    });
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() {
        return;
    }
    // Headers, up to the blank line.
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let mut line = String::new();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) if line == "\r\n" || line == "\n" => break,
            Ok(_) if Instant::now() < deadline => continue,
            _ => break,
        }
    }
    let path = request_line.split_whitespace().nth(1).unwrap_or("/").to_string();
    let (fail_with, trickle) = {
        let mut st = state.lock().unwrap();
        st.log.push(path.clone());
        (st.fail_with, st.trickle)
    };
    let mut out = stream;
    let respond = |out: &mut TcpStream, status: u16, reason: &str, body: &[u8]| {
        let head = format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n",
            body.len()
        );
        let _ = out.write_all(head.as_bytes());
        let _ = out.write_all(body);
        let _ = out.flush();
    };
    if let Some(status) = fail_with {
        respond(&mut out, status, "Refused", b"refused by the test asset server\n");
        return;
    }
    let rel = path.split('?').next().unwrap_or("").trim_start_matches('/');
    if rel.split('/').any(|c| c == "..") {
        respond(&mut out, 400, "Bad Request", b"");
        return;
    }
    match std::fs::File::open(root.join(rel)).and_then(|mut f| {
        let mut body = Vec::new();
        f.read_to_end(&mut body).map(|_| body)
    }) {
        Ok(body) => match trickle {
            None => respond(&mut out, 200, "OK", &body),
            Some(over) => send_slowly(&mut out, &body, over),
        },
        Err(_) => respond(&mut out, 404, "Not Found", b"not found\n"),
    }
}

/// A 200 for `body` whose first bytes go out 256 a second for `over`, and
/// the rest at once.
fn send_slowly(out: &mut TcpStream, body: &[u8], over: Duration) {
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Type: application/octet-stream\r\nConnection: close\r\n\r\n",
        body.len()
    );
    if out.write_all(head.as_bytes()).is_err() {
        return;
    }
    let started = Instant::now();
    let mut sent = 0;
    while started.elapsed() < over && sent + 256 < body.len() {
        if out.write_all(&body[sent..sent + 256]).and_then(|_| out.flush()).is_err() {
            return;
        }
        sent += 256;
        std::thread::sleep(Duration::from_secs(1));
    }
    let _ = out.write_all(&body[sent..]);
    let _ = out.flush();
}
