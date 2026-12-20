// `conch` CLI surface. The same binary is both the GUI app and the CLI: with no
// recognized subcommand it launches (or activates) the GUI; `conch web …` serves
// the ui/ frontend to browsers (see web.rs). The lifecycle subcommands
// (status/stop/token/install-login) run and exit before Tauri ever starts.
//
// Finder launches the binary with unpredictable argv (-psn_… on older macOS),
// so we only enter clap when argv[1] is one of ours — an unknown first arg
// falls through to the GUI instead of erroring.

use clap::{Args, Parser, Subcommand};
use std::path::{Path, PathBuf};

#[derive(Parser)]
#[command(name = "conch", bin_name = "conch", about = "Conch — terminal workspace", version)]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

// Parsed once per process: a boxed variant would buy nothing.
#[allow(clippy::large_enum_variant)]
#[derive(Subcommand)]
enum Cmd {
    /// Serve the term.hut UI over HTTP + WebSocket to browsers.
    Web(WebCmd),
    /// Symlink this app's binary onto PATH as `conch` (and `th`, its old
    /// name), and its kit beside it.
    InstallCli {
        /// Where to put the symlink.
        #[arg(long, default_value = "/usr/local/bin/conch")]
        path: String,
    },
    /// Open files or folders: a file becomes an editor tab, a folder the workspace.
    ///
    /// The explicit spelling of the bare `conch src/main.rs` — same queue, same
    /// result. It exists because a bare path is a fallthrough, not a promise:
    /// this is the form worth putting in a script or a git alias, and the one
    /// that survives a first argument named like a subcommand (`conch open web`).
    Open {
        /// Files or folders, relative to the shell's cwd.
        #[arg(required = true)]
        paths: Vec<String>,
    },
    /// Detached Claude agents from a shell (cron's entrypoint).
    Agent(AgentCmd),
    /// The hut-server remote on an SSH host: install it, or diagnose a host.
    Remote(RemoteCmd),
    /// List this machine's persistent shells (shell holders, and any legacy
    /// pane from before them), or stop some.
    Sessions(SessionsCmd),
}

/// `conch sessions …`: the Shell sessions panel (shellSessionsUi.js) from a
/// shell. Bare, it lists every term.hut shell on this machine, in its shell
/// holders and any legacy pane left from before them (legacy_tmux.rs);
/// `kill` stops them by name, the same pane_kill the panel's Stop runs. A tab
/// showing a stopped shell sees it exit.
#[derive(Args)]
struct SessionsCmd {
    #[command(subcommand)]
    action: Option<SessionsAction>,
    /// Print the list as JSON (`hut_core::pty::PaneSession` per shell).
    #[arg(long)]
    json: bool,
}

#[derive(Subcommand)]
enum SessionsAction {
    /// Stop shells: by session name (`hut_…`, the list's first column), or
    /// every shell of a project with --project.
    Kill {
        /// Session names from `conch sessions`.
        sessions: Vec<String>,
        /// Every shell in this project (the list's second column).
        #[arg(long)]
        project: Option<String>,
    },
}

/// `conch remote …`: the SSH half of the hut-server remote
/// (docs/plans/remote-server.md). `install` runs exactly the install path a
/// workspace connect runs; `doctor` runs every connection stage in order and
/// prints each with pass/fail and its `RemoteError`, the report the UI's
/// "Copy diagnostics" copies.
#[derive(Args)]
struct RemoteCmd {
    #[command(subcommand)]
    action: RemoteAction,
}

#[derive(Subcommand)]
enum RemoteAction {
    /// Install (or verify) hut-server on an SSH host.
    Install {
        /// `[user@]host[:port]`, or a ~/.ssh/config alias.
        host: String,
        #[command(flatten)]
        opts: RemoteOpts,
        /// Print one JSON object: `{ok, binary, tried, stages}` or
        /// `{ok: false, error, stages}`.
        #[arg(long)]
        json: bool,
    },
    /// Check each stage of a connection to an SSH host: connect, auth, probe,
    /// install, spawn, handshake, ping, one read; then the host's tailnet
    /// listener, when it is on: reachable from here, and admitting us.
    Doctor {
        /// `[user@]host[:port]`, or a ~/.ssh/config alias.
        host: String,
        #[command(flatten)]
        opts: RemoteOpts,
        /// Print the report as JSON (`remote::doctor::Report`).
        #[arg(long)]
        json: bool,
    },
}

/// The remote settings that steer an install, as flags.
#[derive(Args, Clone, Debug, Default)]
struct RemoteOpts {
    /// The `remote.upload_binary_over_ssh` setting: download on this machine
    /// and upload, instead of downloading on the host.
    #[arg(long)]
    upload_binary_over_ssh: bool,
    /// The `remote.server_dir` setting: install here when the default
    /// directories can't execute binaries.
    #[arg(long)]
    server_dir: Option<String>,
}

/// The unattended half of the agent story: `conch agent run` spawns a detached
/// agent and exits — the app never runs. The agent dir it writes
/// (~/.conch/agents/<id>/) is the same contract an agent started by hand
/// writes, so a cron-spawned run is listed (`agents_list`, ⌘⇧Y review) like
/// any other.
#[derive(Args)]
struct AgentCmd {
    #[command(subcommand)]
    action: AgentAction,
}

#[derive(Subcommand)]
enum AgentAction {
    /// Spawn a detached agent with an opening prompt; it outlives this process.
    Run(AgentRunOpts),
}

#[derive(Args, Debug)]
#[command(group = clap::ArgGroup::new("prompt_src").required(true).multiple(false))]
struct AgentRunOpts {
    /// Working directory for the agent (defaults to the current directory).
    #[arg(long)]
    cwd: Option<String>,
    /// The opening prompt, inline.
    #[arg(long, group = "prompt_src")]
    prompt: Option<String>,
    /// Read the opening prompt from a file.
    #[arg(long, group = "prompt_src")]
    prompt_file: Option<String>,
    /// Label recorded in the agent's meta (review names the agent by it).
    #[arg(long)]
    label: Option<String>,
    /// acceptEdits | default | plan | bypassPermissions
    #[arg(long)]
    permission_mode: Option<String>,
    /// Model override (omit for the CLI's own default).
    #[arg(long)]
    model: Option<String>,
    /// Reasoning effort override.
    #[arg(long)]
    effort: Option<String>,
    /// Resume this Claude Code session (`claude --resume <id>`): the agent
    /// picks up its conversation, the prompt its next turn.
    #[arg(long, value_name = "SESSION_ID")]
    resume: Option<String>,
}

#[derive(Args)]
struct WebCmd {
    #[command(subcommand)]
    action: Option<WebAction>,
    #[command(flatten)]
    opts: WebOpts,
}

// Parsed once per process: a boxed variant would buy nothing.
#[allow(clippy::large_enum_variant)]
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
    /// Start `conch web` at login and restart it if it dies (a LaunchAgent on
    /// macOS, a systemd user unit on Linux).
    InstallLogin {
        #[command(flatten)]
        opts: WebOpts,
    },
    /// Remove the launch-at-login agent.
    UninstallLogin,
}

/// Flags for `conch web` (and `conch web install-login`). Defaults follow the
/// spec: reachable on the LAN out of the box (0.0.0.0:6767, random fallback
/// port if taken), token auth on unless explicitly disabled.
#[derive(Args, Clone, Debug, Default)]
pub struct WebOpts {
    /// Bind address.
    #[arg(long, default_value = "0.0.0.0")]
    pub host: String,
    /// Port; if taken, a random open port is used (see `conch web status`).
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
    /// Load a .conch.workspace file (or a directory, which gets one; an old
    /// .term.hut.workspace is read and saved under the new name).
    #[arg(long)]
    pub workspace: Option<String>,
    /// Folder to open when no workspace is given.
    #[arg(long)]
    pub default_folder: Option<String>,
    /// Instance name shown in status.
    #[arg(long)]
    pub name: Option<String>,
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
// Made once per process: a boxed variant would buy nothing.
#[allow(clippy::large_enum_variant)]
pub enum Launch {
    Gui,
    Serve(WebOpts),
}

/// File/folder arguments of a bare GUI launch (`conch src/main.rs`, `conch .`),
/// absolutised against `cwd`. Anything that isn't an existing path — a flag, a
/// typo, the `-psn_0_…` token macOS hands GUI launches — is dropped here, so a
/// stray argument opens a plain window rather than an error.
///
/// Note the deliberate thinness of the subcommand handling: `parse()` sends
/// every argv whose first token isn't a known subcommand straight to
/// `Launch::Gui`, which is what lets `conch <path>` work without teaching clap
/// about it (and without a path named `web` becoming ambiguous with the
/// subcommand). `conch open <path>` lands here too — `Cmd::Open` returns
/// `Launch::Gui` and [`strip_open_verb`] takes the verb back off, so both
/// spellings reach the queue as the same list of paths.
///
/// A `file://` URI is its path: the Linux desktop entry launches with `%U`
/// (so the same entry can take `conch://` links), and a file manager then
/// hands files over as URIs. Any other URI (`conch://…`, which the deep-link
/// plugin reads from argv itself) names no path here and is dropped.
pub fn launch_paths_from(args: &[String], cwd: &Path) -> Vec<String> {
    strip_open_verb(args)
        .iter()
        .filter(|a| !a.starts_with('-'))
        .map(|a| match a.strip_prefix("file:") {
            Some(_) => tauri::Url::parse(a).ok().and_then(|u| u.to_file_path().ok()).unwrap_or_default(),
            None => cwd.join(a),
        })
        .filter(|p| !p.as_os_str().is_empty())
        .filter(|p| p.exists())
        .map(|p| p.to_string_lossy().into_owned())
        .collect()
}

/// Drop a leading `open` verb. Only the verb: `conch open open` still opens the
/// file named `open`, because a second token can only be a path. The one
/// genuinely ambiguous case is `conch open` alone against a file called `open` in
/// the cwd — clap rejects that as a missing argument, and `conch ./open` is the
/// unambiguous spelling.
pub fn strip_open_verb(args: &[String]) -> &[String] {
    match args.first() {
        Some(a) if a == "open" => &args[1..],
        _ => args,
    }
}

/// `launch_paths_from` for this process's own argv and cwd.
pub fn launch_paths() -> Vec<String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
    launch_paths_from(&args, &cwd)
}

pub fn parse() -> Launch {
    let first = std::env::args().nth(1).unwrap_or_default();
    // Pane control from a shell in a pane (#59): hut-server's verbs, through
    // a local daemon's ctl.sock if one runs, else on this machine's holders
    // directly (hut_server::ctl); `conch api` lists that daemon's methods (#60).
    // `conch open split` opens a file named so. Desktop only: a phone has no
    // hut-server (Cargo.toml's non-mobile dependencies) and no shell to run th.
    // Every verb th has (split, send, read, wait, status, panes, api), read
    // off its parser: `status` and `panes`, which the Claude mods call, once
    // fell through to opening the app.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if hut_server::ctl::is_verb(&first) {
        std::process::exit(hut_server::ctl::th_status(std::env::args_os()));
    }
    if !matches!(
        first.as_str(),
        "web" | "install-cli" | "open" | "agent" | "remote" | "sessions" | "--help" | "-h" | "--version" | "-V"
    ) {
        return Launch::Gui;
    }
    let cli = Cli::parse();
    match cli.cmd {
        // Nothing to do here beyond letting clap check the shape: main.rs
        // reads the paths back out of argv (launch_paths) and queues them for
        // the window, which is the same road a bare `conch <path>` travels.
        Cmd::Open { .. } => Launch::Gui,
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
        Cmd::Agent(agent) => match agent.action {
            AgentAction::Run(opts) => exit_report(agent_run(&opts)),
        },
        Cmd::Remote(remote) => match remote.action {
            RemoteAction::Install { host, opts, json } => exit_report(remote_install(&host, &opts, json)),
            RemoteAction::Doctor { host, opts, json } => exit_report(remote_doctor(&host, &opts, json)),
        },
        Cmd::Sessions(cmd) => match cmd.action {
            None => exit_report(shell_sessions_list(cmd.json)),
            Some(SessionsAction::Kill { sessions, project }) => {
                exit_report(sessions_kill(&sessions, project.as_deref()))
            }
        },
    }
}

// --- `conch sessions` -----------------------------------------------------------

/// `conch sessions`: one line per shell — name, project, foreground program,
/// pid, attached-or-not, cwd — or the JSON list.
fn shell_sessions_list(json: bool) -> Result<(), String> {
    let list = crate::shells::cli_sessions()?;
    if json {
        println!("{}", serde_json::to_string_pretty(&list).map_err(|e| e.to_string())?);
        return Ok(());
    }
    for line in sessions_table(&list) {
        println!("{line}");
    }
    Ok(())
}

/// The plain listing, columns padded to their widest cell.
pub(crate) fn sessions_table(list: &[hut_core::pty::PaneSession]) -> Vec<String> {
    if list.is_empty() {
        return vec!["no shells running".into()];
    }
    let rows: Vec<[String; 6]> = list
        .iter()
        .map(|s| {
            [
                s.session.clone(),
                s.project.clone(),
                if s.dead { "(exited)".into() } else { s.command.clone().unwrap_or_default() },
                s.pid.map(|p| p.to_string()).unwrap_or_default(),
                if s.clients > 0 { "attached".into() } else { "detached".into() },
                s.cwd.clone().unwrap_or_default(),
            ]
        })
        .collect();
    let head = ["SESSION", "PROJECT", "COMMAND", "PID", "", "CWD"].map(String::from);
    let mut width = [0usize; 5];
    for r in std::iter::once(&head).chain(&rows) {
        for (w, c) in width.iter_mut().zip(r) {
            *w = (*w).max(c.chars().count());
        }
    }
    std::iter::once(&head)
        .chain(&rows)
        .map(|r| {
            let mut line = String::new();
            for (w, c) in width.iter().zip(r) {
                line.push_str(&format!("{c:<w$}  "));
            }
            line.push_str(&r[5]);
            line.trim_end().to_string()
        })
        .collect()
}

/// `conch sessions kill`: the named shells, plus every one in `--project`.
/// A name that isn't running is an error, so a typo doesn't read as done.
fn sessions_kill(names: &[String], project: Option<&str>) -> Result<(), String> {
    let list = crate::shells::cli_sessions()?;
    let targets = sessions_targets(&list, names, project)?;
    crate::shells::pane_kill(targets.clone())?;
    for t in &targets {
        println!("stopped {t}");
    }
    Ok(())
}

/// Which session names a `conch sessions kill` reaches.
pub(crate) fn sessions_targets(
    list: &[hut_core::pty::PaneSession],
    names: &[String],
    project: Option<&str>,
) -> Result<Vec<String>, String> {
    if names.is_empty() && project.is_none() {
        return Err("name a session (conch sessions lists them) or pass --project".into());
    }
    let mut out = Vec::new();
    for n in names {
        if !list.iter().any(|s| &s.session == n) {
            return Err(format!("no shell named {n}"));
        }
        out.push(n.clone());
    }
    if let Some(p) = project {
        let before = out.len();
        for s in list.iter().filter(|s| s.project == p) {
            if !out.contains(&s.session) {
                out.push(s.session.clone());
            }
        }
        if out.len() == before && !list.iter().any(|s| s.project == p) {
            return Err(format!("no shells in project {p}"));
        }
    }
    Ok(out)
}

// --- `conch remote` -------------------------------------------------------------

/// `conch remote install`: run `remote::install::install` against `host`,
/// printing the stages as they start and the result. Exits non-zero when the
/// install gave up.
fn remote_install(host: &str, opts: &RemoteOpts, json: bool) -> Result<(), String> {
    let ssh = crate::ssh::SshManager::default();
    let mut stages = Vec::new();
    let result = crate::remote::install::install(&ssh, &ssh_conn(host), &opts.install(), &mut |status| {
        if !json {
            eprintln!("{}…", status.label());
        }
        stages.push(status);
    });
    let summary = match &result {
        Ok(installed) => serde_json::json!({
            "ok": true, "binary": installed.binary, "tried": installed.tried, "stages": stages,
        }),
        Err(err) => serde_json::json!({ "ok": false, "error": err, "stages": stages }),
    };
    if json {
        println!("{summary}");
    }
    match result {
        Ok(installed) => {
            if !json {
                for step in &installed.tried {
                    println!("recovered from: {step}");
                }
                println!("installed {}", installed.binary);
            }
            Ok(())
        }
        Err(err) => {
            if !json {
                println!("{}", err.detail);
                print_remote_error("", &err);
            }
            Err(format!("installing conch-server on {host} failed at {}", snake(&err.stage)))
        }
    }
}

/// `conch remote doctor`: run `remote::doctor::run` against `host` and print
/// each stage with pass/fail and its error. Exits non-zero when a stage
/// failed.
fn remote_doctor(host: &str, opts: &RemoteOpts, json: bool) -> Result<(), String> {
    let ssh = crate::ssh::SshManager::default();
    let report = crate::remote::doctor::run(&ssh, &ssh_conn(host), &opts.install());
    if json {
        println!("{}", serde_json::to_string(&report).map_err(|e| e.to_string())?);
    } else {
        for row in &report.checks {
            match &row.error {
                None => println!("{:<10} pass", row.check.name()),
                Some(err) => {
                    println!("{:<10} fail  {}", row.check.name(), err.detail);
                    print_remote_error("           ", err);
                }
            }
        }
        if let Some(holders) = report.holders_text() {
            println!("{:<10} {holders}", "holders");
        }
        if let Some(daemon) = report.daemon_text() {
            println!("{:<10} {daemon}", "daemon");
        }
        if let Some(tailnet) = report.tailnet_text() {
            println!("{:<10} {tailnet}", "tailnet");
        }
    }
    if report.ok {
        Ok(())
    } else {
        Err(format!("{host}: a check failed"))
    }
}

/// The parts of a `RemoteError` beyond its detail, indented under it: its
/// kind and stage, what was tried, and the remedy.
fn print_remote_error(indent: &str, err: &hut_proto::RemoteError) {
    println!("{indent}{} failure at {}", snake(&err.kind), snake(&err.stage));
    for step in &err.tried {
        println!("{indent}tried: {step}");
    }
    println!("{indent}remedy: {}", snake(&err.remedy));
}

/// A `RemoteError` field's stable snake_case name (`host_key`, `fixable`).
fn snake(value: &impl serde::Serialize) -> String {
    serde_json::to_value(value).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default()
}

/// `[user@]host[:port]` (or a ~/.ssh/config alias) as the connection the
/// ssh module resolves against ~/.ssh/config.
fn ssh_conn(spec: &str) -> crate::ssh::SshConn {
    let (user, rest) = match spec.split_once('@') {
        Some((user, rest)) => (Some(user.to_string()), rest),
        None => (None, spec),
    };
    let (host, port) = match rest.rsplit_once(':') {
        Some((host, port)) if port.parse::<u16>().is_ok() => (host, port.parse().ok()),
        _ => (rest, None),
    };
    crate::ssh::SshConn { host: host.to_string(), user, port }
}

impl RemoteOpts {
    fn install(&self) -> crate::remote::install::InstallOptions {
        crate::remote::install::InstallOptions {
            upload_binary_over_ssh: self.upload_binary_over_ssh,
            server_dir: self.server_dir.clone(),
        }
    }
}

// --- `conch agent run` --------------------------------------------------------
// The whole scheduler for unattended agents is cron (or any shell) calling
// this: spawn detached, hand over the opening prompt, print where the agent
// lives, exit. The spawned process is nohup'd behind its FIFO by
// agents::spawn_with, so it outlives this CLI process by construction.

fn agent_run(opts: &AgentRunOpts) -> Result<(), String> {
    let home = std::env::var("HOME").map_err(|_| "no HOME".to_string())?;
    let claude_bin = crate::claude::find_claude()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default(); // empty = resolve from PATH in the spawn script
    let (agent_id, pid) = agent_run_at(
        opts,
        Path::new(&home),
        &claude_bin,
        started_by_now(),
        crate::agents::run_local,
    )?;
    let app = hut_core::app_dir::under(Path::new(&home));
    let app = app.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| hut_core::app_dir::NAME.into());
    for line in spawn_report(&agent_id, pid, &app) {
        println!("{line}");
    }
    Ok(())
}

/// Who started this spawn, for the run provenance in the agent's meta. Cron
/// does not announce itself, so this is a heuristic, decided from three
/// observations:
///
///  - **No controlling terminal.** A cron child's stdin/stdout/stderr are
///    never TTYs (they are pipes to the MTA, or /dev/null). A person running
///    `conch agent run` in a shell has at least one of the three on the tty
///    even when piping or redirecting some of them.
///  - **No $TERM.** Cron (vixie, cronie, launchd's cron shim) starts jobs
///    with a bare environment that never includes TERM; every interactive
///    shell exports it, and it survives `nohup`/redirection — so "no TTY but
///    TERM is set" still reads as a person (a user script under nohup).
///  - **An explicit CRON-ish variable.** Nothing standard marks cron
///    children, but wrappers and crontab authors commonly `CRON=1`; honor it
///    outright when present.
///
/// Ties break toward "user": mislabeling a person as cron hides their run
/// among the scheduled ones, while a mislabeled cron run merely looks
/// hand-started — so cron requires BOTH no-TTY and no-TERM.
pub(crate) fn detect_started_by(any_tty: bool, term_set: bool, cron_env: bool) -> &'static str {
    if cron_env || (!any_tty && !term_set) {
        "cron"
    } else {
        "user"
    }
}

/// [`detect_started_by`] over this process's real fds and environment.
fn started_by_now() -> &'static str {
    let any_tty = unsafe {
        libc::isatty(0) == 1 || libc::isatty(1) == 1 || libc::isatty(2) == 1
    };
    let term_set = std::env::var("TERM").map(|t| !t.is_empty()).unwrap_or(false);
    let cron_env = std::env::var_os("CRON").is_some();
    detect_started_by(any_tty, term_set, cron_env)
}

/// Everything of `conch agent run` that isn't stdout: resolve the prompt and
/// cwd, mint an id, spawn through `run`, deliver the opening prompt into the
/// agent's FIFO. `home` is where the app dir lives for the FIFO write — the
/// spawn script itself resolves $HOME from the runner's environment, so tests
/// pass a runner that pins both to the same scratch dir.
fn agent_run_at(
    opts: &AgentRunOpts,
    home: &Path,
    claude_bin: &str,
    started_by: &str,
    run: impl FnOnce(&str) -> Result<(String, String), String>,
) -> Result<(String, u32), String> {
    let prompt = match (&opts.prompt, &opts.prompt_file) {
        (Some(p), None) => p.clone(),
        (None, Some(f)) => std::fs::read_to_string(f)
            .map_err(|e| format!("cannot read --prompt-file {f}: {e}"))?,
        // clap's ArgGroup enforces exactly-one; this arm is unreachable from
        // parse() but keeps the function total for direct callers.
        _ => return Err("exactly one of --prompt/--prompt-file is required".into()),
    };
    if prompt.trim().is_empty() {
        return Err("the prompt is empty — the agent would sit idle forever".into());
    }
    // Fail on a missing cwd now, at spawn time, where cron's mail can carry
    // the error: the launcher script's `cd || true` would otherwise start the
    // agent in $HOME and let it work on the wrong tree all night.
    let cwd = match &opts.cwd {
        Some(c) => {
            let p = std::fs::canonicalize(c).map_err(|e| format!("--cwd {c}: {e}"))?;
            p.to_string_lossy().into_owned()
        }
        None => std::env::current_dir()
            .map_err(|e| e.to_string())?
            .to_string_lossy()
            .into_owned(),
    };

    let agent_id = crate::agents::mint_agent_id();
    let params = crate::agents::SpawnParams {
        agent_id: agent_id.clone(),
        cwd,
        permission_mode: opts.permission_mode.clone(),
        model: opts.model.clone(),
        effort: opts.effort.clone(),
        resume: opts.resume.clone(),
        label: opts.label.clone(),
        claude_bin: claude_bin.into(),
        started_by: started_by.into(),
        ..Default::default()
    };
    let pid = crate::agents::spawn_with(&params, run)?;
    deliver_prompt(home, &agent_id, &prompt)?;
    Ok((agent_id, pid))
}

/// Write the opening user turn into the agent's FIFO, one NDJSON line — the
/// same wire shape agent_send uses, minus `origin`: only a human-typed prompt
/// may claim `{"kind":"human"}`, and an unattended spawn's prompt is exactly
/// the turn that isn't. Unclassified only forgoes the human-gated prompt
/// expansions (ultracode, peer @mentions), which have no business firing
/// overnight anyway.
fn deliver_prompt(home: &Path, agent_id: &str, prompt: &str) -> Result<(), String> {
    use std::io::Write;
    let fifo = hut_core::app_dir::under(home).join("agents").join(agent_id).join("in");
    let msg = serde_json::json!({
        "type": "user",
        "message": { "role": "user", "content": prompt },
        "parent_tool_use_id": null,
    });
    let line = format!("{msg}\n");

    // NOT the GUI's rw open: a FIFO's buffered bytes die with its last open
    // descriptor, and this process exits right after the write — a prompt
    // written before the agent's own `exec 0<>` open would silently vanish,
    // which for cron means an agent that sits idle all night. A write-only
    // open can't race that way (it only succeeds once a reader holds the
    // other end, and that reader — the agent — then keeps the pipe alive),
    // but a plain O_WRONLY open *blocks* until the reader appears, and an
    // agent that died at birth would wedge the CLI forever. So: nonblocking
    // write-only, polled against a deadline — ENXIO means "no reader yet".
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let mut f = loop {
        use std::os::unix::fs::OpenOptionsExt;
        match std::fs::OpenOptions::new()
            .write(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(&fifo)
        {
            Ok(f) => break f,
            Err(e) => {
                if std::time::Instant::now() >= deadline {
                    return Err(format!(
                        "agent started but never opened its input — prompt not delivered: {e}"
                    ));
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        }
    };
    // The fd stays O_NONBLOCK, so a prompt larger than the pipe buffer polls
    // in bounded steps instead of parking forever on an agent that stopped
    // draining (same shape as agents.rs's Writer::write_line).
    let bytes = line.as_bytes();
    let mut off = 0;
    while off < bytes.len() {
        match f.write(&bytes[off..]) {
            Ok(0) => return Err("agent input closed before the prompt was delivered".into()),
            Ok(n) => off += n,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                if std::time::Instant::now() >= deadline {
                    return Err("agent stopped reading its input — prompt not delivered".into());
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(format!("prompt could not be delivered: {e}")),
        }
    }
    Ok(())
}

/// The two lines `conch agent run` prints — exactly the mockup's shape
/// (docs/mockups/agentic-os/04-unattended.html): where the agent lives, then
/// the one fact that matters, that this shell is now free to go away. `app`
/// is the app dir's name under `~` (`.conch`, or `.term-hut` until moved).
fn spawn_report(agent_id: &str, pid: u32, app: &str) -> [String; 2] {
    [
        format!("{agent_id} · spawned · pid {pid} · ~/{app}/agents/{agent_id}/"),
        "✓ detached — it keeps running after this shell exits".into(),
    ]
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
            log_level: "info".into(),
            ..Default::default()
        }
    }

    pub fn instance_name(&self) -> String {
        self.name.clone().unwrap_or_else(|| {
            std::process::Command::new("hostname")
                .arg("-s")
                .output()
                .ok()
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "Conch".into())
        })
    }
}

// --- paths ------------------------------------------------------------------

/// The web daemon's dir: `~/.hutsonlabs/conch/web` (hut_proto's ROOT_DIR).
pub fn data_dir() -> Result<PathBuf, String> {
    data_dir_in(&PathBuf::from(std::env::var("HOME").map_err(|_| "no HOME")?))
}

/// [`data_dir`] under `home`, after moving any older install's dirs there.
fn data_dir_in(home: &Path) -> Result<PathBuf, String> {
    use std::os::unix::fs::PermissionsExt;
    tidy_legacy_home(home);
    let dir = home.join(hut_proto::install::ROOT_DIR).join("web");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // Holds the connection token and the control secret: owner-only.
    let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    Ok(dir)
}

/// The dirs older releases kept the web daemon's state in, moved under
/// hut_proto's ROOT_DIR once: `web/` (the token and state.json, which paired
/// browsers and phones need kept) and `wsl/` (scripts/wsl).
///
/// - Releases through 26.12.15 kept them under `~/.hutsonlabs/term.hut`
///   (LEGACY_ROOT_DIR). Each moves when the new root doesn't have it yet, and
///   its old path is left a link to the new one, so an older binary or WSL
///   script still running (a `conch web` daemon from before the update) keeps
///   finding the same token and state. The old root's `server/` (this
///   machine as an SSH host) is the remote installer's to tidy.
/// - Releases through 26.11.10 kept them in `~/.term.hut`. `remote/` held an
///   install id nothing reads any more (shells::install_id keeps its own); it
///   goes. `~/.term.hut` itself goes once nothing else is in it.
///
/// Best effort, and a no-op after the first run.
pub fn tidy_legacy_home(home: &Path) {
    let root = home.join(hut_proto::install::ROOT_DIR);
    let old_root = home.join(hut_proto::install::LEGACY_ROOT_DIR);
    for sub in ["web", "wsl"] {
        let (old, new) = (old_root.join(sub), root.join(sub));
        let is_dir = std::fs::symlink_metadata(&old).is_ok_and(|m| m.is_dir());
        if is_dir && std::fs::symlink_metadata(&new).is_err() && std::fs::create_dir_all(&root).is_ok() {
            match std::fs::rename(&old, &new) {
                Ok(()) => {
                    // Both roots are in ~/.hutsonlabs: `../conch/web`.
                    let target = Path::new("..").join(Path::new(hut_proto::install::ROOT_DIR).file_name().unwrap_or_default()).join(sub);
                    if let Err(e) = std::os::unix::fs::symlink(&target, &old) {
                        tracing::warn!(old = %old.display(), "could not link a moved dir: {e}");
                    }
                }
                Err(e) => tracing::warn!(old = %old.display(), new = %new.display(), "could not move a legacy dir: {e}"),
            }
        }
    }

    let legacy = home.join(".term.hut");
    if !legacy.is_dir() {
        return;
    }
    for sub in ["web", "wsl"] {
        let (old, new) = (legacy.join(sub), root.join(sub));
        if old.is_dir() && !new.exists() && std::fs::create_dir_all(&root).is_ok() {
            if let Err(e) = std::fs::rename(&old, &new) {
                tracing::warn!(old = %old.display(), new = %new.display(), "could not move a legacy dir: {e}");
            }
        }
    }
    let _ = std::fs::remove_dir_all(legacy.join("remote"));
    let _ = std::fs::remove_file(legacy.join(".DS_Store"));
    let _ = std::fs::remove_dir(&legacy);
}

pub fn state_path() -> Result<PathBuf, String> {
    Ok(data_dir()?.join("state.json"))
}

pub fn token_path() -> Result<PathBuf, String> {
    Ok(data_dir()?.join("token"))
}

/// The persisted token, minted on first use. 0600, same as VS Code's.
pub fn load_or_mint_token() -> Result<String, String> {
    load_or_mint_token_at(&token_path()?)
}

fn load_or_mint_token_at(path: &Path) -> Result<String, String> {
    if let Ok(t) = std::fs::read_to_string(path) {
        let t = t.trim().to_string();
        if !t.is_empty() {
            return Ok(t);
        }
    }
    mint_token(path)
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

fn mint_token(path: &Path) -> Result<String, String> {
    let tok = random_hex()?;
    write_private(path, tok.as_bytes()).map_err(|e| e.to_string())?;
    Ok(tok)
}

// --- lifecycle subcommands --------------------------------------------------

fn read_state() -> Result<serde_json::Value, String> {
    let text = std::fs::read_to_string(state_path()?)
        .map_err(|_| "no server state — is `conch web` running?".to_string())?;
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

fn pid_alive(pid: i32) -> bool {
    unsafe { libc::kill(pid, 0) == 0 }
}

/// This process's PID namespace (`pid:[4026531836]`), recorded in state.json
/// so a reader can tell whether the pid there means anything to it. None
/// where there is no /proc (macOS: one pid space, the pid is always good).
pub fn own_pid_ns() -> Option<String> {
    std::fs::read_link("/proc/self/ns/pid").ok().map(|p| p.to_string_lossy().into_owned())
}

/// How to tell, from here, whether the server state.json describes is alive.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Liveness {
    /// Its pid is meaningful here: kill(pid, 0) it.
    Pid(i32),
    /// It runs in another PID namespace -- every `flatpak run` gets its own,
    /// so the server's pid 2 is some other process (or none) in ours. Ask its
    /// port instead.
    Probe,
}

pub(crate) fn liveness(st: &serde_json::Value, our_ns: Option<&str>, sandboxed: bool) -> Liveness {
    let pid = st.get("pid").and_then(|p| p.as_i64()).unwrap_or(0) as i32;
    match (st.get("pidNs").and_then(|n| n.as_str()), our_ns) {
        (Some(theirs), Some(ours)) if theirs != ours => Liveness::Probe,
        // A server from before pidNs was recorded: from inside a sandbox its
        // pid can't be ours to check.
        (None, _) if sandboxed => Liveness::Probe,
        _ => Liveness::Pid(pid),
    }
}

/// Is the server alive, and is its pid one we can see (and so print, or
/// signal)?
fn server_alive(st: &serde_json::Value) -> (bool, bool) {
    let ns = own_pid_ns();
    match liveness(st, ns.as_deref(), crate::hostspawn::under_flatpak()) {
        Liveness::Pid(pid) => (pid > 0 && pid_alive(pid), true),
        Liveness::Probe => (server_answers(st), false),
    }
}

/// Where state.json says the server listens, for a loopback connection.
fn server_tcp_addr(st: &serde_json::Value) -> Result<std::net::SocketAddr, String> {
    use std::net::ToSocketAddrs;
    let port = st.get("port").and_then(|p| p.as_u64()).unwrap_or(0) as u16;
    if port == 0 {
        return Err("no port in state file".into());
    }
    let host = match st.get("host").and_then(|h| h.as_str()).unwrap_or("0.0.0.0") {
        "0.0.0.0" | "" => "127.0.0.1",
        h => h,
    };
    (host, port)
        .to_socket_addrs()
        .map_err(|e| e.to_string())?
        .next()
        .ok_or_else(|| "cannot resolve server address".to_string())
}

/// Something accepts connections where state.json says the server is. The
/// liveness check for a server whose pid we can't see; `conch web stop`'s
/// control channel is what proves it's term.hut.
pub(crate) fn server_answers(st: &serde_json::Value) -> bool {
    let timeout = std::time::Duration::from_secs(1);
    if let Some(sock) = st.get("socketPath").and_then(|s| s.as_str()) {
        return std::os::unix::net::UnixStream::connect(sock).is_ok();
    }
    server_tcp_addr(st)
        .map(|a| std::net::TcpStream::connect_timeout(&a, timeout).is_ok())
        .unwrap_or(false)
}

fn status(json: bool) -> Result<(), String> {
    let st = read_state()?;
    let pid = st.get("pid").and_then(|p| p.as_i64()).unwrap_or(0) as i32;
    let (alive, pid_visible) = server_alive(&st);
    if !alive {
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

    if pid_visible {
        println!("conch web — running (pid {pid})");
    } else {
        // Its pid is from another sandbox's namespace: meaningless here.
        println!("conch web — running (in another sandbox)");
    }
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
            println!("conch web: not running");
            return Ok(());
        }
    };
    let pid = st.get("pid").and_then(|p| p.as_i64()).unwrap_or(0) as i32;
    let gui = st.get("gui").and_then(|b| b.as_bool()).unwrap_or(false);
    let exe = st.get("exe").and_then(|e| e.as_str()).unwrap_or("");
    let control_result = send_control_stop(&st);
    let control_accepted = control_result.is_ok();
    let control_reason = control_result.err().unwrap_or_default();
    let (alive, pid_visible) = server_alive(&st);
    // Identity only matters on the SIGTERM path; don't shell out otherwise.
    // A pid from another sandbox can't be verified -- or signalled.
    let exe_matches = if control_accepted || !alive {
        Some(true)
    } else if !pid_visible {
        None
    } else {
        process_exe_matches(pid, exe)
    };
    let facts =
        StopFacts { state_exists: true, pid, pid_alive: alive, exe_matches, gui, control_accepted };

    match decide_stop(&facts) {
        StopAction::NotRunning => {
            println!("conch web: not running");
            Ok(())
        }
        StopAction::GracefulDone => {
            // The server deletes state.json as it tears down; wait briefly so
            // an immediate `conch web status` doesn't see a ghost, then make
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
            println!("conch web: not running (removed stale state for pid {pid})");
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
                "conch web: not running (pid {pid} now belongs to another program; removed stale state)"
            );
            Ok(())
        }
        StopAction::RefuseUnverified { .. } if !pid_visible => Err(format!(
            "the server runs in another Flatpak sandbox and refused the graceful stop \
             ({control_reason}); its pid isn't visible from here, so it can't be signalled. \
             Stop it with `flatpak kill {}`",
            std::env::var("FLATPAK_ID").unwrap_or_else(|_| "com.hutsonlabs.termhut".into())
        )),
        StopAction::RefuseUnverified { pid } => Err(format!(
            "cannot verify that pid {pid} is Conch — refusing to signal it \
             (graceful stop failed: {control_reason}); retry, or stop the process manually"
        )),
        StopAction::RefuseGuiHost { pid } => Err(format!(
            "the Conch app (pid {pid}) is serving the web UI but a graceful stop failed \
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
        let addr = server_tcp_addr(st)?;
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
// Everything `conch web stop` observes about the world, gathered up front, and a
// pure mapping from those facts to the one action taken. Kept side-effect-free
// so the sev-4 class of bug (SIGTERMing the GUI that absorbed the server) is
// pinned by unit tests rather than by running real processes.

/// What `conch web stop` found out before acting.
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
/// final path component so a symlinked `conch` and the .app binary still match.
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
    // Linux keeps a process name to 15 bytes (TASK_COMM_LEN - 1), and `ps -o
    // comm=` reports exactly that: a longer executable only ever matches by
    // its prefix.
    Some(a == b || (cfg!(target_os = "linux") && a.len() == 15 && b.starts_with(&a)))
}

fn token_cmd(regenerate: bool) -> Result<(), String> {
    let path = token_path()?;
    let tok = if regenerate { mint_token(&path)? } else { load_or_mint_token()? };
    println!("{tok}");
    Ok(())
}

// --- launch at login --------------------------------------------------------
//
// "Start `conch web` at login and bring it back if it dies": a LaunchAgent with
// KeepAlive on macOS, a systemd user unit with Restart=on-failure on Linux
// (deb and Flatpak alike). Windows gets the same from conch-wsl.ps1 -Daemon,
// which runs the Linux build in WSL.

/// argv after `install-login` is the flag set the user chose, passed straight
/// through to the login item's `conch web`.
fn install_login_tail() -> Vec<String> {
    std::env::args().skip_while(|a| a != "install-login").skip(1).collect()
}

fn install_login(opts: &WebOpts) -> Result<(), String> {
    // clap already validated the flags, so a typo fails now, not silently at
    // next login.
    let _ = opts;
    #[cfg(target_os = "linux")]
    return install_login_systemd(&install_login_tail());
    #[cfg(not(target_os = "linux"))]
    return install_login_launchd(&install_login_tail());
}

fn uninstall_login() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    return uninstall_login_systemd();
    #[cfg(not(target_os = "linux"))]
    return uninstall_login_launchd();
}

// Both login items are named for Conch: the LaunchAgent
// `com.hutsonlabs.conch.web`, the user unit `conch-web.service`. Releases
// through 26.12.15 installed `com.qflow.termhut.web` and
// `termhut-web.service`: an install stops and deletes the old one first (two
// would fight over the port), and an uninstall removes both. Each is a plan
// of `LoginStep`s, so the sequence is tested without touching launchd or
// systemd.

/// One step of installing or removing a login item.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum LoginStep {
    /// Run `argv`; when `must`, a failure fails the whole install.
    Run { argv: Vec<String>, must: bool },
    /// Delete the file, if it is there.
    Remove(PathBuf),
    /// Write the file.
    Write(PathBuf, String),
}

impl LoginStep {
    fn run(argv: &[&str], must: bool) -> LoginStep {
        LoginStep::Run { argv: argv.iter().map(|a| a.to_string()).collect(), must }
    }
}

/// Carry out `steps`, running each command through `exec`. Answers the
/// files removed.
fn perform_login_steps(steps: &[LoginStep], exec: impl Fn(&[String]) -> Result<(), String>) -> Result<Vec<PathBuf>, String> {
    let mut removed = Vec::new();
    for step in steps {
        match step {
            LoginStep::Run { argv, must } => {
                if let Err(e) = exec(argv) {
                    if *must {
                        return Err(e);
                    }
                }
            }
            LoginStep::Remove(path) => match std::fs::remove_file(path) {
                Ok(()) => removed.push(path.clone()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("{}: {e}", path.display())),
            },
            LoginStep::Write(path, text) => {
                if let Some(dir) = path.parent() {
                    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
                }
                std::fs::write(path, text).map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(removed)
}

/// What an uninstall says: each file it removed, or that there was none.
fn report_removed(removed: &[PathBuf]) {
    if removed.is_empty() {
        println!("not installed");
    }
    for path in removed {
        println!("removed: {}", path.display());
    }
}

#[cfg_attr(target_os = "linux", allow(dead_code))]
const AGENT_LABEL: &str = "com.hutsonlabs.conch.web";

/// The LaunchAgent's label through 26.12.15.
#[cfg_attr(target_os = "linux", allow(dead_code))]
const LEGACY_AGENT_LABEL: &str = "com.qflow.termhut.web";

#[cfg(not(target_os = "linux"))]
fn launch_agents_dir() -> Result<PathBuf, String> {
    let home = std::env::var("HOME").map_err(|_| "no HOME")?;
    Ok(PathBuf::from(home).join("Library/LaunchAgents"))
}

/// The LaunchAgent for `conch web` at login: `exe` with `args` (argv[0]
/// first), logging to `log`.
#[cfg_attr(target_os = "linux", allow(dead_code))]
fn launchd_plist(exe: &str, args: &[String], log: &str) -> String {
    let xml_escape = |a: &str| a.replace('&', "&amp;").replace('<', "&lt;");
    let xml_args: String = args
        .iter()
        .map(|a| format!("    <string>{}</string>\n", xml_escape(a)))
        .collect();
    format!(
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
        exe = xml_escape(exe),
        log = xml_escape(log),
    )
}

/// Installing the LaunchAgent: the old one booted out and deleted, the new
/// plist written, booted out (so a re-install picks up new flags; "not
/// loaded" is fine) and bootstrapped.
#[cfg_attr(target_os = "linux", allow(dead_code))]
fn launchd_install_steps(uid: u32, agents: &Path, plist: String) -> Vec<LoginStep> {
    let path = agents.join(format!("{AGENT_LABEL}.plist"));
    vec![
        LoginStep::run(&["launchctl", "bootout", &format!("gui/{uid}/{LEGACY_AGENT_LABEL}")], false),
        LoginStep::Remove(agents.join(format!("{LEGACY_AGENT_LABEL}.plist"))),
        LoginStep::Write(path.clone(), plist),
        LoginStep::run(&["launchctl", "bootout", &format!("gui/{uid}/{AGENT_LABEL}")], false),
        LoginStep::run(&["launchctl", "bootstrap", &format!("gui/{uid}"), &path.to_string_lossy()], true),
    ]
}

/// Removing it: both labels booted out, both plists deleted.
#[cfg_attr(target_os = "linux", allow(dead_code))]
fn launchd_uninstall_steps(uid: u32, agents: &Path) -> Vec<LoginStep> {
    [AGENT_LABEL, LEGACY_AGENT_LABEL]
        .into_iter()
        .flat_map(|label| {
            [
                LoginStep::run(&["launchctl", "bootout", &format!("gui/{uid}/{label}")], false),
                LoginStep::Remove(agents.join(format!("{label}.plist"))),
            ]
        })
        .collect()
}

/// `launchctl …`, its stderr the error.
#[cfg(not(target_os = "linux"))]
fn run_launchctl(argv: &[String]) -> Result<(), String> {
    let out = std::process::Command::new(&argv[0]).args(&argv[1..]).output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(format!("{} {} failed: {}", argv[0], argv[1], String::from_utf8_lossy(&out.stderr).trim()))
    }
}

#[cfg(not(target_os = "linux"))]
fn install_login_launchd(tail: &[String]) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    // `Program` is what launchd execs; argv[0] is then free to be a display
    // name. That matters because this daemon can *become* the GUI through the
    // single-instance handoff, and AppKit names a non-bundle launch's menu
    // bar after argv[0]'s basename — a plist that put the binary path in
    // ProgramArguments[0] is why the menu bar used to read "th".
    let mut args: Vec<String> = vec!["Conch".into(), "web".into()];
    args.extend(tail.iter().cloned());
    let log = data_dir()?.join("login.log");
    let plist = launchd_plist(&exe.to_string_lossy(), &args, &log.to_string_lossy());
    let agents = launch_agents_dir()?;
    let uid = unsafe { libc::getuid() };
    perform_login_steps(&launchd_install_steps(uid, &agents, plist), run_launchctl)?;
    println!("installed: {}", agents.join(format!("{AGENT_LABEL}.plist")).display());
    Ok(())
}

#[cfg(not(target_os = "linux"))]
fn uninstall_login_launchd() -> Result<(), String> {
    let uid = unsafe { libc::getuid() };
    let removed = perform_login_steps(&launchd_uninstall_steps(uid, &launch_agents_dir()?), run_launchctl)?;
    report_removed(&removed);
    Ok(())
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) const SYSTEMD_UNIT: &str = "conch-web.service";

/// The user unit's name through 26.12.15.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) const LEGACY_SYSTEMD_UNIT: &str = "termhut-web.service";

/// Installing the user unit in `units` (~/.config/systemd/user): the old
/// unit disabled, stopped and deleted, the new one written, enabled and
/// restarted (not started: a re-install must pick up new flags).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn systemd_install_steps(units: &Path, unit: String) -> Vec<LoginStep> {
    vec![
        LoginStep::run(&["systemctl", "--user", "disable", "--now", LEGACY_SYSTEMD_UNIT], false),
        LoginStep::Remove(units.join(LEGACY_SYSTEMD_UNIT)),
        LoginStep::Write(units.join(SYSTEMD_UNIT), unit),
        LoginStep::run(&["systemctl", "--user", "daemon-reload"], true),
        LoginStep::run(&["systemctl", "--user", "enable", SYSTEMD_UNIT], true),
        LoginStep::run(&["systemctl", "--user", "restart", SYSTEMD_UNIT], true),
    ]
}

/// Removing it: both units disabled and stopped, both files deleted, then a
/// reload (best effort throughout: a unit never loaded has nothing to disable).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn systemd_uninstall_steps(units: &Path) -> Vec<LoginStep> {
    let mut steps: Vec<LoginStep> = [SYSTEMD_UNIT, LEGACY_SYSTEMD_UNIT]
        .into_iter()
        .flat_map(|u| [LoginStep::run(&["systemctl", "--user", "disable", "--now", u], false), LoginStep::Remove(units.join(u))])
        .collect();
    steps.push(LoginStep::run(&["systemctl", "--user", "daemon-reload"], false));
    steps
}

/// Quote one ExecStart word for systemd: plain words pass through; anything
/// else is double-quoted with `\` and `"` escaped. `%` (a unit specifier) and
/// `$` (a variable reference) are doubled either way.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn systemd_quote(arg: &str) -> String {
    let plain = !arg.is_empty()
        && arg.chars().all(|c| c.is_ascii_alphanumeric() || "/._-+=:,@".contains(c));
    if plain {
        return arg.to_string();
    }
    let mut out = String::from("\"");
    for c in arg.chars() {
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

/// The user unit for `conch web` at login. `exec` is the full server argv.
///
/// With a desktop session it is bound to that session: the server is also
/// where a desktop launch's window opens (single-instance handoff), so it has
/// to start inside the session, on its display, and stop with it. Headless
/// (a server, WSL without WSLg) it starts with the user manager and brings a
/// private X server -- GTK won't init without a display, windowless or not.
///
/// Restart=on-failure, not always: `conch web stop` exits 0 and must stick.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn systemd_unit(exec: &[String], headless: bool) -> String {
    let mut argv: Vec<String> = Vec::new();
    if headless {
        argv.extend(["xvfb-run", "-a", "-s", "-screen 0 1280x800x24 -nolisten tcp"].map(String::from));
    }
    argv.extend(exec.iter().cloned());
    let exec_start = argv.iter().map(|a| systemd_quote(a)).collect::<Vec<_>>().join(" ");
    let (session, wanted_by) = if headless {
        ("", "default.target")
    } else {
        ("After=graphical-session.target\nPartOf=graphical-session.target\n", "graphical-session.target")
    };
    format!(
        "# Written by `conch web install-login`; remove with `conch web uninstall-login`.
[Unit]
Description=Conch web server (conch web)
{session}StartLimitIntervalSec=120
StartLimitBurst=5

[Service]
ExecStart={exec_start}
Restart=on-failure
RestartSec=2

[Install]
WantedBy={wanted_by}
"
    )
}

/// A plan's `systemctl --user …` step, run as [`systemctl_user`].
#[cfg(target_os = "linux")]
fn run_systemctl(argv: &[String]) -> Result<(), String> {
    let args: Vec<&str> = argv.iter().skip(2).map(String::as_str).collect();
    systemctl_user(&args)
}

/// `systemctl --user …` on the host (through flatpak-spawn under Flatpak).
#[cfg(target_os = "linux")]
fn systemctl_user(args: &[&str]) -> Result<(), String> {
    let out = crate::hostspawn::command("systemctl")
        .arg("--user")
        .args(args)
        .output()
        .map_err(|e| format!("systemctl: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(format!(
            "systemctl --user {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    }
}

/// ~/.config/systemd/user, where the units go. `$HOME`, not
/// `$XDG_CONFIG_HOME`, under Flatpak: there the latter is redirected into the
/// app's own ~/.var directory, where the host's systemd never looks.
#[cfg(target_os = "linux")]
fn systemd_units_dir() -> Result<PathBuf, String> {
    let home = std::env::var("HOME").map_err(|_| "no HOME")?;
    let config = match std::env::var("XDG_CONFIG_HOME") {
        Ok(c) if !c.is_empty() && !crate::hostspawn::under_flatpak() => PathBuf::from(c),
        _ => PathBuf::from(home).join(".config"),
    };
    Ok(config.join("systemd/user"))
}

#[cfg(target_os = "linux")]
fn install_login_systemd(tail: &[String]) -> Result<(), String> {
    systemctl_user(&["show-environment"]).map_err(|e| {
        format!(
            "no systemd user manager to start `conch web` at login ({e}). On WSL, run \
             conch-wsl.ps1 -Daemon from Windows instead."
        )
    })?;

    // The server argv as the *host* runs it: a Flatpak is `flatpak run`, not
    // the /app path it sees from inside.
    let mut exec: Vec<String> = if crate::hostspawn::under_flatpak() {
        let app_id = std::env::var("FLATPAK_ID").unwrap_or_else(|_| "com.hutsonlabs.termhut".into());
        ["/usr/bin/env", "flatpak", "run", &app_id].map(String::from).to_vec()
    } else {
        vec![std::env::current_exe().map_err(|e| e.to_string())?.to_string_lossy().into_owned()]
    };
    exec.push("web".into());
    exec.extend(tail.iter().cloned());

    let headless = std::env::var_os("DISPLAY").is_none() && std::env::var_os("WAYLAND_DISPLAY").is_none();
    if headless {
        let found = crate::hostspawn::command("sh")
            .args(["-c", "command -v xvfb-run"])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if !found {
            return Err("no display here, so the login server needs a virtual one: install \
                        xvfb-run (Debian/Ubuntu: xvfb; Fedora: xorg-x11-server-Xvfb), or run \
                        this from a desktop session"
                .into());
        }
    }

    let units = systemd_units_dir()?;
    perform_login_steps(&systemd_install_steps(&units, systemd_unit(&exec, headless)), run_systemctl)?;
    println!("installed: {}", units.join(SYSTEMD_UNIT).display());
    if headless {
        println!(
            "  headless: it starts when you log in; to start it at boot without a login, \
             run `loginctl enable-linger`"
        );
    } else {
        println!("  starts with your desktop session; logs: journalctl --user -u {SYSTEMD_UNIT}");
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn uninstall_login_systemd() -> Result<(), String> {
    let removed = perform_login_steps(&systemd_uninstall_steps(&systemd_units_dir()?), run_systemctl)?;
    report_removed(&removed);
    Ok(())
}

// --- daemon / logs / install-cli -------------------------------------------

/// argv for the host to start a detached Flatpak server: a fresh `flatpak
/// run` in its own session, output appended to `log`. `setsid -f` returns at
/// once, so flatpak-spawn does too, and nothing ties the new sandbox to this
/// one.
pub(crate) fn flatpak_daemon_argv(app_id: &str, args: &[String], log: &str) -> Vec<String> {
    let mut v: Vec<String> = [
        "sh",
        "-c",
        r#"log=$1; shift; exec setsid -f "$@" >>"$log" 2>&1 </dev/null"#,
        "sh",
        log,
        "flatpak",
        "run",
        app_id,
    ]
    .map(String::from)
    .to_vec();
    v.extend(args.iter().cloned());
    v
}

/// Respawn ourselves detached (own session, no tty) minus --daemon, then exit.
fn daemonize() -> Result<(), String> {
    use std::os::unix::process::CommandExt;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let args: Vec<String> = std::env::args().skip(1).filter(|a| a != "--daemon").collect();
    // Inside a Flatpak a forked child can't outlive us: the sandbox is torn
    // down when the process it was started for exits, children and all. So
    // ask the host for a new sandbox instead. It inherits the host session's
    // environment (display included), not ours, which is what a server that
    // may later host the GUI wants anyway.
    if crate::hostspawn::under_flatpak() {
        let app_id = std::env::var("FLATPAK_ID").unwrap_or_else(|_| "com.hutsonlabs.termhut".into());
        let log = data_dir()?.join("daemon.log");
        let argv = flatpak_daemon_argv(&app_id, &args, &log.to_string_lossy());
        // A state file left by a dead server must not read as success below.
        let _ = std::fs::remove_file(state_path()?);
        let status = crate::hostspawn::command(&argv[0])
            .args(&argv[1..])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map_err(|e| e.to_string())?;
        if !status.success() {
            return Err(format!("couldn't start the server on the host ({status})"));
        }
        // Nothing to hold a pid of, so wait for it to answer. Generous: with
        // no desktop portal, GTK start-up sits out a 25s D-Bus timeout.
        for _ in 0..90 {
            std::thread::sleep(std::time::Duration::from_millis(500));
            if let Ok(st) = read_state() {
                if server_answers(&st) {
                    println!("conch web: daemon started (see `conch web status`)");
                    return Ok(());
                }
            }
        }
        return Err(format!(
            "the server didn't come up within 45s; its output is in {}",
            log.display()
        ));
    }
    let mut cmd = std::process::Command::new(exe);
    // Same display-name trick as install_login's plist: the daemon's menu bar
    // name comes from argv[0] if it ever gains the GUI via single-instance.
    cmd.arg0("Conch");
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
    println!("conch web: daemon started (pid {})", child.id());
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

/// What `conch` (or `th`, its pre-27.1 name, kept as a second link forever:
/// crontabs and muscle memory say `th`) on PATH should be for this copy of
/// the app, or None for a dev build out of target/, which must never take it
/// over.
///
/// - macOS: the binary inside the .app, symlinked at /usr/local/bin/conch.
/// - a Linux deb, rpm or Arch package (anything carrying a bundle marker):
///   /usr/bin/conch, symlinked at the same place.
/// - the Flatpak (and so WSL): its binary is only reachable inside the
///   sandbox, so `conch` is a two-line `flatpak run` script instead, in
///   ~/.local/bin — the host's /usr isn't visible from in here, and home is.
enum CliPlan {
    Link { path: PathBuf, exe: PathBuf },
    // Only the Linux Flatpak builds one (cli_plan's cfg(target_os = "linux") arm).
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    Script { path: PathBuf, body: String },
}

/// The CLI's names on PATH, the current one first: `conch`, and `th`, which
/// every release before 27.1 installed and which stays a second link to the
/// same program.
pub const CLI_NAMES: [&str; 2] = ["conch", "th"];
const CLI_DIR: &str = "/usr/local/bin";
const CLI_PATH: &str = "/usr/local/bin/conch";
/// Where releases before the `th` rename put the link.
const LEGACY_CLI_PATH: &str = "/usr/local/bin/hut";
/// First line after the shebang of the Flatpak's scripts: how a later version
/// recognizes one it wrote, to repoint rather than call it foreign. The
/// second is what releases before 27.1 wrote (`th` only).
const SCRIPT_MARK: &str = "# Conch: conch runs the Flatpak";
const LEGACY_SCRIPT_MARK: &str = "# term.hut: th runs the Flatpak";

/// One [`CliPlan`] per name in [`CLI_NAMES`], in that order.
fn cli_plans() -> Option<Vec<CliPlan>> {
    let exe = std::env::current_exe().ok()?;
    #[cfg(target_os = "linux")]
    {
        if crate::hostspawn::under_flatpak() {
            let home = std::env::var("HOME").ok()?;
            let app_id = std::env::var("FLATPAK_ID").unwrap_or_else(|_| "com.hutsonlabs.termhut".into());
            return Some(flatpak_plans(Path::new(&home), &app_id));
        }
        tauri::utils::platform::bundle_type()?;
        return Some(link_plans(Path::new(CLI_DIR), &exe));
    }
    #[cfg(not(target_os = "linux"))]
    {
        exe.to_string_lossy().contains(".app/Contents/MacOS").then(|| link_plans(Path::new(CLI_DIR), &exe))
    }
}

/// `conch` and `th` in `dir`, both links to `exe`.
fn link_plans(dir: &Path, exe: &Path) -> Vec<CliPlan> {
    CLI_NAMES.iter().map(|n| CliPlan::Link { path: dir.join(n), exe: exe.to_path_buf() }).collect()
}

/// `conch` and `th` in ~/.local/bin, both scripts that run the Flatpak.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn flatpak_plans(home: &Path, app_id: &str) -> Vec<CliPlan> {
    let body = format!("#!/bin/sh\n{SCRIPT_MARK}\nexec flatpak run {app_id} \"$@\"\n");
    CLI_NAMES
        .iter()
        .map(|n| CliPlan::Script { path: home.join(".local/bin").join(n), body: body.clone() })
        .collect()
}

/// The plans' states rolled into the one the settings row shows: the
/// `conch` link decides, except that a `th` still to (re)write makes an
/// installed `conch` stale. A `th` that isn't ours (some other tool's) is
/// left alone and doesn't count against it.
fn overall_state(plans: &[CliPlan]) -> (&'static str, Option<String>) {
    let (first, target) = plans[0].state();
    let rest_pending = plans[1..].iter().find(|p| matches!(p.state().0, "stale" | "missing"));
    match (first, rest_pending) {
        ("installed", Some(p)) => ("stale", p.state().1),
        _ => (first, target),
    }
}

impl CliPlan {
    fn path(&self) -> &Path {
        match self {
            CliPlan::Link { path, .. } | CliPlan::Script { path, .. } => path,
        }
    }

    /// installed | stale | missing | foreign, plus where a stale link points.
    fn state(&self) -> (&'static str, Option<String>) {
        match self {
            CliPlan::Link { path, exe } => match std::fs::read_link(path) {
                Ok(t) if &t == exe => ("installed", None),
                Ok(t) => ("stale", Some(t.display().to_string())),
                Err(_) if path.exists() => ("foreign", None),
                Err(_) => ("missing", None),
            },
            CliPlan::Script { path, body } => match std::fs::read_to_string(path) {
                Ok(s) if &s == body => ("installed", None),
                Ok(s) if s.contains(SCRIPT_MARK) || s.contains(LEGACY_SCRIPT_MARK) => ("stale", None),
                Err(_) if std::fs::symlink_metadata(path).is_err() => ("missing", None),
                _ => ("foreign", None),
            },
        }
    }

    /// Put it in place without asking anyone: the boot-time path, and the
    /// first try of the settings button. Leaves a foreign file alone.
    fn write_quietly(&self) -> Result<(), String> {
        let path = self.path();
        match self.state().0 {
            "installed" => return Ok(()),
            "foreign" => return Err(format!("{} exists and isn't Conch's — move it aside first", path.display())),
            _ => {}
        }
        match self {
            CliPlan::Link { exe, .. } => {
                if !path.parent().is_some_and(|d| d.is_dir()) {
                    return Err(format!("no {}", path.parent().unwrap_or(path).display()));
                }
                let _ = std::fs::remove_file(path);
                std::os::unix::fs::symlink(exe, path).map_err(|e| e.to_string())
            }
            CliPlan::Script { body, .. } => {
                use std::os::unix::fs::PermissionsExt;
                if let Some(dir) = path.parent() {
                    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
                }
                let _ = std::fs::remove_file(path);
                std::fs::write(path, body).map_err(|e| e.to_string())?;
                std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
                    .map_err(|e| e.to_string())
            }
        }
    }
}

/// Best-effort, every boot: keep `conch` and `th` on PATH pointing at the
/// installed app (see cli_plans), so installing (or updating) the app is what
/// installs the CLI — nobody should have to know `conch install-cli` exists.
/// A dev build out of target/ never touches them. Never clobbers a file it
/// didn't create, and stays silent on permission failure (/usr/local/bin is
/// root-owned on a fresh Mac and on most Linux installs): the settings button
/// is the loud path that asks for an admin password.
pub fn ensure_cli_symlink() {
    let Some(plans) = cli_plans() else { return };
    if let CliPlan::Link { exe, .. } = &plans[0] {
        retire_legacy_cli_symlink(exe);
    }
    for plan in &plans {
        let _ = plan.write_quietly();
    }
}

/// The CLI used to install itself as `hut`. Leaving that link behind would
/// mean two names for one binary and a stale one the moment the app moves, so
/// every boot retires it — but only when it is a symlink into an .app bundle,
/// i.e. one *we* wrote. Anything else at that path (a real file, a link to
/// something that isn't an app bundle) belongs to someone else and is left
/// exactly as found.
fn retire_legacy_cli_symlink(exe: &Path) {
    let legacy = std::path::Path::new(LEGACY_CLI_PATH);
    let Ok(target) = std::fs::read_link(legacy) else { return };
    let ours = target == exe || target.to_string_lossy().contains(".app/Contents/MacOS");
    if ours {
        let _ = std::fs::remove_file(legacy);
    }
}

/// The settings modal's view of `conch` (and `th` beside it). `state`
/// describes both (overall_state), `path` is where `conch` goes, `also` where
/// `th` does; `can_install` is false for dev builds, which must never take
/// them over (same rule as ensure_cli_symlink).
#[derive(serde::Serialize)]
pub struct CliStatus {
    state: &'static str, // installed | stale | missing | foreign
    path: String,
    also: Vec<String>,
    target: Option<String>, // where a stale link currently points
    can_install: bool,
}

#[tauri::command]
pub fn cli_status() -> CliStatus {
    let Some(plans) = cli_plans() else {
        let also = vec![format!("{CLI_DIR}/th")];
        return CliStatus { state: "missing", path: CLI_PATH.into(), also, target: None, can_install: false };
    };
    let (state, target) = overall_state(&plans);
    let also = plans[1..].iter().map(|p| p.path().display().to_string()).collect();
    CliStatus { state, path: plans[0].path().display().to_string(), also, target, can_install: true }
}

/// Install from the settings modal. Tries the quiet write first and, where
/// /usr/local/bin is missing or root-owned, escalates to one admin prompt
/// (macOS's, or polkit's on Linux) that creates the dir and link in one step.
#[tauri::command]
pub fn cli_install() -> Result<(), String> {
    let plans = cli_plans().ok_or("dev build — only an installed release may own the link")?;
    let CliPlan::Link { path, exe } = &plans[0] else {
        // The Flatpak's scripts live in home. A foreign `th` is someone
        // else's and stays; only `conch`'s failure is the answer.
        let first = plans[0].write_quietly();
        for plan in &plans[1..] {
            let _ = plan.write_quietly();
        }
        return first;
    };
    retire_legacy_cli_symlink(exe);
    let quiet: Vec<Result<(), String>> = plans.iter().map(CliPlan::write_quietly).collect();
    match &quiet[0] {
        Err(e) if plans[0].state().0 == "foreign" => return Err(e.clone()),
        _ if overall_state(&plans).0 == "installed" => return Ok(()),
        _ => {}
    }
    // One admin prompt for every link still to write (never over a foreign
    // `th`). Shell-quote the exe path for the privileged sh.
    let quoted = format!("'{}'", exe.display().to_string().replace('\'', r"'\''"));
    let mut sh = format!("/bin/mkdir -p {CLI_DIR}");
    for plan in plans.iter().filter(|p| p.state().0 != "foreign") {
        sh += &format!(" && /bin/ln -sfn {quoted} {}", plan.path().display());
    }
    escalate(&sh)?;
    match std::fs::read_link(path) {
        Ok(t) if &t == exe => Ok(()),
        _ => Err("install ran but the link didn't appear".into()),
    }
}

/// Run `sh` as root behind the platform's admin prompt.
#[cfg(not(target_os = "linux"))]
fn escalate(sh: &str) -> Result<(), String> {
    // AppleScript-quote the whole command.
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
    Ok(())
}

#[cfg(target_os = "linux")]
fn escalate(sh: &str) -> Result<(), String> {
    let out = std::process::Command::new("pkexec")
        .args(["/bin/sh", "-c", sh])
        .output()
        .map_err(|e| format!("pkexec: {e} — or run: sudo conch install-cli"))?;
    match out.status.code() {
        Some(0) => Ok(()),
        // 126: the prompt was dismissed; 127: no polkit agent to show one.
        Some(126) => Err("admin prompt cancelled".into()),
        Some(127) => Err("no admin prompt available here — run: sudo term-hut install-cli".into()),
        _ => Err(format!("install failed: {}", String::from_utf8_lossy(&out.stderr).trim())),
    }
}

/// `conch install-cli [--path P]`: link P (default /usr/local/bin/conch) to
/// this binary, then `th` beside it (the pre-27.1 name, never over a file
/// that isn't a link) and `kit`.
fn install_cli(path: &str) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    link_cli(Path::new(path), &exe)?;
    let th = Path::new(path).with_file_name("th");
    if th != Path::new(path) {
        if std::fs::symlink_metadata(&th).is_ok_and(|m| !m.file_type().is_symlink()) {
            println!("left alone: {} isn't Conch's", th.display());
        } else if let Err(e) = link_cli(&th, &exe) {
            println!("{e}");
        }
    }
    install_kit_link(path);
    Ok(())
}

/// Point the link at `path` to `exe`, replacing a link that points elsewhere.
fn link_cli(path: &Path, exe: &Path) -> Result<(), String> {
    let shown = path.display();
    match std::fs::read_link(path) {
        Ok(existing) if existing == exe => {
            println!("already installed: {shown}");
            return Ok(());
        }
        Ok(_) => {
            std::fs::remove_file(path).map_err(|e| format!("cannot replace {shown}: {e}"))?;
        }
        Err(_) => {}
    }
    std::os::unix::fs::symlink(exe, path).map_err(|e| format!("cannot symlink {shown}: {e} (try sudo)"))?;
    println!("installed: {shown} -> {}", exe.display());
    Ok(())
}

/// `kit` beside `conch`, pointing at the kit this app bundles (kit.rs). Best
/// effort, and never over a file that isn't a link to some app's kit: a
/// user's own `kit` (devkit's ~/.local/bin wrapper, a dev build) wins.
fn install_kit_link(th: &str) {
    let Some(kit) = crate::kit::locate() else { return };
    let dest = Path::new(th).with_file_name(crate::kit::KIT);
    match kit_link_plan(&dest, &kit) {
        KitLink::Done => println!("already installed: {}", dest.display()),
        KitLink::Foreign => println!("left alone: {} isn't Conch's", dest.display()),
        KitLink::Write => {
            let _ = std::fs::remove_file(&dest);
            match std::os::unix::fs::symlink(&kit, &dest) {
                Ok(()) => println!("installed: {} -> {}", dest.display(), kit.display()),
                Err(e) => println!("cannot symlink {}: {e}", dest.display()),
            }
        }
    }
}

#[derive(Debug, PartialEq)]
enum KitLink {
    Done,
    Write,
    Foreign,
}

/// What to do at `dest` to link it to `kit`: nothing there, or a link into
/// an app's bundle or package (an older install's), is ours to (re)write.
fn kit_link_plan(dest: &Path, kit: &Path) -> KitLink {
    match std::fs::read_link(dest) {
        Ok(t) if t == kit => KitLink::Done,
        Ok(t) => {
            let t = t.to_string_lossy();
            if t.contains(".app/Contents/MacOS/") || t.contains("/lib/conch/") || t.contains("/lib/term-hut/") {
                KitLink::Write
            } else {
                KitLink::Foreign
            }
        }
        Err(_) if std::fs::symlink_metadata(dest).is_ok() => KitLink::Foreign,
        Err(_) => KitLink::Write,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `conch status …` and `conch panes` (the Claude mods' calls, through
    /// claude-mods/shared/conch.ts) reach the pane CLI like the other verbs;
    /// the app's own commands don't.
    #[test]
    fn every_pane_verb_goes_to_th() {
        for v in ["split", "send", "read", "wait", "status", "panes", "api"] {
            assert!(hut_server::ctl::is_verb(v), "{v}");
        }
        for v in ["web", "install-cli", "open", "agent", "remote", "sessions", "--help", "-V", "", "help"] {
            assert!(!hut_server::ctl::is_verb(v), "{v}");
        }
    }

    fn shell(session: &str, project: &str, command: &str, clients: u32) -> hut_core::pty::PaneSession {
        hut_core::pty::PaneSession {
            window: "@1".into(),
            session: session.into(),
            project: project.into(),
            dead: false,
            pid: Some(42),
            activity: None,
            clients,
            command: Some(command.into()),
            title: None,
            cwd: Some("/p".into()),
        }
    }


    #[test]
    fn kit_link_is_written_only_over_nothing_or_an_apps_own() {
        let t = tempfile::tempdir().unwrap();
        let kit = t.path().join("term.hut.app/Contents/MacOS/kit");
        let dest = t.path().join("kit");
        assert_eq!(kit_link_plan(&dest, &kit), KitLink::Write);
        std::os::unix::fs::symlink(&kit, &dest).unwrap();
        assert_eq!(kit_link_plan(&dest, &kit), KitLink::Done);
        std::fs::remove_file(&dest).unwrap();
        std::os::unix::fs::symlink("/Old/term.hut.app/Contents/MacOS/kit", &dest).unwrap();
        assert_eq!(kit_link_plan(&dest, &kit), KitLink::Write);
        std::fs::remove_file(&dest).unwrap();
        std::os::unix::fs::symlink("/Users/me/.local/libexec/kit/kit", &dest).unwrap();
        assert_eq!(kit_link_plan(&dest, &kit), KitLink::Foreign);
        std::fs::remove_file(&dest).unwrap();
        std::fs::write(&dest, "#!/bin/sh\n").unwrap();
        assert_eq!(kit_link_plan(&dest, &kit), KitLink::Foreign);
    }

    /// `conch` and `th` both go on PATH, links to the same binary; an old
    /// install's `th` (pointing at a moved app) is repointed, and a `th`
    /// that isn't a link (some other tool's) is left alone without holding
    /// `conch` back.
    #[test]
    fn conch_and_th_are_both_linked_to_the_app() {
        let t = tempfile::tempdir().unwrap();
        let exe = t.path().join("Conch.app/Contents/MacOS/term-hut");
        let plans = link_plans(t.path(), &exe);
        let paths: Vec<_> = plans.iter().map(|p| p.path().to_path_buf()).collect();
        assert_eq!(paths, [t.path().join("conch"), t.path().join("th")]);
        assert_eq!(overall_state(&plans).0, "missing");

        // An upgrade from 26.x: only `th`, pointing at the old bundle.
        std::os::unix::fs::symlink("/Applications/term.hut.app/Contents/MacOS/term-hut", t.path().join("th")).unwrap();
        plans[0].write_quietly().unwrap();
        assert_eq!(overall_state(&plans).0, "stale", "`conch` alone isn't the whole install");
        plans[1].write_quietly().unwrap();
        assert_eq!(overall_state(&plans).0, "installed");
        for p in &paths {
            assert_eq!(std::fs::read_link(p).unwrap(), exe, "{}", p.display());
        }

        // Someone else's `th`: left alone, and `conch` is still installed.
        std::fs::remove_file(t.path().join("th")).unwrap();
        std::fs::write(t.path().join("th"), "#!/bin/sh\n").unwrap();
        assert!(plans[1].write_quietly().is_err());
        assert_eq!(std::fs::read_to_string(t.path().join("th")).unwrap(), "#!/bin/sh\n");
        assert_eq!(overall_state(&plans).0, "installed");
    }

    /// The Flatpak's two scripts; one an earlier release wrote (`th`, the old
    /// mark) is recognized as ours and rewritten.
    #[test]
    fn the_flatpak_writes_conch_and_th_scripts_and_repoints_an_old_one() {
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("th"), format!("#!/bin/sh\n{LEGACY_SCRIPT_MARK}\nexec flatpak run x \"$@\"\n")).unwrap();
        let plans = flatpak_plans(home.path(), "com.hutsonlabs.termhut");
        assert_eq!(plans[1].state().0, "stale");
        for p in &plans {
            p.write_quietly().unwrap();
        }
        assert_eq!(overall_state(&plans).0, "installed");
        for n in CLI_NAMES {
            let body = std::fs::read_to_string(bin.join(n)).unwrap();
            assert!(body.contains(SCRIPT_MARK) && body.contains("flatpak run com.hutsonlabs.termhut"), "{n}: {body}");
        }
    }

    /// Either name parses the same commands (the binary dispatches on argv[1],
    /// so argv[0] — a `conch` or a `th` link — never decides).
    #[test]
    fn the_cli_parses_under_either_name() {
        for name in CLI_NAMES {
            let cli = Cli::try_parse_from([name, "agent", "run", "--cwd", "/w", "--prompt", "p"]).expect(name);
            assert!(matches!(cli.cmd, Cmd::Agent(_)), "{name}");
            assert!(Cli::try_parse_from([name, "web", "status"]).is_ok(), "{name}");
        }
        let help = Cli::try_parse_from(["th", "--help"]).err().unwrap().to_string();
        assert!(help.contains("Conch") && help.contains("Usage: conch"), "{help}");
    }

    #[test]
    fn the_web_token_survives_the_move_to_the_conch_root() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let old = h.join(".hutsonlabs/term.hut");
        std::fs::create_dir_all(old.join("web")).unwrap();
        std::fs::create_dir_all(old.join("wsl")).unwrap();
        std::fs::create_dir_all(old.join("server")).unwrap();
        std::fs::write(old.join("web/token"), "paired-token\n").unwrap();
        std::fs::write(old.join("web/state.json"), "{}").unwrap();
        std::fs::write(old.join("wsl/serve.log"), "x").unwrap();

        // The daemon's dir is the new one, and it holds the same token: what
        // `conch web` serves and every paired browser and phone presents.
        let dir = data_dir_in(h).unwrap();
        assert_eq!(dir, h.join(".hutsonlabs/conch/web"));
        assert_eq!(load_or_mint_token_at(&dir.join("token")).unwrap(), "paired-token");
        assert!(std::fs::symlink_metadata(&dir).unwrap().is_dir(), "the new path is the real dir");
        assert_eq!(std::fs::read_to_string(h.join(".hutsonlabs/conch/wsl/serve.log")).unwrap(), "x");
        // The old paths still lead there, for a daemon or WSL script from
        // before the update; the old server/ is left to the remote installer.
        assert_eq!(std::fs::read_link(old.join("web")).unwrap(), PathBuf::from("../conch/web"));
        assert_eq!(std::fs::read_to_string(old.join("web/token")).unwrap(), "paired-token\n");
        assert!(old.join("server").is_dir());

        // Again: nothing moves, the token is still the one.
        assert_eq!(load_or_mint_token_at(&data_dir_in(h).unwrap().join("token")).unwrap(), "paired-token");
    }

    #[test]
    fn a_web_dir_already_at_the_conch_root_is_never_replaced() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        for (root, tok) in [(".hutsonlabs/term.hut", "old"), (".hutsonlabs/conch", "new")] {
            std::fs::create_dir_all(h.join(root).join("web")).unwrap();
            std::fs::write(h.join(root).join("web/token"), tok).unwrap();
        }
        tidy_legacy_home(h);
        assert_eq!(std::fs::read_to_string(h.join(".hutsonlabs/conch/web/token")).unwrap(), "new");
        assert_eq!(std::fs::read_to_string(h.join(".hutsonlabs/term.hut/web/token")).unwrap(), "old");
        assert!(std::fs::symlink_metadata(h.join(".hutsonlabs/term.hut/web")).unwrap().is_dir());
    }

    #[test]
    fn legacy_term_hut_dirs_move_under_the_root_once() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        std::fs::create_dir_all(h.join(".term.hut/web")).unwrap();
        std::fs::write(h.join(".term.hut/web/token"), "tok").unwrap();
        std::fs::create_dir_all(h.join(".term.hut/remote")).unwrap();
        std::fs::write(h.join(".term.hut/remote/install-id"), "x").unwrap();
        tidy_legacy_home(h);
        assert_eq!(std::fs::read_to_string(h.join(".hutsonlabs/conch/web/token")).unwrap(), "tok");
        assert!(!h.join(".term.hut").exists());

        // A dir the new root already has is not overwritten, and anything
        // unknown keeps ~/.term.hut.
        std::fs::create_dir_all(h.join(".term.hut/web")).unwrap();
        std::fs::create_dir_all(h.join(".term.hut/peer")).unwrap();
        std::fs::write(h.join(".term.hut/web/token"), "stale").unwrap();
        tidy_legacy_home(h);
        assert_eq!(std::fs::read_to_string(h.join(".hutsonlabs/conch/web/token")).unwrap(), "tok");
        assert!(h.join(".term.hut/peer").is_dir());
    }
    #[test]
    fn sessions_table_pads_columns_and_says_attached() {
        let t = sessions_table(&[shell("hut_sh_a", "proj", "vim", 1), shell("hut_sh_bb", "p", "zsh", 0)]);
        assert_eq!(t[0], "SESSION    PROJECT  COMMAND  PID            CWD");
        assert_eq!(t[1], "hut_sh_a   proj     vim      42   attached  /p");
        assert_eq!(t[2], "hut_sh_bb  p        zsh      42   detached  /p");
        assert_eq!(sessions_table(&[]), ["no shells running"]);
    }

    /// A holder pane's row, as holders.rs lists one.
    #[cfg(desktop)] // hut_server is desktop-only
    fn held(session: &str, project: &str, foreground: Option<&str>, attached: u32) -> hut_core::pty::PaneSession {
        let rec = hut_server::holders::HolderRecord {
            pane: session.into(),
            pid: 7,
            shell_pid: 8,
            version: "1".into(),
            cwd: "/h".into(),
            cmd: vec!["/bin/zsh".into(), "-l".into()],
            started: 1_000,
            attached,
            activity: 2_000,
            status: vec![],
            foreground: foreground.map(String::from),
            socket: Default::default(),
        };
        crate::panes::session_row(&rec, Some(project.into()), false)
    }

    #[cfg(desktop)]
    #[test]
    fn sessions_table_lists_legacy_and_holder_panes_alike() {
        let t = sessions_table(&[
            shell("hut_sh_a", "proj", "vim", 1),
            held("hut_sh_held", "proj", Some("zsh"), 2),
            held("hut_sh_h2", "other", None, 0),
        ]);
        assert_eq!(t[0], "SESSION      PROJECT  COMMAND  PID            CWD");
        assert_eq!(t[1], "hut_sh_a     proj     vim      42   attached  /p");
        // A holder: its foreground program, its shell's pid, attached while
        // any client is.
        assert_eq!(t[2], "hut_sh_held  proj     zsh      8    attached  /h");
        // One whose program the OS wouldn't say: blank, as an old tmux's.
        assert_eq!(t[3], "hut_sh_h2    other             8    detached  /h");
    }

    #[cfg(desktop)]
    #[test]
    fn sessions_targets_reach_holder_panes_by_name_and_project() {
        let list = [shell("hut_sh_a", "x", "zsh", 0), held("hut_sh_h", "x", Some("zsh"), 0), held("hut_sh_i", "y", None, 0)];
        let names = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(sessions_targets(&list, &names(&["hut_sh_i"]), None).unwrap(), ["hut_sh_i"]);
        assert_eq!(sessions_targets(&list, &[], Some("x")).unwrap(), ["hut_sh_a", "hut_sh_h"]);
    }

    #[test]
    fn sessions_targets_by_name_and_project() {
        let list = [shell("hut_sh_a", "x", "zsh", 0), shell("hut_sh_b", "y", "zsh", 0), shell("hut_sh_c", "y", "vim", 1)];
        let names = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(sessions_targets(&list, &names(&["hut_sh_a"]), None).unwrap(), ["hut_sh_a"]);
        assert_eq!(sessions_targets(&list, &names(&["hut_sh_b"]), Some("y")).unwrap(), ["hut_sh_b", "hut_sh_c"]);
        assert!(sessions_targets(&list, &names(&["hut_sh_z"]), None).unwrap_err().contains("hut_sh_z"));
        assert!(sessions_targets(&list, &[], Some("nope")).is_err());
        assert!(sessions_targets(&list, &[], None).is_err());
    }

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

    // --- Flatpak: pids from another sandbox ---------------------------------

    fn state(pid_ns: Option<&str>) -> serde_json::Value {
        let mut st = serde_json::json!({ "pid": 2, "port": 6767 });
        if let Some(ns) = pid_ns {
            st["pidNs"] = serde_json::json!(ns);
        }
        st
    }

    #[test]
    fn liveness_trusts_the_pid_inside_the_same_pid_namespace() {
        let st = state(Some("pid:[4026531836]"));
        assert_eq!(liveness(&st, Some("pid:[4026531836]"), false), Liveness::Pid(2));
    }

    #[test]
    fn liveness_probes_a_server_in_another_pid_namespace() {
        // Every `flatpak run` is its own PID namespace: pid 2 over there is
        // some unrelated process (or nothing) over here.
        let st = state(Some("pid:[4026532001]"));
        assert_eq!(liveness(&st, Some("pid:[4026532002]"), true), Liveness::Probe);
    }

    #[test]
    fn liveness_probes_a_server_that_predates_pid_ns_from_inside_a_sandbox() {
        assert_eq!(liveness(&state(None), Some("pid:[4026532002]"), true), Liveness::Probe);
    }

    #[test]
    fn liveness_keeps_the_pid_where_namespaces_are_unknowable() {
        // macOS: no /proc, one pid space.
        assert_eq!(liveness(&state(None), None, false), Liveness::Pid(2));
    }

    #[test]
    fn server_probe_sees_a_listener_and_not_a_closed_port() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let up = serde_json::json!({ "port": port, "host": "0.0.0.0" });
        assert!(server_answers(&up));
        // Not the freed port: a parallel test can bind it the moment it's
        // dropped. Port 1 (tcpmux) is nobody's in practice.
        let down = serde_json::json!({ "port": 1, "host": "127.0.0.1" });
        assert!(!server_answers(&down));
        assert!(!server_answers(&serde_json::json!({ "port": 0 })));
    }

    #[test]
    fn a_flatpak_daemon_is_a_fresh_sandbox_launched_on_the_host() {
        // Forking inside our sandbox dies with it; the host starts a new one,
        // detached, with the same flags minus --daemon.
        // Its output goes to a log, since nobody is left to read it.
        let args = ["web".to_string(), "--port".into(), "7000".into()];
        assert_eq!(
            flatpak_daemon_argv("com.hutsonlabs.termhut", &args, "/home/u/.hutsonlabs/conch/web/daemon.log"),
            [
                "sh",
                "-c",
                r#"log=$1; shift; exec setsid -f "$@" >>"$log" 2>&1 </dev/null"#,
                "sh",
                "/home/u/.hutsonlabs/conch/web/daemon.log",
                "flatpak",
                "run",
                "com.hutsonlabs.termhut",
                "web",
                "--port",
                "7000"
            ]
        );
    }

    // --- launch at login: the LaunchAgent and the user unit, replacing the old ---

    fn runs(steps: &[LoginStep]) -> Vec<String> {
        steps
            .iter()
            .map(|s| match s {
                LoginStep::Run { argv, must } => format!("{}{}", if *must { "!" } else { "" }, argv.join(" ")),
                LoginStep::Remove(p) => format!("rm {}", p.display()),
                LoginStep::Write(p, _) => format!("write {}", p.display()),
            })
            .collect()
    }

    #[test]
    fn the_launch_agent_is_conchs_and_its_argv0_names_it() {
        let plist = launchd_plist("/Applications/Conch.app/Contents/MacOS/term-hut", &["Conch".into(), "web".into(), "--port".into(), "7000".into()], "/h/l.log");
        assert!(plist.contains("<key>Label</key><string>com.hutsonlabs.conch.web</string>"), "{plist}");
        assert!(plist.contains("<key>Program</key><string>/Applications/Conch.app/Contents/MacOS/term-hut</string>"), "{plist}");
        assert!(plist.contains("<array>\n    <string>Conch</string>\n    <string>web</string>\n    <string>--port</string>"), "{plist}");
        assert!(!plist.contains("termhut"), "{plist}");
    }

    #[test]
    fn installing_the_launch_agent_boots_out_and_deletes_the_old_one_first() {
        let steps = launchd_install_steps(501, Path::new("/h/Library/LaunchAgents"), "<plist/>".into());
        assert_eq!(
            runs(&steps),
            [
                "launchctl bootout gui/501/com.qflow.termhut.web",
                "rm /h/Library/LaunchAgents/com.qflow.termhut.web.plist",
                "write /h/Library/LaunchAgents/com.hutsonlabs.conch.web.plist",
                "launchctl bootout gui/501/com.hutsonlabs.conch.web",
                "!launchctl bootstrap gui/501 /h/Library/LaunchAgents/com.hutsonlabs.conch.web.plist",
            ]
        );
    }

    #[test]
    fn uninstalling_the_launch_agent_removes_both() {
        let steps = launchd_uninstall_steps(501, Path::new("/A"));
        assert_eq!(
            runs(&steps),
            [
                "launchctl bootout gui/501/com.hutsonlabs.conch.web",
                "rm /A/com.hutsonlabs.conch.web.plist",
                "launchctl bootout gui/501/com.qflow.termhut.web",
                "rm /A/com.qflow.termhut.web.plist",
            ]
        );
    }

    #[test]
    fn installing_the_user_unit_disables_and_removes_the_old_one_first() {
        let steps = systemd_install_steps(Path::new("/h/.config/systemd/user"), "[Unit]\n".into());
        assert_eq!(
            runs(&steps),
            [
                "systemctl --user disable --now termhut-web.service",
                "rm /h/.config/systemd/user/termhut-web.service",
                "write /h/.config/systemd/user/conch-web.service",
                "!systemctl --user daemon-reload",
                "!systemctl --user enable conch-web.service",
                "!systemctl --user restart conch-web.service",
            ]
        );
    }

    #[test]
    fn uninstalling_the_user_unit_removes_both() {
        let steps = systemd_uninstall_steps(Path::new("/u"));
        assert_eq!(
            runs(&steps),
            [
                "systemctl --user disable --now conch-web.service",
                "rm /u/conch-web.service",
                "systemctl --user disable --now termhut-web.service",
                "rm /u/termhut-web.service",
                "systemctl --user daemon-reload",
            ]
        );
    }

    /// The plan carried out on real files, with a recording `launchctl`: the
    /// old plist goes, the new one is written, a failed bootout of a label
    /// that isn't loaded doesn't stop the install, and a failed bootstrap does.
    #[test]
    fn a_login_plan_replaces_the_old_file_and_only_a_must_step_fails_it() {
        let dir = tempfile::tempdir().unwrap();
        let agents = dir.path().join("LaunchAgents");
        std::fs::create_dir_all(&agents).unwrap();
        std::fs::write(agents.join("com.qflow.termhut.web.plist"), "old").unwrap();
        let calls = std::sync::Mutex::new(Vec::new());
        let exec = |argv: &[String]| {
            calls.lock().unwrap().push(argv.join(" "));
            if argv[1] == "bootout" { Err("not loaded".to_string()) } else { Ok(()) }
        };
        let removed = perform_login_steps(&launchd_install_steps(7, &agents, "new".into()), exec).unwrap();
        assert_eq!(removed, [agents.join("com.qflow.termhut.web.plist")]);
        assert!(!agents.join("com.qflow.termhut.web.plist").exists());
        assert_eq!(std::fs::read_to_string(agents.join("com.hutsonlabs.conch.web.plist")).unwrap(), "new");
        assert_eq!(calls.lock().unwrap().len(), 3);

        let failing = |argv: &[String]| if argv[1] == "bootstrap" { Err("bootstrap failed: 5".to_string()) } else { Ok(()) };
        assert_eq!(perform_login_steps(&launchd_install_steps(7, &agents, "new".into()), failing).unwrap_err(), "bootstrap failed: 5");

        let removed = perform_login_steps(&launchd_uninstall_steps(7, &agents), |_: &[String]| Ok(())).unwrap();
        assert_eq!(removed, [agents.join("com.hutsonlabs.conch.web.plist")]);
    }

    // --- launch at login on Linux: a systemd user unit -------------------------

    #[test]
    fn systemd_quoting_leaves_plain_words_alone() {
        assert_eq!(systemd_quote("/usr/bin/term-hut"), "/usr/bin/term-hut");
        assert_eq!(systemd_quote("--port"), "--port");
    }

    #[test]
    fn systemd_quoting_protects_spaces_specifiers_and_variables() {
        assert_eq!(systemd_quote("My Projects"), "\"My Projects\"");
        // % is a unit specifier and $ a variable reference in ExecStart.
        assert_eq!(systemd_quote("100%"), "\"100%%\"");
        assert_eq!(systemd_quote("$HOME"), "\"$$HOME\"");
        assert_eq!(systemd_quote(r#"a"b\c"#), r#""a\"b\\c""#);
    }

    #[test]
    fn a_desktop_unit_lives_and_dies_with_the_graphical_session() {
        // The server is also the GUI host (a desktop launch hands its window to
        // it), so it must run on the session's display.
        let unit = systemd_unit(&["/usr/bin/term-hut".into(), "web".into()], false);
        assert!(unit.contains("ExecStart=/usr/bin/term-hut web\n"), "{unit}");
        assert!(unit.contains("PartOf=graphical-session.target"), "{unit}");
        assert!(unit.contains("After=graphical-session.target"), "{unit}");
        assert!(unit.contains("WantedBy=graphical-session.target"), "{unit}");
        assert!(unit.contains("Restart=on-failure"), "{unit}");
    }

    #[test]
    fn a_headless_unit_brings_its_own_display() {
        // GTK won't init without a display, even for a windowless server.
        let unit = systemd_unit(&["/usr/bin/term-hut".into(), "web".into()], true);
        assert!(
            unit.contains("ExecStart=xvfb-run -a -s \"-screen 0 1280x800x24 -nolisten tcp\" /usr/bin/term-hut web\n"),
            "{unit}"
        );
        assert!(unit.contains("WantedBy=default.target"), "{unit}");
        assert!(!unit.contains("graphical-session"), "{unit}");
        assert!(unit.contains("Restart=on-failure"), "{unit}");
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

    // --- no `conch peer` ---
    // Device pairing is gone (owner decision 2026-09-26). `conch peer` is not a
    // subcommand any more: a script still calling it must fail to parse
    // rather than run something that quietly does nothing.

    #[test]
    fn there_is_no_peer_subcommand() {
        for argv in [
            &["th", "peer"][..],
            &["th", "peer", "identity"],
            &["th", "peer", "identity", "--json"],
            &["th", "peer", "offer", "--json", "{}"],
            &["th", "peer", "approve", "--json", "{}"],
        ] {
            assert!(Cli::try_parse_from(argv).is_err(), "{argv:?} parsed");
        }
    }

    // --- no workspace sync listener ---
    // `conch web --sync` opened a WebSocket that nothing dials since pairing's
    // discovery went (coordinator decision 2026-09-26). Its flags are gone:
    // a script still passing one must fail to parse rather than believe a
    // listener is up. `--workspace` still loads and watches the document.

    #[test]
    fn th_web_takes_no_sync_listener_flags() {
        for argv in [
            &["th", "web", "--sync"][..],
            &["th", "web", "--no-sync"],
            &["th", "web", "--sync-port", "6768"],
            &["th", "web", "--workspace", "/tmp/w", "--sync"],
        ] {
            assert!(Cli::try_parse_from(argv).is_err(), "{argv:?} parsed");
        }
        let cli = Cli::try_parse_from(["th", "web", "--workspace", "/tmp/w"]).expect("--workspace parses");
        let Cmd::Web(web) = cli.cmd else { panic!("not `conch web`") };
        assert_eq!(web.opts.workspace.as_deref(), Some("/tmp/w"));
    }

    #[test]
    fn remote_install_and_doctor_take_a_host_and_the_remote_settings() {
        let cli = Cli::try_parse_from([
            "th", "remote", "install", "build-box", "--json",
            "--upload-binary-over-ssh", "--server-dir", "/opt/hut",
        ])
        .expect("parse");
        let Cmd::Remote(RemoteCmd { action: RemoteAction::Install { host, opts, json } }) = cli.cmd else {
            panic!("not remote install");
        };
        assert_eq!((host.as_str(), json), ("build-box", true));
        assert!(opts.upload_binary_over_ssh);
        assert_eq!(opts.server_dir.as_deref(), Some("/opt/hut"));

        let cli = Cli::try_parse_from(["th", "remote", "doctor", "hut@10.1.2.41:2222"]).expect("parse");
        let Cmd::Remote(RemoteCmd { action: RemoteAction::Doctor { host, opts, json } }) = cli.cmd else {
            panic!("not remote doctor");
        };
        assert_eq!((host.as_str(), json), ("hut@10.1.2.41:2222", false));
        assert!(!opts.upload_binary_over_ssh && opts.server_dir.is_none());

        assert!(Cli::try_parse_from(["th", "remote", "doctor"]).is_err(), "a host is required");
        assert!(Cli::try_parse_from(["th", "remote"]).is_err());
    }

    #[test]
    fn control_stop_path_respects_the_base_path() {
        assert_eq!(control_stop_path("/", "abc"), "/__hut/stop?ctl=abc");
        assert_eq!(control_stop_path("", "abc"), "/__hut/stop?ctl=abc");
        assert_eq!(control_stop_path("/hut/", "abc"), "/hut/__hut/stop?ctl=abc");
    }

    // --- `conch <path>` argument extraction ---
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

    /// `conch open notes.md` and `conch notes.md` are the same act, so they have to
    /// produce the same queue — the verb is not a path and must not survive
    /// into it.
    #[test]
    fn the_open_verb_is_dropped_and_its_paths_are_kept() {
        let dir = open_temp("open-verb");
        std::fs::write(dir.join("notes.md"), "x").unwrap();
        let bare = launch_paths_from(&["notes.md".to_string()], &dir);
        let verbed = launch_paths_from(&["open".to_string(), "notes.md".to_string()], &dir);
        assert_eq!(bare, verbed);
        assert_eq!(verbed.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Only the *first* token is the verb. A file called `open` is still a
    /// file everywhere else in the line.
    #[test]
    fn only_a_leading_open_is_a_verb() {
        let dir = open_temp("open-file");
        std::fs::write(dir.join("open"), "x").unwrap();
        let got = launch_paths_from(&["open".to_string(), "open".to_string()], &dir);
        assert_eq!(got.len(), 1, "the second `open` is the file");
        assert!(got[0].ends_with("open"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_file_uri_is_its_path_and_a_link_is_no_path() {
        let dir = open_temp("uri");
        std::fs::write(dir.join("my notes.md"), "x").unwrap();
        let uri = tauri::Url::from_file_path(dir.join("my notes.md")).unwrap().to_string();
        assert!(uri.contains("%20"), "{uri}");
        let got = launch_paths_from(&[uri, "conch://pane/sh_lx2k9a7q3f?line=1".into()], Path::new("/elsewhere"));
        assert_eq!(got, vec![dir.join("my notes.md").to_string_lossy().into_owned()]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_needs_at_least_one_path() {
        assert!(Cli::try_parse_from(["th", "open"]).is_err());
        assert!(Cli::try_parse_from(["th", "open", "a.rs", "b.rs"]).is_ok());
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

    /// `conch .` is a legitimate way to anchor a folder, so directories stay.
    #[test]
    fn a_directory_argument_survives() {
        let dir = open_temp("dot");
        let got = launch_paths_from(&[".".to_string()], &dir);
        assert_eq!(got.len(), 1, "`conch .` anchors the folder");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // --- `conch agent run` ---
    // The cron line in the README is an argv contract: a flag that stops
    // parsing is a nightly job that silently mails a usage error instead of
    // running.

    fn parsed_run(argv: &[&str]) -> AgentRunOpts {
        match Cli::try_parse_from(argv).unwrap_or_else(|e| panic!("{argv:?}: {e}")).cmd {
            Cmd::Agent(AgentCmd { action: AgentAction::Run(o) }) => o,
            _ => panic!("expected `agent run`"),
        }
    }

    #[test]
    fn agent_run_parses_the_readme_cron_line_verbatim() {
        let o = parsed_run(&[
            "th", "agent", "run",
            "--cwd", "/work/term.hut",
            "--prompt-file", "/prompts/nightly-triage.md",
            "--permission-mode", "acceptEdits",
            "--label", "nightly triage",
        ]);
        assert_eq!(o.cwd.as_deref(), Some("/work/term.hut"));
        assert_eq!(o.prompt_file.as_deref(), Some("/prompts/nightly-triage.md"));
        assert_eq!(o.permission_mode.as_deref(), Some("acceptEdits"));
        assert_eq!(o.label.as_deref(), Some("nightly triage"));
        assert!(o.prompt.is_none());
    }

    #[test]
    fn agent_run_parses_every_flag() {
        let o = parsed_run(&[
            "th", "agent", "run",
            "--prompt", "rotate the fixtures",
            "--model", "opus",
            "--effort", "high",
        ]);
        assert_eq!(o.prompt.as_deref(), Some("rotate the fixtures"));
        assert_eq!(o.model.as_deref(), Some("opus"));
        assert_eq!(o.effort.as_deref(), Some("high"));
        assert!(o.resume.is_none());
    }

    #[test]
    fn agent_run_resumes_a_session() {
        let o = parsed_run(&[
            "th", "agent", "run",
            "--resume", "0f3c9a2e-5b1d-4e8a-9c7f-2a6b8d4e1f00",
            "--prompt", "carry on with the migration",
        ]);
        assert_eq!(o.resume.as_deref(), Some("0f3c9a2e-5b1d-4e8a-9c7f-2a6b8d4e1f00"));
        assert_eq!(o.prompt.as_deref(), Some("carry on with the migration"));
        // A resumed session still needs its next turn: no prompt, no parse.
        assert!(Cli::try_parse_from(["th", "agent", "run", "--resume", "s1"]).is_err());
        assert!(Cli::try_parse_from(["th", "agent", "run", "--prompt", "p", "--resume"]).is_err(), "--resume takes an id");
        let help = match Cli::try_parse_from(["th", "agent", "run", "--help"]) {
            Err(e) => e.to_string(),
            Ok(_) => panic!("--help parsed"),
        };
        assert!(help.contains("--resume <SESSION_ID>"), "{help}");
    }

    #[test]
    fn agent_run_requires_exactly_one_prompt_source() {
        // Neither: an agent with no opening turn would sit idle forever.
        assert!(Cli::try_parse_from(["th", "agent", "run"]).is_err());
        // Both: ambiguous — refuse rather than pick one.
        assert!(Cli::try_parse_from([
            "th", "agent", "run", "--prompt", "a", "--prompt-file", "b"
        ])
        .is_err());
        // The error clap prints must name the flags so a cron author can act.
        let err = Cli::try_parse_from(["th", "agent", "run"])
            .err()
            .expect("must not parse")
            .to_string();
        assert!(err.contains("--prompt"), "unhelpful error: {err}");
    }

    #[test]
    fn agent_needs_a_subcommand() {
        assert!(Cli::try_parse_from(["th", "agent"]).is_err());
    }

    #[test]
    fn the_spawn_report_is_exactly_the_mockup_shape() {
        // 04-unattended.html, character for character (middle dots, the em
        // dash) — any drift here is a mockup that lied.
        let [l1, l2] = spawn_report("ag_m1kv38q2h4", 4821, ".conch");
        assert_eq!(l1, "ag_m1kv38q2h4 · spawned · pid 4821 · ~/.conch/agents/ag_m1kv38q2h4/");
        assert_eq!(l2, "✓ detached — it keeps running after this shell exits");
    }

    // A scratch $HOME plus the runner that pins the spawn script to it.
    fn agent_temp_home(tag: &str) -> PathBuf {
        let h = std::env::temp_dir().join(format!(
            "hut_cli_agent_{tag}_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&h).unwrap();
        h
    }

    fn home_runner(home: &Path) -> impl FnOnce(&str) -> Result<(String, String), String> + '_ {
        move |script: &str| {
            let out = std::process::Command::new("/bin/sh")
                .arg("-c")
                .arg(script)
                .env("HOME", home)
                .output()
                .map_err(|e| e.to_string())?;
            Ok((
                String::from_utf8_lossy(&out.stdout).into_owned(),
                String::from_utf8_lossy(&out.stderr).into_owned(),
            ))
        }
    }

    // A claude stand-in that echoes each stdin line to stdout *unbuffered*
    // (sh `read`/`printf` flush per line, where /bin/cat would block-buffer
    // and hold the line hostage until an EOF that never comes).
    fn stub_claude(home: &Path) -> String {
        let p = home.join("claude-stub");
        std::fs::write(&p, "#!/bin/sh\nwhile IFS= read -r l; do printf '%s\\n' \"$l\"; done\n")
            .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        p.to_string_lossy().into_owned()
    }

    /// `--resume` reaches claude's argv as `--resume <id>`: the stub prints
    /// its arguments before echoing its stdin.
    #[test]
    fn agent_run_passes_resume_to_claude() {
        let home = agent_temp_home("resume");
        let opts = AgentRunOpts {
            cwd: Some("/".into()),
            prompt: Some("carry on".into()),
            prompt_file: None,
            label: None,
            permission_mode: None,
            model: None,
            effort: None,
            resume: Some("sess-42".into()),
        };
        let stub = home.join("claude-argv-stub");
        std::fs::write(&stub, "#!/bin/sh\nprintf 'ARGV %s\\n' \"$*\"\nwhile IFS= read -r l; do printf '%s\\n' \"$l\"; done\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();
        let (id, pid) =
            agent_run_at(&opts, &home, &stub.to_string_lossy(), "cron", home_runner(&home)).expect("spawn");
        let out = home.join(".conch/agents").join(&id).join("out.ndjson");
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let mut seen = String::new();
        while std::time::Instant::now() < deadline {
            seen = std::fs::read_to_string(&out).unwrap_or_default();
            if seen.lines().count() >= 2 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        unsafe { libc::kill(pid as i32, libc::SIGKILL) };
        let _ = std::fs::remove_dir_all(&home);
        let argv = seen.lines().next().unwrap_or_default();
        assert!(argv.starts_with("ARGV ") && argv.contains(" --resume sess-42"), "{seen}");
        assert!(seen.contains("carry on"), "the prompt is the resumed session's next turn: {seen}");
    }

    #[test]
    fn agent_run_spawns_detached_and_delivers_the_prompt() {
        // End to end under a scratch HOME, with a stub standing in for
        // claude: it reads the FIFO and appends to out.ndjson, so the
        // delivered prompt becoming visible there proves the whole path —
        // spawn, FIFO, delivery — without the real CLI.
        let home = agent_temp_home("spawn");
        let opts = AgentRunOpts {
            cwd: Some("/".into()),
            prompt: Some("rotate the staging fixtures".into()),
            prompt_file: None,
            label: Some("fixtures".into()),
            permission_mode: Some("acceptEdits".into()),
            model: None,
            effort: None,
            resume: None,
        };
        let stub = stub_claude(&home);
        let (id, pid) =
            agent_run_at(&opts, &home, &stub, "cron", home_runner(&home)).expect("spawn");
        let d = home.join(".conch/agents").join(&id);
        assert!(d.is_dir(), "agent dir must exist for any device to discover");
        // The CLI process (this test) did not exit, but the runner closure
        // has: the agent must be alive on its own.
        assert_eq!(unsafe { libc::kill(pid as i32, 0) }, 0, "agent must be running detached");
        // The opening prompt must reach the agent: cat echoes it to
        // out.ndjson within a moment.
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        let mut seen = String::new();
        while std::time::Instant::now() < deadline {
            seen = std::fs::read_to_string(d.join("out.ndjson")).unwrap_or_default();
            if !seen.is_empty() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        unsafe { libc::kill(pid as i32, libc::SIGKILL) };
        // Provenance the CLI passed must land in the spawn-time meta (#24).
        let meta = std::fs::read_to_string(d.join("meta.jsonl")).unwrap_or_default();
        let _ = std::fs::remove_dir_all(&home);
        assert!(
            meta.contains(r#""started_by":"cron""#),
            "CLI-detected provenance must be written at spawn: {meta}"
        );
        let turn: serde_json::Value =
            serde_json::from_str(seen.lines().next().unwrap_or_else(|| {
                panic!("prompt never reached the agent's stdin; out.ndjson empty")
            }))
            .expect("delivered prompt must be one NDJSON line");
        assert_eq!(turn["type"], "user");
        assert_eq!(turn["message"]["content"], "rotate the staging fixtures");
        assert!(
            turn.get("origin").is_none(),
            "an unattended prompt must not claim a human origin"
        );
    }

    #[test]
    fn agent_run_reads_the_prompt_file_and_rejects_a_missing_one() {
        let home = agent_temp_home("pfile");
        let pf = home.join("nightly.md");
        std::fs::write(&pf, "triage the failures\n").unwrap();
        let opts = AgentRunOpts {
            cwd: Some("/".into()),
            prompt: None,
            prompt_file: Some(pf.to_string_lossy().into_owned()),
            label: None,
            permission_mode: None,
            model: None,
            effort: None,
            resume: None,
        };
        let stub = stub_claude(&home);
        let (id, pid) =
            agent_run_at(&opts, &home, &stub, "user", home_runner(&home)).expect("spawn");
        unsafe { libc::kill(pid as i32, libc::SIGKILL) };
        assert!(home.join(".conch/agents").join(&id).is_dir());

        // A missing file must fail before anything spawns — cron's mail is
        // the only place the error can land.
        let missing = AgentRunOpts {
            prompt_file: Some(home.join("nope.md").to_string_lossy().into_owned()),
            prompt: None,
            cwd: Some("/".into()),
            label: None,
            permission_mode: None,
            model: None,
            effort: None,
            resume: None,
        };
        let err = agent_run_at(&missing, &home, "/bin/cat", "user", |_| {
            panic!("nothing may spawn when the prompt file is unreadable")
        })
        .unwrap_err();
        let _ = std::fs::remove_dir_all(&home);
        assert!(err.contains("nope.md"), "error must name the file: {err}");
    }

    // --- cron/user detection (#24) ---
    // The pure seam behind started_by_now: (any_tty, term_set, cron_env).

    #[test]
    fn a_cron_environment_reads_as_cron() {
        // No controlling TTY, no TERM — exactly what vixie/cronie children see.
        assert_eq!(detect_started_by(false, false, false), "cron");
    }

    #[test]
    fn an_interactive_shell_reads_as_user() {
        assert_eq!(detect_started_by(true, true, false), "user");
    }

    #[test]
    fn ties_break_toward_user() {
        // nohup'd / fully-redirected by a person: no TTY but TERM survives.
        assert_eq!(detect_started_by(false, true, false), "user");
        // A TTY with a stripped environment is still a person at a terminal.
        assert_eq!(detect_started_by(true, false, false), "user");
    }

    #[test]
    fn an_explicit_cron_marker_wins_outright() {
        // A wrapper that exports CRON=1 is believed even from a TTY-ish env
        // (e.g. a scheduler running jobs under a pty).
        assert_eq!(detect_started_by(true, true, true), "cron");
    }

    #[test]
    fn agent_run_rejects_a_missing_cwd_before_spawning() {
        let home = agent_temp_home("badcwd");
        let opts = AgentRunOpts {
            cwd: Some(home.join("gone").to_string_lossy().into_owned()),
            prompt: Some("x".into()),
            prompt_file: None,
            label: None,
            permission_mode: None,
            model: None,
            effort: None,
            resume: None,
        };
        let err = agent_run_at(&opts, &home, "/bin/cat", "user", |_| {
            panic!("nothing may spawn into a cwd that does not exist")
        })
        .unwrap_err();
        let _ = std::fs::remove_dir_all(&home);
        assert!(err.contains("--cwd"), "error must name the flag: {err}");
    }
}
