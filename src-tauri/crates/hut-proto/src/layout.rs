// The `layout` capability's messages (docs/hut-server-next.html §6, phase 5
// "host layout"): a project's terminal layout, kept on the host so every
// client of a daemon (a Mac and an iPad) shows the same tabs and splits.
// The document and its ops are hut-core's (`hut_core::layout`, which the app
// links too, so it applies a change exactly as the host did); this is their
// names on the wire, which `caps.rs` routes and classes. Like `term.*` they
// ride a `Request` / `Response` as JSON, and the push rides an `Event`.
//
// - `layout.get{project, since_rev?}` answers `{rev, doc}`, the whole
//   document; or, when `since_rev` is given and the host still keeps every
//   op after it, `{rev, ops}`: those ops, oldest first. A client attaching
//   asks with the rev it last applied (the snapshot, then events after it).
// - `layout.split`, `layout.close`, `layout.move`, `layout.rename` and
//   `layout.resize` carry `project` and their op's fields
//   (`hut_core::layout::Op`). The host applies them in the order it takes
//   them, each bumping the rev by one, and answers `layout.changed`'s
//   payload. Each is a mutation: never resent blindly after a daemon
//   restart (`caps.rs`); a client that lost the answer asks `layout.get`.
// - `layout.changed{project, rev, ops}` goes to every client of the daemon
//   (the one that asked included) for every applied op, in rev order. Ops
//   are `{rev, op, …}` with what the host chose (a new tab's id, its
//   index) filled in. A client whose last applied rev isn't `rev - ops.len()`
//   missed some, and asks `layout.get{since_rev}`.
//
// Two app versions run two daemons that share the layout file, as they
// share the holders; a change made through one is pushed only to that
// daemon's clients, and the other's see it on their next `layout.get`.

/// Request names, as `caps::layout_requests` lists them.
pub const GET: &str = "layout.get";
pub const SPLIT: &str = "layout.split";
pub const CLOSE: &str = "layout.close";
pub const MOVE: &str = "layout.move";
pub const RENAME: &str = "layout.rename";
pub const RESIZE: &str = "layout.resize";

/// Event names, as `caps::LAYOUT_EVENTS` lists them.
pub const CHANGED: &str = "layout.changed";
