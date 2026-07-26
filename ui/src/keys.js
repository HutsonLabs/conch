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

const FONT_MIN = 8;
const FONT_MAX = 32;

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

/// Terminal font size, clamped. delta 0 restores the shipped default. The
/// setSettings listener in main.js re-measures the cell grid and refits, so
/// the PTY follows on its own.
function bumpFont(delta) {
  const size = delta
    ? Math.min(FONT_MAX, Math.max(FONT_MIN, settings().termFontSize + delta))
    : DEFAULTS.termFontSize;
  setSettings({ termFontSize: size });
}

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

function onKey(e) {
  if (modalOpen()) return;
  // ⌘ only, never ⌃: Ctrl-B / Ctrl-K / Ctrl-P are readline bindings the
  // terminal must keep receiving.
  const mod = e.metaKey && !e.ctrlKey;
  const take = () => {
    e.preventDefault();
    e.stopPropagation();
  };

  // ⌘⌥← / ⌘⌥→ — move focus to the previous/next open pane, in the order they
  // are laid out on screen.
  if (mod && e.altKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
    take();
    api.cyclePanel(e.key === "ArrowRight" ? 1 : -1);
    return;
  }
  if (e.altKey) return; // ⌥ is Meta in the terminal — leave everything else alone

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
  // ⇧ is only ever part of ⌘+ (which is ⌘⇧= on a US layout).
  if (e.shiftKey && e.key !== "+") return;

  switch (e.key) {
    case "1":
    case "2":
    case "3":
      take();
      api.showPanel(["terminal", "editor", "claude"][+e.key - 1]);
      return;
    case "b":
      take();
      document.getElementById("files-toggle").click();
      return;
    case "p":
      take();
      api.quickOpen();
      return;
    case "f": {
      const target = findTarget();
      if (!target) return; // in the editor: CodeMirror's search panel takes it
      take();
      api.openFind(target);
      return;
    }
    case "=":
    case "+":
      take();
      bumpFont(1);
      return;
    case "-":
      take();
      bumpFont(-1);
      return;
    case "0":
      take();
      bumpFont(0);
      return;
    case "k":
      // Clearing the screen out from under someone mid-sentence is not what
      // they meant — ⌘K only reaches the terminal when nothing is being typed.
      if (typing()) return;
      take();
      api.clearTerminal();
      return;
  }
}

export function initKeys(actions) {
  api = actions;
  window.addEventListener("keydown", onKey, true);
}
