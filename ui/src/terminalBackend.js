// Which backend holds persistent shells (src-tauri/src/panes.rs): tmux, or
// the shell holders (local panes since #42, an SSH host's since #43; a phone
// falls back to tmux and logs it). The `terminal.backend` setting picks what
// new panes are made in; the backend holds its own copy, since the spawn
// reads it there.

export const BACKENDS = ["tmux", "holder"];

/// Keep the backend's copy of the setting current: `terminal_backend
/// { backend }` now, and again whenever it changes. `fx`: `{ invoke,
/// backend(), onChange(fn) }`. Returns `{ ready, stop }`, as
/// syncShellIntegration does: main.js awaits `ready` before any shell spawns.
///
/// A backend without the command (an older build, or a phone) is not an
/// error: its panes simply stay on tmux.
export function syncTerminalBackend({ invoke, backend, onChange }) {
  let sent;
  const push = () => {
    const want = BACKENDS.includes(backend()) ? backend() : "tmux";
    if (want === sent) return Promise.resolve();
    sent = want;
    return invoke("terminal_backend", { backend: want }).catch(() => {});
  };
  const ready = push();
  const stop = onChange(push);
  return { ready, stop };
}
