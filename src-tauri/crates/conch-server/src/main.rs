// conch-server (the conch-server crate): the resident remote server Conch runs on SSH hosts,
// mirroring Zed's remote server (docs/plans/remote-server.md).
//
// The client installs it at ~/.hutsonlabs/conch/server/conch-server-{channel}-{version}
// (releases through 26.12.15 named it hut-server-{channel}-{version}) and
// reaches it through `proxy`, which each connection spawns: a fresh connect
// starts a `run` daemon for the identifier, `--reconnect` reattaches to the
// one already running, and `status` says whether one runs and whom it
// serves. The daemon owns the project state (fs, search, git,
// watch, lsp, agents via hut-core) and outlives dropped connections
// until it has been idle for 10 minutes. `version` lets the installer check
// for the exact version match Zed requires. `hold` runs one shell's holder
// (hold.rs), which outlives the daemon and any connection; `attach` bridges
// stdio to one (attach.rs), and `holders` lists them (or prints one's
// screen). `th` is the pane control agents on the host use (ctl.rs), also
// run as `th …` through a link named `th`. `tailnet on|off|status` is the
// opt-in tailnet listener's setting (tailnet/mod.rs). `service install|
// uninstall|status` keeps the daemon running across reboots (service.rs).
// `identity [--json]` prints the server's identity key and direct address
// (identity.rs). `doctor [--json] [--fix]` checks the service, the log, the
// direct port and the identity, and fixes only the service (doctor.rs).
// `direct on|off|status` is the opt-in direct listener's setting (direct/mod.rs).
// `link <device-key>` lets the Conch app on this same machine in, served by a
// LaunchAgent from then on, and `unlink` undoes it (link.rs, agent.rs).

use clap::{Parser, Subcommand};
use std::ffi::OsString;
use std::path::PathBuf;
use std::process::ExitCode;

#[derive(Parser)]
#[command(name = "conch-server", bin_name = "conch-server", about = "Conch remote server")]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

/// Zed's subcommand surface, flag for flag.
#[derive(Subcommand)]
enum Cmd {
    /// Run the daemon, serving clients over the three Unix sockets.
    Run {
        /// Service mode (service.rs): never exit for want of a connection.
        #[arg(long)]
        service: bool,
        #[arg(long)]
        log_file: PathBuf,
        #[arg(long)]
        pid_file: PathBuf,
        #[arg(long)]
        stdin_socket: PathBuf,
        #[arg(long)]
        stdout_socket: PathBuf,
        #[arg(long)]
        stderr_socket: PathBuf,
    },
    /// Bridge this process's stdio to the daemon for `identifier`.
    Proxy {
        #[arg(long)]
        identifier: String,
        /// Attach to the running daemon instead of starting a fresh one.
        #[arg(long)]
        reconnect: bool,
        /// The client's attempt number, increasing with every proxy it
        /// starts: the daemon refuses one lower than it last accepted (an
        /// attempt the client already gave up on).
        #[arg(long, default_value_t = 0)]
        generation: u64,
        /// The client's id (up to 16 hex digits), random per client: a
        /// fresh connect leaves a live daemon alone whose last accepted
        /// attempt is a newer one of the same client.
        #[arg(long, value_parser = conch_server::attempt::parse_client, default_value = "0")]
        client: u64,
        /// An explicit Restart server: replace the running daemon even
        /// while it holds other clients' sessions (a fresh connect alone
        /// attaches to such a daemon). A stray of an older attempt still
        /// leaves it alone.
        #[arg(long, conflicts_with = "reconnect")]
        replace: bool,
    },
    /// Say whether the daemon for `identifier` is running, its pid, and the
    /// clients it holds a session for.
    Status {
        #[arg(long)]
        identifier: String,
        /// Print a JSON object instead of a line of text.
        #[arg(long)]
        json: bool,
    },
    /// Hold one shell: own its PTY, keep its numbered output and screen,
    /// and serve holder protocol v1 on `holders/<pane>.sock` until it exits.
    Hold {
        /// The pane id: names the socket and is the shell's `HUT_PANE`.
        #[arg(long)]
        pane: String,
        #[arg(long)]
        cwd: PathBuf,
        /// Extra environment for the shell, `K=V`; repeatable.
        #[arg(long = "env", value_parser = parse_env)]
        env: Vec<(OsString, OsString)>,
        #[arg(long, default_value_t = 80)]
        cols: u16,
        #[arg(long, default_value_t = 24)]
        rows: u16,
        /// Output bytes kept for reattaching; older ones become a gap.
        #[arg(long, default_value_t = conch_server::hold::DEFAULT_BUFFER)]
        buffer: usize,
        /// How long to stay after the shell exits, for a reader on its way.
        #[arg(long, default_value_t = conch_server::hold::DEFAULT_LINGER.as_millis() as u64)]
        linger_ms: u64,
        /// The holders dir, instead of the host's (tests, and spawners that
        /// already resolved it).
        #[arg(long, hide = true)]
        dir: Option<PathBuf>,
        /// The shell is a login shell (`<shell>` or `<shell> -l`): start it
        /// with term.hut's OSC 133 / OSC 7 shell integration (zsh, bash,
        /// fish), its scripts written in the app dir (`~/.conch`). Any other
        /// argv starts as given.
        #[arg(long)]
        shell_integration: bool,
        /// The shell and its arguments; `$SHELL` if none.
        #[arg(last = true)]
        argv: Vec<OsString>,
    },
    /// Bridge this terminal (or any stdio) to pane <PANE>'s holder: paint
    /// its screen, then pass keys in and output out until the shell exits.
    /// Type `~.` after Enter to detach (when stdin is a terminal). Exits 0
    /// when the shell exits, 1 when detached or stdio closed (the shell
    /// keeps running), 80 if the pane has no holder, 81 if the holder went
    /// away, 82 on a protocol mismatch.
    Attach {
        pane: String,
        /// Reattach from this output offset, replaying exactly what was
        /// missed (a snapshot if it has fallen out), instead of painting
        /// the screen.
        #[arg(long)]
        from_seq: Option<u64>,
        /// The detach key's escape character, or `none`.
        #[arg(long, short = 'e', default_value = "~", value_parser = parse_escape)]
        escape: Escape,
        /// Mark each jump in the output stream with `ESC ] 7707 ; seq=N BEL`,
        /// so a byte-counting client knows the seq to reattach from.
        #[arg(long)]
        seq_marks: bool,
        #[arg(long, hide = true)]
        dir: Option<PathBuf>,
    },
    /// List live holders: pane, pid, version, attached clients, age, cwd,
    /// command.
    Holders {
        /// Print a JSON array of records instead of a table.
        #[arg(long)]
        json: bool,
        /// Print pane <PANE>'s screen as plain text instead (read only:
        /// nothing attaches to or writes to the pane).
        #[arg(long, value_name = "PANE")]
        screen: Option<String>,
        /// With --screen: up to this many lines from above the screen too.
        #[arg(long, default_value_t = 0, requires = "screen")]
        history: u32,
        #[arg(long, hide = true)]
        dir: Option<PathBuf>,
    },
    /// Drive panes from a shell in one: `conch split|send|read|wait`
    /// (ctl.rs), through the daemon's ctl.sock when one runs.
    #[command(disable_help_flag = true)]
    Conch {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<OsString>,
    },
    /// `conch`'s name before 27.1, kept.
    #[command(disable_help_flag = true, hide = true)]
    Th {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<OsString>,
    },
    /// Run the kit this server carries: `conch-server kit install --profile
    /// generic` sets it up on this host; the daemon then keeps it current.
    #[command(disable_help_flag = true)]
    Kit {
        #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
        args: Vec<OsString>,
    },
    /// The opt-in tailnet listener (`remote.tailnet`, off by default):
    /// turn it on or off, or say what it would listen on and whom it would
    /// admit. A running daemon picks a change up within a second.
    Tailnet {
        #[command(subcommand)]
        cmd: TailnetCmd,
        /// Print a JSON object instead of a line of text.
        #[arg(long, global = true)]
        json: bool,
    },
    /// The direct listener (`remote.direct`, off by default): TLS 1.3 with
    /// X25519MLKEM768 only, on all interfaces, admitting only the devices in
    /// `authorized_devices`. A running daemon picks a change up within a second.
    Direct {
        #[command(subcommand)]
        cmd: DirectCmd,
        /// Print a JSON object instead of a line of text.
        #[arg(long, global = true)]
        json: bool,
    },
    /// Let the Conch app on this machine use it as "This Mac": admit the
    /// app's device key, listen on loopback only (unless `direct` is already
    /// on), and keep the server running from now on, as a LaunchAgent of this
    /// account. `unlink` undoes it. Not on a Mac, it serves until interrupted.
    Link {
        /// The app's public key, as `ed25519:<base64>`.
        public_key: String,
        /// A name for the app in `devices list`.
        #[arg(long, default_value = conch_server::link::DEFAULT_LABEL)]
        label: String,
        /// The TCP port (default 7488, or the one set before).
        #[arg(long, value_parser = clap::value_parser!(u16).range(1..))]
        port: Option<u16>,
        /// Serve here until interrupted, installing nothing.
        #[arg(long)]
        foreground: bool,
        /// Only set it up: don't serve.
        #[arg(long, conflicts_with = "foreground")]
        no_run: bool,
        /// Also leave the identity in this file, where the app that showed the
        /// command picks it up, so there is nothing to paste.
        #[arg(long)]
        to: Option<std::path::PathBuf>,
    },
    /// Undo `link`: stop This Mac's server, remove its LaunchAgent, and shut
    /// the app out. Shells that are running stay.
    Unlink,
    /// Keep the server running across reboots, as the account (run it via
    /// sudo): `install --identifier <id>`, `uninstall`, `status`.
    Service {
        #[command(subcommand)]
        cmd: ServiceCmd,
    },
    /// Print this server's identity: its public key, fingerprint, interface
    /// addresses and direct port. The key is made on first use.
    Identity {
        /// Print a JSON object (hut-proto's IdentityInfo) instead of lines of text.
        #[arg(long)]
        json: bool,
    },
    /// The devices admitted to this account (`authorized_devices` in the data
    /// dir): `add <public-key>`, `list`, `revoke <fingerprint>`.
    Devices {
        #[command(subcommand)]
        cmd: DevicesCmd,
    },
    /// Check this host's server: service status, the daemon's last log
    /// lines, the direct port's bind state, and the identity key. Exit 0 when
    /// all pass. `--fix` may start a stopped service, restart a wedged one,
    /// or reinstall this same version; it never changes the identity or the
    /// devices.
    Doctor {
        /// Print one JSON object instead of a line per check.
        #[arg(long)]
        json: bool,
        /// Apply the allowed fixes, then check again.
        #[arg(long)]
        fix: bool,
        /// Log lines to show.
        #[arg(long, default_value_t = conch_server::doctor::DEFAULT_LINES)]
        lines: usize,
        /// The daemon identifier: finds the log when no service is installed,
        /// and is what a reinstall installs.
        #[arg(long)]
        identifier: Option<String>,
    },
    /// Print the server version and exit.
    Version,
}

fn main() -> ExitCode {
    // `conch-server __disclaim <prog> …` (disclaim.rs): exec'd, never returns.
    conch_server::disclaim::maybe_exec_trampoline();
    // Run through a link named `conch` (or `th`, its old name): the verbs are its.
    let mut argv = std::env::args_os();
    let name = argv.next();
    let name = name.as_deref().map(std::path::Path::new).and_then(|p| p.file_name());
    if let Some(n) = name.filter(|n| conch_server::ctl::CLI_NAMES.iter().any(|c| *n == std::ffi::OsStr::new(c))) {
        return conch_server::ctl::main_from(std::iter::once(n.to_os_string()).chain(argv));
    }
    match Cli::parse().cmd {
        Cmd::Th { args } | Cmd::Conch { args } => {
            conch_server::ctl::main_from(std::iter::once("conch".into()).chain(args))
        }
        Cmd::Kit { args } => conch_server::kit::cli(args),
        Cmd::Hold { pane, cwd, env, cols, rows, buffer, linger_ms, dir, shell_integration, argv } => {
            let linger = std::time::Duration::from_millis(linger_ms);
            conch_server::hold::run(conch_server::hold::HoldArgs {
                pane,
                cwd,
                env,
                argv,
                cols,
                rows,
                buffer,
                linger,
                dir,
                shell_integration,
            })
        }
        Cmd::Attach { pane, from_seq, escape, seq_marks, dir } => {
            conch_server::attach::run(conch_server::attach::AttachArgs { pane, from_seq, escape: escape.0, seq_marks, dir })
        }
        Cmd::Holders { screen: Some(pane), history, dir, .. } => conch_server::attach::print_screen(dir, &pane, history),
        Cmd::Holders { json, dir, .. } => conch_server::attach::list(dir, json),
        Cmd::Tailnet { cmd, json } => {
            let cmd = match cmd {
                TailnetCmd::On { port } => conch_server::tailnet::Command::On { port },
                TailnetCmd::Off => conch_server::tailnet::Command::Off,
                TailnetCmd::Status => conch_server::tailnet::Command::Status,
            };
            conch_server::tailnet::cli(cmd, json)
        }
        Cmd::Direct { cmd, json } => {
            let cmd = match cmd {
                DirectCmd::On { port } => conch_server::direct::Command::On { port },
                DirectCmd::Off => conch_server::direct::Command::Off,
                DirectCmd::Status => conch_server::direct::Command::Status,
            };
            conch_server::direct::cli(cmd, json)
        }
        Cmd::Link { public_key, label, port, foreground, no_run, to } => {
            use conch_server::link::{cli, Serve};
            let serve = match (no_run, foreground || !cfg!(target_os = "macos")) {
                (true, _) => Serve::Nobody,
                (false, true) => Serve::Here,
                (false, false) => Serve::Agent,
            };
            cli(&public_key, &label, port, serve, to.as_deref())
        }
        Cmd::Unlink => conch_server::link::unlink_cli(),
        Cmd::Service { cmd } => conch_server::service::cli(match cmd {
            ServiceCmd::Install { identifier } => conch_server::service::install(&identifier),
            ServiceCmd::Uninstall => conch_server::service::uninstall(),
            ServiceCmd::Status => conch_server::service::status(),
        }),
        Cmd::Identity { json } => conch_server::identity::cli(json),
        Cmd::Devices { cmd } => conch_server::devices::cli(match cmd {
            DevicesCmd::Add { public_key, label, how } => conch_server::devices::Command::Add { key: public_key, label, how },
            DevicesCmd::List { json } => conch_server::devices::Command::List { json },
            DevicesCmd::Revoke { fingerprint } => conch_server::devices::Command::Revoke { fingerprint },
        }),
        Cmd::Doctor { json, fix, lines, identifier } => conch_server::doctor::cli(json, fix, lines, identifier),
        Cmd::Version => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Cmd::Run { log_file, pid_file, stdin_socket, stdout_socket, stderr_socket, service } => {
            conch_server::daemon::run(conch_server::daemon::RunArgs {
                log_file,
                pid_file,
                stdin_socket,
                stdout_socket,
                stderr_socket,
                service,
            })
        }
        Cmd::Status { identifier, json } => conch_server::status::run(&identifier, json),
        Cmd::Proxy { identifier, reconnect, generation, client, replace } => {
            let mode = match (reconnect, replace) {
                (true, _) => conch_server::proxy::Mode::Reconnect,
                (false, true) => conch_server::proxy::Mode::Replace,
                (false, false) => conch_server::proxy::Mode::Fresh,
            };
            conch_server::proxy::run(&identifier, mode, conch_server::opener::Attempt { generation, client, fresh: !reconnect })
        }
    }
}

#[derive(Subcommand)]
enum ServiceCmd {
    /// Install the service for this account, serving `--identifier`'s daemon.
    /// Run it through sudo; it writes a systemd --user unit and enables
    /// lingering (Linux), or a LaunchDaemon with UserName (macOS).
    Install {
        /// The daemon identifier the app connects to (one per host account and version).
        #[arg(long)]
        identifier: String,
    },
    /// Stop and remove the service. Lingering and the data stay.
    Uninstall,
    /// Say whether the service is installed, enabled and running.
    Status,
}

#[derive(Subcommand)]
enum DevicesCmd {
    /// Admit a device by its public key (`ed25519:<base64>`).
    Add {
        /// The device's public key, as `ed25519:<base64>`.
        public_key: String,
        /// A name for the device (default "device"); may hold spaces.
        #[arg(long)]
        label: Option<String>,
        /// How the device proves itself: KEY (default) or PASSWORD.
        #[arg(long, default_value = "KEY")]
        how: String,
    },
    /// List the admitted devices.
    List {
        /// Print a JSON object ({"devices": [...]}) instead of lines of text.
        #[arg(long)]
        json: bool,
    },
    /// Revoke the device with this fingerprint (`ed25519:SHA256:<base64>`).
    Revoke { fingerprint: String },
}

#[derive(Subcommand)]
enum DirectCmd {
    /// Listen on all interfaces at the direct port (default 7488, or the one set before).
    On {
        /// The TCP port.
        #[arg(long, value_parser = clap::value_parser!(u16).range(1..))]
        port: Option<u16>,
    },
    /// Stop listening, and close every direct connection.
    Off,
    /// The setting and the port it would listen on.
    Status,
}

#[derive(Subcommand)]
enum TailnetCmd {
    /// Listen on this host's tailnet addresses, admitting only its owner.
    On {
        /// The TCP port (default 7488, or the one set before).
        #[arg(long, value_parser = clap::value_parser!(u16).range(1..))]
        port: Option<u16>,
    },
    /// Stop listening, and close every tailnet connection.
    Off,
    /// The setting, this host's tailnet addresses, and its owner.
    Status,
}

/// `K=V` for `hold --env`.
fn parse_env(s: &str) -> Result<(OsString, OsString), String> {
    match s.split_once('=') {
        Some((k, v)) if !k.is_empty() => Ok((k.into(), v.into())),
        _ => Err(format!("expected K=V, got {s:?}")),
    }
}

/// `attach --escape`: one ASCII character, or `none`.
#[derive(Clone)]
struct Escape(Option<u8>);

fn parse_escape(s: &str) -> Result<Escape, String> {
    match s.as_bytes() {
        b"none" => Ok(Escape(None)),
        [c] if c.is_ascii() => Ok(Escape(Some(*c))),
        _ => Err(format!("expected one character or `none`, got {s:?}")),
    }
}
