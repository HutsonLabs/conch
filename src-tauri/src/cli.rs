// `hut` CLI surface. The same binary is both the GUI app and the CLI: with no
// recognized subcommand it launches (or activates) the GUI; `hut web …` serves
// the ui/ frontend to browsers (see web.rs). The lifecycle subcommands
// (status/stop/token/install-login) run and exit before Tauri ever starts.
//
// Finder launches the binary with unpredictable argv (-psn_… on older macOS),
// so we only enter clap when argv[1] is one of ours — an unknown first arg
// falls through to the GUI instead of erroring.

use clap::{Args, Parser, Subcommand};
use std::path::{Path, PathBuf};

#[derive(Parser)]
#[command(name = "hut", about = "term.hut — terminal workspace", version)]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Serve the term.hut UI over HTTP + WebSocket to browsers.
    Web(WebCmd),
    /// Symlink this app's binary onto PATH as `hut`.
    InstallCli {
        /// Where to put the symlink.
        #[arg(long, default_value = "/usr/local/bin/hut")]
        path: String,
    },
    /// Device pairing with another term.hut machine.
    Peer(PeerCmd),
}

/// The remote half of pairing. These are what `peer::bootstrap` runs over SSH
/// on the *other* machine (`ssh host 'hut peer offer …'`), so their JSON is a
/// wire contract, not a display format: each prints exactly one line on stdout
/// because the caller takes the last non-empty line and cannot parse a
/// pretty-printed document. Running them by hand is supported and is how the
/// remote user reads the six words (they go to stderr, see peer::commands).
#[derive(Args)]
struct PeerCmd {
    #[command(subcommand)]
    action: PeerAction,
}

#[derive(Subcommand)]
enum PeerAction {
    /// This machine's device fingerprint, peer port, version and hostname.
    Identity {
        #[arg(long)]
        json: bool,
    },
    /// Record an incoming pairing offer and answer with our hello.
    Offer {
        /// `{"proto":…,"build":…,"caps":[…],"fingerprint":…,"nonce":…}`
        #[arg(long)]
        json: String,
    },
    /// Commit (or decline) a recorded offer.
    Approve {
        /// `{"nonce":…,"fingerprint":…,"approved":<bool>}`
        #[arg(long)]
        json: String,
    },
}

#[derive(Args)]
struct WebCmd {
    #[command(subcommand)]
    action: Option<WebAction>,
    #[command(flatten)]
    opts: WebOpts,
}

#[derive(Subcommand)]
enum WebAction {
    /// Where the server is reachable: interface IPs, port, token, clients.
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Stop a running server.
    Stop,
    /// Print the connection token.
    Token {
        /// Mint a fresh token (existing browser cookies stop working).
        #[arg(long)]
        regenerate: bool,
    },
    /// Install a LaunchAgent that starts `hut web` at login.
    InstallLogin {
        #[command(flatten)]
        opts: WebOpts,
    },
    /// Remove the launch-at-login agent.
    UninstallLogin,
}

/// Flags for `hut web` (and `hut web install-login`). Defaults follow the
/// spec: reachable on the LAN out of the box (0.0.0.0:6767, random fallback
/// port if taken), token auth on unless explicitly disabled.
#[derive(Args, Clone, Debug, Default)]
pub struct WebOpts {
    /// Bind address.
    #[arg(long, default_value = "0.0.0.0")]
    pub host: String,
    /// Port; if taken, a random open port is used (see `hut web status`).
    #[arg(long, default_value_t = 6767)]
    pub port: u16,
    /// Serve on a Unix socket instead of TCP (for reverse proxies).
    #[arg(long)]
    pub socket_path: Option<String>,
    /// Explicit connection token.
    #[arg(long)]
    pub token: Option<String>,
    /// Read the connection token from a file.
    #[arg(long)]
    pub token_file: Option<String>,
    /// Disable token auth entirely.
    #[arg(long)]
    pub no_token: bool,
    /// PEM certificate: serve HTTPS directly.
    #[arg(long)]
    pub tls_cert: Option<String>,
    /// PEM private key for --tls-cert.
    #[arg(long)]
    pub tls_key: Option<String>,
    /// URL prefix when behind a reverse proxy.
    #[arg(long, default_value = "/")]
    pub base_path: String,
    /// Load a term.hut.workspace file.
    #[arg(long)]
    pub workspace: Option<String>,
    /// Folder to open when no workspace is given.
    #[arg(long)]
    pub default_folder: Option<String>,
    /// Instance name shown in discovery and status.
    #[arg(long)]
    pub name: Option<String>,
    /// Force subnet workspace sync on.
    #[arg(long)]
    pub sync: bool,
    /// Force subnet workspace sync off.
    #[arg(long)]
    pub no_sync: bool,
    /// Sync/discovery listener port.
    #[arg(long, default_value_t = 6768)]
    pub sync_port: u16,
    /// Detach and keep running after the shell exits.
    #[arg(long)]
    pub daemon: bool,
    /// error | warn | info | debug
    #[arg(long, default_value = "info")]
    pub log_level: String,
    /// Append logs to a file instead of stderr.
    #[arg(long)]
    pub log_file: Option<String>,
}

/// What main() should do after CLI handling. Side-effect subcommands
/// (status/stop/…) never return — they exit from inside parse().
pub enum Launch {
    Gui,
    Serve(WebOpts),
}

/// File/folder arguments of a bare GUI launch (`hut src/main.rs`, `hut .`),
/// absolutised against `cwd`. Anything that isn't an existing path — a flag, a
/// typo, the `-psn_0_…` token macOS hands GUI launches — is dropped here, so a
/// stray argument opens a plain window rather than an error.
///
/// Note the deliberate absence of a subcommand: `parse()` sends every argv
/// whose first token isn't a known subcommand straight to `Launch::Gui`, which
/// is what lets `hut <path>` work without teaching clap about it (and without
/// a path named `web` becoming ambiguous with the subcommand).
pub fn launch_paths_from(args: &[String], cwd: &Path) -> Vec<String> {
    args.iter()
        .filter(|a| !a.starts_with('-'))
        .map(|a| cwd.join(a))
        .filter(|p| p.exists())
        .map(|p| p.to_string_lossy().into_owned())
        .collect()
}

/// `launch_paths_from` for this process's own argv and cwd.
pub fn launch_paths() -> Vec<String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
    launch_paths_from(&args, &cwd)
}

pub fn parse() -> Launch {
    let first = std::env::args().nth(1).unwrap_or_default();
    if !matches!(
        first.as_str(),
        "web" | "install-cli" | "peer" | "--help" | "-h" | "--version" | "-V"
    ) {
        return Launch::Gui;
    }
    let cli = Cli::parse();
    match cli.cmd {
        Cmd::InstallCli { path } => {
            exit_report(install_cli(&path));
        }
        Cmd::Web(web) => match web.action {
            None => {
                let opts = web.opts;
                if opts.daemon {
                    exit_report(daemonize());
                }
                if let Some(f) = &opts.log_file {
                    redirect_logs(f);
                }
                opts.instance_name(); // resolve early so errors surface here
                Launch::Serve(opts)
            }
            Some(WebAction::Status { json }) => exit_report(status(json)),
            Some(WebAction::Stop) => exit_report(stop()),
            Some(WebAction::Token { regenerate }) => exit_report(token_cmd(regenerate)),
            Some(WebAction::InstallLogin { opts }) => exit_report(install_login(&opts)),
            Some(WebAction::UninstallLogin) => exit_report(uninstall_login()),
        },
        Cmd::Peer(peer) => match peer.action {
            PeerAction::Identity { json } => exit_report(peer_identity(json)),
            PeerAction::Offer { json } => {
                exit_report(print_line(crate::peer::commands::offer_json(&json)))
            }
            // A refusal is `{"ok":false,"error":…}` on stdout and exit 0, not a
            // non-zero exit: the caller reports the reason it carries, whereas
            // a failed exit reaches the user as an anonymous "(1)".
            PeerAction::Approve { json } => {
                exit_report(print_line(crate::peer::commands::approve_json(&json)))
            }
        },
    }
}

fn peer_identity(json: bool) -> Result<(), String> {
    if json {
        return print_line(crate::peer::commands::identity_json());
    }
    let v: serde_json::Value = serde_json::from_str(&crate::peer::commands::identity_json()?)
        .map_err(|e| e.to_string())?;
    println!("fingerprint: {}", v["fingerprint"].as_str().unwrap_or(""));
    // Port 0 is a daemon with no peer listener: it can be fallen back to over
    // SSH but cannot be paired with, which is worth saying in words here.
    match v["port"].as_u64().unwrap_or(0) {
        0 => println!("port:        none (not listening for peers)"),
        p => println!("port:        {p}"),
    }
    println!("version:     {}", v["version"].as_str().unwrap_or(""));
    Ok(())
}

/// One line of JSON on stdout — the entire remote contract's output side.
fn print_line(r: Result<String, String>) -> Result<(), String> {
    println!("{}", r?);
    Ok(())
}

fn exit_report(r: Result<(), String>) -> ! {
    match r {
        Ok(()) => std::process::exit(0),
        Err(e) => {
            eprintln!("hut: {e}");
            std::process::exit(1);
        }
    }
}

impl WebOpts {
    /// Parse the argv a second launch forwarded through single-instance into
    /// serve options; fall back to stock defaults if it doesn't parse.
    ///
    /// Its only caller is the single-instance handler, which release builds
    /// alone install (see main.rs) — so in a debug build this is genuinely
    /// unused rather than accidentally so.
    #[cfg_attr(debug_assertions, allow(dead_code))]
    pub fn default_for_forwarded(argv: &[String]) -> WebOpts {
        if let Ok(Cli { cmd: Cmd::Web(w) }) = Cli::try_parse_from(argv) {
            if w.action.is_none() {
                return w.opts;
            }
        }
        WebOpts {
            host: "0.0.0.0".into(),
            port: 6767,
            base_path: "/".into(),
            sync_port: 6768,
            log_level: "info".into(),
            ..Default::default()
        }
    }

    pub fn sync_enabled(&self) -> bool {
        if self.no_sync {
            return false;
        }
        self.sync || self.workspace.is_some()
    }

    pub fn instance_name(&self) -> String {
        self.name.clone().unwrap_or_else(|| {
            std::process::Command::new("hostname")
                .arg("-s")
                .output()
                .ok()
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "term.hut".into())
        })
    }
}

// --- paths ------------------------------------------------------------------

pub fn data_dir() -> Result<PathBuf, String> {
    use std::os::unix::fs::PermissionsExt;
    let home = std::env::var("HOME").map_err(|_| "no HOME")?;
    let dir = PathBuf::from(home).join(".term.hut/web");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // Holds the connection token and the control secret: owner-only.
    let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    Ok(dir)
}

pub fn state_path() -> Result<PathBuf, String> {
    Ok(data_dir()?.join("state.json"))
}

pub fn token_path() -> Result<PathBuf, String> {
    Ok(data_dir()?.join("token"))
}

/// The persisted token, minted on first use. 0600, same as VS Code's.
pub fn load_or_mint_token() -> Result<String, String> {
    let path = token_path()?;
    if let Ok(t) = std::fs::read_to_string(&path) {
        let t = t.trim().to_string();
        if !t.is_empty() {
            return Ok(t);
        }
    }
    mint_token(&path)
}

/// Write a secret-bearing file with owner-only permissions. A fresh file is
/// created 0600 outright. A pre-existing looser file (0644 from an older
/// install) is truncated by the open, then clamped to 0600 BEFORE the new
/// secret bytes land — so the secret itself is never readable by others,
/// though such a file briefly exists empty at its old mode.
pub(crate) fn write_private(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(path)?;
    f.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    f.write_all(bytes)
}

/// 128 random bits as hex — the connection token and the per-serve control
/// secret both come from here.
pub(crate) fn random_hex() -> Result<String, String> {
    use std::io::Read;
    let mut b = [0u8; 16];
    let mut f = std::fs::File::open("/dev/urandom").map_err(|e| e.to_string())?;
    f.read_exact(&mut b).map_err(|e| e.to_string())?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

fn mint_token(path: &PathBuf) -> Result<String, String> {
    let tok = random_hex()?;
    write_private(path, tok.as_bytes()).map_err(|e| e.to_string())?;
    Ok(tok)
}

// --- lifecycle subcommands --------------------------------------------------

fn read_state() -> Result<serde_json::Value, String> {
    let text = std::fs::read_to_string(state_path()?)
        .map_err(|_| "no server state — is `hut web` running?".to_string())?;
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

fn pid_alive(pid: i32) -> bool {
    unsafe { libc::kill(pid, 0) == 0 }
}

fn status(json: bool) -> Result<(), String> {
    let st = read_state()?;
    let pid = st.get("pid").and_then(|p| p.as_i64()).unwrap_or(0) as i32;
    if !pid_alive(pid) {
        return Err("server not running (stale state file)".into());
    }
    let port = st.get("port").and_then(|p| p.as_u64()).unwrap_or(0);
    let no_token = st.get("noToken").and_then(|b| b.as_bool()).unwrap_or(false);
    let tls = st.get("tls").and_then(|b| b.as_bool()).unwrap_or(false);
    let token = if no_token { None } else { Some(load_or_mint_token()?) };
    let scheme = if tls { "https" } else { "http" };

    let mut ips: Vec<String> = if_addrs::get_if_addrs()
        .map_err(|e| e.to_string())?
        .into_iter()
        .filter(|i| !i.is_loopback() && i.addr.ip().is_ipv4())
        .map(|i| i.addr.ip().to_string())
        .collect();
    ips.sort();
    ips.dedup();

    if json {
        let urls: Vec<String> = ips
            .iter()
            .map(|ip| match &token {
                Some(t) => format!("{scheme}://{ip}:{port}/?tkn={t}"),
                None => format!("{scheme}://{ip}:{port}/"),
            })
            .collect();
        let mut out = st.clone();
        out["ips"] = serde_json::json!(ips);
        out["urls"] = serde_json::json!(urls);
        out["token"] = serde_json::json!(token);
        println!("{}", serde_json::to_string_pretty(&out).map_err(|e| e.to_string())?);
        return Ok(());
    }

    println!("hut web — running (pid {pid})");
    if let Some(name) = st.get("name").and_then(|n| n.as_str()) {
        println!("  name:    {name}");
    }
    println!("  port:    {port}");
    if let Some(n) = st.get("clients").and_then(|c| c.as_u64()) {
        println!("  clients: {n}");
    }
    for ip in &ips {
        match &token {
            Some(t) => println!("  {scheme}://{ip}:{port}/?tkn={t}"),
            None => println!("  {scheme}://{ip}:{port}/"),
        }
    }
    if no_token {
        println!("  auth:    disabled (--no-token)");
    }
    Ok(())
}

fn stop() -> Result<(), String> {
    // Nothing running is not an error: the requested end state already holds.
    let st = match std::fs::read_to_string(state_path()?) {
        Ok(text) => serde_json::from_str::<serde_json::Value>(&text)
            .map_err(|e| format!("state file unreadable: {e}"))?,
        Err(_) => {
            println!("hut web: not running");
            return Ok(());
        }
    };
    let pid = st.get("pid").and_then(|p| p.as_i64()).unwrap_or(0) as i32;
    let gui = st.get("gui").and_then(|b| b.as_bool()).unwrap_or(false);
    let exe = st.get("exe").and_then(|e| e.as_str()).unwrap_or("");
    let control_result = send_control_stop(&st);
    let control_accepted = control_result.is_ok();
    let control_reason = control_result.err().unwrap_or_default();
    let alive = pid > 0 && pid_alive(pid);
    // Identity only matters on the SIGTERM path; don't shell out otherwise.
    let exe_matches = if control_accepted || !alive {
        Some(true)
    } else {
        process_exe_matches(pid, exe)
    };
    let facts =
        StopFacts { state_exists: true, pid, pid_alive: alive, exe_matches, gui, control_accepted };

    match decide_stop(&facts) {
        StopAction::NotRunning => {
            println!("hut web: not running");
            Ok(())
        }
        StopAction::GracefulDone => {
            // The server deletes state.json as it tears down; wait briefly so
            // an immediate `hut web status` doesn't see a ghost, then make
            // sure it's gone either way.
            for _ in 0..20 {
                if !state_path()?.exists() {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(100));
            }
            let _ = std::fs::remove_file(state_path()?);
            println!("stopped web server (pid {pid})");
            Ok(())
        }
        StopAction::RemoveStale { pid } => {
            let _ = std::fs::remove_file(state_path()?);
            println!("hut web: not running (removed stale state for pid {pid})");
            Ok(())
        }
        StopAction::Terminate { pid } => {
            if unsafe { libc::kill(pid, libc::SIGTERM) } != 0 {
                return Err("failed to signal server".into());
            }
            let _ = std::fs::remove_file(state_path()?);
            println!("stopped (pid {pid})");
            Ok(())
        }
        StopAction::RefuseForeign { pid } => {
            // The server is gone and an innocent process inherited the pid.
            let _ = std::fs::remove_file(state_path()?);
            println!(
                "hut web: not running (pid {pid} now belongs to another program; removed stale state)"
            );
            Ok(())
        }
        StopAction::RefuseUnverified { pid } => Err(format!(
            "cannot verify that pid {pid} is term.hut — refusing to signal it \
             (graceful stop failed: {control_reason}); retry, or stop the process manually"
        )),
        StopAction::RefuseGuiHost { pid } => Err(format!(
            "the term.hut app (pid {pid}) is serving the web UI but a graceful stop failed \
             ({control_reason}) — refusing to SIGTERM the GUI, which would hang up your local \
             terminals. Quit the app to stop serving (if it shows no windows, quit it from \
             Activity Monitor or with `kill {pid}` once you've saved your work)"
        )),
    }
}

/// Deliver a graceful "stop web" over the server's own HTTP surface (loopback
/// TCP, or its Unix socket), authenticated by the per-serve control secret in
/// state.json. Success doubles as an identity proof: only a live term.hut web
/// server started by this user can answer with the secret it minted.
fn send_control_stop(st: &serde_json::Value) -> Result<(), String> {
    use std::io::{Read, Write};
    let ctl = st
        .get("controlToken")
        .and_then(|c| c.as_str())
        .ok_or("no control token in state file (pre-control-channel server)")?;
    let base = st.get("basePath").and_then(|b| b.as_str()).unwrap_or("/");
    let path = control_stop_path(base, ctl);
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    let timeout = std::time::Duration::from_secs(2);
    let mut resp = String::new();
    if let Some(sock) = st.get("socketPath").and_then(|s| s.as_str()) {
        let mut s = std::os::unix::net::UnixStream::connect(sock).map_err(|e| e.to_string())?;
        let _ = s.set_read_timeout(Some(timeout));
        let _ = s.set_write_timeout(Some(timeout));
        s.write_all(request.as_bytes()).map_err(|e| e.to_string())?;
        let _ = s.read_to_string(&mut resp);
    } else {
        if st.get("tls").and_then(|b| b.as_bool()).unwrap_or(false) {
            return Err(
                "the graceful control channel doesn't speak TLS and the server was started \
                 with --tls-cert; a dedicated server will be signalled instead"
                    .into(),
            );
        }
        let port = st.get("port").and_then(|p| p.as_u64()).unwrap_or(0) as u16;
        if port == 0 {
            return Err("no port in state file".into());
        }
        let host = match st.get("host").and_then(|h| h.as_str()).unwrap_or("0.0.0.0") {
            "0.0.0.0" | "" => "127.0.0.1",
            h => h,
        };
        use std::net::ToSocketAddrs;
        let addr = (host, port)
            .to_socket_addrs()
            .map_err(|e| e.to_string())?
            .next()
            .ok_or("cannot resolve server address")?;
        let mut s = std::net::TcpStream::connect_timeout(&addr, timeout).map_err(|e| e.to_string())?;
        let _ = s.set_read_timeout(Some(timeout));
        let _ = s.set_write_timeout(Some(timeout));
        s.write_all(request.as_bytes()).map_err(|e| e.to_string())?;
        let _ = s.read_to_string(&mut resp);
    }
    let status = resp.lines().next().unwrap_or("");
    if status.starts_with("HTTP/1.1 200") || status.starts_with("HTTP/1.0 200") {
        Ok(())
    } else {
        Err(format!("control endpoint refused: {status}"))
    }
}

/// `/__hut/stop` under the server's base path (routes are nested when a
/// reverse-proxy prefix is configured).
fn control_stop_path(base: &str, ctl: &str) -> String {
    let b = base.trim_matches('/');
    if b.is_empty() {
        format!("/__hut/stop?ctl={ctl}")
    } else {
        format!("/{b}/__hut/stop?ctl={ctl}")
    }
}

// --- stop decision seam ------------------------------------------------------
//
// Everything `hut web stop` observes about the world, gathered up front, and a
// pure mapping from those facts to the one action taken. Kept side-effect-free
// so the sev-4 class of bug (SIGTERMing the GUI that absorbed the server) is
// pinned by unit tests rather than by running real processes.

/// What `hut web stop` found out before acting.
pub(crate) struct StopFacts {
    /// state.json existed and parsed.
    pub state_exists: bool,
    /// pid recorded in state.json (0 when absent).
    pub pid: i32,
    /// kill(pid, 0) says a process with that pid exists.
    pub pid_alive: bool,
    /// Identity check: Some(true) = the pid's executable is the one that wrote
    /// state.json; Some(false) = a different program now owns the pid (pid
    /// reuse); None = could not determine.
    pub exe_matches: Option<bool>,
    /// state.json says the serving process also hosts GUI windows.
    pub gui: bool,
    /// The server's own control endpoint accepted a graceful stop.
    pub control_accepted: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum StopAction {
    /// No state file: nothing to stop, clean message, exit 0.
    NotRunning,
    /// Recorded pid is dead: remove state.json, clean message, exit 0.
    RemoveStale { pid: i32 },
    /// The server took the graceful stop; nothing to signal.
    GracefulDone,
    /// Dedicated (windowless) server that didn't answer the control channel:
    /// SIGTERM it, as before.
    Terminate { pid: i32 },
    /// The pid now belongs to some other program — never signal it; the state
    /// file is stale.
    RefuseForeign { pid: i32 },
    /// Identity could not be verified — don't gamble with SIGTERM.
    RefuseUnverified { pid: i32 },
    /// A GUI-hosting process is serving but unreachable over the control
    /// channel — killing it would take every local terminal with it.
    RefuseGuiHost { pid: i32 },
}

pub(crate) fn decide_stop(f: &StopFacts) -> StopAction {
    if !f.state_exists {
        return StopAction::NotRunning;
    }
    // A 200 from the server's control endpoint both delivers the stop and
    // proves the state file describes a live term.hut server — no signal ever
    // needed, whether the server is dedicated or lives inside the GUI.
    if f.control_accepted {
        return StopAction::GracefulDone;
    }
    if f.pid <= 0 || !f.pid_alive {
        return StopAction::RemoveStale { pid: f.pid };
    }
    match f.exe_matches {
        // pid reuse: the recorded pid is now some other program.
        Some(false) => StopAction::RefuseForeign { pid: f.pid },
        // Can't tell whose pid this is — never gamble with SIGTERM.
        None => StopAction::RefuseUnverified { pid: f.pid },
        // Our process, but it hosts GUI windows and didn't take the graceful
        // stop: SIGTERM would hang up every local terminal. Refuse.
        Some(true) if f.gui => StopAction::RefuseGuiHost { pid: f.pid },
        // A dedicated (windowless) server that ignored the control channel is
        // wedged — SIGTERM is exactly right.
        Some(true) => StopAction::Terminate { pid: f.pid },
    }
}

/// Does `pid` still belong to the executable recorded in state.json?
/// Guards against pid reuse before any SIGTERM. Compares `ps -o comm=` (the
/// full executable path on macOS) with the recorded path; falls back to the
/// final path component so a symlinked `hut` and the .app binary still match.
pub(crate) fn process_exe_matches(pid: i32, expected_exe: &str) -> Option<bool> {
    if pid <= 0 || expected_exe.is_empty() {
        return None;
    }
    let out = std::process::Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "comm="])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let comm = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if comm.is_empty() {
        return None;
    }
    if comm == expected_exe {
        return Some(true);
    }
    let base = |p: &str| p.rsplit('/').next().unwrap_or("").to_string();
    let (a, b) = (base(&comm), base(expected_exe));
    if a.is_empty() || b.is_empty() {
        return None;
    }
    Some(a == b)
}

fn token_cmd(regenerate: bool) -> Result<(), String> {
    let path = token_path()?;
    let tok = if regenerate { mint_token(&path)? } else { load_or_mint_token()? };
    println!("{tok}");
    Ok(())
}

// --- launch at login --------------------------------------------------------

const AGENT_LABEL: &str = "com.qflow.termhut.web";

fn agent_plist_path() -> Result<PathBuf, String> {
    let home = std::env::var("HOME").map_err(|_| "no HOME")?;
    let dir = PathBuf::from(home).join("Library/LaunchAgents");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join(format!("{AGENT_LABEL}.plist")))
}

/// Reproduce the exact flags on the login item: everything after `install-login`
/// in argv is passed straight through to the agent's `hut web` invocation.
fn install_login(opts: &WebOpts) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    // `Program` is what launchd execs; argv[0] is then free to be a display
    // name. That matters because this daemon can *become* the GUI through the
    // single-instance handoff, and AppKit names a non-bundle launch's menu
    // bar after argv[0]'s basename — a plist that put the binary path in
    // ProgramArguments[0] is why the menu bar used to read "hut".
    let mut args: Vec<String> = vec!["term.hut".into(), "web".into()];
    // argv after "install-login" is the flag set the user chose.
    let tail: Vec<String> = std::env::args().skip_while(|a| a != "install-login").skip(1).collect();
    args.extend(tail);
    // Validate against clap so a typo fails now, not silently at next login.
    let _ = opts;

    let xml_escape = |a: &str| a.replace('&', "&amp;").replace('<', "&lt;");
    let xml_args: String = args
        .iter()
        .map(|a| format!("    <string>{}</string>\n", xml_escape(a)))
        .collect();
    let log = data_dir()?.join("login.log");
    let plist = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{AGENT_LABEL}</string>
  <key>Program</key><string>{exe}</string>
  <key>ProgramArguments</key>
  <array>
{xml_args}  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>{log}</string>
  <key>StandardErrorPath</key><string>{log}</string>
</dict>
</plist>
"#,
        exe = xml_escape(&exe.to_string_lossy()),
        log = log.to_string_lossy(),
    );
    let path = agent_plist_path()?;
    std::fs::write(&path, plist).map_err(|e| e.to_string())?;
    // bootout first so re-install picks up new flags; ignore "not loaded".
    let uid = unsafe { libc::getuid() };
    let _ = std::process::Command::new("launchctl")
        .args(["bootout", &format!("gui/{uid}/{AGENT_LABEL}")])
        .output();
    let out = std::process::Command::new("launchctl")
        .args(["bootstrap", &format!("gui/{uid}"), &path.to_string_lossy()])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!(
            "launchctl bootstrap failed: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    println!("installed: {}", path.display());
    Ok(())
}

fn uninstall_login() -> Result<(), String> {
    let uid = unsafe { libc::getuid() };
    let _ = std::process::Command::new("launchctl")
        .args(["bootout", &format!("gui/{uid}/{AGENT_LABEL}")])
        .output();
    let path = agent_plist_path()?;
    match std::fs::remove_file(&path) {
        Ok(()) => {
            println!("removed: {}", path.display());
            Ok(())
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            println!("not installed");
            Ok(())
        }
        Err(e) => Err(e.to_string()),
    }
}

// --- daemon / logs / install-cli -------------------------------------------

/// Respawn ourselves detached (own session, no tty) minus --daemon, then exit.
fn daemonize() -> Result<(), String> {
    use std::os::unix::process::CommandExt;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let args: Vec<String> = std::env::args().skip(1).filter(|a| a != "--daemon").collect();
    let mut cmd = std::process::Command::new(exe);
    // Same display-name trick as install_login's plist: the daemon's menu bar
    // name comes from argv[0] if it ever gains the GUI via single-instance.
    cmd.arg0("term.hut");
    cmd.args(&args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let child = cmd.spawn().map_err(|e| e.to_string())?;
    println!("hut web: daemon started (pid {})", child.id());
    Ok(())
}

/// Point stderr/stdout at --log-file (append) for the life of the process.
fn redirect_logs(path: &str) {
    use std::os::unix::io::AsRawFd;
    if let Ok(f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        unsafe {
            libc::dup2(f.as_raw_fd(), 1);
            libc::dup2(f.as_raw_fd(), 2);
        }
        std::mem::forget(f);
    }
}

/// Best-effort, every boot: keep `/usr/local/bin/hut` pointing at the
/// installed app's binary, so installing (or updating) the .app is what
/// installs the CLI — nobody should have to know `hut install-cli` exists.
/// Only acts when running from inside an .app bundle: a dev build out of
/// target/ must never hijack the symlink. Never clobbers a real file it
/// didn't create, and stays silent on permission failure (the explicit
/// `hut install-cli` path reports errors instead).
pub fn ensure_cli_symlink() {
    let Ok(exe) = std::env::current_exe() else { return };
    if !exe.to_string_lossy().contains(".app/Contents/MacOS") {
        return;
    }
    let path = std::path::Path::new("/usr/local/bin/hut");
    match std::fs::read_link(path) {
        Ok(existing) if existing == exe => return,
        Ok(_) => {
            // Symlink to an older install location — repoint it.
            let _ = std::fs::remove_file(path);
        }
        Err(_) if path.exists() => return, // a real file that isn't ours
        Err(_) => {}
    }
    let _ = std::os::unix::fs::symlink(&exe, path);
}

/// The settings modal's view of the symlink. `state` describes what sits at
/// /usr/local/bin/hut; `can_install` is false for dev builds outside an .app,
/// which must never take over the link (same rule as ensure_cli_symlink).
#[derive(serde::Serialize)]
pub struct CliStatus {
    state: &'static str, // installed | stale | missing | foreign
    path: &'static str,
    target: Option<String>, // where a stale link currently points
    can_install: bool,
}

const CLI_PATH: &str = "/usr/local/bin/hut";

#[tauri::command]
pub fn cli_status() -> CliStatus {
    let exe = std::env::current_exe().ok();
    let can_install = exe
        .as_ref()
        .is_some_and(|e| e.to_string_lossy().contains(".app/Contents/MacOS"));
    let path = std::path::Path::new(CLI_PATH);
    let (state, target) = match std::fs::read_link(path) {
        Ok(t) if Some(&t) == exe.as_ref() => ("installed", None),
        Ok(t) => ("stale", Some(t.display().to_string())),
        Err(_) if path.exists() => ("foreign", None),
        Err(_) => ("missing", None),
    };
    CliStatus { state, path: CLI_PATH, target, can_install }
}

/// Install from the settings modal. The boot-time ensure_cli_symlink stays
/// silent when /usr/local/bin is missing or root-owned (every fresh Mac);
/// this is the loud path — it tries the plain symlink first and escalates to
/// one macOS admin prompt that creates the dir and link in a single step.
#[tauri::command]
pub fn cli_install() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    if !exe.to_string_lossy().contains(".app/Contents/MacOS") {
        return Err("dev build — only the installed app may own the link".into());
    }
    let path = std::path::Path::new(CLI_PATH);
    match std::fs::read_link(path) {
        Ok(t) if t == exe => return Ok(()),
        Ok(_) => {} // stale — ln -sfn (or the direct path below) repoints it
        Err(_) if path.exists() => {
            return Err(format!("{CLI_PATH} exists and isn't term.hut's — move it aside first"));
        }
        Err(_) => {}
    }
    // Quiet path: works wherever the boot-time link would have.
    if path.parent().is_some_and(|d| d.is_dir()) {
        let _ = std::fs::remove_file(path);
        if std::os::unix::fs::symlink(&exe, path).is_ok() {
            return Ok(());
        }
    }
    // Shell-quote the exe path, then AppleScript-quote the whole command.
    let quoted = format!("'{}'", exe.display().to_string().replace('\'', r"'\''"));
    let sh = format!("/bin/mkdir -p /usr/local/bin && /bin/ln -sfn {quoted} {CLI_PATH}");
    let script = format!(
        "do shell script \"{}\" with administrator privileges",
        sh.replace('\\', r"\\").replace('"', "\\\"")
    );
    let out = std::process::Command::new("/usr/bin/osascript")
        .args(["-e", &script])
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        if err.contains("-128") {
            return Err("admin prompt cancelled".into());
        }
        return Err(format!("install failed: {}", err.trim()));
    }
    match std::fs::read_link(path) {
        Ok(t) if t == exe => Ok(()),
        _ => Err("install ran but the link didn't appear".into()),
    }
}

fn install_cli(path: &str) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    match std::fs::read_link(path) {
        Ok(existing) if existing == exe => {
            println!("already installed: {path}");
            return Ok(());
        }
        Ok(_) => {
            std::fs::remove_file(path).map_err(|e| format!("cannot replace {path}: {e}"))?;
        }
        Err(_) => {}
    }
    std::os::unix::fs::symlink(&exe, path)
        .map_err(|e| format!("cannot symlink {path}: {e} (try sudo)"))?;
    println!("installed: {path} -> {}", exe.display());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts() -> StopFacts {
        // A live, identity-verified, dedicated server that ignored the control
        // channel — the one case where SIGTERM stays correct.
        StopFacts {
            state_exists: true,
            pid: 4242,
            pid_alive: true,
            exe_matches: Some(true),
            gui: false,
            control_accepted: false,
        }
    }

    #[test]
    fn stop_with_no_state_file_is_a_clean_not_running() {
        let f = StopFacts { state_exists: false, ..facts() };
        assert_eq!(decide_stop(&f), StopAction::NotRunning);
    }

    #[test]
    fn stop_with_dead_pid_removes_stale_state() {
        let f = StopFacts { pid_alive: false, ..facts() };
        assert_eq!(decide_stop(&f), StopAction::RemoveStale { pid: 4242 });
    }

    #[test]
    fn stop_prefers_the_graceful_control_channel() {
        // Even a GUI host: when the server accepts the graceful stop there is
        // nothing to signal.
        let f = StopFacts { gui: true, control_accepted: true, ..facts() };
        assert_eq!(decide_stop(&f), StopAction::GracefulDone);
    }

    #[test]
    fn stop_never_sigterms_a_gui_host() {
        // The sev-4: GUI absorbed the server (state.json holds the GUI's pid),
        // control channel unreachable. SIGTERM would kill every local terminal.
        let f = StopFacts { gui: true, ..facts() };
        assert_eq!(decide_stop(&f), StopAction::RefuseGuiHost { pid: 4242 });
    }

    #[test]
    fn stop_terminates_a_dedicated_server_when_control_is_unreachable() {
        assert_eq!(decide_stop(&facts()), StopAction::Terminate { pid: 4242 });
    }

    #[test]
    fn stop_refuses_a_reused_pid() {
        // The server died, an innocent process got its pid: never signal it.
        let f = StopFacts { exe_matches: Some(false), ..facts() };
        assert_eq!(decide_stop(&f), StopAction::RefuseForeign { pid: 4242 });
    }

    #[test]
    fn stop_refuses_an_unverifiable_pid() {
        let f = StopFacts { exe_matches: None, ..facts() };
        assert_eq!(decide_stop(&f), StopAction::RefuseUnverified { pid: 4242 });
    }

    #[test]
    fn process_identity_check_recognizes_our_own_process() {
        let me = std::process::id() as i32;
        let exe = std::env::current_exe().unwrap().display().to_string();
        assert_eq!(process_exe_matches(me, &exe), Some(true));
    }

    #[test]
    fn process_identity_check_rejects_a_different_executable() {
        // Our own pid is alive but is definitely not /bin/ls — a stand-in for
        // pid reuse by an innocent process.
        let me = std::process::id() as i32;
        assert_eq!(process_exe_matches(me, "/bin/ls"), Some(false));
    }

    /// Serious B: state.json now carries the control secret — it must be
    /// owner-only from the moment of creation, not chmodded after the fact.
    #[test]
    fn write_private_creates_owner_only_files() {
        use std::os::unix::fs::PermissionsExt;
        let p = std::env::temp_dir().join(format!("hut-write-private-{}", std::process::id()));
        let _ = std::fs::remove_file(&p);
        write_private(&p, b"secret").unwrap();
        let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "secret-bearing files must be 0600 at creation");

        // A pre-existing looser file (older install) is clamped, not inherited.
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o644)).unwrap();
        write_private(&p, b"secret2").unwrap();
        let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        let _ = std::fs::remove_file(&p);
        assert_eq!(mode, 0o600, "pre-existing 0644 files must be clamped to 0600");
    }

    // --- `hut peer …` ---
    // bootstrap.rs builds these argv strings on the *other* machine, so a
    // renamed flag or a subcommand that stopped parsing is a pairing that fails
    // with a shell usage error nobody can act on.

    #[test]
    fn the_pairing_subcommands_parse_exactly_as_bootstrap_invokes_them() {
        let payload = r#"{"proto":1,"fingerprint":"aa","nonce":"beef"}"#;
        let cases: Vec<Vec<&str>> = vec![
            vec!["hut", "peer", "identity", "--json"],
            vec!["hut", "peer", "offer", "--json", payload],
            vec!["hut", "peer", "approve", "--json", payload],
        ];
        for argv in cases {
            let cli = Cli::try_parse_from(&argv).unwrap_or_else(|e| panic!("{argv:?}: {e}"));
            assert!(matches!(cli.cmd, Cmd::Peer(_)), "{argv:?}");
        }
    }

    #[test]
    fn the_offer_payload_reaches_the_handler_verbatim() {
        // Quoting is the caller's (ssh.rs::quote_arg) job; clap must not
        // reinterpret the JSON it hands over.
        let payload = r#"{"caps":["dispatch/1"],"nonce":"a b"}"#;
        let cli = Cli::try_parse_from(["hut", "peer", "offer", "--json", payload]).expect("parse");
        match cli.cmd {
            Cmd::Peer(PeerCmd { action: PeerAction::Offer { json } }) => assert_eq!(json, payload),
            _ => panic!("expected `peer offer`"),
        }
    }

    #[test]
    fn peer_needs_a_subcommand_and_json_needs_a_value() {
        assert!(Cli::try_parse_from(["hut", "peer"]).is_err());
        assert!(Cli::try_parse_from(["hut", "peer", "offer"]).is_err());
        assert!(Cli::try_parse_from(["hut", "peer", "approve"]).is_err());
    }

    #[test]
    fn control_stop_path_respects_the_base_path() {
        assert_eq!(control_stop_path("/", "abc"), "/__hut/stop?ctl=abc");
        assert_eq!(control_stop_path("", "abc"), "/__hut/stop?ctl=abc");
        assert_eq!(control_stop_path("/hut/", "abc"), "/hut/__hut/stop?ctl=abc");
    }

    // --- `hut <path>` argument extraction ---
    // The filter is what keeps a GUI launch from turning stray argv into
    // errors, so each rejection below is load-bearing.

    fn open_temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hut-open-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_relative_path_resolves_against_the_launching_shells_cwd() {
        let dir = open_temp("rel");
        std::fs::write(dir.join("notes.md"), "x").unwrap();
        let got = launch_paths_from(&["notes.md".to_string()], &dir);
        assert_eq!(got, vec![dir.join("notes.md").to_string_lossy().into_owned()]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_absolute_path_ignores_the_cwd() {
        let dir = open_temp("abs");
        let file = dir.join("notes.md");
        std::fs::write(&file, "x").unwrap();
        let got = launch_paths_from(
            &[file.to_string_lossy().into_owned()],
            Path::new("/definitely/elsewhere"),
        );
        assert_eq!(got, vec![file.to_string_lossy().into_owned()]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn several_paths_all_survive_and_keep_their_order() {
        let dir = open_temp("many");
        for n in ["a.txt", "b.txt"] {
            std::fs::write(dir.join(n), "x").unwrap();
        }
        let got = launch_paths_from(&["b.txt".into(), "a.txt".into()], &dir);
        assert_eq!(got.len(), 2);
        assert!(got[0].ends_with("b.txt"), "order is the user's, not the disk's");
        assert!(got[1].ends_with("a.txt"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A Finder launch on older macOS carries `-psn_0_12345`, and flags in
    /// general are not files. Both must vanish silently — the leading-dash
    /// check runs before the existence check so a file literally named
    /// `-psn_0_1` can't smuggle one back in.
    #[test]
    fn flags_and_the_finder_process_serial_token_are_dropped() {
        let dir = open_temp("flags");
        assert!(launch_paths_from(
            &["-psn_0_12345".into(), "--daemon".into(), "-h".into()],
            &dir
        )
        .is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A typo must open a plain window, not an error dialog and not a phantom
    /// tab for a file that was never there.
    #[test]
    fn a_path_that_does_not_exist_is_dropped() {
        let dir = open_temp("missing");
        assert!(launch_paths_from(&["no-such-file.txt".into()], &dir).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `hut .` is a legitimate way to anchor a folder, so directories stay.
    #[test]
    fn a_directory_argument_survives() {
        let dir = open_temp("dot");
        let got = launch_paths_from(&[".".to_string()], &dir);
        assert_eq!(got.len(), 1, "`hut .` anchors the folder");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
