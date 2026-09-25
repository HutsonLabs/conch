// The client half of the hut-server remote (docs/plans/remote-server.md,
// WS-D): getting the right `hut-server` onto an SSH host, proving it runs,
// and routing an SSH workspace's commands through it.
//
// `install` puts the binary in place over the pooled `SshManager` connection
// (exec + SFTP), driven by `hut_proto::install::plan_install` and the
// recovery chain in `hut_proto::recovery`. `doctor` runs every stage of a
// connection in order and reports each one, for `th remote doctor` and the
// UI's "Copy diagnostics". `transport` is the `SshTransport` a
// `RemoteClient` starts `hut-server proxy` with, and `session` keeps one
// `RemoteClient` per SSH workspace and runs the fs/search/git commands
// through it. `wake` retries those sessions when the Mac wakes or its
// network changes.

pub mod doctor;
pub mod install;
pub mod session;
pub mod transport;
pub mod wake;
