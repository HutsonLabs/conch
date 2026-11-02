// Settings ▸ Key Bindings: every action in the global keymap (keys.js), with
// the chords it answers to now, a search by name or chord, Record to rebind,
// a warning before a chord is taken from another action, and Reset.
//
// The pane edits the config file's `keybind` lines and nothing else
// (configSync.js writeKeybinds), so what it shows and what a hand edit of
// ~/.config/term.hut/config.toml shows are one thing, and a hand edit
// repaints it. The rules — ids, chords, what a rebind writes — are
// keybinds.js's; this is the DOM.
import { hasConfigFile } from "./platform.js";
import { div, el, mkBtn } from "./dom.js";
import { keymapActions, currentBindings } from "./keys.js";
import { keybindLines, onKeybinds, writeKeybinds } from "./configSync.js";
import { chordLabel, effectiveKeys, eventChord, findConflict, isChanged, matchAction, rebind, resetAction } from "./keybinds.js";

/// Build the pane into `host` (settingsModal.js's Key Bindings section).
export function renderKeyBindings(host) {
  host.appendChild(div("settings-pane-blurb", hasConfigFile
    ? "Every shortcut that runs something. Record a new chord to rebind it — the change is " +
      "written to ~/.config/term.hut/config.toml as a keybind line, and a line typed there " +
      "shows up here."
    : "Every shortcut that runs something, for a hardware keyboard. Record a new chord to rebind it."));
  const bar = div("kb-bar");
  const search = el("input", "settings-input kb-search");
  search.type = "search";
  search.placeholder = "Search by action or chord";
  search.spellcheck = false;
  const resetAll = mkBtn("Reset all", "modal-btn", () => writeKeybinds([]));
  resetAll.type = "button";
  bar.append(search, resetAll);
  const list = div("kb-list");
  host.append(bar, list);

  let recording = null; // { id, stop } while a row listens for a chord

  const stopRecording = () => {
    recording?.stop();
    recording = null;
  };

  function paint() {
    stopRecording();
    const res = currentBindings();
    const q = search.value;
    list.replaceChildren();
    resetAll.disabled = !keybindLines().length;
    let section = null;
    let card = null;
    let shown = 0;
    for (const a of keymapActions()) {
      if (!matchAction(a, res, q)) continue;
      if (a.section !== section) {
        section = a.section;
        list.appendChild(div("settings-group-title", section));
        card = list.appendChild(div("settings-card"));
      }
      card.appendChild(rowFor(a, res));
      shown++;
    }
    if (!shown) list.appendChild(div("settings-pane-empty", `No action matches “${q.trim()}”.`));
  }

  function rowFor(a, res) {
    const row = div("settings-row kb-row");
    row.dataset.action = a.id;
    if (isChanged(a, res)) row.classList.add("settings-changed");
    const text = div("settings-text");
    const line = div("settings-labelline");
    line.append(el("span", "settings-label", a.label), el("span", "settings-dot"));
    const reset = mkBtn("Reset", "settings-row-reset", () => writeKeybinds(resetAction(keybindLines(), a)));
    reset.type = "button";
    line.append(reset);
    const id = div("settings-hint kb-id", a.id);
    const warn = div("settings-warn");
    warn.hidden = true;
    text.append(line, id, warn);
    const keys = div("kb-keys", effectiveKeys(a, res) || "—");
    const rec = mkBtn("Record", "modal-btn kb-record", () => record(a, row, rec, warn));
    rec.type = "button";
    row.append(text, keys, rec);
    return row;
  }

  /// Listen for the next chord on `a`'s row. Escape cancels; a chord another
  /// action has asks first.
  function record(a, row, btn, warn) {
    if (recording?.id === a.id) return stopRecording();
    stopRecording();
    btn.textContent = "Press keys…";
    row.classList.add("kb-recording");
    const onKey = (e) => {
      // The modal closed under a recording row: let go, and of this key.
      if (!host.isConnected) return stopRecording();
      // Ahead of the modal's own keys (its Escape closes it).
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") return stopRecording();
      if (/^(Shift|Control|Alt|Meta)$/.test(e.key)) return; // still holding
      const chord = eventChord(e);
      if (!chord) {
        warn.textContent = "Needs ⌘, ⌃ or ⌥ (or an F-key).";
        warn.hidden = false;
        return;
      }
      const res = currentBindings();
      const other = findConflict(res, chord, a.id);
      const write = () => writeKeybinds(rebind(keybindLines(), a, chord, currentBindings()));
      stopRecording();
      if (!other) return write();
      const name = keymapActions().find((x) => x.id === other)?.label ?? other;
      warn.replaceChildren(`${chordLabel(chord)} is “${name}”. `);
      const take = mkBtn("Use it here", "kb-link", write);
      const keep = mkBtn("Cancel", "kb-link", () => { warn.hidden = true; });
      take.type = keep.type = "button";
      warn.append(take, " ", keep);
      warn.hidden = false;
    };
    window.addEventListener("keydown", onKey, true);
    recording = {
      id: a.id,
      stop: () => {
        window.removeEventListener("keydown", onKey, true);
        btn.textContent = "Record";
        row.classList.remove("kb-recording");
      },
    };
  }

  search.addEventListener("input", paint);
  // A write from here, or a hand edit of the file, repaints — while the pane
  // is still on screen; after that the subscription lets itself go.
  const off = onKeybinds(() => (host.isConnected ? paint() : off()));
  paint();
}
