// A commit's files and hunks (hut_core::commit_diff) in one read-only
// multibuffer: what the commit review (commitReview.js), the earlier versions
// (commitVersions.js) and the two versions of a commit (commitTwins.js) draw
// with. It is excerptView.js with the agent review's lines and gutter, a head
// per file, a bar per hunk, and the keys that walk them.
import { div, el } from "./dom.js";
import { openInEditor, editorLook } from "./editor.js";
import { toast } from "./toast.js";
import { createExcerptView } from "./excerptView.js";
import { ensureStyles, rowGutter } from "./agentReviewUi.js";
import { stepTo } from "./agentReview.js";
import { unitExcerpt, unitHeader, unitStat } from "./commitReviewModel.js";
import { EditorView, keymap, Prec } from "../vendor/codemirror/codemirror.js";

/// Open `file` of the repo at `root` at `row`'s line (its first without one).
export function openFileAt(root, file, row) {
  if (file.status === "D") {
    toast(`${file.path} is deleted in this commit`, "info");
    return;
  }
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  openInEditor(`${root.replace(/\/$/, "")}/${file.path}`, undefined, { line: row?.n != null ? row.n + 1 : 1, col: 1 });
}

/// A small button in a file's head or a hunk's bar. The caret stays put.
export function actButton(label, hint, run, cls = "") {
  const b = el("button", `rv-act ${cls}`.trim(), label);
  b.type = "button";
  if (hint) b.title = hint;
  b.addEventListener("mousedown", (e) => {
    e.preventDefault();
    e.stopPropagation();
  });
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    run();
  });
  return b;
}

/// A file's head: `before` (a glyph), its name, what it is, how much changed,
/// `note` in words, then `buttons`.
function fileHead(f, { before, note, buttons = [], onOpen }) {
  const wrap = div("rv-head");
  const h = div("cm-mb-header rv-file");
  const cut = f.path.lastIndexOf("/");
  const name = el("span", "cm-mb-name", f.path.slice(cut + 1));
  name.title = `Open ${f.path}`;
  name.addEventListener("mousedown", (e) => {
    e.preventDefault();
    onOpen(f, null);
  });
  if (before) h.append(before);
  h.append(name);
  if (cut > 0) h.append(el("span", "cm-mb-dir", f.path.slice(0, cut)));
  if (f.status === "A") h.append(el("span", "rv-chip new", "new file"));
  if (f.status === "D") h.append(el("span", "rv-chip del", "deleted"));
  const stat = f.units.map(unitStat).reduce((a, b) => ({ added: a.added + b.added, deleted: a.deleted + b.deleted }), { added: 0, deleted: 0 });
  const meta = el("span", "cm-mb-meta");
  meta.append(el("span", "rv-add", `+${stat.added}`), " ", el("span", "rv-del", `−${stat.deleted}`));
  if (note) meta.append(` · ${note}`);
  h.append(meta, ...buttons);
  wrap.append(h);
  return wrap;
}

/// A view in `parent` of the repo at `root`. `head(file)` says what a file's
/// head has beside its name ({ before, note, buttons }), `bar(file, unit,
/// index)` what a hunk's bar has after its line numbers ({ cls, parts }), and
/// `key(file, unit, index)` a string that changes when either draws anew.
/// `keys` and `extensions` are CodeMirror's; a key's `run` gets the caret's
/// place when it is wrapped in onCaret.
export function createUnitsView({ parent, root, label, head = () => ({}), bar = () => ({}), key = () => "", keys = () => [], extensions = [] }) {
  ensureStyles();
  const onOpen = (f, row) => openFileAt(root, f, row);

  /// The file, unit and row under the caret.
  function caret() {
    const at = handle.locate();
    if (!at) return null;
    const { unit, index, hunk } = at.excerpt.data;
    return { file: at.file.data.file, unit, index, row: hunk.rows[at.line - 1] ?? null };
  }
  const onCaret = (fn) => () => {
    const c = caret();
    if (c) fn(c);
    return true;
  };
  const excerpts = () => handle.files().flatMap((f) => f.excerpts);
  const starts = () => excerpts().map((e) => e.docFrom);
  const fileStarts = () => handle.files().map((f) => f.excerpts[0].docFrom);

  function jump(pos) {
    if (pos >= 0) {
      handle.view.dispatch({
        selection: { anchor: pos },
        effects: EditorView.scrollIntoView(pos, { y: "start", yMargin: 48 }),
      });
    }
    return true;
  }
  const step = (list, dir) => () => jump(stepTo(list(), handle.view.state.selection.main.head, dir));

  const handle = createExcerptView({
    parent,
    files: [],
    readOnly: true,
    lineNumbers: false,
    theme: editorLook.theme,
    extensions: [
      Prec.high(keymap.of([
        { key: "j", run: step(starts, 1) },
        { key: "k", run: step(starts, -1) },
        { key: "] f", run: step(fileStarts, 1) },
        { key: "[ f", run: step(fileStarts, -1) },
        { key: "Enter", run: onCaret((c) => onOpen(c.file, c.row)) },
        ...keys(onCaret),
      ])),
      EditorView.contentAttributes.of({ "aria-label": label }),
      rowGutter,
      ...extensions,
      editorLook.highlight(),
    ],
    renderHeader: (spec) => fileHead(spec.data.file, { ...head(spec.data.file), onOpen }),
    renderExcerptBar: (spec, ex) => {
      const { unit, index } = ex.data;
      const { cls = "", parts = [] } = bar(spec.data.file, unit, index);
      const b = div(`rv-hunk ${cls}`.trim());
      b.append(el("span", "rv-hunk-h", unitHeader(unit)), ...parts);
      return b;
    },
    // The buttons close over the file they were drawn for.
    widgetKey: (spec, ex) => key(spec.data.file, ex?.data.unit ?? null, ex?.data.index ?? null),
  });

  /// Where row `row` of the excerpt `ex` is, as a document line.
  const lineAt = (ex, row) => {
    const doc = handle.view.state.doc;
    return doc.line(doc.lineAt(ex.docFrom).number + row);
  };

  return {
    handle,
    excerpts,
    jump,
    lineAt,
    excerptOf: (path, index) => handle.files().find((f) => f.path === path)?.excerpts.find((e) => e.data.index === index),
    /// Show `list` ([{ file, units: [index] }]); the reader stays on the hunk
    /// they were on, by what it says.
    set(list) {
      const at = handle.files().length ? handle.locate() : null;
      const top = handle.view.scrollDOM.scrollTop;
      handle.setFiles(list.map(({ file, units }) => ({
        path: file.path,
        readOnly: true,
        data: { file },
        excerpts: units.map((index) => unitExcerpt(file.units[index], { index })),
      })));
      const was = at?.excerpt.data;
      const same = at && (handle.files().find((f) => f.path === at.path)?.excerpts ?? []).filter((e) => e.data.unit.id === was.unit.id);
      const back = same?.find((e) => e.data.index === was.index) ?? same?.[0];
      if (back) handle.view.dispatch({ selection: { anchor: lineAt(back, at.line - 1).from } });
      requestAnimationFrame(() => {
        if (!handle.view.dom.isConnected) return;
        handle.view.requestMeasure();
        handle.view.scrollDOM.scrollTop = back ? top : 0;
      });
    },
    /// Its tab came forward: measure again and take the keyboard.
    shown() {
      requestAnimationFrame(() => {
        if (!handle.view.dom.isConnected) return;
        handle.view.requestMeasure();
        handle.focus();
      });
    },
    focus: () => handle.focus(),
    destroy: () => handle.destroy(),
  };
}
