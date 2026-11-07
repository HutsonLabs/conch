// hut-server: the resident remote server term.hut runs on SSH hosts,
// mirroring Zed's remote server (docs/plans/remote-server.md).
//
// The client installs it at ~/.hut_server/hut-server-{channel}-{version} and
// reaches it through `proxy`, which each connection spawns: a fresh connect
// starts a `run` daemon for the identifier, `--reconnect` reattaches to the
// one already running. The daemon owns the project state (fs, search, git,
// watch, lsp, agents via hut-core) and outlives dropped connections
// until it has been idle for 10 minutes. `version` lets the installer check
// for the exact version match Zed requires. `hold` runs one shell's holder
// (hold.rs), which outlives the daemon and any connection.

use clap::{Parser, Subcommand};
use std::ffi::OsString;
use std::path::PathBuf;
use std::process::ExitCode;

#[derive(Parser)]
#[command(name = "hut-server", bin_name = "hut-server", about = "term.hut remote server")]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

/// Zed's subcommand surface, flag for flag.
#[derive(Subcommand)]
enum Cmd {
    /// Run the daemon, serving clients over the three Unix sockets.
    Run {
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
        #[arg(long, value_parser = hut_server::attempt::parse_client, default_value = "0")]
        client: u64,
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
        #[arg(long, default_value_t = hut_server::hold::DEFAULT_BUFFER)]
        buffer: usize,
        /// How long to stay after the shell exits, for a reader on its way.
        #[arg(long, default_value_t = hut_server::hold::DEFAULT_LINGER.as_millis() as u64)]
        linger_ms: u64,
        /// The holders dir, instead of the host's (tests, and spawners that
        /// already resolved it).
        #[arg(long, hide = true)]
        dir: Option<PathBuf>,
        /// The shell and its arguments; `$SHELL` if none.
        #[arg(last = true)]
        argv: Vec<OsString>,
    },
    /// Print the server version and exit.
    Version,
    /// Claude Code's PermissionRequest hook (hut_core::notch): the request on
    /// stdin goes to the notch of every term.hut attached to this host, and
    /// the first answer is printed. Run through ~/.term-hut/bin/hut-hook.
    #[command(hide = true)]
    Hook,
    /// A pane's OSC 9/777/99 tap (hut_core::osc_tap): tmux's pipe-pane runs
    /// it on the pane's output, through ~/.term-hut/bin/hut-tap.
    #[command(name = "osc-tap", hide = true)]
    OscTap {
        /// The pane's tty (`#{pane_tty}`).
        tty: String,
    },
}

fn main() -> ExitCode {
    match Cli::parse().cmd {
        Cmd::OscTap { tty } => ExitCode::from(hut_core::osc_tap::main(Some(tty)) as u8),
        Cmd::Hook => {
            let mut input = String::new();
            let _ = std::io::Read::read_to_string(&mut std::io::stdin(), &mut input);
            let home = std::env::home_dir().unwrap_or_default();
            if let Some(out) = hut_core::notch::run_hook(&home, &input) {
                println!("{out}");
            }
            ExitCode::SUCCESS
        }
        Cmd::Hold { pane, cwd, env, cols, rows, buffer, linger_ms, dir, argv } => {
            let linger = std::time::Duration::from_millis(linger_ms);
            hut_server::hold::run(hut_server::hold::HoldArgs { pane, cwd, env, argv, cols, rows, buffer, linger, dir })
        }
        Cmd::Version => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Cmd::Run { log_file, pid_file, stdin_socket, stdout_socket, stderr_socket } => {
            hut_server::daemon::run(hut_server::daemon::RunArgs {
                log_file,
                pid_file,
                stdin_socket,
                stdout_socket,
                stderr_socket,
            })
        }
        Cmd::Proxy { identifier, reconnect, generation, client } => {
            hut_server::proxy::run(&identifier, reconnect, hut_server::opener::Attempt { generation, client })
        }
    }
}

/// `K=V` for `hold --env`.
fn parse_env(s: &str) -> Result<(OsString, OsString), String> {
    match s.split_once('=') {
        Some((k, v)) if !k.is_empty() => Ok((k.into(), v.into())),
        _ => Err(format!("expected K=V, got {s:?}")),
    }
}
