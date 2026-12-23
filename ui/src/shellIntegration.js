// Shell integration (hut-core shell_integration.rs): a zsh, bash or fish,
// local or on an SSH host (conch-server hold --shell-integration), is spawned
// with scripts that emit the OSC 133 marks and OSC 7 cwd reports
// terminals.js parses. The `shellIntegration` setting turns that
// off; the backend holds its own copy, since the spawn reads it there.

/// Keep the backend's copy of the setting current: `shell_integration
/// { enabled }` now, and again whenever it changes. `fx`: `{ invoke,
/// enabled(), onChange(fn) }`. Returns `{ ready, stop }`: `ready` settles
/// once the first push has landed (main.js awaits it before any shell
/// spawns), `stop` ends the sync.
///
/// A backend without the command (an older build, or a phone) is not an
/// error: its shells simply keep their default.
export function syncShellIntegration({ invoke, enabled, onChange }) {
  let sent;
  const push = () => {
    const on = enabled() !== false;
    if (on === sent) return Promise.resolve();
    sent = on;
    return invoke("shell_integration", { enabled: on }).catch(() => {});
  };
  const ready = push();
  const stop = onChange(push);
  return { ready, stop };
}
