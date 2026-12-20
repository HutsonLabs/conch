// Settings › Claude mods: what the pane shows from the backend's state
// (src-tauri/src/claude_mods.rs; the design site's demo backend answers the
// same shape, design/app/demo.ts). Pure, so the states are testable without
// a DOM; settingsModal.js draws them.
//
// The state, from `claude_mods_list` and `claude_mods_set`:
//   { claude: { installed, path, version }, dir, bundled, reload,
//     mods: [{ name, title, description, defaultEnabled, enabled, installed }],
//     error }

/// Under the list, always: a switch changes Claude Code's settings, which a
/// session already running reads again only when asked.
export const RELOAD_NOTE = "Running Claude sessions pick this up after /reload-plugins or a restart.";

/// The status line above the mods: Claude Code's version and where the mods
/// live, or why there is nothing to switch. `tone` "warn" when it's a problem.
export function claudeLine(state) {
  if (!state) return { text: "Checking Claude Code…", tone: null };
  if (!state.claude?.installed) {
    return {
      text: "Claude Code isn't installed on this machine, so there's nothing to turn on. " +
        "Install it and reopen Settings: Conch registers its mods with it on the next launch.",
      tone: "warn",
    };
  }
  if (!state.bundled && !state.mods?.length) {
    return { text: "This build of Conch doesn't ship its Claude mods.", tone: "warn" };
  }
  const v = state.claude.version ? `Claude Code ${state.claude.version}` : "Claude Code";
  return { text: state.dir ? `${v} · the mods are in ${state.dir}` : v, tone: null };
}

/// One row per mod: its switch's state, and what the row says under the
/// title (the description, or what a switch in flight is doing). `busy` is
/// the switch in flight, `{ name, enabled }`, if any: its row shows where
/// it is going, and every switch waits for it.
export function modRows(state, busy = null) {
  const usable = !!state?.claude?.installed;
  return (state?.mods ?? []).map((m) => {
    const moving = busy?.name === m.name;
    const on = moving ? !!busy.enabled : !!m.enabled;
    return {
      name: m.name,
      title: m.title || m.name,
      description: moving ? (on ? "Turning on…" : "Turning off…") : m.description,
      checked: usable && on,
      disabled: !usable || !!busy,
      defaultEnabled: !!m.defaultEnabled,
    };
  });
}

/// The note under the list: the reload advice, louder once something has
/// changed since Conch started.
export function footer(state) {
  if (!state?.claude?.installed) return null;
  return { text: RELOAD_NOTE, tone: state.reload ? "accent" : null };
}
