// Block output filter — the panel (blockFilter.js has the matching). One
// command block's output, narrowed to the lines that match as you type:
// grep over what the command already printed, without running it again.
//
// It floats over the pane rather than hiding rows in place: a terminal is a
// grid the shell owns, and folding every other row out of it would leave the
// buffer and the screen disagreeing about where each line is. The terminal's
// rows are never touched; each listed line is a way back to its own row
// (click, or ↑↓ and ↵), and the matches copy as one text.
//
// One panel per pane: opening another block's filter replaces it.

import { el, div } from "./dom.js";
import { getSetting } from "./settings.js";
import { filterLines, countLabel, splitHits } from "./blockFilter.js";

const open = new WeakMap(); // host -> the panel's close()

/// Open the filter over `host` (a pane's element).
///   command   the block's command line, for the header
///   lines     [{ text, row }] — row null when there is no row to go back to
///   onJump(row)      a listed line was picked
///   onCopy(text)     "Copy" — the matched lines, newline-joined
///   onClose()        the panel closed (⎋, ×, or replaced): focus goes home
export function openBlockFilter({ host, command = "", lines, query = "", onJump, onCopy, onClose }) {
  open.get(host)?.({ quiet: true });

  const panel = div("blk-filter");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Filter command output");
  const head = div("blk-filter-head");
  const input = el("input", "blk-filter-input");
  input.type = "text";
  input.placeholder = "Filter output";
  input.setAttribute("aria-label", "Filter output");
  input.spellcheck = false;
  input.autocapitalize = "off";
  input.value = query;
  const opts = {
    caseSensitive: !!getSetting("findCase"),
    regex: !!getSetting("findRegex"),
    wholeWord: !!getSetting("findWord"),
    invert: false,
  };
  const toggle = (key, label, title) => {
    const b = el("button", "blk-filter-btn", label);
    b.type = "button";
    b.title = title;
    b.setAttribute("aria-pressed", String(opts[key]));
    b.addEventListener("mousedown", (e) => e.preventDefault()); // keep the caret
    b.addEventListener("click", () => {
      opts[key] = !opts[key];
      b.setAttribute("aria-pressed", String(opts[key]));
      run();
    });
    return b;
  };
  const count = el("span", "blk-filter-count");
  const close = el("button", "blk-filter-btn", "×");
  close.type = "button";
  close.title = "Close (esc)";
  close.addEventListener("click", () => done());
  head.append(
    input,
    toggle("caseSensitive", "Aa", "Match case"),
    toggle("wholeWord", "|ab|", "Whole word"),
    toggle("regex", ".*", "Regular expression"),
    toggle("invert", "!", "Invert — lines that don't match (grep -v)"),
    close,
  );
  const cmd = div("blk-filter-cmd", `❯ ${command || "(command)"}`);
  const list = div("blk-filter-list");
  list.setAttribute("role", "listbox");
  const foot = div("blk-filter-foot");
  const copy = el("button", "blk-filter-btn blk-filter-copy", "Copy matches");
  copy.type = "button";
  copy.addEventListener("mousedown", (e) => e.preventDefault());
  copy.addEventListener("click", () => {
    if (result.count) onCopy?.(all().map((m) => m.text).join("\n"));
  });
  const keys = el("span", "blk-filter-keys", "↑↓ pick · ↵ go to the line · esc close");
  foot.append(count, keys, copy);
  panel.append(head, cmd, list, foot);
  host.appendChild(panel);

  let result = { matches: [], total: lines.length, count: 0, error: null };
  let cur = 0;

  // Copy takes every match, not just the ones drawn.
  const all = () => filterLines(lines, input.value, { ...opts, max: Infinity }).matches;

  function run() {
    result = filterLines(lines, input.value, opts);
    cur = 0;
    input.classList.toggle("bad", !!result.error);
    count.textContent = result.error ? result.error : input.value ? countLabel(result) : `${lines.length} lines`;
    copy.disabled = !result.count;
    const rows = result.matches.map((m, i) => {
      const r = div("blk-filter-row");
      r.setAttribute("role", "option");
      r.dataset.i = i;
      if (m.row == null) r.classList.add("nojump");
      r.append(el("span", "blk-filter-n", String(m.i + 1)));
      const t = el("span", "blk-filter-text");
      for (const part of splitHits(m.text, m.hits)) t.append(part.hit ? el("mark", null, part.text) : part.text);
      r.append(t);
      return r;
    });
    list.replaceChildren(...rows);
    list.hidden = !rows.length;
    paint();
  }

  function paint() {
    list.querySelectorAll(".blk-filter-row").forEach((r, i) => {
      const on = i === cur;
      r.classList.toggle("on", on);
      r.setAttribute("aria-selected", String(on));
      if (on) r.scrollIntoView({ block: "nearest" });
    });
  }

  function jump(i) {
    const m = result.matches[i];
    if (m?.row != null) onJump?.(m.row);
  }

  list.addEventListener("mousedown", (e) => e.preventDefault());
  list.addEventListener("click", (e) => {
    const r = e.target.closest?.(".blk-filter-row");
    if (!r) return;
    cur = +r.dataset.i;
    paint();
    jump(cur);
  });

  // The panel owns the keyboard while it is focused: nothing here may reach
  // the shell, and the app's chords stay out of a text field.
  panel.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      done();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = result.matches.length;
      if (!n) return;
      cur = (cur + (e.key === "ArrowDown" ? 1 : -1) + n) % n;
      paint();
      jump(cur);
    } else if (e.key === "Enter") {
      e.preventDefault();
      jump(cur);
    }
  });
  // Keep a mousedown in the panel from reaching xterm, which would start a
  // selection (and blockView's drop-the-selection handler) underneath.
  panel.addEventListener("mousedown", (e) => e.stopPropagation());
  input.addEventListener("input", run);

  function done({ quiet = false } = {}) {
    if (!panel.isConnected) return;
    panel.remove();
    open.delete(host);
    if (!quiet) onClose?.();
  }
  open.set(host, done);

  run();
  input.focus();
  input.select();
  return { close: () => done(), refresh: run };
}

/// Close the filter over `host`, if one is open.
export function closeBlockFilter(host) {
  open.get(host)?.();
}
