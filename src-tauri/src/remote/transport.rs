// `SshTransport`: how an SSH workspace's `RemoteClient` reaches hut-server
// (docs/plans/remote-server.md, "Architecture" and D3.2).
//
// Zed's `SshRemoteConnection::start_proxy` runs
// `<binary> proxy --identifier <id> [--reconnect]` on the host over ssh and
// wires the process's stdio to the client. Here the carrier is an exec
// channel on the pooled russh connection (`SshManager`), the ControlMaster
// equivalent the plan's deviation table names:
//
// - a connect first makes sure the exact `hut-server` is installed
//   (`install::install`, reporting every connection-UI stage), then opens an
//   exec channel running the proxy command;
// - the channel's stdout/stdin are the `Connection`'s framed stream, its
//   extended data (stderr) is the daemon's log stream, and its exit status
//   resolves `Connection::exit`, which the client maps through
//   `hut_proto::proxy_exit` (90 = the daemon is gone, start a fresh one);
// - a reconnect (`--reconnect`) skips the install: the binary was verified
//   by the connect that started the daemon, and a reconnect attempt must fit
//   in Zed's 30 s.

use hut_client::transport::BoxFuture;
use hut_client::{Connection, StatusSink, Transport};
use hut_proto::RemoteError;

use super::install::InstallOptions;
use crate::ssh::{quote_arg, SshConn};

/// Starts `hut-server proxy` for one SSH workspace.
pub struct SshTransport {
    app: tauri::AppHandle,
    conn: SshConn,
    identifier: String,
    opts: InstallOptions,
}

impl SshTransport {
    /// A transport for `conn`'s workspace daemon `identifier`, installing
    /// with the user's remote settings `opts`. The pooled connection comes
    /// from `app`'s `SshManager`.
    pub fn new(app: tauri::AppHandle, conn: SshConn, identifier: String, opts: InstallOptions) -> Self {
        Self { app, conn, identifier, opts }
    }
}

/// The command the exec channel runs: Zed's proxy invocation, every
/// argument shell-quoted for the host's `sh -c`.
pub fn proxy_command(binary: &str, identifier: &str, reconnect: bool) -> String {
    todo!("proxy_command {binary} {identifier} {reconnect}")
}

impl Transport for SshTransport {
    fn connect(&self, reconnect: bool, status: StatusSink) -> BoxFuture<'_, Result<Connection, RemoteError>> {
        Box::pin(async move {
            todo!("SshTransport::connect {} {reconnect} {:?}", self.identifier, self.conn)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_proxy_command_is_zeds_invocation() {
        let bin = "/home/hut/.hut_server/hut-server-stable-26.9.10";
        assert_eq!(
            proxy_command(bin, "workspace-1f2e3d", false),
            format!("{} proxy --identifier {}", quote_arg(bin), quote_arg("workspace-1f2e3d"))
        );
        assert_eq!(
            proxy_command(bin, "workspace-1f2e3d", true),
            format!("{} proxy --identifier {} --reconnect", quote_arg(bin), quote_arg("workspace-1f2e3d"))
        );
    }

    /// The binary path comes from the host (`remote.server_dir`, `$HOME`),
    /// so it is quoted: a space or a quote can't split or break the command.
    #[test]
    fn the_proxy_command_quotes_the_binary_path() {
        let bin = "/srv/my tools/it's/hut-server-stable-1";
        let cmd = proxy_command(bin, "ws", false);
        assert!(cmd.starts_with(&quote_arg(bin)), "{cmd}");
        assert!(cmd.ends_with(" proxy --identifier ws") || cmd.ends_with(&format!(" proxy --identifier {}", quote_arg("ws"))), "{cmd}");
    }
}
