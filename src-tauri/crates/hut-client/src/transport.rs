// The `Transport` trait: how a `RemoteClient` reaches `conch-server proxy`.
//
// Zed's `RemoteConnection::start_proxy` runs `proxy --identifier <id>
// [--reconnect]` on the host (here also `--generation <n>`, the attempt's
// number; see `Attempt`) and wires its stdio to the client. A transport
// here does the same and hands back a `Connection`: the proxy's stdin/stdout
// as one duplex byte stream carrying framed hut-proto, its stderr (the
// daemon's log stream) when the carrier has one, and its exit status, which
// `hut_proto::proxy_exit::remote_error_for_exit` turns into a `RemoteError`.
// The server can't tell which transport carried a message, so everything
// above this trait is shared by the SSH and test transports.

use std::future::Future;
use std::pin::Pin;

use hut_proto::{ConnectStatus, RemoteError};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::mpsc;

/// A boxed, sendable future: the trait stays object-safe without a macro.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// A duplex byte stream: the proxy's stdout to read, its stdin to write.
pub trait ByteStream: AsyncRead + AsyncWrite + Send + Unpin {}

impl<T: AsyncRead + AsyncWrite + Send + Unpin> ByteStream for T {}

/// One running proxy.
pub struct Connection {
    /// Framed hut-proto envelopes, both ways.
    pub stream: Box<dyn ByteStream>,
    /// The proxy's stderr: the daemon's log lines, streamed live (Zed sends
    /// the server log to the client the same way). `None` when the carrier
    /// has no side channel.
    pub log: Option<Box<dyn AsyncRead + Send + Unpin>>,
    /// Resolves when the proxy exits: `Some(code)`, or `None` if it was
    /// killed by a signal, exactly what `remote_error_for_exit` takes.
    pub exit: BoxFuture<'static, Option<i32>>,
}

/// Where a transport reports the connection-UI stage it has reached (Zed's
/// `RemoteClientDelegate::set_status`).
#[derive(Clone, Default)]
pub struct StatusSink {
    tx: Option<mpsc::UnboundedSender<ConnectStatus>>,
}

impl StatusSink {
    /// A sink that drops every stage.
    pub fn discard() -> Self {
        Self { tx: None }
    }

    /// A sink and the receiver its stages arrive on, in order.
    pub fn channel() -> (Self, mpsc::UnboundedReceiver<ConnectStatus>) {
        let (tx, rx) = mpsc::unbounded_channel();
        (Self { tx: Some(tx) }, rx)
    }

    /// Report that `status` is now in progress.
    pub fn set(&self, status: ConnectStatus) {
        if let Some(tx) = &self.tx {
            let _ = tx.send(status);
        }
    }
}

/// One proxy start the client asks for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Attempt {
    /// `proxy --reconnect`: attach to the running daemon instead of
    /// replacing it.
    pub reconnect: bool,
    /// `proxy --replace` (never with `reconnect`): an explicit Restart
    /// server, or a join that didn't work for us. A fresh connect alone
    /// attaches to a daemon other clients hold sessions in (#54); this one
    /// replaces it all the same. A stray of an older attempt still leaves
    /// the daemon alone.
    pub replace: bool,
    /// `proxy --generation`: the client numbers its proxy starts in order,
    /// and the daemon refuses one below the highest it has accepted
    /// (`ProxyExit::Superseded`), so an attempt the client abandoned can't
    /// displace a later one however late its proxy starts on the host (#15).
    pub generation: u64,
    /// `proxy --client`: this client's random id, the same for all its
    /// attempts (0: none). A fresh proxy leaves a live daemon alone whose
    /// last accepted attempt is a newer one of the same client, rather than
    /// kill it, and attaches to one holding another client's session (an
    /// iPad's, or this app's before a restart) as a new session of its own.
    pub client: u64,
}

/// A way to start `conch-server proxy` for one workspace.
pub trait Transport: Send + Sync + 'static {
    /// Start a proxy: a fresh one (`reconnect = false`, which kills any
    /// daemon already running for the workspace and spawns a new one,
    /// unless other clients hold sessions in it: then it attaches), or
    /// `proxy --reconnect`, which attaches to the running daemon and exits
    /// with `ProxyExit::ServerNotRunning` if there is none. `Err` is a
    /// failure before a proxy was running (connect, auth, install), with the
    /// stage it happened at; a proxy that starts and then fails reports
    /// through `Connection::exit`.
    ///
    /// A reconnect attempt gives up on the future if it has not resolved
    /// within 30 s (Zed's ssh `ConnectTimeout`). The client runs it on a task
    /// of its own and lets an abandoned one go on for up to 30 s more, then
    /// drops the `Connection` it returns, which must release whatever the
    /// connect opened (close its channel); one still running after that is
    /// dropped where it stands, so it must also be safe to drop at any
    /// await. No reconnect may need longer: installing the server is the
    /// first connect's work. There the 60 s bound starts when the transport
    /// reports `StartingProxy` (after the install, as in Zed); the install's
    /// own steps must be bounded by the transport.
    fn connect(&self, reconnect: bool, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>>;

    /// `connect` for `attempt`, passing its generation to the proxy; what
    /// the client calls. A transport that runs a real proxy implements it
    /// (and its `connect` is this with generation 0 and no client id, which
    /// ranks below any attempt the client numbers). By default the generation is dropped,
    /// for transports that can't carry it.
    fn connect_attempt(&self, attempt: Attempt, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        self.connect(attempt.reconnect, status)
    }
}
