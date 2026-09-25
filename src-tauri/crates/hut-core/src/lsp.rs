// lsp: language servers owned by whoever runs hut-core (plan,
// "Capabilities": `lsp`), moved out of src-tauri/src/lsp.rs's local path.
//
// One server process per (launch command, workspace root), spawned on this
// machine and spoken to over stdio with LSP's Content-Length framing. The
// behavior is the app's:
//
// - `initialize` runs once per server, however many callers race to it;
//   `initialized` follows it. On hut-server this is what keeps a language
//   server warm across a dropped connection (T6.2: the count stays 1).
// - Documents are synced full-text: `didOpen` the first time a path is
//   synced, `didChange` with a bumped version after, `didClose` on close
//   (after which the next sync opens it again).
// - Requests answer the server's result verbatim (hover), or normalized to
//   `{ path, line, character, endLine, endCharacter }` rows (definition).
// - Server-pushed `textDocument/publishDiagnostics` becomes the
//   `lsp://diagnostics` event { path, diagnostics }, the URI turned back
//   into a path.
// - Every state change is recorded under the server's key
//   (`<cmd joined by spaces>@<root>`) and emitted as `lsp://status`
//   { key, state, detail? }, with state one of starting, ready, exited,
//   failed. A missing binary is `failed` with "<bin> not found"; a server
//   that dies unasked is `exited`; one we killed (restart, shutdown) says
//   nothing, since whoever killed it is telling the story.

use std::sync::Arc;

use serde_json::Value;

use crate::{CoreError, EventSink};

/// A document-scoped request's target: which server (root and launch
/// command), which file, and the live buffer's text, synced before the
/// request goes out.
#[derive(Debug, Clone, Copy)]
pub struct Doc<'a> {
    pub root: &'a str,
    pub cmd: &'a [String],
    pub path: &'a str,
    pub lang_id: &'a str,
    pub text: &'a str,
}

/// Every language server this process owns, and their status book.
pub struct Lsp {
    _sink: Arc<dyn EventSink>,
}

impl Lsp {
    /// No servers yet; events from every server go to `sink`.
    pub fn new(sink: Arc<dyn EventSink>) -> Lsp {
        let _ = sink;
        todo!("lsp: Lsp::new")
    }

    /// The server map and status book key: `<cmd joined by spaces>@<root>`,
    /// the string ui/src/lspStatus.js launchKey renders.
    pub fn key(cmd: &[String], root: &str) -> String {
        let _ = (cmd, root);
        todo!("lsp: key")
    }

    /// Spawn (or reuse) and initialize the server now. Answers the status
    /// record { key, state, detail? }; a failure is a `failed` record, not
    /// an error.
    pub fn start(&self, root: &str, cmd: &[String]) -> Value {
        let _ = (root, cmd);
        todo!("lsp: start")
    }

    /// The last recorded status for the server, or None if nothing was ever
    /// spawned under its key.
    pub fn status(&self, root: &str, cmd: &[String]) -> Option<Value> {
        let _ = (root, cmd);
        todo!("lsp: status")
    }

    /// Kill the server (silently) and start it afresh. Answers the new
    /// status record.
    pub fn restart(&self, root: &str, cmd: &[String]) -> Value {
        let _ = (root, cmd);
        todo!("lsp: restart")
    }

    /// Push the buffer's text: `didOpen` the first time, `didChange` with
    /// the next version after. Starts the server if needed.
    pub fn sync(&self, doc: &Doc<'_>) -> Result<(), CoreError> {
        let _ = doc;
        todo!("lsp: sync")
    }

    /// `didClose` a synced document. A document that isn't open is a no-op.
    pub fn close(&self, root: &str, cmd: &[String], path: &str) -> Result<(), CoreError> {
        let _ = (root, cmd, path);
        todo!("lsp: close")
    }

    /// Sync the document, then send `method` with `params`, its
    /// `textDocument` filled in. Answers the server's result verbatim.
    pub fn request(&self, doc: &Doc<'_>, method: &str, params: Value) -> Result<Value, CoreError> {
        let _ = (doc, method, params);
        todo!("lsp: request")
    }

    /// `textDocument/hover` at a position (0-based, UTF-16 units): the Hover
    /// verbatim, or null.
    pub fn hover(&self, doc: &Doc<'_>, line: u32, character: u32) -> Result<Value, CoreError> {
        let _ = (doc, line, character);
        todo!("lsp: hover")
    }

    /// `textDocument/definition` at a position, normalized to
    /// `{ path, line, character, endLine, endCharacter }` rows (empty for
    /// null).
    pub fn definition(
        &self,
        doc: &Doc<'_>,
        line: u32,
        character: u32,
    ) -> Result<Vec<Value>, CoreError> {
        let _ = (doc, line, character);
        todo!("lsp: definition")
    }

    /// Kill every server (process exit).
    pub fn shutdown(&self) {
        todo!("lsp: shutdown")
    }
}
