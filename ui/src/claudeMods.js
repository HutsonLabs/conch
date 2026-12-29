// Settings › Claude mods: what the pane shows from the backend's state
// (hut_core::claude_mods, through src-tauri/src/claude_mods.rs or a host's
// conch-server; the design site's demo backend answers the same shape,
// design/app/demo.ts). Pure, so the states are testable without a DOM;
// settingsModal.js draws them.
//
// The state, from `claude_mods_list` and `claude_mods_set`:
//   { claude: { installed, path, version }, dir, bundled, reload, kit,
//     mods: [{ name, title, description, defaultEnabled, enabled, installed }],
//     agentView: { off, elsewhere }, error }
// (`agentView` or `kit` missing: an older conch-server. `kit` false: kit, which
// the mods need, isn't installed on that host; null when it can't tell.)
//
// Each host has its own: a Claude session in a pane runs on the pane's host,
// with that host's Claude Code and its mods. Both commands take a `conn`,
// and the pane picks the host ([modHosts]): this machine, or a connected
// server, opening on the active project's. An iPhone or iPad runs no Claude
// Code, so there it is the servers alone.

import { remoteKey } from "./remoteStatus.js";

/// The hosts the pane can manage and the one it opens on. `anchors` are the
/// projects (anchors.js allAnchors), `activeConn` the active project's
/// connection (null: this machine), `connected(conn)` whether that server's
/// session is up (only a connected one can answer), `label(conn)` what a
/// server is called here. Answers `{ hosts: [{ key, conn, label }], selected }`:
/// this machine first (key "local", conn null), then each connected server
/// once, in project order; `selected` the active project's host when it's
/// listed, else the first. `local` false (an iPhone, an iPad): this machine
/// has no Claude Code to manage and isn't listed, so `hosts` can be empty and
/// `selected` null.
export function modHosts({ anchors = [], activeConn = null, connected = () => false, label = (c) => c.host, localLabel = "This Mac", local = true } = {}) {
  const hosts = local ? [{ key: "local", conn: null, label: localLabel }] : [];
  const seen = new Set(["local"]);
  for (const a of anchors) {
    const conn = a?.connection;
    if (!conn || typeof conn !== "object") continue;
    const key = remoteKey(conn);
    if (seen.has(key) || !connected(conn)) continue;
    seen.add(key);
    hosts.push({ key, conn, label: label(conn) });
  }
  const want = activeConn ? remoteKey(activeConn) : "local";
  return { hosts, selected: (hosts.find((h) => h.key === want) ?? hosts[0])?.key ?? null };
}

let hostSource = null;
let hostWatch = null;

/// Where the pane reads its hosts' inputs from (main.js: the anchors and
/// the remote status store), a function answering [modHosts]' argument.
/// Without one the pane manages this machine alone. `watch(fn)` calls `fn`
/// when a server connects or goes, and answers what ends that.
export function setModHostSource(fn, watch = null) {
  hostSource = fn;
  hostWatch = watch;
}

/// Hear of changes to [modHostsNow]; returns what stops it.
export const onModHosts = (fn) => hostWatch?.(fn) ?? (() => {});

/// [modHosts] for the app as it is now.
export function modHostsNow() {
  return modHosts(hostSource?.() ?? {});
}

/// A command's args for the host `conn` (null: this machine, no `conn`).
export const forHost = (args, conn) => (conn ? { ...args, conn } : args);

/// Under the list, always: a switch changes Claude Code's settings, which a
/// session already running reads again only when asked.
export const RELOAD_NOTE = "Running Claude sessions pick this up after /reload-plugins or a restart.";

/// In place of the status line where there is no host to ask.
export const NO_HOST = "Connect to a server to see its Claude mods and turn them on or off.";

/// The line in place of it all on a host without kit, or null. `host` is the
/// host's name in the picker, `local` whether it is this machine, whose kit
/// the pane can set up.
export function needsKit(state, { host = null, local = true } = {}) {
  if (state?.kit !== false) return null;
  const where = !local ? host : /^this /i.test(host ?? "") ? `this${host.slice(4)}` : "this machine";
  return { text: `The mods need kit, which isn't set up on ${where}.`, button: local };
}

/// The status line above the mods: Claude Code's version and where the mods
/// live, or why there is nothing to switch. `tone` "warn" when it's a problem.
/// `host` is the server's label when the pane shows one (null: this machine).
export function claudeLine(state, host = null) {
  if (!state) return { text: "Checking Claude Code…", tone: null };
  if (!state.claude?.installed) {
    return {
      text: host
        ? `Claude Code isn't installed on ${host}, so there's nothing to turn on. ` +
          "Install it there: Conch's server registers its mods with it when it next starts."
        : "Claude Code isn't installed on this machine, so there's nothing to turn on. " +
          "Install it and reopen Settings: Conch registers its mods with it on the next launch.",
      tone: "warn",
    };
  }
  if (!state.bundled && !state.mods?.length) {
    return { text: "This build of Conch doesn't ship its Claude mods.", tone: "warn" };
  }
  const v = state.claude.version ? `Claude Code ${state.claude.version}` : "Claude Code";
  return { text: state.dir && state.kit !== false ? `${v} · the mods are in ${state.dir}` : v, tone: null };
}

/// One row per mod: its switch's state, and what the row says under the
/// title (the description, or what a switch in flight is doing). `busy` is
/// the switch in flight, `{ name, enabled }`, if any: its row shows where
/// it is going, and every switch waits for it.
export function modRows(state, busy = null) {
  const usable = !!state?.claude?.installed && state.kit !== false;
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

/// The row for Claude Code's agent view (`claude agents`), a switch of
/// Claude's own settings on that host; null where the host can't say. What
/// something else sets there (`elsewhere`) isn't the switch's to change.
export function agentViewRow(state, busy = null) {
  const v = state?.agentView;
  if (!state?.claude?.installed || !v) return null;
  const moving = busy?.agentView !== undefined;
  const on = moving ? busy.agentView : !v.off;
  return {
    title: "Claude's agent view",
    description: v.elsewhere
      ? `Turned ${v.off ? "off" : "on"} by ${v.elsewhere}, so it can't be changed here.`
      : "The list `claude agents` opens. Conch's cards work for the agents in it too, so turn it off only if you'd rather not use it: that hides `claude agents`, in Claude sessions started from then on.",
    checked: on,
    disabled: !!v.elsewhere || !!busy,
  };
}

/// The note under the list: the reload advice, louder once something has
/// changed since Conch started.
export function footer(state) {
  if (!state?.claude?.installed || state.kit === false) return null;
  return { text: RELOAD_NOTE, tone: state.reload ? "accent" : null };
}
