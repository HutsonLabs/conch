// What a terminal tab is running, as far as its tab is concerned. A shell
// whose foreground program is a known agent or full-screen TUI wears that
// program's icon and name in the panels' strips (panels.js); everything else
// is a shell. Pure — the foreground command comes from tmux's
// #{pane_current_command} (shellReconcile.js parses it out of the window
// listing terminals.js polls), the title from the program's own OSC 0/2.

const SVG = (body, attrs = 'fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"') =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" ${attrs}>${body}</svg>`;

/// The term.hut mark's `>_` (favicon.svg) without its tile — a plain shell.
/// Drawn in the tab's own text colour (no iconColor), so it reads as part of
/// the title. viewBox crops favicon.svg's 64-unit canvas to the glyph.
export const SHELL_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="13 11 42 42" fill="none" stroke="currentColor" ' +
  'stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round">' +
  '<polyline points="20,20 34,32 20,44" /><line x1="38" y1="43.5" x2="48" y2="43.5" />' +
  "</svg>";

// Keyed by the program name tmux reports. `label` replaces the tab's title
// unless the program set a more specific one (agents title their task).
const AGENTS = {
  claude: {
    label: "Claude Code",
    color: "#d97757",
    // Claude Code's own pixel mark; wider than tall, so its own viewBox (a
    // square icon box centres it).
    icon:
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 161" fill="currentColor">' +
      '<path d="M223.979 63.79H256v33.087h-32v32.299h-15.861v31.157H192v-31.157h-15.861v31.157H160v-31.157H96v31.157H79.872v-31.157H64v31.157H47.861v-31.157H32v-32.31H0V63.8h32V.333h191.979zM64 63.79h15.872V33.42H64zm112.107 0H192V33.42h-15.893z" />' +
      "</svg>",
  },
  codex: {
    label: "Codex",
    color: "var(--text)",
    icon: SVG('<path d="M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0 -18 0" /><path d="M8 10l2 2l-2 2" /><path d="M13 14h3" />'),
  },
  gemini: {
    label: "Gemini",
    color: "var(--ctp-blue)",
    icon: SVG('<path d="M12 2c.9 5.4 4.6 9.1 10 10c-5.4 .9 -9.1 4.6 -10 10c-.9 -5.4 -4.6 -9.1 -10 -10c5.4 -.9 9.1 -4.6 10 -10z" />', 'fill="currentColor"'),
  },
  aider: {
    label: "aider",
    color: "var(--ctp-green)",
    icon: SVG('<path d="M5 19l7 -14l7 14" /><path d="M8 13h8" />'),
  },
  lazygit: {
    label: "lazygit",
    color: "var(--ctp-peach)",
    icon: SVG('<path d="M7 5m-2 0a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M7 19m-2 0a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M17 9m-2 0a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" /><path d="M7 7v10" /><path d="M17 11c0 3 -4 3 -9 6" />'),
  },
  htop: {
    label: "htop",
    color: "var(--ctp-green)",
    icon: SVG('<path d="M4 20v-5" /><path d="M9 20v-11" /><path d="M14 20v-7" /><path d="M19 20v-15" />'),
  },
  btop: { alias: "htop", label: "btop" },
  top: { alias: "htop", label: "top" },
  nvim: {
    label: "nvim",
    color: "var(--ctp-green)",
    icon: SVG('<path d="M5 20v-16l14 16v-16" />'),
  },
  vim: { alias: "nvim", label: "vim" },
};

const resolve = (cmd) => {
  const a = AGENTS[cmd];
  if (!a) return null;
  return a.alias ? { ...AGENTS[a.alias], label: a.label } : a;
};

/// The agent/TUI `cmd` names, or null for a plain shell. tmux reports a
/// script's interpreter, not the script — Claude Code installed from npm runs
/// as `node` — so a node process whose title is Claude Code's is Claude too.
/// The native install runs ~/.local/share/claude/versions/<version>; Linux
/// sees the name it renames itself to (`claude`), but macOS tmux reads the
/// kernel's p_comm, which stays the binary's file name — a bare version
/// (`2.1.296`). No other program names its binary that way.
export function agentOf(cmd, title = "") {
  if (!cmd) return null;
  const base = String(cmd).split("/").pop().toLowerCase();
  if (AGENTS[base]) return base;
  if ((base === "node" || base === "bun") && /claude/i.test(title)) return "claude";
  if (/^\d+\.\d+\.\d+$/.test(base)) return "claude";
  return null;
}

/// How a terminal tab presents: { icon, color, label|null }. `label` is the
/// agent's name, for a tab whose own title is still the shell's.
export function terminalLook(cmd, title) {
  const a = resolve(agentOf(cmd, title) ?? "");
  if (!a) return { icon: SHELL_ICON, color: "", label: null, agent: null };
  return { icon: a.icon, color: a.color, label: a.label, agent: agentOf(cmd, title) };
}
