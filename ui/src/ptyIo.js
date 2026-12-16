// A terminal pane's bytes, both ways, at the page's end of the pipe.
//
// Input: every keystroke used to be its own unawaited `pty_write` invoke,
// with errors dropped. Two invokes in flight can land in either order, and a
// write the backend refused (the pane's program stopped reading its input,
// a remote shell's flow control cut a paste short) vanished. A pane now
// sends through one `makeInputQueue`: one write in flight at a time, in
// order, and what is typed meanwhile is joined into the next one. A refusal
// is reported once per run of failures (the caller toasts it), and the
// next write that goes through ends the run.
//
// Output: `pty://output/<id>` carries its bytes base64 (`b64`); an older
// backend (and the e2e harness) sends a `bytes` number array. `outputBytes`
// reads either as a Uint8Array.

/// Base64 to bytes, natively where the engine has it.
export function fromBase64(b64) {
  if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(b64);
  const raw = atob(b64);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/// The bytes of a `pty://output` payload.
export function outputBytes(payload) {
  if (typeof payload?.b64 === "string") return fromBase64(payload.b64);
  const bytes = payload?.bytes;
  if (bytes instanceof Uint8Array) return bytes;
  return new Uint8Array(bytes ?? []);
}

/// One pane's input. `send(data)` performs a write (a promise); `onError(err,
/// { first })` hears each refusal, `first` only on the first of a run;
/// `onRecover()` hears the first success after a run.
export function makeInputQueue(send, { onError = () => {}, onRecover = () => {} } = {}) {
  let pending = "";
  let inflight = false;
  let failing = false;
  let idle = [];

  function settle() {
    if (inflight || pending) return;
    const waiters = idle;
    idle = [];
    for (const resolve of waiters) resolve();
  }

  function pump() {
    if (inflight || !pending) return settle();
    const data = pending;
    pending = "";
    inflight = true;
    let done;
    try {
      done = Promise.resolve(send(data));
    } catch (err) {
      done = Promise.reject(err);
    }
    done.then(
      () => {
        if (failing) {
          failing = false;
          onRecover();
        }
      },
      (err) => {
        const first = !failing;
        failing = true;
        onError(err, { first, data });
      },
    ).finally(() => {
      inflight = false;
      pump();
    });
  }

  return {
    /// Queue `data` behind everything sent before it.
    send(data) {
      if (!data) return;
      pending += data;
      pump();
    },
    /// Resolves once everything queued so far has been sent (or refused).
    flushed() {
      if (!inflight && !pending) return Promise.resolve();
      return new Promise((resolve) => idle.push(resolve));
    },
    /// Whether the last write was refused.
    get failing() {
      return failing;
    },
  };
}
