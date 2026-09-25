// The client half of the hut-server remote (docs/plans/remote-server.md,
// WS-D): getting the right `hut-server` onto an SSH host and proving it runs.
//
// `install` puts the binary in place over the pooled `SshManager` connection
// (exec + SFTP), driven by `hut_proto::install::plan_install` and the
// recovery chain in `hut_proto::recovery`. `doctor` runs every stage of a
// connection in order and reports each one, for `th remote doctor` and the
// UI's "Copy diagnostics".

pub mod doctor;
pub mod install;
