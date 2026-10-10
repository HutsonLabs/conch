// The settings modal — the titlebar gear, cmd+, and the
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
// — three of these rows (updates, the th symlink, tmux) probe the backend
// to paint themselves, and a flat form fired all three the moment the gear
// was clicked. Now the probe happens when you go looking for its answer.
//
// Deep links: openSettings("terminal") opens that pane, and a bare ⌘, reopens
// whichever pane you left (uistate's `settingsPane`).
import { div, el, mkBtn } from "./dom.js";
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
} from "./settings.js";
import { getUiState, saveUiState } from "./uistate.js";
import { userFamilies } from "./fontloader.js";
import { runInNewTab } from "./terminals.js";
import { refreshTmux, tmuxInfo, TMUX_HINT } from "./shellPersist.js";
import { isMobile } from "./platform.js";
import { watchTmuxInstall } from "./tmuxOfferUi.js";
import { invoke } from "./tauri.js";
import { BUILTIN_THEMES } from "./themes.js";
import { confirmDialog, toast } from "./toast.js";
import { serverDirSetting } from "./remoteIncident.js";
import { accelFromEvent, accelLabel } from "./quickTerm.js";
import { quickHotkeyProblem } from "./quickSync.js";

// The row types that are not a stored preference: each reports on something
// outside the app (a symlink, a binary, the running version) and acts on it,
// so neither the DEFAULTS check nor Reset applies to them.
const UNSTORED = ["cli", "tmux", "updates"];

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
  // Tabler "terminal".
  cli: stroked(["m5 7l5 5l-5 5m7 2h7"]),
  // Tabler "server-2".
  remote: stroked([
    "M3 7a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v2a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3zm0 8a3 3 0 0 1 3-3h12a3 3 0 0 1 " +
      "3 3v2a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3zm4-7v.01M7 16v.01M11 8h6m-6 8h6",
  ]),
  // Tabler "versions".
  updates: stroked(["M10 7a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-6a2 2 0 0 1-2-2zM7 7v10M4 8v8"]),
  // Tabler "microscope".
  experiments: stroked([
    "M5 21h14M6 18h2m-1 0v3m2-10l3 3l6-6l-3-3zm1.5 1.5L9 14m8-11l3 3m-8 15a6 6 0 0 0 3.715-10.712",
  ]),
};

// One entry per pane. `id` is what a deep link names and what uistate
// remembers; `fields` is the pane's form. A field marked `desktop` does
// nothing on a phone (forPhone below drops it there). A section that outgrows a field list
// can carry a `render(pane)` instead of (or beside) its fields — the escape
// hatch for a pane that is more than a form.
export const SECTIONS = [
  {
    id: "appearance",
    title: "Appearance",
    icon: ICONS.appearance,
    fields: [
      { key: "theme", type: "select", label: "Theme", options: themeOptions(),
        hint: "The terminal and the editor follow it too — live." },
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
      { key: "termImages", type: "toggle", label: "Inline images",
        hint: "Draw sixel and iTerm2 images (imgcat, chafa, plots) where they're printed. " +
          "Under tmux, sixel survives a reattach; iTerm2 images don't." },
      { key: "termLigatures", type: "toggle", label: "Ligatures",
        hint: "Draw => != :: -> joined, as the editor does. " +
          "A typeface without them draws the characters as before." },
      { key: "termBlocks", type: "toggle", label: "Command blocks",
        hint: "Exit and duration on every command, the command pinned while you scroll its output, " +
          "and block actions (⇧⌘↑ selects). Needs shell integration (OSC 133)." },
      { key: "termScrollback", type: "number", label: "Scrollback", min: 100, max: 200000,
        step: 100, unit: "lines" },
      { key: "termRetainAnchors", type: "number", label: "Parked projects", min: 0, max: 8,
        unit: "anchors",
        hint: "Shells (and scrollback) kept alive for projects you switch away from; the oldest beyond this is hung up." },
      { key: "tmux", type: "tmux", label: "Persistent shells", desktop: true,
        hint: "Without it, a restart replays saved scrollback into a fresh shell — history, but not your running jobs." },
      { key: "tmuxStatus", type: "toggle", label: "tmux status line",
        hint: "The one-line bar at the foot of each persistent shell: project name, running command. Off, tmux is invisible." },
      { key: "tmuxOffer", type: "toggle", label: "Offer tmux at launch", desktop: true,
        hint: "Ask to install tmux when the app starts without it." },
      // GUI only, like Updates: a served browser page has no hotkey to set.
      ...(window.__TAURI__
        ? [
            { key: "quickTerminal", type: "toggle", label: "Quick terminal", desktop: true,
              hint: "A hotkey that drops a shell down from the top of the screen, from any " +
                "app, in the active project — the same shell every time, kept by tmux." },
            { key: "quickHotkey", type: "hotkey", label: "Quick terminal hotkey", desktop: true,
              hint: "Click, then press the keys. Needs ⌃, ⌥ or ⌘ (or an F-key).",
              // Rust's answer to the last push (quickSync.js): another app
              // holding the keys is only knowable by trying to take them.
              warn: () => quickHotkeyProblem() },
            { key: "quickHideOnBlur", type: "toggle", label: "Hide quick terminal on focus loss", desktop: true,
              hint: "Put it away when you click into another window." },
          ]
        : []),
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
      { key: "editorHints", type: "toggle", label: "Contextual hints", desktop: true,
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
      { key: "editorMinimap", type: "toggle", label: "Minimap",
        hint: "The whole file in miniature down the right edge, with changes and problems " +
          "marked. Click or drag it to scroll. Code only — markdown has its outline." },
      { key: "editorGhostText", type: "select", label: "AI inline completion", desktop: true,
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
      { key: "editorOpenExternal", type: "select", label: "Files the editor can't show", desktop: true,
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
    id: "remote",
    title: "Remote",
    icon: ICONS.remote,
    fields: [
      { key: "remoteServerDir", type: "text", label: "Server directory",
        placeholder: "~/.hut_server (default)",
        hint: "Where term.hut installs its server on remote servers, for a host whose home " +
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
      { key: "cliLink", type: "cli", label: "Shell command", desktop: true,
        hint: "Puts th on your PATH so any shell can drive the app." },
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
        fields: [{ key: "updates", type: "updates", label: "Version", desktop: true }],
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
    // Nothing is in trial right now; the pane stays, so the next experiment
    // has a home, and says it is empty rather than showing a bare heading.
    fields: [],
    empty: "No experiments right now.",
  },
];

/// The schema as a phone shows it: no field marked `desktop` — the rows
/// about this machine (the th symlink, local tmux and its launch offer, the
/// updater; the App Store updates the app), the quick terminal's global
/// hotkey, the editor's shortcut tips (the phone layout hides them), inline
/// completion (it runs a local claude CLI) and the open-elsewhere choice
/// (every file there is remote, and remote files always preview). A section
/// left with no fields goes too, unless it is one that says it is empty.
export function forPhone(sections) {
  return sections
    .map((s) => {
      const fields = s.fields.filter((f) => !f.desktop);
      return fields.length === s.fields.length ? s : { ...s, fields };
    })
    .filter((s) => s.fields.length || s.render || s.empty);
}

const SHOWN = isMobile ? forPhone(SECTIONS) : SECTIONS;

/// The preferences a section owns — what "Reset this section" puts back, and
/// nothing else. The unstored rows have no default to restore.
const storedKeys = (section) =>
  section.fields.filter((f) => !UNSTORED.includes(f.type)).map((f) => f.key);

/// Does a field answer the search box? Both halves count: "scrollback" finds
/// the field by its label, "clipboard" finds copy-on-select by its hint alone.
const fieldMatches = (f, term) =>
  `${f.label} ${f.hint ?? ""}`.toLowerCase().includes(term);

const sectionMatches = (section, term) =>
  section.title.toLowerCase().includes(term) ||
  section.fields.some((f) => fieldMatches(f, term));

let openModal = null;

// The hotkey's registration answers after the keystroke that changed it.
window.addEventListener?.("quick-hotkey-status", () => openModal?.refreshWarnings());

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
    for (const section of SHOWN) this.rail.appendChild(this.railItem(section));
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
    const shown = SHOWN.filter((s) => !this.tabs.get(s.id).hidden);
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
    const section = SHOWN.find((s) => s.id === id) ?? SHOWN[0];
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
    // A pane with nothing in it says so (Experiments, between trials).
    if (!section.fields.length && section.empty) {
      pane.el.appendChild(div("settings-pane-empty", section.empty));
    }
    this.painting = pane; // where row() files its warning painters
    for (const f of section.fields) {
      const node =
        f.type === "cli" ? this.cliRow(f)
        : f.type === "tmux" ? this.tmuxRow(f)
        : f.type === "updates" ? this.updatesRow(f)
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

  /// Filter the rail to the sections that answer the query, and mark the
  /// matching rows in the pane on screen. A query that leaves the current pane
  /// with nothing to show moves to the first pane that has something.
  filter(text) {
    this.query = text.trim().toLowerCase();
    let firstHit = null;
    for (const section of SHOWN) {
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

  /// The one row that is not a stored setting: `th` on PATH (cli.rs cli_plan:
  /// /usr/local/bin/th, or ~/.local/bin/th for the Flatpak). Fresh Macs and
  /// most Linux installs have no writable /usr/local/bin, so the boot-time
  /// auto-link (ensure_cli_symlink) silently can't act there — this button is
  /// the loud path, and may put up macOS's or polkit's admin prompt.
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
        status.textContent = "Dev build — only an installed release links the CLI.";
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
        status.textContent = `Links th at ${s.path} so any shell can drive the app.`;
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

  /// A shortcut recorder: focus it and press the keys. Stores the
  /// accelerator (quickTerm.js), shows the glyphs. Escape still closes the
  /// modal and Tab still moves on, so the keyboard is never trapped in it.
  hotkey(f) {
    const input = el("input", "settings-input");
    input.type = "text";
    input.readOnly = true;
    input.spellcheck = false;
    const paint = () => {
      input.value = accelLabel(settings()[f.key]);
    };
    paint();
    input.addEventListener("focus", () => {
      input.value = "";
      input.placeholder = "Press keys…";
    });
    input.addEventListener("blur", paint);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) return;
      e.preventDefault();
      const accel = accelFromEvent(e);
      if (!accel) return;
      setSettings({ [f.key]: accel });
      paint();
      openModal?.refreshWarnings(); // the last registration's answer goes stale
    });
    return input;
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
