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
import { editorSheetRows, yieldsToEditor } from "./editorKeymap.js";
import { openCommandPalette } from "./commandPalette.js";
import { openProjectPicker } from "./projectPicker.js";
import { newTreeEntry } from "./tree.js";
import { openProject, connectServer } from "./anchors.js";
import { saveActiveFile } from "./editor.js";
import { toggleFileHistory } from "./localHistoryUi.js";
import { openAbout } from "./about.js";
import { invoke, listen, forThisWindow, inApp } from "./tauri.js";
import { hasConfigFile, isMobile } from "./platform.js";
import { actionsOf, resolveBindings, eventChord, effectiveKeys, parseChord, rowChords } from "./keybinds.js";
import { keybindLines, onKeybinds } from "./configSync.js";
import { toast } from "./toast.js";
import { toggleNotifications, clearNotifications, toggleDoNotDisturb } from "./notifyUi.js";

const ZOOM_MIN = 50;
const ZOOM_MAX = 200;
const ZOOM_STEP = 10;

let api = null;

/// A modal owns the keyboard while it's up.
const modalOpen = () => !!document.querySelector(".modal-overlay");

/// Whether the caret is in a text-entry control (the commit box, an inline
/// rename field, CodeMirror). Only the shortcuts that would collide
/// with typing consult this — ⌘-digit chords are safe everywhere. xterm's
/// offscreen input proxy is a textarea too, but a focused terminal is the one
/// place these shortcuts most want to land.
function typing() {
  const el = document.activeElement;
  if (!el || el === document.body) return false;
  if (el.classList.contains("xterm-helper-textarea")) return false;
  return el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
}

/// A plain text field has the caret — an inline rename, the commit message —
/// not the editor or the terminal.
function inField() {
  const el = document.activeElement;
  return !!el && /^(INPUT|TEXTAREA)$/.test(el.tagName) && !el.classList.contains("xterm-helper-textarea");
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

/// Raise (or drop) the terminal's hint labels — termHintsUi.js, loaded on
/// first use so the keymap doesn't pull the terminal graph in.
const termHints = (mode) => import("./termHintsUi.js").then((m) => m.toggleTermHints(mode));

/// Whether the caret is on a file-tree row. The tree owns ⌘C/⌘X/⌘V/⌘D (and
/// more) through its own delegated keydown handler, so the global entries
/// that would collide (⌘D split) decline while it has focus and let the
/// event fall through to the tree.
const treeFocused = () =>
  document.getElementById("tree-root")?.contains(document.activeElement) ?? false;

/// Whether the caret is in the editor pane. The chords the editor's own table
/// (editorKeymap.js) claims decline here while it has focus — yieldsToEditor
/// is the one place that says which, so a collision is a decision, never an
/// accident of which element happened to be contenteditable.
// Any editor group's: every panel showing files has one (editor.js).
const editorFocused = () => !!document.activeElement?.closest?.("#editor-pane, .ed-group");
const editorOwns = (keys) => yieldsToEditor(keys, { editorFocused: editorFocused() });

/// What ⌘F should search. Null in the editor — CodeMirror's own search panel
/// is already bound there — and null when the terminal isn't on screen to
/// search.
function findTarget() {
  if (editorFocused()) return null;
  return document.body.dataset.terminal === "on" ? "terminal" : null;
}

// --- The keymap ----------------------------------------------------------
// One table describes every global shortcut: what it's called, what it looks
// like, and what it does. onKey dispatches from it and ⌘⇧/ renders the cheat
// sheet from it, so the sheet can't document a binding that isn't there (or
// miss one that is). The Editor section additionally lists editorKeymap.js's
// table, which CodeMirror dispatches — same rule, the sheet reads the source.
// The ⌘⇧P command palette (commandPalette.js) is the third reader: it lists
// every entry that has a `run` and fires it through runEntry below.
//
// `on` lists the e.key values that fire the entry — all of them ⌘-prefixed, so
// the ⌘ is implied. `guard` declines the key and lets it fall through
// untouched. Entries with no `on` are handled ahead of the table (⌥ and ⌃
// chords, which onKey has to intercept before its own bails) or owned by
// another module entirely (the tree) — they're here for the sheet.
//
// `menu` names the entry's item in the macOS menu bar (main.rs install_menu),
// which carries the same chord as its accelerator. The item arrives as a
// menu://action event and runs the entry here, so a menu pick and the key run
// one function; in a served page there is no menu bar and the key does it.

export const KEYMAP = [
  {
    // The File menu's entries. ⌥⌘N / ⌥⌘O sit beside the plain chords they
    // extend. ⌘N declines in a text field: it would blur (and so commit) a
    // half-typed rename or new-file name.
    title: "File",
    items: [
      { keys: "⌘N", label: "New file", on: ["n"], menu: "new-file",
        guard: () => !inField(), run: () => newTreeEntry(false) },
      { keys: "⌥⌘N", label: "New folder", menu: "new-folder", run: () => newTreeEntry(true) },
      { keys: "⌥⌘O", label: "Open a project folder", menu: "open-project", run: () => openProject() },
      { keys: "⌃⌘O", label: "Connect a remote server", menu: "connect-server", run: () => connectServer() },
      // ⌘⇧N was taken by New Agent, so the window gets the ⌥ beside it.
      { keys: "⌥⇧⌘N", label: "New window", menu: "new-window", run: () => openNewWindow() },
      // CodeMirror binds Mod-s itself; this entry is the menu's way in and
      // the sheet's row. Guarded to the editor so the key elsewhere is left alone.
      { keys: "⌘S", label: "Save the file", on: ["s"], menu: "save",
        guard: () => editorFocused(), run: () => saveActiveFile() },
    ],
  },
  {
    title: "Panels",
    items: [
      { keys: "⌘⌥← ⌘⌥→", label: "Previous / next open pane" },
      { keys: "⌘B", label: "Toggle the file sidebar", on: ["b"],
        run: () => document.getElementById("files-toggle").click() },
      // The top bar's pin (topbar.js, Settings ▸ Appearance ▸ Layout): ⌘B's
      // neighbour, as VS Code's ⌥⌘B is its other bar. ⌥ is Meta in the
      // terminal, but never with ⌘ held; nothing in the editor binds it.
      // `direct`: onKey takes it ahead of its ⌥ bail. The phone and the iPad
      // have no top bar to hide.
      { keys: "⌥⌘B", label: "Toggle the top bar — pinned, or hidden until the pointer reaches the top edge",
        action: "toggle-top-bar", direct: true, hide: () => isMobile, run: () => toggleTopbar() },
      { keys: "⌘P", label: "Switch project", on: ["p"], menu: "switch-project", run: () => openProjectPicker() },
      { keys: "⌘O", label: "Quick open a file", on: ["o"], menu: "quick-open", run: () => api.quickOpen() },
      // Bound on the capital, like ⌘⇧F below — and, VS Code's other spelling
      // of it, on F1 (handled ahead of the table in onKey: it has no ⌘).
      // Command history had ⌘⇧P; it moved to ⌘⇧H, because a palette that
      // teaches the shortcuts has to sit on the one shortcut people already
      // know, from every panel.
      { keys: "⌘⇧P F1", label: "Command palette — every command, with its key", on: ["P"],
        menu: "command-palette", run: () => openCommandPalette() },
      // The agent change review (agentReviewUi.js, #3): the workspace's
      // agent's changes, per turn and per hunk, to keep, stage or undo; the
      // same chord closes it. The mockup's ⌘⇧R is Reconnect's (Recovery,
      // below), and ⌘⇧D stays retired with the surface it used to open
      // (noFleetNotify.test.js). Y, beside ⌘⌥Y's one-file history: this is
      // every file's, as one agent changed them. Nothing else binds it —
      // not this table, editorKeymap.js, CodeMirror's defaults (redo is
      // ⌘⇧Z on a Mac) or the menu bar. Loaded on first use: the review's
      // graph is the editor's.
      { keys: "⌘⇧Y", label: "Review the agent's changes — keep, stage or undo each hunk", on: ["Y"],
        run: () => import("./agentReviewUi.js").then((m) => m.toggleAgentReview()) },
      // The new-agent dialog (newAgent.js), bound on the capital like ⌘⇧F.
      // Sent as the `new-agent-open` event initNewAgent claims rather than
      // imported: the dialog's graph has no business loading with the keymap.
      { keys: "⌘⇧N", label: "Launch a new agent", on: ["N"], menu: "new-agent",
        run: () => window.dispatchEvent(new CustomEvent("new-agent-open", { detail: {}, cancelable: true })) },
      // Remote ports (portsUi.js): every forward on every host. No chord —
      // VS Code's Ports view has none either, and the ones that would read
      // well are the editor's or the terminal's — so the palette is the way
      // in, and the "X is listening" card the usual one. Sent as an event
      // like ⌘⇧N above, so the keymap doesn't load the terminal graph.
      { keys: "", label: "Ports — remote listeners, forwarded to this machine",
        run: () => window.dispatchEvent(new CustomEvent("ports-open")) },
      // Every persistent shell and agent, every project and host
      // (shellSessionsUi.js), with a Stop for each and Stop idle for the lot.
      // ⌘⇧U, bound on the capital like ⌘⇧N; the start screen's shell counts,
      // the Sessions view's idle count and its ⋯ menu open it too.
      { keys: "⌘⇧U", label: "Shell sessions — every running shell and agent, and stop the idle ones", on: ["U"],
        run: () => window.dispatchEvent(new CustomEvent("sessions-open")) },
      // The current project's shells only, always behind a confirm; the
      // project chip's right-click menu has the same for any project.
      { keys: "", label: "Stop this project's shells",
        run: () => window.dispatchEvent(new CustomEvent("sessions-stop-project")) },
      // Full-text search over what was said in this project's Claude Code
      // sessions (claudeLogSearch.js); a hit opens the transcript at the
      // turn. Read-only. No chord, like Ports; loaded on first use.
      { keys: "", label: "Search Claude Sessions — what you and Claude said in this project",
        run: () => import("./claudeLogSearch.js").then((m) => m.openClaudeLogSearch()) },
      // Bound on the capital: with ⇧ held, e.key is "F", which is what lets
      // this coexist with plain ⌘F below (see the shiftKey bail in onKey).
      { keys: "⌘⇧F", label: "Search in project files", on: ["F"],
        run: () => api.projectSearch() },
      // Owned by the search panel (searchPanel.js), which has the keyboard
      // while it's up; listed for the sheet.
      { keys: "⌘↩", label: "In search: open every result as one editable buffer" },
      { keys: "⌘F", label: "Find in the terminal",
        on: ["f"], guard: () => !!findTarget(), run: () => api.openFind(findTarget()) },
      // Every open shell's scrollback, parked workspaces too (termSearchUi.js,
      // #27). No chord: ⌥⌘F is Filter output over a block and the editor find
      // bar's replace row. Sent as an event, like Ports.
      { keys: "", label: "Search All Terminals",
        run: () => window.dispatchEvent(new CustomEvent("terminal-search-open")) },
      // ⌘⇧/ — ⌘? — bound on the shifted character like ⌘⇧F. It was ⌘/, which
      // the editor needs for toggle-comment (editorKeymap.js): a global,
      // unguarded ⌘/ stole the one chord every code editor shares.
      // Named for the config file; the sheet's own close key looks it up.
      { keys: "⌘⇧/", label: "This cheat sheet", on: ["?"], action: "cheat-sheet", menu: "cheat-sheet",
        run: () => toggleCheatSheet() },
      // The titlebar's More… menu was its pointer way in; off macOS (no app
      // menu) the palette is now.
      { keys: "", label: "About term.hut", run: () => openAbout() },
      // The config file (configSync.js). Saving it applies it on its own;
      // Reload is for a file changed where the watcher can't see it (a
      // synced folder that swaps the directory). Sent as events like Ports,
      // so the keymap doesn't load the editor's graph for them. No file on
      // the phone or the iPad, so no rows there.
      { keys: "", label: "Open config file — ~/.config/term.hut/config.toml", hide: () => !hasConfigFile,
        run: () => window.dispatchEvent(new CustomEvent("config-open")) },
      { keys: "", label: "Reload config", hide: () => !hasConfigFile,
        run: () => window.dispatchEvent(new CustomEvent("config-reload")) },
    ],
  },
  {
    title: "View",
    items: [
      { keys: "⌘+", label: "Zoom in", on: ["=", "+"], run: () => bumpZoom(1) },
      { keys: "⌘−", label: "Zoom out", on: ["-"], run: () => bumpZoom(-1) },
      { keys: "⌘0", label: "Reset zoom to 100%", on: ["0"], run: () => bumpZoom(0) },
      // The titlebar's bell (notifyUi.js). Bound on the capitals like ⌘⇧F;
      // ⌘⇧B sits by ⌘B's sidebar, and ⌘⇧X is free in the editor (⌘⇧K, the
      // obvious "clear", is its delete-line).
      { keys: "⌘⇧B", label: "Notifications — every message the app showed, until dismissed", on: ["B"],
        run: () => toggleNotifications() },
      { keys: "⌘⇧X", label: "Dismiss all notifications", on: ["X"], run: () => clearNotifications() },
      { keys: "", label: "Do not disturb — keep notifications in the bell, no popups",
        run: () => toggleDoNotDisturb() },
    ],
  },
  {
    title: "Terminal",
    items: [
      { keys: "⌘K", label: "Clear the screen", on: ["k"], guard: () => !typing(),
        run: () => api.clearTerminal() },
      // Cursor puts its "describe it, get the command" on ⌘K; here ⌘K stays
      // the clear every Mac terminal shares, and this takes VS Code's
      // terminal inline-chat chord instead (⌘I on the Mac). Only with the
      // terminal focused — its popover's own field counts, which is how ⌘I
      // again puts the caret back there (termAskUi.js).
      { keys: "⌘I", label: "Describe a command — claude writes it, ↩ types it in (never runs it)",
        on: ["i"], guard: () => terminalFocused(), run: () => api.termAsk() },
      // Both guarded to a focused terminal, so ⌘C/⌘V everywhere else keep
      // belonging to the native Edit menu. ⌘C additionally declines without a
      // selection — it falls through untouched and behaves exactly as before
      // (no ⌘-chord ever reaches the shell as bytes, so nothing is sent).
      { keys: "⌘C", label: "Copy the selection", on: ["c"],
        guard: () => terminalFocused() && api.termHasSelection(),
        run: () => api.termCopy() },
      // Documentation only — ⌘V is never taken here. Consuming it meant
      // reading the clipboard through `navigator.clipboard.readText()`, and
      // every engine makes that ask: a served page prompts for permission,
      // and WKWebView puts up its own one-item "Paste" button that the user
      // has to click before the text moves. Left alone, the keystroke is a
      // real paste — WebKit's own — and arrives as a `paste` event on xterm's
      // textarea, where terminals.js runs it through the same safety gate.
      { keys: "⌘V", label: "Paste (asks only when the program can't bracket it)" },
      // Documentation only — the gesture is xterm's own
      // (macOptionClickForcesSelection, set in terminals.js). Worth listing
      // because a full-screen TUI takes the plain drag for itself and the
      // failure is silent.
      { keys: "⌥drag", label: "Select text while a program is reading the mouse" },
      // Also documentation only: the vendored xterm's shouldColumnSelect is
      // patched for it (ui/vendor/xterm/README.md).
      { keys: "⌥⌘drag", label: "Select a rectangle (a column of a TUI, without its borders)" },
      // Hint mode (#26, termHintsUi.js — loaded on first use, like the agent
      // review): a label on every link, path, git hash and address on
      // screen; typing one acts on it, ⇧ on its last key copies instead, Esc
      // lets go. kitty's ⌃⇧E / Alacritty's ⌃⇧O are readline's and the
      // shell's on a Mac, so ⌘⇧J — free here, in editorKeymap.js and in the
      // menu bar. Copy and Paste are the palette's.
      { keys: "⌘⇧J", label: "Hint: Open — label the links, paths and hashes on screen, type one to open it",
        on: ["J"], guard: () => terminalFocused(), run: () => termHints("open") },
      { keys: "", label: "Hint: Copy — label the links, paths and hashes on screen, type one to copy it",
        guard: () => terminalFocused(), run: () => termHints("copy") },
      { keys: "", label: "Hint: Paste — label the links, paths and hashes on screen, type one to paste it at the prompt",
        guard: () => terminalFocused(), run: () => termHints("paste") },
      // Needs OSC 133 marks (shell integration); a no-op without them. Only
      // while the terminal has focus — ⌘↑/⌘↓ mean line-start/end and history
      // elsewhere, and those owners must keep them. With ⇧ (same e.key, so
      // the same entry) they select a command block instead — the row below
      // is the sheet's and the palette's; with a block selected, plain
      // ⌘↑/⌘↓ walk the selection (terminals.js jumpToPrompt).
      { keys: "⌘↑ ⌘↓", label: "Jump to previous / next prompt",
        on: ["ArrowUp", "ArrowDown"],
        guard: () => terminalFocused(),
        run: (e) => (e.shiftKey ? api.selectBlock : api.jumpPrompt)(e.key === "ArrowUp" ? -1 : 1) },
      { keys: "⇧⌘↑ ⇧⌘↓", label: "Select the previous / next command block (⎋ lets go)",
        run: () => api.selectBlock(-1) },
      // Command blocks (#2): each acts on the selected block, else the newest
      // finished one, and declines without one — so these chords are only
      // taken where there is a block to act on. ⌘⇧C is shared with the
      // editor's "reveal the file in the terminal" (editorTerminalUi.js): it
      // fires here only with the terminal focused, and falls through to the
      // editor's listener everywhere else. ⌘. likewise leaves the editor's
      // quick fixes alone. ⌘⇧↩ is bound on "Enter" and checks ⇧ itself, so
      // a plain ⌘↩ still falls through.
      { keys: "⌘⇧C", label: "Copy a command block's output", on: ["C"],
        guard: () => terminalFocused() && !!api.blockTarget(),
        run: () => api.blockAction("copy-output") },
      { keys: "⌘⇧↩", label: "Send a command block to the agent — command, exit and output, fenced",
        on: ["Enter"],
        guard: (e) => (!e || e.shiftKey) && terminalFocused() && !!api.blockTarget(),
        run: () => api.blockAction("send-agent") },
      { keys: "⌘.", label: "Collapse / expand a command block's output", on: ["."],
        guard: () => terminalFocused() && !!api.blockTarget(),
        run: () => api.blockAction("fold") },
      // No chord of their own — the chip's menu, the right-click menu and the
      // palette reach them (the sheet skips a row without keys).
      { keys: "", label: "Copy a command block's command",
        guard: () => !!api.blockTarget(), run: () => api.blockAction("copy-command") },
      { keys: "", label: "Open a command block's output in the editor",
        guard: () => !!api.blockTarget(), run: () => api.blockAction("open-editor") },
      // ⌥⌘F is matched on e.code ahead of the table (⌥ turns F into "ƒ");
      // this row is the sheet's and the palette's. Over the editor the same
      // chord is the find bar's replace row — this one asks for the terminal.
      { keys: "⌥⌘F", label: "Filter a command block's output — grep what it printed",
        guard: () => !!api.blockTarget(), run: () => api.blockAction("filter") },
      // On by itself at a password prompt (secureInput.js); this is the
      // Terminal.app-style switch that keeps it on. Native app on a Mac only.
      { keys: "", label: "Secure keyboard entry — keep it on in the terminal until switched off",
        guard: () => api.secureInputAvailable(), run: () => api.toggleSecureInput() },
      { keys: "", label: "Rerun a command block",
        guard: () => !!api.blockTarget(), run: () => api.blockAction("rerun") },
      // #25 — termhut://pane/<id>?line=<n>; the right-click menu offers the
      // line under the pointer.
      { keys: "", label: "Copy link to the cursor line",
        guard: () => !!api.activeTerm?.(), run: () => api.copyCursorLineLink() },
      // Branch the claude in the focused terminal (claudeBranchUi.js): a NEW
      // `claude --resume <id> --fork-session` in a fresh split or tab; the
      // running one is left alone. No chord; the transcript's header has
      // the same as a button. Loaded on first use.
      { keys: "", label: "Branch this Claude session in a split — claude --resume --fork-session",
        guard: () => api.focusedShell()?.agent === "claude",
        run: () => import("./claudeBranchUi.js").then((m) => m.branchFocusedShell("split")) },
      { keys: "", label: "Branch this Claude session in a new tab — claude --resume --fork-session",
        guard: () => api.focusedShell()?.agent === "claude",
        run: () => import("./claudeBranchUi.js").then((m) => m.branchFocusedShell("tab")) },
      // ⌘D is also the editor's "select the next occurrence"; editorOwns is
      // what says so (typing() would decline too, since CodeMirror's content
      // is contenteditable, but the collision deserves to be named).
      { keys: "⌘D", label: "Split the terminal right", on: ["d"],
        guard: () => !typing() && !treeFocused() && !editorOwns("⌘D"),
        run: () => api.splitTerminal("row") },
      // Was ⌘⇧D until a since-removed panel claimed that chord; the split
      // stayed here rather than moving a second time.
      { keys: "⌘⇧S", label: "Split the terminal down", on: ["S"],
        guard: () => !typing() && !treeFocused(),
        run: () => api.splitTerminal("col") },
      // Handled ahead of the table (⌘⌥ arrow chords, shared with the pane
      // cycler below: splits win while the terminal has focus, and ←/→ fall
      // through to the panes at the tree's edge).
      { keys: "⌘⌥←→↑↓", label: "Focus the neighbouring split" },
      // iTerm2's chord for the same feature, bound on the capital like ⌘⇧S.
      // Unguarded: from the editor it brings the terminal forward and starts
      // there (main.js), and the banner that follows is the confirmation.
      // ⌘-click toggling a pane is the module's own (terminals.js).
      { keys: "⌘⇧I", label: "Broadcast input to every pane in the tab — on / off", on: ["I"],
        run: () => api.toggleBroadcast() },
      { keys: "⌘-click", label: "Add a pane to the broadcast, or leave it out" },
      // Also needs OSC 133 — without marks nothing was ever recorded, and the
      // palette says so rather than opening empty. ⌃R is deliberately left
      // alone: that reflex belongs to the shell's own reverse-search, and the
      // keystroke has to reach it. Was ⌘⇧P, which the command palette (Panels
      // above) now has — H for history.
      { keys: "⌘⇧H", label: "Command history — run it again", on: ["H"],
        run: () => api.commandHistory() },
    ],
  },
  {
    // The chorded four act on the panel the caret is in (main.js routes them).
    title: "Tabs",
    items: [
      // ⌘W belongs to the native Window menu (close the window), so the tab
      // close is the shifted one.
      { keys: "⌘T", label: "New shell / file / agent", on: ["t"], menu: "new-tab", run: () => api.newTab() },
      // ⌘T's shifted twin: the same new shell, in a panel of its own (the
      // focused one when all four slots are full). Bound on the capital like
      // ⌘⇧F; nothing in the editor or the menu bar has it.
      { keys: "⌘⇧T", label: "New shell in a new panel", on: ["T"], menu: "new-panel", run: () => api.newPanel() },
      { keys: "⌘⇧W", label: "Close the tab", on: ["W"], menu: "close-tab", run: () => api.closeTab() },
      { keys: "⌃⇥ ⌃⇧⇥", label: "Next / previous tab" },
      // On the start screen, with no tab to jump to, ⌘1 / ⌘2 still bring
      // the terminal / editor back (main.js tabAction).
      { keys: "⌘1…9", label: "Jump to the nth tab", on: ["1", "2", "3", "4", "5", "6", "7", "8", "9"],
        run: (e) => api.selectTab(+e.key - 1) },
      { keys: "⌘\\", label: "Move the tab to a new panel", on: ["\\"],
        run: () => api.moveTabToPanel?.() },
      // The front terminal tab's rename (terminals.js, #23) — palette rows;
      // double-click, F2 and the tab's right-click reach the same thing.
      { keys: "", label: "Rename the terminal tab",
        run: () => window.dispatchEvent(new CustomEvent("term-tab-rename", { detail: "name" })) },
      { keys: "", label: "Set a prefix on the terminal tab",
        run: () => window.dispatchEvent(new CustomEvent("term-tab-rename", { detail: "prefix" })) },
      { keys: "", label: "Give the terminal tab its automatic title back",
        run: () => window.dispatchEvent(new CustomEvent("term-tab-rename", { detail: "reset" })) },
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
      { keys: "F8", label: "Next problem" },
      { keys: "⇧F8", label: "Previous problem" },
      { keys: "⌘⇧M", label: "Problems panel" },
      // Handled ahead of the table (an ⌥ chord, matched on e.code like the
      // File menu's): the file's local history — every save, change on disk
      // and agent turn — to compare and restore (localHistoryUi.js). The
      // mockup's chord; ⌘Y alone is redo's other spelling in some editors.
      { keys: "⌘⌥Y", label: "File history — compare and restore earlier versions",
        run: () => toggleFileHistory() },
      // The run / test gutter's (#9) two actions that have no chord of their
      // own — ⌃R / ⌃⇧R are in the editor's table below — so the palette can
      // reach them from the keyboard; the ▶'s right-click menu has them too.
      // runGutterUi.js answers the event against the editor in front.
      { keys: "▶ menu", label: "Ask the agent to fix the failing test at the caret",
        run: () => window.dispatchEvent(new CustomEvent("run-gutter", { detail: { action: "ask" } })) },
      { keys: "▶ menu", label: "Copy the command that runs the test at the caret",
        run: () => window.dispatchEvent(new CustomEvent("run-gutter", { detail: { action: "copy" } })) },
      // The VS Code-shaped table, read from its source (editorKeymap.js).
      ...editorSheetRows(),
      // AI inline completion, bound in ghostTextUi.js's own keymap (its Tab
      // and Esc only claim the key while a suggestion is showing, which the
      // editorKeymap.js table can't express); listed for the sheet.
      // The search multibuffer's own keys (searchMulti.js). ⌥ chords never
      // reach this table ("⌥ is Meta in the terminal"), so neither collides.
      { keys: "⌥↩", label: "Multibuffer: open the file at the excerpt" },
      { keys: "⌘⌥↩", label: "Multibuffer: replace every match (⌘S writes the files)" },
      // The agent review's own keys (agentReviewUi.js), in its read-only
      // buffer, where ⌥⌫ has nothing to delete and j / k nothing to type.
      { keys: "⌥⌫ ⌥S ⌥↩", label: "Agent review: undo / stage / keep the hunk — ⌥⇧⌫ / ⌥⇧↩ the whole file" },
      { keys: "j k ]f [f", label: "Agent review: next / previous hunk, next / previous file" },
      { keys: "⌥\\", label: "Suggest a completion from claude (ghost text)" },
      { keys: "⇥", label: "Accept the suggestion — Esc dismisses it" },
    ],
  },
  {
    // Owned by editorTerminalUi.js — a window listener registered after this
    // one, so the table keeps first refusal; listed for the sheet.
    title: "Editor ↔ terminal",
    items: [
      { keys: "⌃⏎", label: "Run the selection (or the caret line) in the terminal" },
      { keys: "⌘⇧C", label: "Reveal the file in the terminal — cd to its folder" },
      { keys: "⌘⇧E", label: "Reveal the terminal's folder in the file tree" },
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
      { keys: "⌘⇧R", label: "Reconnect the project", on: ["R"], run: () => api.reconnect() },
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

// `action` names a row for the config file's keybind lines when its label
// would make a clumsy id; every other row that runs something is named from
// its menu id or its label (keybinds.js actionsOf) — nothing to add for a new
// row to be rebindable.

// e.key -> entry, flattened once at load; sections are display-only.
const BINDINGS = new Map();
for (const s of KEYMAP) for (const it of s.items) for (const k of it.on ?? []) BINDINGS.set(k, it);
// menu id -> entry, for menu://action and the chords below.
const BY_MENU = new Map();
for (const s of KEYMAP) for (const it of s.items) if (it.menu) BY_MENU.set(it.menu, it);
// Modifiers + e.code -> menu id, for the File chords onKey takes ahead of its
// ⌥ / ⌃ bails.
const FILE_CHORDS = {
  "⌥⌘KeyN": "new-folder",
  "⌥⇧⌘KeyN": "new-window",
  "⌥⌘KeyO": "open-project",
  "⌃⌘KeyO": "connect-server",
};

/// ⌥⌘B: pin the top bar, or unpin it (topbar.js hides it at once). Unpinned,
/// the toast says how to get it back — the bar it would have said it in is gone.
/// The bar's up chevron (topbar.js) unpins by this path too.
export function toggleTopbar() {
  const pinned = !settings().topbarPinned;
  setSettings({ topbarPinned: pinned });
  if (pinned) return;
  const keys = topbarKeys();
  toast(`Top bar hidden — point at the window's top edge${keys ? `, or ${keys} to pin it` : ""}`);
}

/// ⌥⌘B as it's bound now (it can be rebound), or "" unbound.
export function topbarKeys() {
  return keysOf(KEYMAP.flatMap((s) => s.items).find((it) => it.action === "toggle-top-bar")) || "";
}

/// Pin the top bar — the revealed bar's down chevron (topbar.js) — and say
/// how to undo it, by ⌥⌘B's path so Settings stays in step.
export function pinTopbar() {
  if (settings().topbarPinned) return;
  setSettings({ topbarPinned: true });
  const keys = topbarKeys();
  toast(`Top bar pinned — ${keys ? `${keys} to unpin it` : "unpin it in Settings ▸ Appearance"}`);
}

/// Another window onto this backend. In the app, a native window (main.rs
/// open_window — the menu item calls that directly, so this is the served
/// fallback's path and the palette's). In a served page, another tab of it
/// with its own `?win=`, which uistate.js keys that tab's layout by.
function openNewWindow() {
  if (inApp) {
    invoke("open_new_window").catch((e) => console.error("open_new_window failed", e));
    return;
  }
  const u = new URL(location.href);
  u.searchParams.set("win", Math.random().toString(36).slice(2, 10));
  u.hash = "";
  window.open(u.toString(), "_blank", "noopener");
}

// --- Cheat sheet ---------------------------------------------------------

let closeSheet = null; // non-null exactly while the sheet is up

/// Render the shortcut list from KEYMAP. Carries .modal-overlay like every
/// other overlay, which stands the global layer down — so the sheet has to
/// listen for its own Escape / ⌘⇧/ the way settingsModal.js does, or it would
/// be the one thing ⌘⇧/ can't close.
function openCheatSheet() {
  const overlay = div("modal-overlay");
  const panel = div("modal keys-modal");
  panel.tabIndex = -1;
  panel.appendChild(el("h2", "modal-title", "Keyboard shortcuts"));
  // A filter over the label, the chord and the section: "tab", "panel",
  // "⌘⇧" or "cmd+shift+t" all narrow it.
  const filter = el("input", "settings-input keys-filter");
  filter.type = "search";
  filter.placeholder = "Filter — an action or a chord";
  filter.spellcheck = false;
  filter.setAttribute("aria-label", "Filter shortcuts");
  const list = div("keys-list");
  const empty = div("keys-empty", "No shortcut matches.");
  panel.append(filter, list, empty);
  const groups = [];
  for (const section of KEYMAP) {
    const head = div("keys-section", section.title);
    const rows = [];
    for (const it of section.items) {
      if (!it.keys || it.hide?.()) continue; // palette-only: nothing to learn here
      const keys = keysOf(it);
      if (!keys) continue;
      const row = div("keys-row");
      row.append(div("keys-combo", keys), div("keys-label", resolveLabel(it.label)));
      rows.push({ row, text: `${section.title} ${resolveLabel(it.label)} ${keys}`.toLowerCase(), chords: rowChords(keys).chords });
    }
    if (!rows.length) continue;
    list.append(head, ...rows.map((r) => r.row));
    groups.push({ head, rows });
  }
  const applyFilter = () => {
    const q = filter.value.trim().toLowerCase();
    const chord = parseChord(q);
    let any = false;
    for (const { head, rows } of groups) {
      let shown = 0;
      for (const r of rows) {
        const hit = !q || r.text.includes(q) || (!!chord && r.chords.includes(chord));
        r.row.hidden = !hit;
        if (hit) shown++;
      }
      head.hidden = !shown;
      any ||= shown > 0;
    }
    empty.hidden = any;
  };
  filter.addEventListener("input", applyFilter);
  applyFilter();
  panel.appendChild(div("keys-foot", "Rebind any of these in Settings ▸ Key Bindings · ⌘⇧P runs every command by name"));
  overlay.appendChild(panel);

  const onSheetKey = (e) => {
    // Escape, or whatever chord opens the sheet now.
    const chord = eventChord(e);
    if (e.key !== "Escape" && !(chord && bindings().byChord.get(chord) === "cheat-sheet")) return;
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
  filter.focus();
}

const resolveLabel = (l) => (typeof l === "function" ? l() : l);

const toggleCheatSheet = () => (closeSheet ? closeSheet() : openCheatSheet());

// --- Rebinding -----------------------------------------------------------
// The config file's `keybind = <chord>=<action>` lines (configSync.js),
// resolved against the table above by keybinds.js. Every row that runs
// something is an action; a chord moved onto one runs it ahead of everything
// below, and a chord taken away (`unbind`, or a default moved elsewhere)
// falls through untouched. The table itself never changes, so the sheet, the
// palette and the menu bar read what they always did, through keysOf.

let ACTIONS = null; // keybinds.js actionsOf(KEYMAP), built on first use
let BY_ROW = null; // KEYMAP row -> action
let BY_ID = null; // action id -> action
let MENU_CHORDS = null; // the default chords of the rows the menu bar carries
let RES = null; // resolveBindings(ACTIONS, the file's lines); null when stale

function bindings() {
  if (!ACTIONS) {
    ACTIONS = actionsOf(KEYMAP);
    BY_ROW = new Map(ACTIONS.map((a) => [a.row, a]));
    BY_ID = new Map(ACTIONS.map((a) => [a.id, a]));
    MENU_CHORDS = new Set(ACTIONS.filter((a) => a.row.menu).flatMap((a) => a.defaults));
  }
  RES ??= resolveBindings(ACTIONS, keybindLines());
  return RES;
}

/// Every rebindable action (keybinds.js actionsOf), for the Key Bindings pane.
export const keymapActions = () => (bindings(), ACTIONS);

/// The keymap as the config file leaves it (keybinds.js resolveBindings).
export const currentBindings = () => bindings();

/// What a KEYMAP row answers to now: the row's own `keys` until the config
/// file changes its chords. The sheet and the palette print this.
export function keysOf(row) {
  bindings();
  const a = BY_ROW.get(row);
  if (a) return effectiveKeys(a, RES);
  return typeof row.keys === "function" ? row.keys() : row.keys;
}

onKeybinds(() => {
  RES = null;
  const { errors } = bindings();
  if (!errors.length) return;
  for (const err of errors) console.warn(`config.toml: ${err}`);
  const more = errors.length > 1 ? ` (+${errors.length - 1} more in the console)` : "";
  toast(`config.toml: ${errors[0]}${more}`, "err");
});

/// Whether the config file's lines decide this keydown: a chord moved onto
/// an action runs it (its guard still asked — ⌘K moved to Clear stays out of
/// a sentence being typed); a chord taken away is left alone. True when
/// onKey has nothing more to do.
function rebound(e, chord) {
  const res = bindings();
  const id = res.custom.get(chord);
  if (id) {
    const { row } = BY_ID.get(id);
    if (row.guard && !row.guard()) return true;
    e.preventDefault();
    e.stopPropagation();
    runEntry(row);
    return true;
  }
  if (res.released.has(chord)) {
    // Left alone, macOS would hand a menu item's old accelerator to the menu.
    if (MENU_CHORDS.has(chord)) e.preventDefault();
    return true;
  }
  return false;
}

/// The rows marked `direct` (an ⌥ or ⌃ chord with ⌘ — onKey's bails below
/// would drop it) run straight off their chord, matched on e.code like
/// FILE_CHORDS. True when it ran one.
function direct(e, chord) {
  const id = bindings().byChord.get(chord);
  const row = id && BY_ID.get(id).row;
  if (!row?.direct || row.hide?.() || (row.guard && !row.guard(e))) return false;
  e.preventDefault();
  e.stopPropagation();
  runEntry(row, e);
  return true;
}

function onKey(e) {
  if (modalOpen()) return;
  const pressed = eventChord(e);
  if (pressed && rebound(e, pressed)) return;
  if (pressed && direct(e, pressed)) return;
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
  // The File menu's ⌥ and ⌃ chords (KEYMAP's File section), matched on
  // e.code: with ⌥ held, macOS hands us the alternate character ("˜" for
  // ⌥N), not the letter. Duplicates of the menu accelerators, for a served
  // page, which has no menu bar.
  const chord = FILE_CHORDS[`${e.ctrlKey ? "⌃" : ""}${e.altKey ? "⌥" : ""}${e.shiftKey ? "⇧" : ""}${e.metaKey ? "⌘" : ""}${e.code}`];
  if (chord) {
    take();
    runEntry(BY_MENU.get(chord));
    return;
  }
  // ⌘⌥Y — the editor file's timeline, from any panel. Matched on e.code:
  // with ⌥ held, e.key is "¥". No ⌘ chord ever reaches the shell.
  if (mod && e.altKey && !e.shiftKey && e.code === "KeyY") {
    take();
    toggleFileHistory();
    return;
  }
  // ⌥⌘F — filter a command block's output, with the terminal focused and a
  // block to filter. Anywhere else it falls through (the editor's find bar
  // takes it for its replace row).
  if (mod && e.altKey && !e.shiftKey && e.code === "KeyF" && terminalFocused() && api.blockTarget()) {
    take();
    api.blockAction("filter");
    return;
  }
  if (e.altKey) return; // ⌥ is Meta in the terminal — leave everything else alone

  // F1 — the command palette's other chord (VS Code has both). Not while the
  // terminal has focus: a TUI's F1 (htop's help) has to reach the program,
  // and ⌘⇧P works there.
  if (e.key === "F1" && !e.metaKey && !e.ctrlKey && !terminalFocused()) {
    take();
    openCommandPalette();
    return;
  }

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
  if (!hit) return;
  if (hit.guard && !hit.guard(e)) {
    // A declined chord that is also a menu accelerator is taken anyway: left
    // alone, macOS hands it to the menu item, which would run it unguarded
    // (⌘S in the terminal saving the editor). Nothing else wanted it.
    if (hit.menu) e.preventDefault();
    return;
  }
  take();
  runEntry(hit, e);
}

/// Fire a KEYMAP entry: onKey hands over the real keydown, the palette hands
/// over nothing and gets a stand-in carrying the entry's first e.key (⌘1…9
/// is one entry that reads it). Guards are the caller's business: onKey
/// has just asked, and the palette asked when it opened.
export const runEntry = (entry, e = { key: entry.on?.[0] }) => entry.run(e);

export function initKeys(actions) {
  api = actions;
  window.addEventListener("keydown", onKey, true);
  // A pick from the macOS menu bar, or its accelerator (main.rs). Guards
  // don't apply to a pick: choosing Save from the menu means save. A modal
  // does: onKey stands down while one is up, so its chords fall through to
  // the menu and must not act underneath it.
  listen("menu://action", (e) => {
    const entry = forThisWindow(e.payload) && !modalOpen() && BY_MENU.get(e.payload?.id);
    if (entry) runEntry(entry);
  });
}
