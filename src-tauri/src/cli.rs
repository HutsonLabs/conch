// `hut` CLI surface. The same binary is both the GUI app and the CLI: with no
// recognized subcommand it launches (or activates) the GUI; `hut web …` serves
// the ui/ frontend to browsers (see web.rs). The lifecycle subcommands
// (status/stop/token/install-login) run and exit before Tauri ever starts.
//
// Finder launches the binary with unpredictable argv (-psn_… on older macOS),
// so we only enter clap when argv[1] is one of ours — an unknown first arg
// falls through to the GUI instead of erroring.

use clap::{Args, Parser, Subcommand};
use std::path::PathBuf;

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

pub fn parse() -> Launch {
    let first = std::env::args().nth(1).unwrap_or_default();
    if !matches!(first.as_str(), "web" | "install-cli" | "--help" | "-h" | "--version" | "-V") {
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
    }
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
    let home = std::env::var("HOME").map_err(|_| "no HOME")?;
    let dir = PathBuf::from(home).join(".term.hut/web");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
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

fn mint_token(path: &PathBuf) -> Result<String, String> {
    use std::io::Read;
    use std::os::unix::fs::PermissionsExt;
    let mut b = [0u8; 16];
    let mut f = std::fs::File::open("/dev/urandom").map_err(|e| e.to_string())?;
    f.read_exact(&mut b).map_err(|e| e.to_string())?;
    let tok: String = b.iter().map(|x| format!("{x:02x}")).collect();
    std::fs::write(path, &tok).map_err(|e| e.to_string())?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
        .map_err(|e| e.to_string())?;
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
    let st = read_state()?;
    let pid = st.get("pid").and_then(|p| p.as_i64()).unwrap_or(0) as i32;
    if pid <= 0 || !pid_alive(pid) {
        let _ = std::fs::remove_file(state_path()?);
        return Err("server not running".into());
    }
    if unsafe { libc::kill(pid, libc::SIGTERM) } != 0 {
        return Err("failed to signal server".into());
    }
    let _ = std::fs::remove_file(state_path()?);
    println!("stopped (pid {pid})");
    Ok(())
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
    let mut args: Vec<String> = vec![exe.to_string_lossy().into_owned(), "web".into()];
    // argv after "install-login" is the flag set the user chose.
    let tail: Vec<String> = std::env::args().skip_while(|a| a != "install-login").skip(1).collect();
    args.extend(tail);
    // Validate against clap so a typo fails now, not silently at next login.
    let _ = opts;

    let xml_args: String = args
        .iter()
        .map(|a| format!("    <string>{}</string>\n", a.replace('&', "&amp;").replace('<', "&lt;")))
        .collect();
    let log = data_dir()?.join("login.log");
    let plist = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{AGENT_LABEL}</string>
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
