// `SshTransport`: how an SSH workspace's `RemoteClient` reaches conch-server
// (docs/plans/remote-server.md, "Architecture" and D3.2).
//
// Zed's `SshRemoteConnection::start_proxy` runs
// `<binary> proxy --identifier <id> [--reconnect]` on the host over ssh and
// wires the process's stdio to the client; here with `--generation <n>` as
// and `--client <id>` as well, the client's attempt number and id, so a
// proxy of an attempt the client already gave up on can neither displace
// nor kill the daemon a newer attempt reached (#15). Here the carrier is an exec
// channel on the pooled russh connection (`SshManager`), the ControlMaster
// equivalent the plan's deviation table names:
//
// - a connect first makes sure the exact `conch-server` is installed
//   (`install::install`, reporting every connection-UI stage), then opens an
//   exec channel running the proxy command;
// - the channel's stdout/stdin are the `Connection`'s framed stream, its
//   extended data (stderr) is the daemon's log stream, and its exit status
//   resolves `Connection::exit`, which the client maps through
//   `hut_proto::proxy_exit` (90 = the daemon is gone, start a fresh one);
// - a reconnect (`--reconnect`) skips the install: the binary was verified
//   by the connect that started the daemon, and a reconnect attempt must fit
//   in Zed's 30 s;
// - the verified binary is forgotten when running it fails at exec (sh's
//   126 or 127: it was removed or replaced on the host since) and when a
//   remedy asks for a reinstall, so the next attempt installs again instead
//   of failing the same way until the app restarts;
// - installs to one host run one at a time (`serialized_install`). The
//   install is a blocking pipeline nothing can cancel, so a connect that is
//   given up on (the client's install limit, a Retry that replaced it)
//   leaves its install running on a blocking worker; the next attempt's
//   install waits for that one to finish rather than unpack into the same
//   host directory alongside it (#12).

use hut_core::sync::LockExt;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use hut_client::transport::BoxFuture;
use hut_client::{Attempt, Connection, StatusSink, Transport};
use hut_proto::{ConnectStatus, Kind, Remedy, RemoteError, Stage};
use russh::client::Msg;
use russh::{Channel, ChannelMsg};
use tauri::Manager;
use tokio::io::{AsyncWriteExt, DuplexStream};
use tokio::sync::oneshot;

use super::install::{self, InstallSettings};
use crate::ssh::{quote_arg, ExecOpenError, Kill, SshConn, SshManager};

/// Bytes buffered between the channel and the client, each way. Frames are
/// written whole by the client's writer; this only bounds how far one side
/// can run ahead of the other.
const PIPE: usize = 256 * 1024;

/// How long closing a finished channel may take. On a link that went silent
/// the close never gets an answer, and the channel is dropped with the
/// connection anyway.
const CLOSE_WAIT: Duration = Duration::from_secs(2);

/// The proxy's exit statuses that mean its binary didn't run: sh's "can't
/// execute" (126) and "not found" (127).
const EXEC_FAILED: [i32; 2] = [126, 127];

/// Longest a reconnect waits for a channel on the pooled connection before
/// taking that connection for dead and dialing a fresh one.
const MAX_STALL: Duration = Duration::from_secs(5);

/// Starts `conch-server proxy` for one SSH workspace.
pub struct SshTransport {
    app: tauri::AppHandle,
    conn: SshConn,
    identifier: String,
    settings: Arc<InstallSettings>,
    /// The verified binary's path on the host, once a connect installed it.
    /// Shared with the running proxies' channels, which forget it when it
    /// fails to execute.
    binary: Arc<Mutex<Option<String>>>,
    /// How long a reconnect lets the pooled connection stall (see
    /// `SshManager::open_exec`).
    stall: Duration,
}

impl SshTransport {
    /// A transport for `conn`'s workspace daemon `identifier`, installing
    /// with the options `settings` holds for `conn` at the time. The pooled
    /// connection comes from `app`'s `SshManager`.
    pub fn new(app: tauri::AppHandle, conn: SshConn, identifier: String, settings: Arc<InstallSettings>) -> Self {
        Self { app, conn, identifier, settings, binary: Arc::default(), stall: MAX_STALL }
    }

    /// Fit the stall allowance into a reconnect attempt of
    /// `reconnect_timeout`: half of it at most, so an attempt on a dead
    /// connection still has time to dial a fresh one.
    pub fn with_reconnect_timeout(mut self, reconnect_timeout: Duration) -> Self {
        self.stall = MAX_STALL.min(reconnect_timeout / 2);
        self
    }

    /// The installed binary: the one a previous connect verified (unless a
    /// remedy asked for a reinstall since), or a fresh install with the
    /// current settings (every connection-UI stage reported on `status`).
    /// Install is the blocking SSH pipeline of `install.rs`, so it runs on a
    /// blocking worker.
    async fn binary(&self, status: &StatusSink) -> Result<String, RemoteError> {
        if self.settings.take_reinstall(&self.conn) {
            self.binary.lock_unpoisoned().take();
        }
        if let Some(binary) = self.binary.lock_unpoisoned().clone() {
            return Ok(binary);
        }
        let opts = self.settings.options(&self.conn);
        let (app, conn, sink) = (self.app.clone(), self.conn.clone(), status.clone());
        let installed = serialized_install(&self.conn.key(), move || {
            let ssh = app.state::<SshManager>();
            install::install(&ssh, &conn, &opts, &mut |stage| sink.set(stage))
        })
        .await
        .map_err(|e| {
            RemoteError::new(Stage::Install, Kind::Bug, Remedy::CopyDiagnostics)
                .with_detail(format!("the install task failed: {e}"))
        })??;
        *self.binary.lock_unpoisoned() = Some(installed.binary.clone());
        Ok(installed.binary)
    }
}

/// Run the blocking `install` for host `key` (an `SshConn::key`) once every
/// earlier install there has finished. The host's lock is taken before the
/// work starts and released only when it ends, by the blocking worker that
/// runs it: a caller that stops waiting (its connect abandoned) lets go of
/// nothing, so an install that outlives its attempt still keeps the next
/// one out of the host directory until it is done.
pub(crate) async fn serialized_install<T: Send + 'static>(
    key: &str,
    install: impl FnOnce() -> T + Send + 'static,
) -> Result<T, tokio::task::JoinError> {
    static HOSTS: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
    let host = {
        let mut hosts = HOSTS.get_or_init(Mutex::default).lock().unwrap_or_else(|p| p.into_inner());
        hosts.entry(key.to_string()).or_default().clone()
    };
    let held = match host.clone().try_lock_owned() {
        Ok(held) => held,
        Err(_) => {
            tracing::info!(host = %key, "an earlier install to this host is still running: waiting for it");
            host.lock_owned().await
        }
    };
    tokio::task::spawn_blocking(move || {
        let _held = held;
        install()
    })
    .await
}

/// The command the exec channel runs: Zed's proxy invocation plus the
/// attempt's generation, every argument shell-quoted for the host's `sh -c`.
pub fn proxy_command(binary: &str, identifier: &str, attempt: Attempt) -> String {
    let mut cmd = format!("{} proxy --identifier {}", quote_arg(binary), quote_arg(identifier));
    if attempt.reconnect {
        cmd.push_str(" --reconnect");
    } else if attempt.replace {
        cmd.push_str(" --replace");
    }
    cmd.push_str(&format!(" --generation {}", attempt.generation));
    if attempt.client != 0 {
        cmd.push_str(&format!(" --client {:016x}", attempt.client));
    }
    cmd
}

impl Transport for SshTransport {
    /// A first connect (and a fresh daemon before anything was installed)
    /// installs first; everything else reuses the verified binary. A
    /// reconnect is a channel on the pooled connection, redialed if that
    /// connection stalls.
    fn connect(&self, reconnect: bool, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        self.connect_attempt(Attempt { reconnect, replace: false, generation: 0, client: 0 }, status)
    }

    fn connect_attempt(&self, attempt: Attempt, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        let reconnect = attempt.reconnect;
        Box::pin(async move {
            let binary = self.binary(&status).await?;
            status.set(ConnectStatus::StartingProxy);
            let command = proxy_command(&binary, &self.identifier, attempt);
            let stall = reconnect.then_some(self.stall);
            let ssh = self.app.state::<SshManager>();
            let (channel, kill) = ssh.open_exec(&self.conn, &command, stall).await.map_err(|e| match e {
                ExecOpenError::Dial(why) => RemoteError::new(Stage::Connect, Kind::Transient, Remedy::Retry)
                    .with_status(ConnectStatus::Connecting)
                    .with_detail(why),
                ExecOpenError::Channel(why) => RemoteError::new(Stage::Spawn, Kind::Transient, Remedy::Retry)
                    .with_status(ConnectStatus::StartingProxy)
                    .with_detail(format!("opening the proxy channel: {why}")),
                // Refused on a connection dialed for this very attempt (open_exec
                // evicts and redials once): the host's sshd limit, MaxSessions.
                // A Retry would fail the same way forever, so it's Fixable, on
                // the host.
                ExecOpenError::Refused(why) => RemoteError::new(Stage::Spawn, Kind::Fixable, Remedy::OpenTerminalOnHost)
                    .with_status(ConnectStatus::StartingProxy)
                    .with_detail(format!("opening the proxy channel: {why}")),
            })?;
            Ok(wire(channel, kill, Forget { cache: self.binary.clone(), binary }))
        })
    }
}

/// Forgets the transport's verified binary if this channel's proxy failed to
/// execute it, unless a later install already replaced it.
struct Forget {
    cache: Arc<Mutex<Option<String>>>,
    binary: String,
}

impl Forget {
    fn on_exit(self, exit: Option<i32>) {
        if exit.is_some_and(|code| EXEC_FAILED.contains(&code)) {
            let mut cache = self.cache.lock_unpoisoned();
            if cache.as_deref() == Some(self.binary.as_str()) {
                *cache = None;
            }
        }
    }
}

/// The `Connection` over a running proxy's channel. One task moves the
/// channel's messages to the client (stdout to the stream, stderr to the log,
/// the exit status to `exit`); another moves the client's bytes to the
/// channel and closes it once the client drops the stream, which is how the
/// proxy learns the link is over.
///
/// Both tasks also end when the pooled connection is killed (`ssh::Kill`: a
/// ⌘⇧R, a stall eviction): the client sees EOF and no exit status (a lost
/// link, not a proxy that exited), and the writer drops its half of the
/// channel instead of keeping the old russh session alive with it.
fn wire(channel: Channel<Msg>, kill: Kill, forget: Forget) -> Connection {
    let (mut read, write) = channel.split();
    let (stream, pipe) = tokio::io::duplex(PIPE);
    let (log, mut log_pipe) = tokio::io::duplex(PIPE);
    let (mut from_client, mut to_client) = tokio::io::split(pipe);
    let (exit_tx, exit_rx) = oneshot::channel();

    let killed = kill.fired();
    tokio::spawn(async move {
        let mut exit = None;
        tokio::pin!(killed);
        loop {
            let msg = tokio::select! {
                msg = read.wait() => msg,
                () = &mut killed => break,
            };
            let Some(msg) = msg else { break };
            match msg {
                ChannelMsg::Data { data } => {
                    if to_client.write_all(&data).await.is_err() {
                        break;
                    }
                }
                // The log is best-effort: a client that stopped reading it
                // (a link being torn down) must not stall the frames.
                ChannelMsg::ExtendedData { data, ext: 1 } => {
                    let _ = log_pipe.write_all(&data).await;
                }
                ChannelMsg::ExitStatus { exit_status } => exit = i32::try_from(exit_status).ok(),
                ChannelMsg::Close => break,
                _ => {}
            }
        }
        // EOF on the stream (a shutdown: the read half lives on in the task
        // below) and the log, then the status (`None` when the proxy was
        // killed by a signal or the channel just ended).
        let _ = to_client.shutdown().await;
        drop(log_pipe);
        forget.on_exit(exit);
        let _ = exit_tx.send(exit);
    });

    let killed = kill.fired();
    tokio::spawn(async move {
        let mut writer = write.make_writer();
        tokio::select! {
            _ = tokio::io::copy(&mut from_client, &mut writer) => {}
            // The connection is gone: nothing to close it on, and the half
            // (with `writer`) must go now, not when the client gets round
            // to dropping its stream.
            () = killed => return,
        }
        let _ = tokio::time::timeout(CLOSE_WAIT, async {
            let _ = writer.shutdown().await;
            let _ = write.close().await;
        })
        .await;
    });

    Connection {
        stream: Box::new(stream) as Box<DuplexStream>,
        log: Some(Box::new(log)),
        exit: Box::pin(async move { exit_rx.await.ok().flatten() }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_proxy_command_is_zeds_invocation_with_the_generation() {
        let bin = "/home/hut/.hut_server/hut-server-stable-26.9.10";
        assert_eq!(
            proxy_command(bin, "workspace-1f2e3d", Attempt { reconnect: false, replace: false, generation: 1, client: 0xab }),
            format!(
                "{} proxy --identifier {} --generation 1 --client 00000000000000ab",
                quote_arg(bin),
                quote_arg("workspace-1f2e3d")
            )
        );
        assert_eq!(
            proxy_command(bin, "workspace-1f2e3d", Attempt { reconnect: true, replace: false, generation: 42, client: 0 }),
            format!("{} proxy --identifier {} --reconnect --generation 42", quote_arg(bin), quote_arg("workspace-1f2e3d"))
        );
        // Restart server (#54): replace even a daemon other clients share.
        assert_eq!(
            proxy_command(bin, "w", Attempt { reconnect: false, replace: true, generation: 3, client: 0 }),
            format!("{} proxy --identifier {} --replace --generation 3", quote_arg(bin), quote_arg("w"))
        );
    }

    /// #12: an install whose attempt was given up on keeps running (it
    /// can't be cancelled), and the next attempt's install to that host
    /// waits for it: two never run against one host directory. Another
    /// host's is not held up.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn installs_to_one_host_never_overlap_even_when_one_is_abandoned() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let (active, most) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let work = |ms: u64| {
            let (active, most) = (active.clone(), most.clone());
            move || {
                let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                most.fetch_max(now, Ordering::SeqCst);
                std::thread::sleep(Duration::from_millis(ms));
                active.fetch_sub(1, Ordering::SeqCst);
            }
        };
        let key = "me@overlap-test:22";
        let first = tokio::spawn(serialized_install(key, work(400)));
        tokio::time::sleep(Duration::from_millis(50)).await;
        // The attempt that was waiting on it is gone (a Retry replaced it).
        first.abort();
        let started = std::time::Instant::now();
        serialized_install(key, work(10)).await.expect("the next install runs");
        assert!(started.elapsed() >= Duration::from_millis(300), "it waited for the first: {:?}", started.elapsed());
        assert_eq!(most.load(Ordering::SeqCst), 1, "never two at once on one host");

        let elsewhere = std::time::Instant::now();
        let held = tokio::spawn(serialized_install(key, work(400)));
        tokio::time::sleep(Duration::from_millis(50)).await;
        serialized_install("me@other-host:22", || ()).await.unwrap();
        assert!(elsewhere.elapsed() < Duration::from_millis(300), "another host doesn't wait: {:?}", elsewhere.elapsed());
        held.await.unwrap().unwrap();
    }

    /// The binary path comes from the host (`remote.server_dir`, `$HOME`),
    /// so it is quoted: a space or a quote can't split or break the command.
    #[test]
    fn the_proxy_command_quotes_the_binary_path() {
        let bin = "/srv/my tools/it's/hut-server-stable-1";
        let cmd = proxy_command(bin, "ws", Attempt { reconnect: false, replace: false, generation: 7, client: 0 });
        assert!(cmd.starts_with(&quote_arg(bin)), "{cmd}");
        assert!(
            cmd.ends_with(" proxy --identifier ws --generation 7")
                || cmd.ends_with(&format!(" proxy --identifier {} --generation 7", quote_arg("ws"))),
            "{cmd}"
        );
    }
}
