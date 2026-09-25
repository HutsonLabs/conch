// Command → capability table (docs/plans/remote-server.md, "Capabilities").
// Every `web/dispatch.rs` command that takes a `conn` is either served by
// `hut-server` under exactly one capability or declared local-only; the
// src-tauri/tests/command_caps.rs meta-test (T0.3) keeps this table in step
// with dispatch.rs.

/// A capability a `hut-server` advertises in its `Hello`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cap {
    Fs,
    Search,
    Git,
    Watch,
    Lsp,
    Pty,
    Agents,
}

/// Where a `conn`-taking command runs for a remote workspace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    /// Served by `hut-server` under this capability.
    Cap(Cap),
    /// Always runs in the local app (connection management and the like).
    LocalOnly,
}

/// Every `conn`-taking dispatch command and its route.
pub static COMMAND_CAPS: &[(&str, Route)] = &[];
