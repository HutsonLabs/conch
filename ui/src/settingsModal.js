// The settings modal — the gear beside the notification bell, cmd+, and the
// term.hut ▸ Settings… menu item all land here.
//
// The form is generated from the SECTIONS schema below rather than hand-built
// markup, so adding a preference is one entry here plus its default in
// settings.js. Every control writes through setSettings on input, which
// applies live — hence Done rather than Save.
//
// The schema is also a router. Each section is a pane behind a rail item, and
// **only the pane you are looking at is mounted**: a pane is built the first
// time it is selected and cached from then on. That is not a rendering nicety
// — four of these rows (peers, updates, the th symlink, tmux) probe the
// backend to paint themselves, and a flat form fired all four the moment the
// gear was clicked. Now the probe happens when you go looking for its answer.
//
// Deep links: openSettings("terminal") opens that pane, and a bare ⌘, reopens
// whichever pane you left (uistate's `settingsPane`).
import { div, el, mkBtn, timeAgo } from "./dom.js";
import { asDialog } from "./a11y.js";
import {
  DEFAULTS,
  settings,
  setSettings,
  resetSettings,
  fontAvailable,
  MONO_FAMILY,
  UI_FAMILY,
  MONO_INSTALL_HINT,
  expEnabled,
  onSettingsChange,
} from "./settings.js";
import { getUiState, saveUiState } from "./uistate.js";
import { userFamilies } from "./fontloader.js";
import { runInNewTab } from "./terminals.js";
import { refreshTmux, tmuxInfo, TMUX_HINT } from "./shellPersist.js";
import { watchTmuxInstall } from "./tmuxOfferUi.js";
import { invoke, listen } from "./tauri.js";
import { BUILTIN_THEMES } from "./themes.js";
import { peerBadge, ensurePeerStyles, openPeerPair } from "./peerPair.js";
import { confirmDialog, toast } from "./toast.js";
import { serverDirSetting } from "./remoteIncident.js";
import { unbindAnchorPeer } from "./anchors.js";

// The row types that are not a stored preference: each reports on something
// outside the app (a symlink, a binary, a pairing store, the running version)
// and acts on it, so neither the DEFAULTS check nor Reset applies to them.
const UNSTORED = ["cli", "tmux", "updates", "peers", "pairing"];

// "3m ago" for a peer we can't see right now. The backend timestamps are
// tolerated in either unit and as an ISO string, because a wrong-by-1000
// reading here ("2d ago" for something last seen a minute back) reads as the
// pairing having gone stale, which is exactly the wrong impression.
function lastSeenLabel(lastSeen) {
  if (lastSeen == null) return "";
  const ms = typeof lastSeen === "number"
    ? (lastSeen > 1e11 ? lastSeen : lastSeen * 1000)
    : Date.parse(lastSeen);
  if (!Number.isFinite(ms)) return "";
  return timeAgo(Math.max(0, (Date.now() - ms) / 1000));
}

// Nothing is bundled, so a font field can name a family the machine doesn't
// have — say so rather than silently rendering the fallback. Blank means "use
// the default stack", which only needs a word when the preferred default (Maple
// Mono NF) is itself missing: then it's an install hint, not a mistake.
//
// The check can't be fontAvailable() alone: a user-installed family only becomes
// measurable once fontloader.js has injected it, which is a round trip behind the
// keystroke that named it. The Rust-side index is the authority, so ask it and
// keep fontAvailable() for the system families it deliberately omits. Primed at
// import so the answer is already in hand by the time the modal opens.
let installed = null; // Set of lowercased family names, or null until loaded
userFamilies().then((list) => {
  installed = new Set(list.map((n) => n.toLowerCase()));
  openModal?.refreshWarnings();
});

const isInstalled = (name) => installed?.has(name.toLowerCase()) || fontAvailable(name);

// Until the list lands, say nothing rather than flash a wrong warning.
const missingFont = (value) => {
  const name = value.trim();
  if (!name || installed === null) return null;
  return isInstalled(name) ? null : `"${name}" isn't installed — using the fallback.`;
};
const monoWarn = (value) => {
  if (value.trim() || installed === null) return missingFont(value);
  return isInstalled(MONO_FAMILY)
    ? null
    : `${MONO_FAMILY} isn't installed. Get it with \`${MONO_INSTALL_HINT}\`, or name a family you have.`;
};

// The shipped themes, in registry order — this dropdown is the only thing in
// the app that changes its colors.
const themeOptions = () => BUILTIN_THEMES.map((t) => [t.id, t.name]);

// One glyph per pane, drawn at 12px by .settings-tab-ic and set via innerHTML
// (the CHECK_SVG precedent in dom.js). In currentColor so a rail item's own
// state — resting, hovered, selected — colors its icon with its label.
// Tabler unless noted; each keeps its source's viewBox and stroke.
const svg = (inner, viewBox = "0 0 24 24") =>
  `<svg viewBox="${viewBox}" aria-hidden="true">${inner}</svg>`;
const stroked = (d) =>
  svg(
    '<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" ' +
      `stroke-width="2">${d.map((p) => `<path d="${p}"/>`).join("")}</g>`,
  );

const ICONS = {
  // Tabler "palette".
  appearance: stroked([
    "M12 21a9 9 0 0 1 0-18c4.97 0 9 3.582 9 8c0 1.06-.474 2.078-1.318 2.828S17.693 15 16.5 15H14" +
      "a2 2 0 0 0-1 3.75A1.3 1.3 0 0 1 12 21",
    "M7.5 10.5a1 1 0 1 0 2 0a1 1 0 1 0-2 0m4-3a1 1 0 1 0 2 0a1 1 0 1 0-2 0m4 3a1 1 0 1 0 2 0a1 1 0 1 0-2 0",
  ]),
  // Tabler "terminal-2", the Terminal pane header's own glyph (index.html).
  terminal: stroked([
    "M8 9l3 3l-3 3",
    "M13 15l3 0",
    "M3 4m0 2a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v12a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2z",
  ]),
  // Tabler "code".
  editor: stroked(["m7 8l-4 4l4 4m10-8l4 4l-4 4M14 4l-4 16"]),
  lsp: stroked([
    "M3 6a2 2 0 0 1 2 -2h14a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2H5a2 2 0 0 1 -2 -2Z",
    "M8 7 5.5 9.5 8 12",
    "m16 7 2.5 2.5L16 12",
    "M9 16v3.5",
    "M15 16v3.5",
  ]),
  // Phosphor "broom".
  housekeeping: svg(
    '<path fill="currentColor" d="M235.5 216.81c-22.56-11-35.5-34.58-35.5-64.8v-17.28a15.94 15.94 0 0 0' +
      "-10.09-14.87L165 110a8 8 0 0 1-4.48-10.34l21.32-53a28 28 0 0 0-16.1-37a28.14 28.14 0 0 0-35.82 16" +
      "a.6.6 0 0 0 0 .12L108.9 79a8 8 0 0 1-10.37 4.49L73.11 73.14a15.89 15.89 0 0 0-17.37 3.66C34.68 98.45 " +
      "24 123.75 24 152a111.45 111.45 0 0 0 31.18 77.53A8 8 0 0 0 61 232h171a8 8 0 0 0 3.5-15.19M67.14 88" +
      "l25.41 10.3a24 24 0 0 0 31.23-13.45l21-53c2.56-6.11 9.47-9.27 15.43-7a12 12 0 0 1 6.88 15.92l-21.4 " +
      "52.99a24 24 0 0 0 13.43 31.14l24.88 9.83V153L55.77 101.71A109 109 0 0 1 67.14 88m48 128a87.53 87.53 " +
      "0 0 1-24.34-42a8 8 0 0 0-15.49 4a105.2 105.2 0 0 0 18.36 38H64.44A95.54 95.54 0 0 1 40 152a85.9 " +
      '85.9 0 0 1 7.73-36.29l137.8 55.12c3 18 10.56 33.48 21.89 45.16Z"/>',
    "0 0 256 256",
  ),
  peers: svg(
    '<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5">' +
      '<path stroke-linejoin="round" d="M5.517 3a1.5 1.5 0 1 0 0 3a1.5 1.5 0 0 0 0-3m13 0a1.5 1.5 0 1 0 0 3' +
      'a1.5 1.5 0 0 0 0-3"/>' +
      '<path d="M10.017 6h.5m3 0h.5"/>' +
      '<path stroke-linejoin="round" d="M20.517 14v3c0 .465 0 .697-.039.89a2 2 0 0 1-1.571 1.572c-.193.038' +
      "-.426.038-.89.038M3.517 14v3c0 .465 0 .697.038.89a2 2 0 0 0 1.571 1.572c.194.038.426.038.89.038" +
      '"/>' +
      '<path d="M13.517 17.002c.62.01.97.055 1.207.29c.293.294.293.765.293 1.708s0 1.414-.293 1.707s-.765' +
      ".293-1.707.293h-2c-.943 0-1.415 0-1.708-.293s-.292-.764-.292-1.707s0-1.414.292-1.707c.236-.236.588" +
      "-.282 1.208-.29q.225-.004.5-.003h2q.275 0 .5.002Zm-3 0V15.5a1.5 1.5 0 0 1 3 0v1.502" +
      '"/>' +
      '<path stroke-linejoin="round" d="M5.498 11.506h-1.77c-.205 0-.412-.03-.6-.116c-.615-.277-.927-.643' +
      "-1.072-.871a.38.38 0 0 1 .019-.421c.712-.993 2.363-1.592 3.423-1.592m.004 3h1.77c.205 0 .412-.03.6" +
      "-.116c.615-.277.927-.643 1.072-.871a.38.38 0 0 0-.019-.421c-.712-.993-2.363-1.592-3.423-1.592m12.997 " +
      "3h-1.77c-.206 0-.413-.03-.601-.116c-.615-.277-.927-.643-1.072-.871a.38.38 0 0 1 .019-.421c.712-.993 " +
      "2.363-1.592 3.424-1.592m.003 3h1.77c.205 0 .412-.03.6-.116c.615-.277.927-.643 1.072-.871a.38.38 0 0 " +
      '0-.019-.421c-.712-.993-2.363-1.592-3.424-1.592"/></g>',
  ),
  // Tabler "terminal".
  cli: stroked(["m5 7l5 5l-5 5m7 2h7"]),
  // A host with a link running off it.
  remote: svg(
    '<g fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M1.6 2h6v4.4h-6z"/><path d="M4.6 6.4v1.8"/><path d="M2.8 8.2h3.6"/>' +
      '<path d="M7.6 4.2h2.8v5.6"/></g>',
    "0 0 12 12",
  ),
  // Tabler "versions".
  updates: stroked(["M10 7a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-6a2 2 0 0 1-2-2zM7 7v10M4 8v8"]),
  // Tabler "microscope".
  experiments: stroked([
    "M5 21h14M6 18h2m-1 0v3m2-10l3 3l6-6l-3-3zm1.5 1.5L9 14m8-11l3 3m-8 15a6 6 0 0 0 3.715-10.712",
  ]),
};

// One entry per pane. `id` is what a deep link names and what uistate
// remembers; `fields` is the pane's form. A section that outgrows a field list
// can carry a `render(pane)` instead of (or beside) its fields — the escape
// hatch the peers table will want when it grows filters and a pairing log.

/// How long a rescan's answers are given to arrive before the Refresh button
/// calls itself done. Matches the window the backend keeps its query receiver
/// open for (workspace.rs RESCAN_WINDOW), minus the tail nobody waits through.
const RESCAN_SETTLE_MS = 1800;
const SECTIONS = [
  {
    id: "appearance",
    title: "Appearance",
    icon: ICONS.appearance,
    fields: [
      { key: "theme", type: "select", label: "Theme", options: themeOptions(),
        hint: "Terminal, editor and the fleet all follow it — live." },
      { key: "fontUi", type: "text", label: "Interface font",
        placeholder: `${UI_FAMILY} (default)`,
        hint: "The app's own chrome: labels, buttons, menus. Any installed family.",
        warn: missingFont },
      { key: "fontMono", type: "text", label: "Mono font",
        placeholder: `${MONO_FAMILY} (default)`,
        hint: "Shared by the terminal, the editor and every mono readout.",
        warn: monoWarn },
      { key: "uiScale", type: "number", label: "UI scale", min: 50, max: 200, step: 10,
        unit: "%", hint: "The whole app — ⌘+ / ⌘− / ⌘0 adjust it too." },
      { key: "termFontSize", type: "number", label: "Terminal size", min: 8, max: 32, unit: "px" },
      { key: "editorFontSize", type: "number", label: "Editor size", min: 8, max: 32, unit: "px" },
    ],
  },
  {
    id: "terminal",
    title: "Terminal",
    icon: ICONS.terminal,
    fields: [
      { key: "termCursorStyle", type: "select", label: "Cursor",
        options: [["block", "block"], ["bar", "bar"], ["underline", "underline"]] },
      { key: "termCursorBlink", type: "toggle", label: "Blink cursor" },
      { key: "termCopyOnSelect", type: "toggle", label: "Copy on select",
        hint: "Selecting text in the terminal copies it to the clipboard." },
      { key: "termScrollback", type: "number", label: "Scrollback", min: 100, max: 200000,
        step: 100, unit: "lines" },
      { key: "termRetainAnchors", type: "number", label: "Parked projects", min: 0, max: 8,
        unit: "anchors",
        hint: "Shells (and scrollback) kept alive for projects you switch away from; the oldest beyond this is hung up." },
      { key: "tmux", type: "tmux", label: "Persistent shells",
        hint: "Without it, a restart replays saved scrollback into a fresh shell — history, but not your running jobs." },
      { key: "tmuxStatus", type: "toggle", label: "tmux status line",
        hint: "The one-line bar at the foot of each persistent shell: project name, running command. Off, tmux is invisible." },
      { key: "tmuxOffer", type: "toggle", label: "Offer tmux at launch",
        hint: "Ask to install tmux when the app starts without it." },
    ],
  },
  {
    id: "editor",
    title: "Editor",
    icon: ICONS.editor,
    fields: [
      { key: "editorKeymap", type: "select", label: "Keybindings",
        options: [
          ["default", "standard (VS Code-style)"],
          ["vim", "vim"],
          ["emacs", "emacs"],
        ],
        hint: "vim and emacs sit on top of the standard set. In vim, :w saves. " +
          "⌘⇧/ lists every chord." },
      { key: "editorHints", type: "toggle", label: "Contextual hints",
        hint: "A one-line tip when a shortcut would have helped — each shown at most " +
          "twice, and never again once you close it." },
      { key: "editorTabSize", type: "number", label: "Indent width", min: 1, max: 8, unit: "spaces" },
      { key: "editorWrap", type: "toggle", label: "Word wrap" },
      { key: "editorSticky", type: "toggle", label: "Sticky scroll",
        hint: "Pin the enclosing function and block headers above the code." },
      { key: "editorBreadcrumbs", type: "toggle", label: "Breadcrumbs",
        hint: "Show file › class › method for the caret in the editor header; " +
          "click a crumb to pick among its siblings. ⌘⇧O lists every symbol." },
      { key: "editorCompletion", type: "toggle", label: "Words and snippets",
        hint: "Complete from the words already in the file and a snippet set per " +
          "language, whether or not a language server is installed. In prose " +
          "(markdown, plain text) only on ⌃Space." },
      { key: "editorGitGutter", type: "toggle", label: "Git change marks",
        hint: "Mark added, modified and removed lines beside the line numbers; " +
          "click a mark to see or revert the change." },
      { key: "editorGhostText", type: "select", label: "AI inline completion",
        options: [
          ["off", "off"],
          ["manual", "on request (⌥\\)"],
          ["auto", "automatic"],
        ],
        hint: "A dim suggestion after the caret, from your own claude CLI and " +
          "its credentials — Tab accepts, Esc dismisses. Automatic asks on " +
          "its own when you pause at the end of a line." },
      { key: "editorFormatOnSave", type: "toggle", label: "Format on save",
        hint: "Run the language server's formatter when you press \u2318S. Autosave " +
          "never reformats, and a file with no server for it saves unchanged." },
      { key: "editorOpenExternal", type: "select", label: "Files the editor can't show",
        options: [
          ["ask", "ask before opening elsewhere"],
          ["always", "open in the default app"],
          ["never", "keep them here"],
        ],
        hint: "PDFs and binaries. Images, audio, video and notebooks always preview " +
          "in the pane; anything with no viewer falls back to a hex dump. Remote and " +
          "browser sessions have no desktop app to hand off to, so they preview either way." },
    ],
  },
  {
    id: "lsp",
    title: "LSP",
    icon: ICONS.lsp,
    fields: [
      { key: "lspEnabled", type: "toggle", label: "Use language servers",
        hint: "Off falls cmd+click back to the text-search tier." },
      { key: "lspAutoInstall", type: "toggle", label: "Install servers automatically",
        hint: "When a workspace opens, install the language servers its files need — " +
          "with Homebrew or bun, on the workspace's own host. Progress shows in the " +
          "title bar; its × declines a server for good. Off leaves the status chip's " +
          "Install menu as the only route." },
      { key: "lspSignatureHelp", type: "toggle", label: "Signature help",
        hint: "Show a call's parameters while typing its arguments." },
    ],
  },
  {
    // Fleet-gated: every housekeeping surface — the broom drawer, its badge,
    // the leftover scan itself — lives inside the fleet dashboard
    // (dashboard.js), so with that experiment off these two switches steer a
    // panel nobody can open. A preference for a feature you cannot reach is
    // worse than no preference at all.
    id: "housekeeping",
    title: "Housekeeping",
    icon: ICONS.housekeeping,
    when: () => expEnabled("Fleet"),
    fields: [
      { key: "hkAutoClean", type: "toggle", label: "Auto-clean safe leftovers",
        hint: "Removes agent worktrees and branches that are clean AND fully merged " +
          "once they've sat for the days below. Anything with uncommitted changes " +
          "only ever rings the bell — it is never auto-removed." },
      { key: "hkAutoCleanDays", type: "number", label: "After", min: 1, max: 90,
        unit: "days" },
    ],
  },
  {
    id: "peers",
    title: "Pairing",
    icon: ICONS.peers,
    // Experiment-gated: with the switch off the daemon does not advertise,
    // listen or poll, so a pane offering to pair would be offering something
    // that cannot happen. Turn it on in Experiments.
    when: () => expEnabled("Pairing"),
    fields: [
      { key: "peers", type: "peers", label: "Paired",
        hint: "Machines whose device key this Mac has pinned, and which have pinned " +
          "this one back. Commands and files travel straight to them over a pinned " +
          "encrypted link — never over SSH, and never falling back to it. " +
          "Unpairing here drops the key on this side." },
      { key: "pairing", type: "pairing", label: "Pair",
        hint: "Pairing needs both machines: open this pane on the other one and " +
          "press \u201cAllow pairing\u201d, then pair it from here. Six words appear " +
          "on both screens \u2014 they must match." },
    ],
  },
  {
    id: "remote",
    title: "Remote",
    icon: ICONS.remote,
    fields: [
      { key: "remoteServerDir", type: "text", label: "Server directory",
        placeholder: "~/.hut_server (default)",
        hint: "Where term.hut installs its server on SSH hosts, for a host whose home " +
          "directory can't run programs (mounted noexec). An absolute path, or one under ~/. " +
          "Used for every install from the next connect on.",
        // The installer refuses anything else, and a remedy never sends it.
        validate: (v) => (v.trim() && !serverDirSetting(v) ? "Use an absolute path, or one under ~/" : "") },
    ],
  },
  {
    id: "cli",
    title: "CLI",
    icon: ICONS.cli,
    fields: [
      { key: "cliLink", type: "cli", label: "Shell command",
        hint: "Links th into /usr/local/bin so any shell can drive the app." },
    ],
  },
  // GUI only: a browser page served by `th web` can't swap the .app, and the
  // app-menu entry point this mirrors doesn't exist there either. __TAURI__ is
  // already settled at import time (withGlobalTauri injects before scripts).
  ...(window.__TAURI__
    ? [{
        id: "updates",
        title: "Updates",
        icon: ICONS.updates,
        fields: [{ key: "updates", type: "updates", label: "Version" }],
      }]
    : []),
  {
    // Last on the rail on purpose: nothing here is load-bearing, and a pane
    // full of switches that change what the app *has* should not sit above the
    // panes that change how it behaves.
    id: "experiments",
    title: "Experiments",
    icon: ICONS.experiments,
    blurb:
      "Half-built surfaces, off by default. They work, but they haven't earned " +
      "their keyboard shortcut yet \u2014 expect them to change shape, or to leave.",
    fields: [
      { key: "expFleet", type: "toggle", label: "Fleet dashboard",
        hint: "A panel (\u23183) listing every agent on this machine and on every " +
          "paired device. The data behind it is sound; the panel is not pulling " +
          "its weight yet. Off, \u23183 stays on the editor and the fleet palette " +
          "(\u2318\u21e7A) is the way to reach an agent anywhere." },
      { key: "expPairing", type: "toggle", label: "Pairing",
        hint: "Trust another machine and reach its projects over a pinned encrypted " +
          "link \u2014 the Pairing pane, the titlebar\u2019s \u201cdevices found\u201d pill, and " +
          "peer projects in the switcher. Off, this machine advertises nothing, " +
          "binds no peer port and never probes the network; a paired device has " +
          "been seen to disturb the terminal, which is why it is off by default." },
      { key: "expNotifications", type: "toggle", label: "Notifications",
        hint: "The titlebar bell and its OS banners \u2014 agents appearing, finishing " +
          "or waiting on you. Off, nothing interrupts and the bell is hidden; " +
          "agents are unaffected, and the fleet palette still shows what they are doing." },
      // The banner half of the switch above, and the only survivor of the
      // retired Agents pane: the bell records either way, so this decides
      // whether macOS is told as well. It sits here rather than in a pane of
      // its own because it is meaningless while Notifications is off.
      { key: "agentNotify", type: "toggle", label: "System notifications",
        when: () => expEnabled("Notifications"),
        hint: "Within Notifications: banners for agents that appear, finish or need " +
          "you. Off, the titlebar bell still collects everything \u2014 macOS just " +
          "isn't told." },
    ],
  },
];

/// Is this section or field on show right now? A `when` predicate ties a pane
/// (or a single row) to something that can change under it — so far always an
/// experiment flag. Everything without one is unconditional, which is nearly
/// everything.
const visible = (x) => !x.when || x.when();

const shownSections = () => SECTIONS.filter(visible);
const shownFields = (section) => section.fields.filter(visible);

/// The preferences a section owns — what "Reset this section" puts back, and
/// nothing else. The unstored rows have no default to restore. A row hidden
/// behind a `when` still belongs to the section: Reset puts back what the pane
/// owns, not merely what it is showing this second.
const storedKeys = (section) =>
  section.fields.filter((f) => !UNSTORED.includes(f.type)).map((f) => f.key);

/// What the rail and the open panes are showing, as one string. The modal
/// re-reads it after every preference change and only rebuilds when it moved —
/// a rebuild on each keystroke would take the caret out of the field being
/// typed into.
const visibilitySig = () =>
  shownSections().map((s) => `${s.id}:${shownFields(s).map((f) => f.key).join(",")}`).join("|");

/// Does a field answer the search box? Both halves count: "scrollback" finds
/// the field by its label, "clipboard" finds copy-on-select by its hint alone.
const fieldMatches = (f, term) =>
  `${f.label} ${f.hint ?? ""}`.toLowerCase().includes(term);

const sectionMatches = (section, term) =>
  section.title.toLowerCase().includes(term) ||
  shownFields(section).some((f) => fieldMatches(f, term));

let openModal = null;

/// Open the settings modal, or focus the one already up (cmd+, twice, or the
/// gear while the menu item was used — only ever one).
///
/// `pane` deep-links to a section id ("terminal", "agents", …); without one
/// the modal reopens on the pane it was last left on.
export function openSettings(pane) {
  if (openModal) {
    if (pane) openModal.showPane(pane);
    return openModal.panel.focus();
  }
  openModal = new SettingsModal(pane);
  openModal.open();
}

export function isSettingsOpen() {
  return !!openModal;
}

class SettingsModal {
  constructor(pane) {
    this.want = pane;
    this.panes = new Map(); // section id -> { el, section, rows, warnPainters }
    this.tabs = new Map(); // section id -> rail button
    this.active = null;
    this.query = "";
    // Live-data panes register their cleanup here. The modal is rebuilt on
    // every open, so anything that outlives close() repaints a detached node
    // for the rest of the session.
    this.pollers = [];
    this.unlisteners = [];
  }

  open() {
    this.overlay = div("modal-overlay");
    this.panel = div("modal settings-modal");
    this.panel.tabIndex = -1;
    this.overlay.appendChild(this.panel);

    const head = div("settings-head");
    head.append(el("h2", "modal-title", "Settings"), this.searchBox());
    this.panel.appendChild(head);

    const shell = div("settings-shell");
    this.rail = div("settings-rail");
    this.rail.setAttribute("role", "tablist");
    this.rail.setAttribute("aria-orientation", "vertical");
    this.rail.setAttribute("aria-label", "Settings sections");
    this.rail.addEventListener("keydown", (e) => this.onRailKey(e));
    for (const section of shownSections()) this.rail.appendChild(this.railItem(section));
    this.paneHost = div("settings-panes");
    shell.append(this.rail, this.paneHost);
    this.panel.appendChild(shell);

    const actions = div("modal-actions");
    actions.append(
      // The blunt instrument, kept but demoted: every pane's own Reset is the
      // one that fits a single question, and this one is now the exception
      // rather than the only way out.
      mkBtn("Reset all settings", "modal-btn", () => {
        resetSettings();
        this.remount();
      }),
      mkBtn("Done", "modal-btn primary", () => this.close()),
    );
    this.panel.appendChild(actions);

    this.showPane(this.want ?? getUiState().settingsPane);

    // Escape closes; so does a click on the backdrop, never inside the panel.
    // ⌘F is the search box, the way it is the find bar everywhere else — and
    // it has to be taken here, because keys.js stands down while a modal is up.
    this.onKey = (e) => {
      if (document.querySelector(".confirm-overlay")) return; // a dialog on top owns the keys
      if (e.key === "Escape") {
        e.stopPropagation();
        this.close();
      } else if (e.key === "f" && e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        e.stopPropagation();
        this.search.focus();
        this.search.select?.();
      }
    };
    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close();
    });
    document.addEventListener("keydown", this.onKey, true);

    // A flag flipped in the Experiments pane can take another pane off the rail
    // (Housekeeping follows the fleet) or a row out of the pane you are looking
    // at, and it has to happen under your hand rather than at the next open.
    this.sig = visibilitySig();
    this.offSettings = onSettingsChange(() => this.followVisibility());

    document.body.appendChild(this.overlay);
    this.releaseDialog = asDialog(this.overlay, this.panel);
    this.panel.focus();
  }

  searchBox() {
    const input = el("input", "settings-input settings-search");
    input.type = "search";
    input.spellcheck = false;
    input.autocapitalize = "off";
    input.placeholder = "Search settings (⌘F)";
    input.setAttribute("aria-label", "Search settings");
    input.addEventListener("input", () => this.filter(input.value));
    this.search = input;
    return input;
  }

  railItem(section) {
    const btn = el("button", "settings-tab");
    btn.type = "button";
    btn.id = `set-tab-${section.id}`;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-controls", `set-pane-${section.id}`);
    btn.setAttribute("aria-selected", "false");
    btn.tabIndex = -1;
    const glyph = el("span", "settings-tab-ic");
    glyph.innerHTML = section.icon;
    btn.append(glyph, el("span", null, section.title));
    btn.addEventListener("click", () => this.showPane(section.id, { focus: true }));
    this.tabs.set(section.id, btn);
    return btn;
  }

  /// ↑/↓ walk the rail, skipping whatever the search box has filtered out, and
  /// select as they go — the WAI-ARIA automatic-activation pattern, which is
  /// right here because selecting a pane costs nothing and shows the answer.
  onRailKey(e) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const shown = shownSections().filter((s) => !this.tabs.get(s.id).hidden);
    if (!shown.length) return;
    const at = shown.findIndex((s) => s.id === this.active);
    const step = e.key === "ArrowDown" ? 1 : -1;
    const next = shown[(at + step + shown.length) % shown.length];
    this.showPane(next.id, { focus: true });
  }

  /// Show one pane, building it on first sight. An unknown id (a stale
  /// remembered pane, a deep link naming a section that no longer exists, the
  /// Updates pane outside the GUI) falls back to the first section rather than
  /// leaving the modal blank.
  showPane(id, { focus = false } = {}) {
    const shown = shownSections();
    const section = shown.find((s) => s.id === id) ?? shown[0];
    if (!this.panes.has(section.id)) {
      const pane = this.buildPane(section);
      this.panes.set(section.id, pane);
      this.paneHost.appendChild(pane.el);
    }
    this.active = section.id;
    for (const [pid, pane] of this.panes) pane.el.hidden = pid !== section.id;
    for (const [tid, tab] of this.tabs) {
      const on = tid === section.id;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
    }
    // Remembered for the next bare ⌘, — settings is a place you come back to,
    // usually to the pane you were just in.
    saveUiState({ settingsPane: section.id });
    this.paintHits();
    if (focus) this.tabs.get(section.id).focus();
  }

  buildPane(section) {
    const pane = {
      section,
      el: div("settings-pane"),
      rows: [], // [{ f, node }] — what the search highlights
      warnPainters: [],
    };
    pane.el.id = `set-pane-${section.id}`;
    pane.el.setAttribute("role", "tabpanel");
    pane.el.setAttribute("aria-labelledby", `set-tab-${section.id}`);
    pane.el.tabIndex = 0;
    pane.el.appendChild(div("settings-section", section.title));
    // Optional pane-level preamble. Only Experiments carries one so far: what
    // the whole pane means is not a fact about any single switch in it.
    if (section.blurb) pane.el.appendChild(div("settings-pane-blurb", section.blurb));
    this.painting = pane; // where row() files its warning painters
    for (const f of shownFields(section)) {
      const node =
        f.type === "cli" ? this.cliRow(f)
        : f.type === "tmux" ? this.tmuxRow(f)
        : f.type === "updates" ? this.updatesRow(f)
        : f.type === "peers" ? this.peersRow(f)
        : f.type === "pairing" ? this.pairingRow(f)
        : this.row(f);
      pane.rows.push({ f, node });
      pane.el.appendChild(node);
    }
    section.render?.(pane.el);
    const keys = storedKeys(section);
    if (keys.length) {
      const foot = div("settings-pane-foot");
      foot.appendChild(
        mkBtn("Reset this section", "modal-btn", () => {
          setSettings(Object.fromEntries(keys.map((k) => [k, DEFAULTS[k]])));
          this.remount(section.id);
        }),
      );
      pane.el.appendChild(foot);
    }
    return pane;
  }

  /// Throw built panes away so they repaint from the current values — what a
  /// Reset needs, since every control read its value once at build time. With
  /// an id, only that pane; without one, all of them. The active pane is
  /// rebuilt immediately; the rest stay lazy, exactly as on first open.
  remount(id) {
    // "Reset this section" destroys the very button that was clicked, so the
    // caret would land on <body> behind the dialog. Put it on the rail instead
    // — but only when the thing that had focus is the thing being rebuilt.
    const orphaned = this.paneHost.contains(document.activeElement);
    for (const [pid, pane] of [...this.panes]) {
      if (id && pid !== id) continue;
      pane.el.remove();
      this.panes.delete(pid);
    }
    this.showPane(this.active, { focus: orphaned });
  }

  /// Re-read what should be on the rail and in the panes after a preference
  /// change, and rebuild only if it actually moved. The rail is torn down and
  /// laid out again because a pane can come *back* (turn the fleet on and
  /// Housekeeping returns to its place in the order), and the built panes are
  /// thrown away so their row lists are rebuilt from the current answer.
  followVisibility() {
    const sig = visibilitySig();
    if (sig === this.sig) return;
    this.sig = sig;
    const wasActive = this.active;
    const focused = this.paneHost.contains(document.activeElement) ||
      this.rail.contains(document.activeElement);

    this.rail.textContent = "";
    this.tabs.clear();
    for (const section of shownSections()) this.rail.appendChild(this.railItem(section));
    for (const [, pane] of this.panes) pane.el.remove();
    this.panes.clear();

    // The pane you were on may have just left; showPane falls back to the
    // first one that is still there. Keep the caret inside the modal either
    // way — the rail item it was on is a destroyed node now.
    this.showPane(wasActive, { focus: focused });
    if (this.query) this.filter(this.search.value);
  }

  /// Filter the rail to the sections that answer the query, and mark the
  /// matching rows in the pane on screen. A query that leaves the current pane
  /// with nothing to show moves to the first pane that has something.
  filter(text) {
    this.query = text.trim().toLowerCase();
    let firstHit = null;
    for (const section of shownSections()) {
      const hit = !this.query || sectionMatches(section, this.query);
      this.tabs.get(section.id).hidden = !hit;
      if (hit && !firstHit) firstHit = section;
    }
    if (firstHit && this.tabs.get(this.active).hidden) this.showPane(firstHit.id);
    else this.paintHits();
  }

  paintHits() {
    const pane = this.panes.get(this.active);
    if (!pane) return;
    for (const { f, node } of pane.rows) {
      node.classList.toggle("settings-hit", !!this.query && fieldMatches(f, this.query));
    }
  }

  /// Re-run the live warnings without touching the controls, for when the answer
  /// arrives after the form was built (the installed-font list) or a font the
  /// user just named finishes loading. Rebuilding would steal focus mid-typing.
  refreshWarnings() {
    for (const pane of this.panes.values()) {
      for (const paint of pane.warnPainters) paint();
    }
  }

  row(f) {
    const row = div("settings-row");
    const label = el("label", "settings-label", f.label);
    const control = this[f.type](f);
    // A control may be wrapped (the number field carries its unit); the label
    // has to point at the focusable element inside, not the wrapper.
    const focusable = control.matches("input, select") ? control : control.querySelector("input, select");
    focusable.id = `set-${f.key}`;
    label.htmlFor = focusable.id;
    row.append(label, control);
    if (!f.hint && !f.warn) return row;
    const wrap = div("settings-field");
    wrap.append(row);
    if (f.hint) wrap.append(div("settings-hint", f.hint));
    // A warning is live: it re-runs on every keystroke, so naming a font you
    // don't have says so as you type, and clears the moment you fix it.
    if (f.warn) {
      const warn = div("settings-warn");
      const paint = () => {
        const msg = f.warn(focusable.value);
        warn.textContent = msg ?? "";
        warn.hidden = !msg;
      };
      paint();
      focusable.addEventListener("input", paint);
      this.painting.warnPainters.push(paint);
      wrap.append(warn);
    }
    return wrap;
  }

  /// The one row that is not a stored setting: the /usr/local/bin/th symlink.
  /// Fresh Macs have no writable /usr/local/bin, so the boot-time auto-link
  /// (cli.rs ensure_cli_symlink) silently can't act there — this button is the
  /// loud path, and may put up macOS's admin prompt via the backend.
  cliRow(f) {
    const wrap = div("settings-field");
    const row = div("settings-row");
    const label = el("label", "settings-label", f.label);
    const holder = div("settings-cli");
    const btn = mkBtn("Install", "modal-btn", () => install());
    btn.id = `set-${f.key}`;
    label.htmlFor = btn.id;
    holder.appendChild(btn);
    row.append(label, holder);
    const status = div("settings-hint");
    wrap.append(row, status);

    const paint = (s, err) => {
      status.className = err ? "settings-warn" : "settings-hint";
      btn.textContent = "Install";
      btn.disabled = true;
      if (err) {
        status.textContent = err;
        btn.textContent = "Retry";
        btn.disabled = false;
      } else if (!s) {
        status.textContent = f.hint;
      } else if (!s.can_install) {
        status.textContent = "Dev build — only the installed app links the CLI.";
      } else if (s.state === "installed") {
        btn.textContent = "Installed";
        status.textContent = `th is linked at ${s.path}.`;
      } else if (s.state === "stale") {
        btn.textContent = "Repoint";
        btn.disabled = false;
        status.textContent = `${s.path} points at an old install — repoint it here.`;
      } else if (s.state === "foreign") {
        status.className = "settings-warn";
        status.textContent = `${s.path} exists but isn't term.hut's — move it aside first.`;
      } else {
        btn.disabled = false;
        status.textContent = f.hint;
      }
    };
    const refresh = () =>
      invoke("cli_status").then((s) => paint(s)).catch((e) => paint(null, String(e)));
    const install = async () => {
      btn.disabled = true;
      try {
        await invoke("cli_install");
        await refresh();
      } catch (e) {
        paint(null, String(e));
      }
    };
    paint(null);
    refresh();
    return wrap;
  }

  /// Persistent shells: is tmux installed, and a button to install it.
  ///
  /// tmux is NOT bundled, so the app has to be honest about a capability it
  /// may or may not have: this row is the only place that says out loud
  /// whether your shells will survive a restart, and the fallback (Tier 1
  /// scrollback replay) is described rather than left to be discovered.
  ///
  /// The install runs the package-manager command in a NEW terminal tab
  /// rather than as a hidden child process. A package manager should be
  /// watchable, answerable and interruptible, and this app happens to have a
  /// terminal — hiding a brew install behind a spinner in a modal would be
  /// strictly worse than showing it. The modal closes so you can see it.
  tmuxRow(f) {
    const wrap = div("settings-field");
    const row = div("settings-row");
    const label = el("label", "settings-label", f.label);
    const holder = div("settings-cli");
    const btn = mkBtn("Install", "modal-btn", () => install());
    btn.id = `set-${f.key}`;
    label.htmlFor = btn.id;
    holder.appendChild(btn);
    row.append(label, holder);
    const status = div("settings-hint");
    wrap.append(row, status);

    const paint = (info) => {
      if (!info) {
        status.className = "settings-hint";
        status.textContent = "Checking…";
        btn.disabled = true;
        return;
      }
      if (info.available) {
        btn.textContent = "Installed";
        btn.disabled = true;
        status.className = "settings-hint";
        status.textContent =
          `tmux ${info.version} — shells, and the jobs in them, survive quitting term.hut. ` +
          `Each project gets a tmux session named after its folder, with a window per pane; ` +
          `join one from any terminal with \`tmux -L ${info.socket ?? "hut"} attach -t <project>\`. ` +
          `Overrides go in ~/.term-hut/tmux.local.conf. ` +
          `A remote project needs tmux on that host too, and is probed when you open it.`;
        return;
      }
      // Absent is not an error state — the app works, one rung lower — so
      // this is a hint, not a warning.
      btn.textContent = "Install";
      btn.disabled = false;
      status.className = "settings-hint";
      status.textContent = info.too_old
        ? `tmux ${info.version} is too old — 3.2 or newer is needed. ${f.hint} Update it with \`${info.install_hint}\`.`
        : `tmux isn't installed. ${f.hint} Installs with \`${info.install_hint}\`.`;
    };

    const refresh = () =>
      invoke("tmux_probe")
        .then((info) => {
          paint(info);
          // Installed since boot (from a terminal, say): promote the ladder
          // in place so the next pane gets a window.
          if (info?.available && !tmuxInfo().available) refreshTmux().catch(() => {});
        })
        .catch(() => paint({ available: false, install_hint: TMUX_HINT }));
    const install = async () => {
      btn.disabled = true;
      const info = tmuxInfo();
      // Closed first: the install is about to appear in a terminal tab, and
      // leaving a modal over it would hide the very thing worth watching.
      this.close();
      window.dispatchEvent(new CustomEvent("show-panel", { detail: "terminal" }));
      await runInNewTab(info?.install_hint ?? TMUX_HINT);
      watchTmuxInstall();
    };
    paint(null);
    refresh();
    return wrap;
  }

  /// Also not a stored setting: the running version plus the explicit update
  /// check, mirroring the term.hut ▸ Check for Updates… menu item for anyone
  /// who looks in settings first. The check itself lives in Rust
  /// (spawn_manual_update_check) and answers every outcome with a native
  /// dialog, so this row only fires it and comes right back.
  updatesRow(f) {
    const wrap = div("settings-field");
    const row = div("settings-row");
    const label = el("label", "settings-label", f.label);
    const holder = div("settings-cli");
    const btn = mkBtn("Check for Updates…", "modal-btn", () => invoke("update_check"));
    btn.id = `set-${f.key}`;
    label.htmlFor = btn.id;
    holder.appendChild(btn);
    row.append(label, holder);
    const status = div("settings-hint");
    wrap.append(row, status);
    window.__TAURI__.app.getVersion().then((v) => {
      status.textContent = `term.hut ${v}`;
    });
    return wrap;
  }

  /// The paired devices, one row each. Not a stored setting either: the pairing
  /// store lives in the daemon, and this is a view of it plus the one
  /// destructive action it offers.
  ///
  /// A device, not a workspace. What is pinned here is a machine's key; the
  /// folders you open on it are a separate question, asked later and as many
  /// times as you like.
  peersRow(f) {
    ensurePeerStyles();
    const wrap = div("settings-field");
    const list = div("peer-list");
    const status = div("settings-hint", f.hint);
    wrap.append(list, status);

    const paint = (list_, err) => {
      list.replaceChildren();
      if (err) {
        status.className = "settings-warn";
        status.textContent = err;
        return;
      }
      status.className = "settings-hint";
      status.textContent = f.hint;
      if (!list_?.length) {
        list.appendChild(div("peer-empty", "No paired devices yet."));
        return;
      }
      for (const p of list_) list.appendChild(this.peerRow(p, refresh));
    };
    const refresh = () =>
      invoke("peer_list")
        .then((l) => paint(l))
        .catch((e) => paint(null, `Paired devices couldn't be read: ${e}`));
    paint([]);
    refresh();
    // The table changes without this pane doing anything: the other machine
    // completes a pair, a device wakes up, the liveness poller notices. Both
    // halves of the pane follow the same event so they can never disagree
    // about which devices are paired.
    this.onPeerChange(refresh);
    return wrap;
  }

  /// The other half: how a device gets into the list above.
  ///
  /// Three ways in, in the order they are usually needed — let this machine be
  /// paired with, pair with something the network is advertising, or pair with
  /// an address multicast never reaches (a tailnet, a VPN). The third is not a
  /// lesser path: the trust model never depended on discovery being honest, so
  /// a typed address is exactly as safe as a discovered one.
  pairingRow(f) {
    ensurePeerStyles();
    const wrap = div("settings-field");
    const armRow = div("peer-row");
    const armLabel = el("span", "peer-name", "Allow this Mac to be paired");
    const armBtn = mkBtn("Allow pairing", "modal-btn", () => this.toggleArm(armBtn, armLabel));
    armRow.append(armLabel, armBtn);

    const found = div("peer-found");
    const manual = div("peer-manual");
    const status = div("settings-hint", f.hint);

    // The heading carries the rescan, because a list that can be wrong needs
    // the way to re-ask sitting on the list itself — not somewhere the person
    // reading a wrong row has to go looking for it.
    const heading = div("settings-section peer-section");
    heading.append(el("span", "", "Devices on this network"));
    // mDNS is a question and a wait: the call returns the moment the query is
    // on the wire, and the answers land over the next second or two. So the
    // button stays busy until they have — a Refresh that snapped back to
    // "nothing found" and then quietly filled in would read as a failure.
    const rescanBtn = mkBtn("Refresh", "modal-btn peer-refresh", async () => {
      if (rescanBtn.disabled) return;
      rescanBtn.disabled = true;
      rescanBtn.textContent = "Looking\u2026";
      try {
        paint(await invoke("peer_rescan"));
      } catch (e) {
        toast(`Couldn't rescan the network: ${e}`, "err");
      }
      this.pollers.push(
        setTimeout(() => {
          refresh();
          rescanBtn.disabled = false;
          rescanBtn.textContent = "Refresh";
        }, RESCAN_SETTLE_MS),
      );
    });
    heading.append(rescanBtn);

    // Only rendered when something is actually hidden: a permanent "show
    // dismissed" on an empty dismissal list is a control that does nothing.
    const hidden = div("peer-hidden");
    const paintHidden = async () => {
      let n = 0;
      try {
        n = (await invoke("peer_dismissed_count")) ?? 0;
      } catch {
        n = 0;
      }
      hidden.replaceChildren();
      if (!n) return;
      hidden.append(
        el("span", "settings-hint", `${n} device${n === 1 ? "" : "s"} dismissed.`),
        mkBtn("Show them", "modal-btn", async () => {
          try {
            await invoke("peer_undismiss_all");
          } catch (e) {
            return toast(`Couldn't restore them: ${e}`, "err");
          }
          refresh();
        }),
      );
    };

    wrap.append(armRow, heading, found, hidden, manual, status);

    const paint = (devices) => {
      found.replaceChildren();
      if (!devices?.length) {
        found.appendChild(
          div(
            "peer-empty",
            "Nothing unpaired found. The other machine has to be running term.hut " +
              "on the same network — otherwise use its address below.",
          ),
        );
        return;
      }
      for (const d of devices) found.appendChild(this.discoveredRow(d, refresh));
    };
    const refresh = () => {
      invoke("peer_discovered").then(paint).catch(() => paint([]));
      paintHidden();
      this.paintArm(armBtn, armLabel);
    };
    paint([]);
    refresh();
    // Discovery is a poll, not a subscription: mDNS arrivals and expiries are
    // not events this window hears, and a pane that only ever painted once
    // would say "nothing found" about a machine that showed up ten seconds
    // later. Cleared when the modal closes (see close()).
    this.pollers.push(setInterval(refresh, 4000));
    this.onPeerChange(refresh);

    manual.append(div("settings-section", "Or pair by address"));
    const row = div("peer-row");
    const input = el("input", "settings-input peer-addr");
    input.type = "text";
    input.spellcheck = false;
    input.autocapitalize = "off";
    input.placeholder = "hostname, IP, or host:port";
    const go = mkBtn("Pair\u2026", "modal-btn", async () => {
      const host = input.value.trim();
      if (!host) return input.focus();
      if (await openPeerPair({ host, name: host })) {
        input.value = "";
        refresh();
      }
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        go.click();
      }
    });
    row.append(input, go);
    manual.appendChild(row);
    return wrap;
  }

  discoveredRow(d, refresh) {
    const row = div("peer-row");
    const name = el("span", "peer-name", d.name || d.host);
    name.title = `${d.host}\nDevice fingerprint: ${d.fingerprint}`;
    row.append(
      name,
      el("span", "peer-when", d.host),
      // Dismiss before Pair: the destructive-looking one is the harmless one
      // here, and putting it first keeps Pair in the same place on every row
      // whether or not a device can be dismissed.
      mkBtn("Dismiss", "modal-btn", async () => {
        try {
          await invoke("peer_dismiss", { fingerprint: d.fingerprint });
        } catch (e) {
          return toast(`Couldn't dismiss it: ${e}`, "err");
        }
        refresh();
      }),
      mkBtn("Pair\u2026", "modal-btn", async () => {
        if (await openPeerPair({ host: d.host, name: d.name })) refresh();
      }),
    );
    return row;
  }

  /// The armed window is a countdown, not a toggle: it closes on its own, and a
  /// button that still said "Stop allowing" after it lapsed would be lying.
  async paintArm(btn, label) {
    let secs = 0;
    try {
      secs = (await invoke("peer_armed")) ?? 0;
    } catch {
      secs = 0;
    }
    btn.textContent = secs > 0 ? "Stop allowing" : "Allow pairing";
    label.textContent =
      secs > 0
        ? `Waiting for a device to pair \u2014 ${Math.ceil(secs / 60)} min left`
        : "Allow this Mac to be paired";
  }

  async toggleArm(btn, label) {
    const armed = btn.textContent === "Stop allowing";
    try {
      await invoke(armed ? "peer_disarm" : "peer_arm");
    } catch (e) {
      return toast(`Couldn't ${armed ? "close" : "open"} the pairing window: ${e}`, "err");
    }
    this.paintArm(btn, label);
  }

  /// Subscribe a repaint to `peer://changed` for as long as the modal is up.
  /// Both peer panes want it, and neither may leave a listener behind — the
  /// modal is rebuilt on every open, so a leaked subscription would repaint a
  /// detached node once per event, forever.
  onPeerChange(fn) {
    listen("peer://changed", () => fn())
      .then((un) => {
        if (this.unlisteners) this.unlisteners.push(un);
        else un();
      })
      .catch(() => {});
  }

  peerRow(p, refresh) {
    const row = div("peer-row");
    const name = el("span", "peer-name", p.displayName || p.fingerprint || p.id);
    // The fingerprint is the identity that was actually verified during
    // pairing, so it stays reachable — in the tooltip, where it doesn't
    // compete with the name for a row this narrow.
    name.title =
      `Device fingerprint: ${p.fingerprint ?? "unknown"}` +
      // pairedAt is Unix *seconds* (what store.rs persists); Date wants ms.
      (p.pairedAt ? `\nPaired ${new Date(p.pairedAt * 1000).toLocaleString()}` : "");
    row.appendChild(name);

    // Degraded outranks offline in the badge: it's the state that has a fix,
    // and the tooltip is where that fix is spelled out.
    const badge = peerBadge(p);
    const dot = el("span", badge.cls, badge.label);
    dot.title = badge.title;
    row.appendChild(dot);

    row.appendChild(el("span", "peer-when", p.online ? "now" : lastSeenLabel(p.lastSeen)));

    row.appendChild(
      mkBtn("Unpair", "modal-btn", async () => {
        const ok = await confirmDialog({
          title: `Unpair ${p.displayName || p.fingerprint || "this workstation"}?`,
          body:
            "The pinned key is dropped on this side. Projects open on that " +
            "device stop working until you pair again, which means comparing " +
            "six words again.",
          confirmLabel: "Unpair",
          danger: true,
        });
        if (!ok) return;
        try {
          await invoke("peer_unpair", { id: p.id });
        } catch (e) {
          return toast(`Couldn't unpair: ${e}`, "err");
        }
        unbindAnchorPeer(p.id);
        refresh();
      }),
    );
    return row;
  }

  // --- One builder per control type. Each writes through on input. ---

  text(f) {
    const input = el("input", "settings-input");
    input.type = "text";
    input.spellcheck = false;
    input.autocapitalize = "off";
    input.placeholder = f.placeholder ?? "";
    input.value = settings()[f.key];
    // A field with `validate(value) -> message` flags what it would refuse
    // as you type; the value is still stored, so a half-typed path survives.
    // (ariaInvalid reflects the attribute; null removes it.)
    const check = () => {
      const problem = f.validate(input.value);
      input.title = problem;
      input.ariaInvalid = problem ? "true" : null;
    };
    input.addEventListener("input", () => {
      setSettings({ [f.key]: input.value });
      if (f.validate) check();
    });
    if (f.validate) check();
    return input;
  }

  number(f) {
    const wrap = div("settings-number");
    const input = el("input", "settings-input");
    input.type = "number";
    if (f.min != null) input.min = f.min;
    if (f.max != null) input.max = f.max;
    input.step = f.step ?? 1;
    input.value = settings()[f.key];
    // Clamp on change rather than input, so typing "1" on the way to "120"
    // isn't snapped up to the minimum mid-keystroke.
    const commit = () => {
      const n = Number(input.value);
      if (!Number.isFinite(n)) return;
      const clamped = Math.min(f.max ?? Infinity, Math.max(f.min ?? -Infinity, Math.round(n)));
      input.value = clamped;
      setSettings({ [f.key]: clamped });
    };
    input.addEventListener("change", commit);
    input.addEventListener("blur", commit);
    wrap.append(input);
    if (f.unit) wrap.append(el("span", "settings-unit", f.unit));
    return wrap;
  }

  select(f) {
    const sel = el("select", "settings-input");
    const options = typeof f.options === "function" ? f.options() : f.options;
    for (const [value, label] of options) {
      const o = el("option", null, label);
      o.value = value;
      sel.appendChild(o);
    }
    sel.value = settings()[f.key];
    // A stored value no longer on the list (a model that went away) would
    // leave the select blank — show the first option instead of nothing.
    if (sel.selectedIndex < 0) sel.selectedIndex = 0;
    sel.addEventListener("change", () => setSettings({ [f.key]: sel.value }));
    return sel;
  }

  toggle(f) {
    const wrap = div("settings-check");
    const input = el("input");
    input.type = "checkbox";
    input.checked = !!settings()[f.key];
    input.addEventListener("change", () => setSettings({ [f.key]: input.checked }));
    wrap.appendChild(input);
    return wrap;
  }

  close() {
    document.removeEventListener("keydown", this.onKey, true);
    this.offSettings?.();
    this.offSettings = null;
    // Intervals and one-shot timers share an id space, but say both: the list
    // holds the rescan's settle timer as well as the discovery poller, and a
    // reader should not have to know they are interchangeable.
    for (const id of this.pollers) {
      clearInterval(id);
      clearTimeout(id);
    }
    this.pollers = [];
    // Nulled before draining, so a subscription that resolves after this point
    // (the .then in onPeerChange) unsubscribes itself instead of joining a list
    // nobody will read again.
    const pending = this.unlisteners;
    this.unlisteners = null;
    for (const un of pending ?? []) {
      try {
        un();
      } catch {
        /* an already-dropped subscription is not a failure */
      }
    }
    this.releaseDialog?.();
    this.overlay.remove();
    openModal = null;
  }
}

// A field whose default is missing from DEFAULTS would render as `undefined`
// and persist that; catch it at load rather than in the UI. The unstored rows
// are exempt — none is a stored value itself.
for (const s of SECTIONS) {
  for (const f of s.fields) {
    if (!UNSTORED.includes(f.type) && !(f.key in DEFAULTS)) {
      console.warn(`settings: no default for "${f.key}"`);
    }
  }
}
