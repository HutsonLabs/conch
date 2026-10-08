// Broadcast input (⌘⇧I): type once into the focused pane and the same bytes
// go to every other selected pane in the tab — iTerm2's Broadcast Input, tmux's
// synchronize-panes. This module is the pure state: which panes are targets,
// when the broadcast has gone idle, and which panes are left out by default.
// terminals.js does the fan-out (one pty_write per target, so a local shell
// and an SSH one are the same case) and paints the banner and outlines.
//
// Why not tmux's synchronize-panes: each term.hut pane is its own tmux
// *window* with its own client pty (shellPersist.js), and synchronize-panes
// works on the panes of one window — there is nothing for it to synchronize.
// And a pane with no tmux behind it (a host without it, a Flatpak) would need
// the fan-out anyway. One path for every pane is the one that gets tested.
//
// The risk the whole design answers is typing into the wrong place, so the
// rules lean one way:
//
//   - Per tab. A broadcast belongs to the tab it was started in; nothing here
//     ever reaches across tabs.
//   - Agents are out by default. A pane running an agent TUI (Claude Code and
//     its neighbours) starts excluded, so a broadcast `y` can't approve a tool
//     call in every session — and a pane that *becomes* one mid-broadcast
//     (`claude⏎` broadcast to four shells) drops out on its own, unless the
//     user ⌘-clicked it in on purpose.
//   - Only a target types for the group. Typing in an excluded pane stays in
//     that pane, which is what makes "excluded" safe to leave focused.
//   - Idle means off. Ten minutes without broadcast input and it stops — the
//     banner is loud, but a banner left up all afternoon stops being read.
//
// State is a plain object, never mutated: every function returns the next one
// (or the same object when nothing changed), so terminals.js can tell.

import { cleanTitle, hasFrame } from "./termTitle.js";

/// How long a broadcast survives without input before it switches itself off.
export const BROADCAST_IDLE_MS = 10 * 60_000;

/// Agent CLIs by the name they're run as. Matched against the first word of
/// the pane's title and of the command it is running (OSC 133), so a shell
/// title like "claude ~/repo" counts and "claudette.txt — vim" doesn't.
export const AGENT_NAMES = new Set([
  "claude", "claude-code", "codex", "gemini", "aider", "opencode", "amp",
  "goose", "crush", "qwen", "cursor-agent", "copilot",
]);

// Words that run the next one rather than being the program: `npx claude`,
// `env FOO=1 claude`, `exec claude --resume`.
const LAUNCHERS = new Set([
  "npx", "bunx", "pnpx", "pnpm", "yarn", "dlx", "exec", "command", "env",
  "nohup", "time", "sudo", "caffeinate",
]);

/// The program a command line runs: launchers, VAR=value assignments and
/// flags skipped, path and npm scope and @version stripped — so
/// `npx -y @anthropic-ai/claude-code@latest` is "claude-code".
export function programOf(command) {
  for (const tok of String(command ?? "").trim().split(/\s+/)) {
    if (!tok || tok.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
    // The path strip also takes an npm scope ("@anthropic-ai/"); a token that
    // is nothing but "@something" is left whole rather than emptied.
    const name = (tok.replace(/^.*\//, "").replace(/@[^@]*$/, "") || tok).toLowerCase();
    if (LAUNCHERS.has(name)) continue;
    return name;
  }
  return "";
}

/// Whether a pane looks like it is running an agent TUI. Two signals, either
/// enough:
///   title    the raw OSC title. An animated frame (termTitle.js) is the
///            agent convention outright; otherwise its first word is checked
///            against AGENT_NAMES.
///   command  what the shell is running right now (OSC 133 C, cmdSpans
///            running()) — the earlier and surer signal when integration is on.
export function isAgentPane({ title = "", command = "" } = {}) {
  if (hasFrame(title)) return true;
  const word = cleanTitle(title).split(/\s+/)[0]?.toLowerCase().replace(/[:,]$/, "") ?? "";
  if (AGENT_NAMES.has(word)) return true;
  if (/^claude code\b/i.test(cleanTitle(title))) return true;
  return AGENT_NAMES.has(programOf(command));
}

/// Start a broadcast over `panes` ([{ id, agent }], the tab's panes). Every
/// pane is a target except the agents.
///   targets  the panes that send and receive
///   forced   agent panes the user ⌘-clicked in — never auto-excluded again
///   known    every pane the broadcast has seen, so a split opened later is
///            recognisably new (and joins), and a closed one is dropped
export function startCast(panes, now) {
  return {
    targets: new Set(panes.filter((p) => !p.agent).map((p) => p.id)),
    forced: new Set(),
    known: new Set(panes.map((p) => p.id)),
    lastInput: now,
  };
}

/// ⌘-click: flip one pane in or out. Putting a pane in by hand is a decision
/// the agent rule then respects.
export function toggleTarget(cast, id) {
  if (!cast?.known.has(id)) return cast;
  const targets = new Set(cast.targets);
  const forced = new Set(cast.forced);
  if (targets.delete(id)) forced.delete(id);
  else {
    targets.add(id);
    forced.add(id);
  }
  return { ...cast, targets, forced };
}

/// Follow the tab's panes after a split or a close: gone panes drop out, new
/// ones join (unless they are agents) — a new split in a broadcasting tab is
/// part of the group, as it is in iTerm2 and tmux.
export function syncPanes(cast, panes) {
  if (!cast) return cast;
  const live = new Set(panes.map((p) => p.id));
  const keep = (s) => new Set([...s].filter((id) => live.has(id)));
  const targets = keep(cast.targets);
  for (const p of panes) if (!cast.known.has(p.id) && !p.agent) targets.add(p.id);
  const same = targets.size === cast.targets.size && [...targets].every((id) => cast.targets.has(id))
    && live.size === cast.known.size && [...live].every((id) => cast.known.has(id));
  if (same) return cast;
  return { ...cast, targets, forced: keep(cast.forced), known: live };
}

/// A target pane just started an agent: take it out, unless it was put in by
/// hand. Returns the same object when nothing changed.
export function excludeAgent(cast, id) {
  if (!cast?.targets.has(id) || cast.forced.has(id)) return cast;
  const targets = new Set(cast.targets);
  targets.delete(id);
  return { ...cast, targets };
}

/// Where input typed into `fromId` goes besides `fromId` itself: every other
/// target — or nowhere, when the pane typed into isn't a target.
export function fanTargets(cast, fromId) {
  if (!cast?.targets.has(fromId)) return [];
  return [...cast.targets].filter((id) => id !== fromId);
}

/// Broadcast input happened at `now`.
export const touch = (cast, now) => (cast ? { ...cast, lastInput: now } : cast);

/// Milliseconds before the broadcast idles out; 0 or less means it has.
export const idleLeft = (cast, now) => (cast ? cast.lastInput + BROADCAST_IDLE_MS - now : 0);

/// The banner's line: "Broadcasting to 3 of 4 panes".
export function castLabel(cast, total) {
  const n = cast?.targets.size ?? 0;
  return `Broadcasting to ${n} of ${total} pane${total === 1 ? "" : "s"}`;
}
