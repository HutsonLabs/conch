// The `layout` capability's messages (docs/hut-server-next.html §6, phase 5
// "host layout"): a project's panel layout, kept on the host so every client
// of a daemon (a Mac and an iPad) shows the same panels and the same tabs in
// each. The document and its ops are hut-core's (`hut_core::layout`, which
// the app links too, so it applies a change exactly as the host did); this
// is their names on the wire, which `caps.rs` routes and classes. Like
// `term.*` they ride a `Request` / `Response` as JSON, and the push rides an
// `Event`.
//
// - `layout.get{project, since_rev?}` answers `{rev, doc}`, the whole
//   document; or, when `since_rev` is given and the host still keeps every
//   op after it, `{rev, ops}`: those ops, oldest first. A client attaching
//   asks with the rev it last applied (the snapshot, then events after it).
// - `layout.open`, `layout.close`, `layout.move`, `layout.rename` and
//   `layout.resize` carry `project` and their op's fields
//   (`hut_core::layout::Op`): open a pane or an agent as a tab (in a panel,
//   or in a new panel beside one), close a tab or a whole panel, move a tab
//   within or between panels (or out into a new one beside one), rename a
//   tab, drag a divider (named by the panel just after it). The host applies
//   them in the order it takes them, each bumping the rev by one, and
//   answers `layout.changed`'s payload. Each is a mutation: never resent
//   blindly after a daemon restart (`caps.rs`); a client that lost the
//   answer asks `layout.get`.
// - `layout.changed{project, rev, ops}` goes to every client of the daemon
//   (the one that asked included) for every applied op, in rev order. Ops
//   are `{rev, op, …}` with what the host chose (a new panel's id, the
//   index a tab landed at) filled in. A client whose last applied rev isn't
//   `rev - ops.len()` missed some, and asks `layout.get{since_rev}`.
//
// Two app versions run two daemons that share the layout file, as they
// share the holders; a change made through one is pushed only to that
// daemon's clients, and the other's see it on their next `layout.get`.
//
// The document is schema 2, panels. Schema 1 (tabs, each a split tree of
// panes, changed by `layout.split` and by close / move / rename / resize
// addressed by tab and path) is gone, but the cap kept its name `layout`
// across the change, so builds of the two schemas can meet. A schema 1
// daemon refuses a file a schema 2 build has written ("newer than this
// build"), and a schema 1 client refuses a schema 2 document from a new
// daemon the same way; either way that client keeps its own layout, as for
// a host without the cap. A new daemon reads a schema 1 file as schema 2
// (`hut_core::layout::Layout::from_v1`) and saves it so on the next change.
// A new client treats a schema 1 document from an old daemon as
// unsupported likewise, and sends it no ops.

/// Request names, as `caps::layout_requests` lists them.
pub const GET: &str = "layout.get";
pub const OPEN: &str = "layout.open";
pub const CLOSE: &str = "layout.close";
pub const MOVE: &str = "layout.move";
pub const RENAME: &str = "layout.rename";
pub const RESIZE: &str = "layout.resize";

/// Event names, as `caps::LAYOUT_EVENTS` lists them.
pub const CHANGED: &str = "layout.changed";
