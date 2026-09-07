// ⌘⇧H — the command history palette (#9). (It was ⌘⇧P until the command
// palette, commandPalette.js, took the chord VS Code made everyone's.)
//
// Every shell in the workspace already tracks what ran in it, with an exit code
// and a duration, because OSC 133 delimits it (cmdSpans.js). Until now that
// data was spent on prompt jump and exit badges; this is the view over it.
//
// It is deliberately *not* the shell's own history: this is what ran in this
// app, in these panes, with what happened to it. A row tells you the command,
// which shell it was in, how long ago, and whether it worked — and Enter runs
// it again in the shell it came from.
//
// The overlay follows quickopen.js's shape (same .modal-overlay class, so
// keys.js stands down while it's up). The pure half — merging, dedup,
// filtering, labels — is cmdHistory.js, and is unit-tested.
import { div, el } from "./dom.js";
import {
  shellHistories, runCommandInShell, commandOutputText,
} from "./terminals.js";
import { openTextInEditor } from "./editor.js";
import { mergeHistory, filterHistory, exitLabel, whenLabel, outputName } from "./cmdHistory.js";
import { toast } from "./toast.js";

let overlay = null;
let inputEl, listEl, statusEl;
let all = []; // the merged history, unfiltered
let shown = []; // what the query left
let sel = 0;

export function closeCmdPalette() {
  if (!overlay) return;
  overlay.remove();
  overlay = null;
  inputEl = listEl = statusEl = null;
  all = [];
  shown = [];
}

function row(e, i) {
  const r = div("cmdp-row" + (i === sel ? " sel" : ""));
  const cmd = el("span", "cmdp-cmd", e.command);
  const meta = div("cmdp-meta");
  const bad = exitLabel(e.exit);
  if (bad) meta.appendChild(el("span", "cmdp-exit", bad));
  meta.appendChild(el("span", "cmdp-pane", e.pane));
  const when = whenLabel(e.startedAt, Date.now());
  if (when) meta.appendChild(el("span", "cmdp-when", when));
  r.append(cmd, meta);
  r.addEventListener("mousedown", (ev) => {
    ev.preventDefault();
    sel = i;
    choose();
  });
  return r;
}

function render(message) {
  listEl.replaceChildren(...shown.map(row));
  statusEl.textContent = message ?? "";
  statusEl.hidden = !message;
  listEl.querySelector(".sel")?.scrollIntoView({ block: "nearest" });
}

function move(delta) {
  if (!shown.length) return;
  sel = (sel + delta + shown.length) % shown.length;
  render();
}

function refilter() {
  shown = filterHistory(all, inputEl.value);
  sel = 0;
  render(shown.length ? "" : all.length ? "no matching command" : emptyMessage());
}

/// Why the list is empty, which is almost always "the shell isn't reporting".
const emptyMessage = () =>
  "no commands recorded yet — this needs shell integration (OSC 133)";

/// Enter: run the selected command again, in the shell it came from.
function choose() {
  const e = shown[sel];
  if (!e) return;
  closeCmdPalette();
  runCommandInShell(e.termId, e.command);
}

/// ⌘Enter: send that command's recorded output to an editor tab (#10) rather
/// than running it again. Only possible while its rows are still in the
/// buffer, so a miss says so instead of opening an empty tab.
async function openOutput() {
  const e = shown[sel];
  if (!e) return;
  const text = commandOutputText(e.termId, e.id);
  if (text == null || !text.trim()) {
    toast("That command's output has scrolled out of the buffer.", "err");
    return;
  }
  closeCmdPalette();
  const { title, ext } = outputName(e.command);
  await openTextInEditor(title, ext, text);
}

function onKey(ev) {
  ev.stopPropagation(); // the palette owns the keyboard while it is up
  if (ev.key === "Escape") {
    ev.preventDefault();
    closeCmdPalette();
  } else if (ev.key === "ArrowDown" || (ev.key === "n" && ev.ctrlKey)) {
    ev.preventDefault();
    move(1);
  } else if (ev.key === "ArrowUp" || (ev.key === "p" && ev.ctrlKey)) {
    ev.preventDefault();
    move(-1);
  } else if (ev.key === "Enter") {
    ev.preventDefault();
    if (ev.metaKey || ev.ctrlKey) openOutput();
    else choose();
  }
}

/// Open the palette (or re-focus it if it is already up).
export function openCmdPalette() {
  if (overlay) return inputEl.focus();
  all = mergeHistory(shellHistories());
  shown = all;
  sel = 0;

  overlay = div("modal-overlay qopen-overlay");
  const panel = div("qopen cmdp");
  const inputRow = div("psearch-inputrow");
  inputEl = el("input", "qopen-input");
  inputEl.type = "text";
  inputEl.spellcheck = false;
  inputEl.autocapitalize = "off";
  inputEl.placeholder = "Run again…";
  inputRow.appendChild(inputEl);
  listEl = div("qopen-list cmdp-list");
  statusEl = div("qopen-empty");
  const foot = div("cmdp-foot");
  foot.append(
    el("span", "cmdp-hint", "↩ run again"),
    el("span", "cmdp-hint", "⌘↩ open its output"),
  );
  panel.append(inputRow, listEl, statusEl, foot);
  overlay.appendChild(panel);

  inputEl.addEventListener("input", refilter);
  inputEl.addEventListener("keydown", onKey);
  overlay.addEventListener("mousedown", (ev) => {
    if (ev.target === overlay) closeCmdPalette();
  });

  document.body.appendChild(overlay);
  render(all.length ? "" : emptyMessage());
  inputEl.focus();
}
