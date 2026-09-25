// Events: what hut-core says without being asked.
//
// A watcher's change, a language server's diagnostics, a shell's output and
// its exit all arrive on threads hut-core owns, long after the call that set
// them up returned. They go to an `EventSink`, named and shaped exactly as
// the app's frontend already receives them (`fs://changed`,
// `lsp://diagnostics`, `pty://output/<term_id>`, …). The local app's sink
// forwards to its webviews; hut-server's forwards to the connected client,
// which relays them verbatim (the peer relay's `pty/lsp/fs/git` allowlist).
// Neither side translates, so the two can't drift.

use serde_json::Value;

/// Receives every event a hut-core component emits. Called from hut-core's
/// own threads; an implementation must not block for long, since a stalled
/// sink stalls the reader that called it.
pub trait EventSink: Send + Sync {
    /// `event` is the frontend's event name, `payload` its JSON body.
    fn emit(&self, event: &str, payload: Value);
}

/// Any `Fn(&str, Value)` is a sink: the tests collect into a vector, the
/// app wraps its emit-to-all-windows call.
impl<F> EventSink for F
where
    F: Fn(&str, Value) + Send + Sync,
{
    fn emit(&self, event: &str, payload: Value) {
        self(event, payload)
    }
}
