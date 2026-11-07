// Which backend holds persistent shells (src-tauri/src/panes.rs): the shell
// holders (local panes since #42, an SSH host's since #43; the default since
// #50), or tmux where the user chose it (until #52 removes the choice). A
// phone stays on tmux. The `terminal.backend` setting picks what new panes
// are made in; the backend holds its own copy, since the spawn reads it
// there, and defaults to holders on its own (panes.rs DEFAULT) for a spawn
// before this has pushed it.

export const BACKENDS = ["tmux", "holder"];

/// Keep the backend's copy of the setting current: `terminal_backend
/// { backend }` now, and again whenever it changes. `fx`: `{ invoke,
/// backend(), onChange(fn) }`. Returns `{ ready, stop }`, as
/// syncShellIntegration does: main.js awaits `ready` before any shell spawns.
///
/// A backend without the command (an older build, or a phone) is not an
/// error: its panes simply stay on its own default.
export function syncTerminalBackend({ invoke, backend, onChange }) {
  let sent;
  const push = () => {
    const want = BACKENDS.includes(backend()) ? backend() : "holder";
    if (want === sent) return Promise.resolve();
    sent = want;
    return invoke("terminal_backend", { backend: want }).catch(() => {});
  };
  const ready = push();
  const stop = onChange(push);
  return { ready, stop };
}
