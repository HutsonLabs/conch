// Global keyboard layer. Every shortcut that isn't owned by a focused control
// lives here, registered once on window in the capture phase so it beats
// CodeMirror's keymap and xterm's input handler (both of which sit on elements
// far below window).
//
// Capture also means we run *before* the modals' own document-level capture
// listeners (settingsModal.js / sshModal.js), so a modal on screen would
// otherwise see its keys stolen — hence the .modal-overlay bail below. Any
// future overlay that wants the keyboard only has to carry that class.
//
// main.js owns the terminal and the panels, so it passes the actions in rather
// than this module reaching back into it.
import { settings, setSettings, DEFAULTS } from "./settings.js";
import { div, el } from "./dom.js";
import { asDialog } from "./a11y.js";
import { openFleetPalette } from "./fleetPalette.js";
import { toggleDashboard } from "./dashboard.js";

const ZOOM_MIN = 50;
const ZOOM_MAX = 200;
const ZOOM_STEP = 10;

let api = null;

/// A modal owns the keyboard while it's up.
const modalOpen = () => !!document.querySelector(".modal-overlay");

/// Whether the caret is in a text-entry control (chat composer, commit box,
/// inline rename field, CodeMirror). Only the shortcuts that would collide
/// with typing consult this — ⌘-digit chords are safe everywhere. xterm's
/// offscreen input proxy is a textarea too, but a focused terminal is the one
/// place these shortcuts most want to land.
function typing() {
  const el = document.activeElement;
  if (!el || el === document.body) return false;
  if (el.classList.contains("xterm-helper-textarea")) return false;
  return el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
}

/// App-wide scale in percent, clamped. delta 0 restores 100%. Everything else
/// follows from the one setting: applyCssSettings scales the chrome (rem off
/// the root font-size) and main.js's listener re-sizes xterm and refits, so
/// the PTY follows on its own. In a served browser page the browser's own
/// ⌘+/⌘− zoom fires as well — that's native page zoom stacking on top, same
/// as any site, and both remain usable.
function bumpZoom(delta) {
  const pct = delta
    ? Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, settings().uiScale + delta * ZOOM_STEP))
    : DEFAULTS.uiScale;
  setSettings({ uiScale: pct });
}

/// Whether the caret is in the terminal pane — the guard for the shortcuts
/// that only mean something there (⌘C/⌘V below; the module's ⌃ chords check
/// the same thing inline to *decline*, these check it to fire).
const terminalFocused = () =>
  document.getElementById("terminal-pane").contains(document.activeElement);

/// Whether the caret is on a file-tree row. The tree owns ⌘C/⌘X/⌘V/⌘D (and
/// more) through its own delegated keydown handler, so the global entries
/// that would collide (⌘D split) decline while it has focus and let the
/// event fall through to the tree.
const treeFocused = () =>
  document.getElementById("tree-root")?.contains(document.activeElement) ?? false;

/// Which pane ⌘F should search. Null in the editor — CodeMirror's own search
/// panel is already bound there — and null when neither searchable pane is on.
function findTarget() {
  const at = document.activeElement;
  const pane = (id) => document.getElementById(id).contains(at);
  if (pane("editor-pane")) return null;
  if (pane("claude-pane")) return "chat";
  if (document.body.dataset.terminal === "on") return "terminal";
  return document.body.dataset.claude === "on" ? "chat" : null;
}

// --- The keymap ----------------------------------------------------------
// One table describes every global shortcut: what it's called, what it looks
// like, and what it does. onKey dispatches from it and ⌘/ renders the cheat
// sheet from it, so the sheet can't document a binding that isn't there (or
// miss one that is).
//
// `on` lists the e.key values that fire the entry — all of them ⌘-prefixed, so
// the ⌘ is implied. `guard` declines the key and lets it fall through
// untouched. Entries with no `on` are handled ahead of the table (⌥ and ⌃
// chords, which onKey has to intercept before its own bails) or owned by
// another module entirely (the tree) — they're here for the sheet.

const KEYMAP = [
  {
    title: "Panels",
    items: [
      { keys: "⌘1 ⌘2 ⌘3", label: "Terminal / editor / fleet", on: ["1", "2", "3"],
        run: (e) => api.showPanel(["terminal", "editor", "fleet"][+e.key - 1]) },
      { keys: "⌘⌥← ⌘⌥→", label: "Previous / next open pane" },
      { keys: "⌘B", label: "Toggle the file sidebar", on: ["b"],
        run: () => document.getElementById("files-toggle").click() },
      { keys: "⌘P", label: "Quick open a file", on: ["p"], run: () => api.quickOpen() },
      // Bound on the capital, like ⌘⇧F below. Imported directly rather than
      // routed through main.js's action table: the palette owns its whole
      // surface and opens over whatever panel is up.
      { keys: "⌘⇧A", label: "Agents everywhere — the fleet palette", on: ["A"],
        run: () => openFleetPalette() },
      // The fleet is ⌘3 now, and this is muscle memory kept as an alias onto
      // it — with the toggle ⌘3 doesn't have, since a key whose whole job is
      // the fleet should also put it away. Imported directly, the
      // openFleetPalette precedent. (shell.html assigns ⌘⇧D here; the
      // terminal's split-down moved to ⌘⇧S below.)
      { keys: "⌘⇧D", label: "Toggle the fleet panel", on: ["D"],
        run: () => toggleDashboard() },
      // Bound on the capital: with ⇧ held, e.key is "F", which is what lets
      // this coexist with plain ⌘F below (see the shiftKey bail in onKey).
      { keys: "⌘⇧F", label: "Search in project files", on: ["F"],
        run: () => api.projectSearch() },
      { keys: "⌘F", label: "Find in the terminal or chat",
        on: ["f"], guard: () => !!findTarget(), run: () => api.openFind(findTarget()) },
      // Handled ahead of the table (a ⌃⌥ chord); mirrors the VS Code
      // extension's ctrl+alt+f (protocol notes §1).
      { keys: "⌃⌥F", label: "Toggle Focus view in the chat" },
      { keys: "⌘/", label: "This cheat sheet", on: ["/"], run: () => toggleCheatSheet() },
    ],
  },
  {
    title: "View",
    items: [
      { keys: "⌘+", label: "Zoom in", on: ["=", "+"], run: () => bumpZoom(1) },
      { keys: "⌘−", label: "Zoom out", on: ["-"], run: () => bumpZoom(-1) },
      { keys: "⌘0", label: "Reset zoom to 100%", on: ["0"], run: () => bumpZoom(0) },
    ],
  },
  {
    title: "Terminal",
    items: [
      { keys: "⌘K", label: "Clear the screen", on: ["k"], guard: () => !typing(),
        run: () => api.clearTerminal() },
      // Both guarded to a focused terminal, so ⌘C/⌘V everywhere else keep
      // belonging to the native Edit menu. ⌘C additionally declines without a
      // selection — it falls through untouched and behaves exactly as before
      // (no ⌘-chord ever reaches the shell as bytes, so nothing is sent).
      { keys: "⌘C", label: "Copy the selection", on: ["c"],
        guard: () => terminalFocused() && api.termHasSelection(),
        run: () => api.termCopy() },
      // Declines when the clipboard can't be read — `hut web` over plain http
      // has no async clipboard at all, and consuming ⌘V there would suppress
      // the browser's own paste (the only way in) and paste nothing.
      { keys: "⌘V", label: "Paste (asks only when the program can't bracket it)",
        on: ["v"],
        guard: () => terminalFocused() && api.termCanPaste(),
        run: () => api.termPaste() },
      // Documentation only — the gesture is xterm's own
      // (macOptionClickForcesSelection, set in terminals.js). Worth listing
      // because a full-screen TUI takes the plain drag for itself and the
      // failure is silent.
      { keys: "⌥drag", label: "Select text while a program is reading the mouse" },
      // Needs OSC 133 marks (shell integration); a no-op without them. Only
      // while the terminal has focus — ⌘↑/⌘↓ mean line-start/end and history
      // elsewhere, and those owners must keep them.
      { keys: "⌘↑ ⌘↓", label: "Jump to previous / next prompt",
        on: ["ArrowUp", "ArrowDown"],
        guard: () => terminalFocused(),
        run: (e) => api.jumpPrompt(e.key === "ArrowUp" ? -1 : 1) },
      { keys: "⌘D", label: "Split the terminal right", on: ["d"],
        guard: () => !typing() && !treeFocused(),
        run: () => api.splitTerminal("row") },
      // Was ⌘⇧D, which now belongs to the fleet dashboard (shell.html) — a
      // chord advertised in the titlebar has to work everywhere, including a
      // focused terminal, so the split yields rather than sharing on a guard.
      { keys: "⌘⇧S", label: "Split the terminal down", on: ["S"],
        guard: () => !typing() && !treeFocused(),
        run: () => api.splitTerminal("col") },
      // Handled ahead of the table (⌘⌥ arrow chords, shared with the pane
      // cycler below: splits win while the terminal has focus, and ←/→ fall
      // through to the panes at the tree's edge).
      { keys: "⌘⌥←→↑↓", label: "Focus the neighbouring split" },
    ],
  },
  {
    // Focus view's fold rows (focusFold.js). All three chords are handled ahead
    // of the table (⌃⌥) and decline when there are no folds — Focus view off,
    // or a conversation that hasn't run a turn — so the chord falls through
    // untouched instead of eating a keystroke silently. ⌥-click is listed
    // because it is the only way to reach expand/collapse-all from the
    // transcript itself (the composer's "+" menu has it too), and ⌘-click
    // because a tool row's jump has no key form at all — it is owned by
    // stream.js's row handler, not by this layer.
    title: "Chat",
    items: [
      { keys: "⌃⌥↑ ⌃⌥↓", label: "Previous / next fold row" },
      { keys: "⌃⌥⏎", label: "Expand or collapse the focused fold" },
      { keys: "⌥-click", label: "Expand or collapse every fold" },
      { keys: "⌘-click", label: "Open the file a tool call touched" },
    ],
  },
  {
    // All four act on the panel the caret is in (main.js routes them).
    title: "Tabs",
    items: [
      // ⌘W belongs to the native Window menu (close the window), so the tab
      // close is the shifted one.
      { keys: "⌘T", label: "New shell / file / conversation", on: ["t"], run: () => api.newTab() },
      { keys: "⌘⇧W", label: "Close the tab", on: ["W"], run: () => api.closeTab() },
      { keys: "⌃⇥ ⌃⇧⇥", label: "Next / previous tab" },
      { keys: "⌘⌥1…9", label: "Jump to the nth tab" },
    ],
  },
  {
    // The three LSP entries are bound in editor.js's own CodeMirror keymap
    // (they act on the buffer, not the app), and listed here for the sheet.
    title: "Editor",
    items: [
      { keys: "⌃− ⌃⇧−", label: "Back / forward along the jump trail" },
      { keys: "⌘-click", label: "Jump to the definition" },
      { keys: "⇧F12", label: "Find every reference to the symbol" },
      { keys: "⌘.", label: "Quick fixes and refactors at the caret" },
    ],
  },
  {
    // Deliberately the keys a browser uses for reload, because that reflex is
    // exactly what these replace — but scoped: ⌘R restarts the one surface
    // you're looking at, ⌘⇧R redials the workspace's connection and restarts
    // everything on it. Neither touches another workspace's shells.
    title: "Recovery",
    items: [
      { keys: "⌘R", label: "Restart the focused pane", on: ["r"], run: () => api.resetFocused() },
      { keys: "⌘⇧R", label: "Reconnect the workspace", on: ["R"], run: () => api.reconnect() },
    ],
  },
  {
    // All owned by tree.js's delegated keydown handler; listed for the sheet.
    // Bare letters are type-ahead (jump to the next matching name) — the
    // filter field opens only via "/" or its toolbar button, so single
    // keystrokes always mean "jump", never "start filtering".
    title: "File tree",
    items: [
      { keys: "↑ ↓", label: "Previous / next entry" },
      { keys: "→ ←", label: "Expand a folder / collapse it or go to the parent" },
      { keys: "⏎", label: "Open the file, or toggle the folder" },
      { keys: "F2", label: "Rename the entry" },
      { keys: "Home End", label: "First / last entry" },
      { keys: "⇧-click ⌘-click", label: "Select a range / toggle a row in the selection" },
      { keys: "⌘⌫ ⌦", label: "Move the selection to the Trash" },
      { keys: "⌘C ⌘X ⌘V", label: "Copy / cut / paste files within the tree" },
      { keys: "⌘D", label: "Duplicate the selection" },
      { keys: "a…z", label: "Type-ahead: jump to the next matching name" },
      { keys: "/", label: "Filter the tree (Esc clears)" },
      { keys: "⎋", label: "Clear the filter, or the selection" },
    ],
  },
];

// e.key -> entry, flattened once at load; sections are display-only.
const BINDINGS = new Map();
for (const s of KEYMAP) for (const it of s.items) for (const k of it.on ?? []) BINDINGS.set(k, it);

// --- Cheat sheet ---------------------------------------------------------

let closeSheet = null; // non-null exactly while the sheet is up

/// Render the shortcut list from KEYMAP. Carries .modal-overlay like every
/// other overlay, which stands the global layer down — so the sheet has to
/// listen for its own Escape / ⌘/ the way settingsModal.js does, or it would
/// be the one thing ⌘/ can't close.
function openCheatSheet() {
  const overlay = div("modal-overlay");
  const panel = div("modal keys-modal");
  panel.tabIndex = -1;
  panel.appendChild(el("h2", "modal-title", "Keyboard shortcuts"));
  for (const section of KEYMAP) {
    panel.appendChild(div("keys-section", section.title));
    for (const it of section.items) {
      const row = div("keys-row");
      row.append(div("keys-combo", it.keys), div("keys-label", it.label));
      panel.appendChild(row);
    }
  }
  overlay.appendChild(panel);

  const onSheetKey = (e) => {
    if (e.key !== "Escape" && !(e.key === "/" && e.metaKey)) return;
    e.preventDefault();
    e.stopPropagation();
    closeSheet();
  };
  let release = null;
  closeSheet = () => {
    document.removeEventListener("keydown", onSheetKey, true);
    release?.();
    overlay.remove();
    closeSheet = null;
  };
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) closeSheet(); });
  document.addEventListener("keydown", onSheetKey, true);
  document.body.appendChild(overlay);
  release = asDialog(overlay, panel);
  panel.focus();
}

const toggleCheatSheet = () => (closeSheet ? closeSheet() : openCheatSheet());

function onKey(e) {
  if (modalOpen()) return;
  // ⌘ only, never ⌃: Ctrl-B / Ctrl-K / Ctrl-P are readline bindings the
  // terminal must keep receiving.
  const mod = e.metaKey && !e.ctrlKey;
  const take = () => {
    e.preventDefault();
    e.stopPropagation();
  };

  // ⌘⌥ arrows — with the terminal focused and a neighbouring split that way,
  // move split focus; otherwise ←/→ move focus to the previous/next open
  // pane, in the order they are laid out on screen. One chord, two rings:
  // splits inside the terminal first, panes outside it second, so ⌘⌥→ from
  // the terminal's rightmost split walks on into the next pane.
  if (mod && e.altKey && /^Arrow(Left|Right|Up|Down)$/.test(e.key)) {
    const dir = e.key.slice(5).toLowerCase();
    const inTerminal = document
      .getElementById("terminal-pane")
      .contains(document.activeElement);
    if (inTerminal && api.splitFocusMove(dir)) {
      take();
      return;
    }
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      take();
      api.cyclePanel(e.key === "ArrowRight" ? 1 : -1);
    }
    return;
  }
  // ⌘⌥1..9 — jump to the nth tab of the focused panel. Matched on e.code:
  // with ⌥ held, macOS hands us the alternate character ("¡" for ⌥1), not the
  // digit.
  if (mod && e.altKey && /^Digit[1-9]$/.test(e.code)) {
    take();
    api.selectTab(+e.code.slice(5) - 1);
    return;
  }
  // ⌃⌥F — toggle Focus view in the chat, the same action as the composer's
  // "+"-menu entry (claude.js) and the VS Code extension's binding (notes §1).
  // Matched on e.code: with ⌥ held, macOS hands us "ƒ", not "f". Skipped while
  // the terminal has focus — ⌥ is Meta there, so ⌃⌥F is a chord the shell may
  // own (the same convention that keeps ⌃⇧− out of a focused terminal).
  if (e.ctrlKey && !e.metaKey && e.altKey && e.code === "KeyF") {
    if (document.getElementById("terminal-pane").contains(document.activeElement)) return;
    take();
    api.toggleFocusView();
    return;
  }
  // ⌃⌥↑ / ⌃⌥↓ / ⌃⌥⏎ — walk the chat's fold rows and toggle one (focusFold.js).
  // Deliberately the same ⌃⌥ family as the Focus-view toggle above, since they
  // only exist inside that view, and with the same terminal bail (⌥ is Meta
  // there). Nothing else in the app binds ⌃⌥ arrows or ⌃⌥⏎: the arrow chords
  // that are taken are ⌘⌥ (pane/split focus, handled above and requiring ⌘),
  // and ⌘↑/⌘↓ (prompt jumps in a focused terminal). Each action declines when
  // there is no fold to act on, and then the key is left alone.
  if (e.ctrlKey && !e.metaKey && e.altKey && /^(Arrow(Up|Down)|Enter|NumpadEnter)$/.test(e.code)) {
    if (document.getElementById("terminal-pane").contains(document.activeElement)) return;
    const done = e.code.endsWith("Enter")
      ? api.foldToggle()
      : api.foldNav(e.code === "ArrowDown" ? 1 : -1);
    if (!done) return;
    take();
    return;
  }
  if (e.altKey) return; // ⌥ is Meta in the terminal — leave everything else alone

  // ⌃⇥ / ⌃⇧⇥ — next / previous tab of the focused panel. Not a readline
  // binding, and no terminal can encode it, so taking it globally costs the
  // shell nothing.
  if (e.ctrlKey && !e.metaKey && e.key === "Tab") {
    take();
    api.cycleTab(e.shiftKey ? -1 : 1);
    return;
  }

  // ⌃- / ⌃⇧- — editor back / forward along the jump-to-definition trail. (⌘[ /
  // ⌘] would be the other convention, but CodeMirror's default keymap already
  // binds those to indent less/more.) Skipped while the terminal has focus:
  // ⌃⇧- is ⌃_, readline's undo.
  if (e.ctrlKey && !e.metaKey && e.code === "Minus") {
    if (document.getElementById("terminal-pane").contains(document.activeElement)) return;
    take();
    api.editorNav(e.shiftKey ? 1 : -1);
    return;
  }

  if (!mod) return;
  // ⇧ only ever belongs to ⌘+ (⌘⇧= on a US layout) and to the entries bound on
  // a capital — everything else shifted falls through untouched.
  if (e.shiftKey && e.key !== "+" && !BINDINGS.has(e.key)) return;

  // A declining guard leaves the key alone: ⌘F in the editor belongs to
  // CodeMirror's own search panel, and ⌘K mid-sentence would clear the screen
  // out from under someone who was typing.
  const hit = BINDINGS.get(e.key);
  if (!hit || (hit.guard && !hit.guard())) return;
  take();
  hit.run(e);
}

export function initKeys(actions) {
  api = actions;
  window.addEventListener("keydown", onKey, true);
}
