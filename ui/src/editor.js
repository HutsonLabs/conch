// CodeMirror 6 editor pane (the "Editor" view). Reads/writes files through the
// Rust fs_read_text / fs_write_text commands. One file open at a time; edits
// autosave to disk on an ~800ms idle debounce.
//
// CodeMirror is a single vendored bundle (ui/vendor/codemirror/codemirror.js)
// so the whole graph shares one @codemirror/state instance — see that file's
// README for how it's built.
import { invoke, listen } from "./tauri.js";
import { pickPath } from "./picker.js";
import { copyText } from "./clipboard.js";
import { saveUiState, getUiState } from "./uistate.js";
import { getSetting, setSettings, onSettingsChange } from "./settings.js";
import { activePath, activeConn, onAnchorChange, connKey } from "./anchors.js";
import { showMenu } from "./menu.js";
import { tildify, div } from "./dom.js";
import { renderUnifiedDiff, renderHunkDiff } from "./diff.js";
import { formatBlame, commitTitle } from "./gitFormat.js";
import { snapAccess, indexActions } from "./gitSnapshot.js";
import { toast, notify, choiceDialog, promptDialog, confirmDialog } from "./toast.js";
import {
  previewKind, osOwns, dualView, isMarkdown, opensAsSource, renderPreview, readsText, viewLabel, assetBase,
  readOnlyPath,
} from "./preview.js";
import { humanSize } from "./treeMeta.js";
import {
  updateLspHint, hideLspHint, lspDefinition, lspReferences,
  lspCodeActions, lspResolveCodeAction, lspExecuteCommand,
  lspPrepareRename, lspRename, lspFormatting, lspClose,
} from "./lsp.js";
import { createLspUi } from "./lspUi.js";
import { createCompletion } from "./completion.js";
import { createGhostText } from "./ghostTextUi.js";
import { createSticky } from "./stickyUi.js";
import { createGitGutter } from "./gitGutterUi.js";
import { minimapExtension } from "./minimapUi.js";
import { runGutterExtension } from "./runGutterView.js";
import { gitGutterDiff } from "./gitFile.js";
import { openReferences } from "./refsPanel.js";
import {
  parseWorkspaceEdit, editOffsets, applyEdits, editSummary, editOrigin,
} from "./workspaceEdit.js";
import { sameHost } from "./hostPaths.js";
import { mapCodeActions, renameTarget, validateRename, renameName } from "./lspMap.js";
import { COLOR_RE, parseColor, openColorPicker, closeColorPicker } from "./colorpicker.js";
import { TabStrip } from "./tabstrip.js";
import { ownerStrip, panelsEnabled, panelIdOf } from "./panels.js";
import { setEdResolver } from "./editorDom.js";
import { createEditorCore } from "./editorCore.js";
import { createDrawingDoc } from "./drawingDoc.js";
import { createLibraryStore } from "./excaliLibrary.js";
import { remoteSaver, remoteBackups, onRemoteReconnected, hostName } from "./remoteUi.js";
import { saveStatusText, conflictDiffText, missingOnHost, CONFLICT_CHOICES, sha256Hex } from "./remoteSave.js";
import { remoteKey } from "./remoteStatus.js";
import { isSyntaxMark, usesProseFont } from "./mdStyle.js";
import {
  EditorState, EditorView, Compartment,
  keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter,
  drawSelection, dropCursor, rectangularSelection, crosshairCursor, highlightSpecialChars,
  defaultKeymap, history, historyKeymap, indentWithTab,
  syntaxHighlighting, HighlightStyle, indentOnInput, bracketMatching,
  foldGutter, foldKeymap, indentUnit, syntaxTree,
  codeFolding, foldable, foldedRanges, foldEffect, unfoldEffect,
  Decoration, WidgetType, StateField, StateEffect, gutter, GutterMarker,
  searchKeymap, highlightSelectionMatches,
  autocompletion, closeBrackets, completionKeymap, closeBracketsKeymap,
  tags as t, languageForFilename,
} from "../vendor/codemirror/codemirror.js";
import { setPressed, asStatus } from "./a11y.js";
import { renderActions } from "./viewActions.js";
import { buildTheme, HEAD_COLOR, HEAD_TEXT_WEIGHT } from "./editorTheme.js";
import { editorKeymap, presetExtensions, installVimEx } from "./editorKeymap.js";
import { editorFindExtensions } from "./editorFindUi.js"; // ⌘F: the shared find bar as the search panel
import { hintsExtension, noteFileOpen } from "./hintsUi.js";
import { createSymbolNav } from "./symbolPicker.js"; // ⌘⇧O + breadcrumbs

const AUTOSAVE_MS = 800;


// The dark flag is the one thing var() can't carry (it scopes CodeMirror's
// built-in &light/&dark base rules), so the theme extension is rebuilt per
// appearance and swapped through a Compartment.
const themeCompartment = new Compartment();
const themeExt = () =>
  buildTheme(document.documentElement.dataset.appearance !== "light");

// Live theme switch: reconfigure the visible buffer. Tabs whose states are
// parked get the same reconfigure when they next land in the view (setState
// restores the extension they were created with, which may predate the flip).
window.addEventListener("theme-changed", () => {
  for (const g of groups) viewOf(g)?.dispatch({ effects: themeCompartment.reconfigure(themeExt()) });
});

const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.moduleKeyword, t.modifier, t.controlKeyword, t.operatorKeyword], color: "var(--magenta)" },
  { tag: [t.name, t.deleted, t.character, t.macroName], color: "var(--ctp-text)" },
  { tag: [t.propertyName], color: "var(--ctp-blue)" },
  { tag: [t.variableName], color: "var(--ctp-text)" },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.labelName], color: "var(--ctp-blue)" },
  { tag: [t.definition(t.variableName), t.definition(t.propertyName)], color: "var(--ctp-text)" },
  { tag: [t.color, t.constant(t.name), t.standard(t.name)], color: "var(--ctp-peach)" },
  { tag: [t.typeName, t.namespace, t.className, t.definition(t.typeName)], color: "var(--ctp-yellow)" },
  { tag: [t.number, t.integer, t.float, t.bool, t.atom], color: "var(--ctp-peach)" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "var(--ctp-green)" },
  { tag: [t.escape], color: "var(--ctp-pink)" },
  { tag: [t.comment, t.blockComment, t.lineComment, t.docComment], color: "var(--ctp-overlay0)", fontStyle: "italic" },
  { tag: [t.meta, t.documentMeta], color: "var(--ctp-overlay2)" },
  { tag: [t.operator, t.derefOperator, t.arithmeticOperator, t.logicOperator], color: "var(--ctp-sky)" },
  { tag: [t.punctuation, t.separator, t.bracket, t.paren, t.brace, t.squareBracket], color: "var(--ctp-overlay2)" },
  { tag: [t.tagName], color: "var(--ctp-red)" },
  { tag: [t.attributeName], color: "var(--ctp-yellow)" },
  { tag: [t.attributeValue], color: "var(--ctp-green)" },
  // Markdown / prose. Catppuccin rainbow headings, sized like rendered GFM —
  // CM6 does the mixed-line-height math, so em sizes are safe. The generic
  // t.heading rule comes first so the per-level colors below win the cascade
  // (the generated stylesheet preserves definition order).
  //
  // The *size* is no longer here: markdownDecos puts a cm-md-h1…6 class on the
  // heading's line and editorTheme.js scales the line. A size on the tag as
  // well would multiply with it (1.5em of a 1.6em line is 2.4em), and only the
  // line can size the whole heading — the tag stops at the text it highlights.
  //
  // The colour and the weight come from editorTheme.js, which paints the
  // margin's hash with the same ones: the hash is the heading's mark, and a
  // list here and a list there would drift.
  { tag: [t.heading], color: HEAD_COLOR[0], fontWeight: "bold" },
  ...[t.heading1, t.heading2, t.heading3, t.heading4, t.heading5, t.heading6]
    .map((tag, i) => ({ tag: [tag], color: HEAD_COLOR[i], fontWeight: HEAD_TEXT_WEIGHT })),
  { tag: [t.strong], fontWeight: "700", color: "var(--ctp-maroon)" },
  { tag: [t.emphasis], fontStyle: "italic", color: "var(--ctp-flamingo)" },
  { tag: [t.strikethrough], textDecoration: "line-through", color: "var(--ctp-overlay1)" },
  { tag: [t.quote], color: "var(--ctp-subtext0)", fontStyle: "italic" },
  // Chip background/radius comes from the cm-md-inlinecode mark decorations,
  // which cover the backticks too — this just colors the text.
  { tag: [t.monospace], color: "var(--ctp-yellow)" },
  { tag: [t.contentSeparator], color: "var(--ctp-overlay0)" },
  // The syntax markers themselves — #, **, `, >, - — recede so content pops.
  { tag: [t.processingInstruction], color: "var(--ctp-overlay0)", fontWeight: "normal" },
  { tag: [t.link, t.url], color: "var(--ctp-blue)", textDecoration: "underline" },
  { tag: [t.labelName], color: "var(--ctp-sky)" },
  { tag: [t.invalid], color: "var(--ctp-red)" },
]);

// --- Markdown tables: live preview ---
// GFM tables render as real <table> widgets (block replace decorations) while
// no selection touches their lines; moving the caret in — or clicking a cell,
// which places it at that cell's source offset — reveals the raw markdown for
// editing. The document is always the plain text; the widget is only a view.

// Split a table line on unescaped pipes. Each cell carries the absolute doc
// offset of its content so a click on the rendered cell can seat the caret.
function splitTableRow(line, lineStart) {
  const cells = [];
  let raw = "", cellStart = 0;
  const flush = () => {
    const lead = raw.length - raw.trimStart().length;
    cells.push({ text: raw.trim().replace(/\\\|/g, "|"), pos: lineStart + cellStart + lead });
    raw = "";
  };
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\" && line[i + 1] === "|") { raw += "\\|"; i++; continue; }
    if (line[i] === "|") { flush(); cellStart = i + 1; continue; }
    raw += line[i];
  }
  flush();
  // Boundary pipes produce empty first/last cells — drop those, keep real ones.
  if (cells.length && !cells[0].text && line.trimStart().startsWith("|")) cells.shift();
  if (cells.length && !cells[cells.length - 1].text && line.trimEnd().endsWith("|")) cells.pop();
  return cells;
}

// Column alignment from the delimiter row (`:---`, `:---:`, `---:`).
function tableAlignments(delimCells) {
  return delimCells.map(({ text }) => {
    if (!/^:?-+:?$/.test(text)) return null;
    if (text.startsWith(":") && text.endsWith(":")) return "center";
    return text.endsWith(":") ? "right" : null;
  });
}

// Minimal inline markdown inside cells: `code`, **strong**, *em*, ~~strike~~.
// Built as DOM nodes (never innerHTML) so cell content can't inject markup.
function renderInlineMd(text, parent) {
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*|~~([^~]+)~~/g;
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
    const el = document.createElement(m[1] != null ? "code" : m[2] != null ? "strong" : m[3] != null ? "em" : "s");
    el.textContent = m[1] ?? m[2] ?? m[3] ?? m[4];
    parent.appendChild(el);
    last = m.index + m[0].length;
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
}

class MarkdownTableWidget extends WidgetType {
  constructor(source, from) { super(); this.source = source; this.from = from; }
  eq(other) { return other.source === this.source && other.from === this.from; }
  get estimatedHeight() { return (this.source.split("\n").length - 1) * 26 + 8; }
  toDOM(view) {
    const rows = [];
    let off = this.from;
    for (const line of this.source.split("\n")) {
      rows.push(splitTableRow(line, off));
      off += line.length + 1;
    }
    const aligns = rows.length > 1 ? tableAlignments(rows[1]) : [];
    const table = document.createElement("table");
    table.className = "cm-md-table";
    const addRow = (parentEl, cells, tag) => {
      const tr = document.createElement("tr");
      for (let i = 0; i < cells.length; i++) {
        const cell = document.createElement(tag);
        renderInlineMd(cells[i].text, cell);
        cell.dataset.pos = cells[i].pos;
        if (aligns[i]) cell.style.textAlign = aligns[i];
        tr.appendChild(cell);
      }
      parentEl.appendChild(tr);
    };
    if (rows[0]) addRow(table.createTHead(), rows[0], "th");
    const tbody = table.createTBody();
    for (const cells of rows.slice(2)) addRow(tbody, cells, "td");
    const wrap = document.createElement("div");
    wrap.className = "cm-md-table-wrap";
    wrap.appendChild(table);
    wrap.addEventListener("mousedown", (ev) => {
      const cell = ev.target.closest?.("[data-pos]");
      const pos = Math.min(cell ? +cell.dataset.pos : this.from, view.state.doc.length);
      view.dispatch({ selection: { anchor: pos } });
      view.focus();
      ev.preventDefault();
    });
    return wrap;
  }
}

const codeBlockLine = Decoration.line({ class: "cm-md-codeblock" });
const codeBlockFirst = Decoration.line({ class: "cm-md-codeblock cm-md-codeblock-first" });
const codeBlockLast = Decoration.line({ class: "cm-md-codeblock cm-md-codeblock-last" });
// Chip over the whole `code` span, backticks included, so padding and radius
// wrap tick + text as one unit (the highlight style only colors the text).
const inlineCodeMark = Decoration.mark({ class: "cm-md-inlinecode" });
// The markup itself — #, -, *, `, [](), | — kept legible but pushed behind the
// writing (mdStyle.js decides which nodes those are; the theme sets the ink).
const syntaxMark = Decoration.mark({ class: "cm-md-syntax" });

// --- Markdown layout: the markup gets out of the writing's way ---
//
// Three decisions, all of them about where the *text* of a line starts.
//
// A heading's #s belong in the margin, not in the sentence: the words of an
// H2 then begin at the same x as the paragraph beneath it, and the level is
// read off the gutter (mdHeadGutter) rather than counted inline. They come
// back the instant the caret lands on the line — a heading whose syntax you
// can't see is a heading you can't edit.
//
// A list item hangs: the bullet sits to the left and every wrapped line lands
// under the first one. That needs the exact distance from the start of the
// line to its text, and in a proportional face that is not a count of
// characters — a space is not half an em. So the leading indent and the
// marker are each given a box of known width, and the line's hanging indent
// is the sum of those boxes. Alignment is then exact whatever the face.
//
// A nested item's leading indent is the sum of the boxes of the lists it is
// inside, not a fixed step per level: a child of `10.` has to start where its
// parent's *text* starts, and that parent's marker box is as wide as the
// widest marker in its list. So markdownDecos carries a stack of the enclosing
// lists' box widths and each item reads its indent off it.
//
// And "the line" is only where the item begins. An item that runs on — a
// wrapped paragraph, a second block — gets the same padding on the lines that
// follow, without the negative first-line indent, so the whole item sits in
// one column. Lines that belong to a nested item are left alone: that item
// decorates them itself, and two paddings on one line would add up.
const MD_BOX = 1.5; // em: one nesting step, and the width of a list marker

/// A width in em, rounded: the boxes are float arithmetic (0.6 per digit) and
/// summed per nesting level, so an unrounded style attribute reads
/// `width:1.7999999999999998em` for what is plainly 1.8.
const emStr = (n) => `${Math.round(n * 1000) / 1000}em`;

/// A run of text held to a fixed width, so what follows it starts at a known
/// offset. Still real text — selectable, editable — just measured.
const mdBox = (cls, em) =>
  Decoration.mark({ class: cls, attributes: { style: `width:${emStr(em)}` } });

/// The heading marks, out of the line entirely (they are in the gutter).
const headerHidden = Decoration.replace({});

const skipSpaces = (doc, pos, end) => {
  while (pos < end && doc.sliceString(pos, pos + 1) === " ") pos++;
  return pos;
};

/// True when a cursor or selection touches the line — the test the table
/// widget above uses, for the same reason: what you are editing stays raw.
const caretOnLine = (state, line) =>
  state.selection.ranges.some((r) => r.from <= line.to && r.to >= line.from);

const ATX = /^ATXHeading[1-6]$/;

/// A GFM task box at `pos`: `[ ]` or `[x]`. Read from the text rather than
/// from the tree because TaskMarker is a child of the item's Paragraph, not of
/// the ListItem, and a getChild that quietly finds nothing is how the task
/// hang went missing the first time.
const TASK = /^\[[ xX]\]/;

/// How wide one list's marker box must be. A list is a column: `1.` and `10.`
/// in the same list have to hang from the same x or the text edge zigzags. So
/// the width is the widest marker in the list — with a floor of one step, and
/// never narrower than its content, because an inline-block that can't fit its
/// own marker wraps inside itself and drops the item's text onto a new line.
/// Cached per list: markdownDecos rebuilds on every transaction, and a long
/// list would otherwise be rescanned once per item.
function listBoxEm(list, cache) {
  if (!list) return MD_BOX;
  const hit = cache.get(list.from);
  if (hit != null) return hit;
  let widest = 0;
  for (let c = list.firstChild; c; c = c.nextSibling) {
    if (c.name !== "ListItem") continue;
    const m = c.getChild("ListMark");
    if (m) widest = Math.max(widest, m.to - m.from);
  }
  // The marker plus the space after it, at a digit's ~0.6em.
  const em = Math.max(MD_BOX, (widest + 1) * 0.6);
  cache.set(list.from, em);
  return em;
}

/// One list item's boxes: the nesting indent, the marker, an optional task
/// checkbox, and the hanging indent on the line that matches their total.
/// `lead` is the sum of the enclosing lists' boxes (so the marker lands on the
/// parent item's text edge) and `box` is this item's own list's marker box.
function listItemDecos(state, item, lead, box, decos) {
  const doc = state.doc;
  const node = item.node;
  const mark = node.getChild("ListMark");
  if (!mark) return;
  const line = doc.lineAt(mark.from);
  // Nesting is measured in the enclosing lists' boxes, not in leading spaces:
  // two spaces and four spaces are the same one step, and both must land on
  // the same x — the x where their parent item's own text began.
  if (mark.from > line.from) decos.push(mdBox("cm-md-indent", lead).range(line.from, mark.from));
  const afterMark = skipSpaces(doc, mark.to, line.to);
  decos.push(mdBox("cm-md-listmark", box).range(mark.from, afterMark));
  let hang = lead + box;
  const task = doc.sliceString(afterMark, Math.min(afterMark + 3, line.to));
  if (TASK.test(task)) {
    const done = /[xX]/.test(task);
    const afterTask = skipSpaces(doc, afterMark + 3, line.to);
    decos.push(mdBox(`cm-md-taskmark${done ? " cm-md-taskdone" : ""}`, MD_BOX)
      .range(afterMark, afterTask));
    hang += MD_BOX;
  }
  // The hang: the first line starts one full indent to the left of the rest,
  // which is exactly where the boxes above have put the marker.
  decos.push(Decoration.line({
    class: "cm-md-listline",
    attributes: { style: `padding-left:${emStr(hang)};text-indent:-${emStr(hang)}` },
  }).range(line.from));
  itemContinuationDecos(state, node, line, hang, decos);
}

/// The lines of an item after the one the marker is on. The marker's line
/// hangs — padding out, first line pulled back — so its continuations only
/// need the padding: same left edge, no negative indent to undo.
///
/// A nested list's lines are skipped whole. Its items apply their own (larger)
/// hang to exactly those lines, and a line that took both paddings would step
/// twice to the right. That also keeps this field to one list line decoration
/// per line, which is the only arrangement whose inline styles can't fight.
function itemContinuationDecos(state, node, first, hang, decos) {
  const doc = state.doc;
  let last = doc.lineAt(Math.min(node.to, doc.length));
  // An item's `to` can sit on the following line's start (a trailing blank
  // line inside a loose list); that line is not the item's to decorate.
  if (last.from === node.to && last.number > first.number) last = doc.line(last.number - 1);
  if (last.number <= first.number) return;
  const nested = [];
  for (let c = node.firstChild; c; c = c.nextSibling) {
    if (c.name !== "BulletList" && c.name !== "OrderedList") continue;
    nested.push([doc.lineAt(c.from).number, doc.lineAt(Math.min(c.to, doc.length)).number]);
  }
  const cont = Decoration.line({
    class: "cm-md-listcont",
    attributes: { style: `padding-left:${emStr(hang)}` },
  });
  for (let n = first.number + 1; n <= last.number; n++) {
    if (nested.some(([a, b]) => n >= a && n <= b)) continue;
    decos.push(cont.range(doc.line(n).from));
  }
}

/// A heading's line, sized by the theme (cm-md-h1…6). The size lives on the
/// line rather than on the heading's text so that everything on it — the
/// revealed #s, an inline `code` span, the trailing spaces — is the same
/// heading, and so the margin's hashes have a level to track.
const headingLines = new Map(); // level → line decoration; six of them ever
const headingLine = (n) => {
  if (!headingLines.has(n)) headingLines.set(n, Decoration.line({ class: `cm-md-h${n}` }));
  return headingLines.get(n);
};

/// The #s while the caret is on the line and they are showing again. Their own
/// class, not the generic syntax mark: the theme holds them at the body size,
/// and doing that through .cm-md-syntax would shrink a heading's emphasis
/// asterisks too.
const headMark = Decoration.mark({ class: "cm-md-headmark" });

function markdownDecos(state) {
  const tree = syntaxTree(state);
  // Only the markdown grammar produces these nodes; its top node is Document.
  // (XML shares the top-node name — the iterate below just finds nothing.)
  if (tree.type.name !== "Document") return Decoration.none;
  const decos = [];
  // The boxes of the lists we are inside, outermost first. An item's leading
  // indent is the sum of the ones above its own, so every level starts where
  // its parent's text does — a fixed step per level would hang a child of
  // `10.` to the left of the sentence it belongs under.
  const stack = [];
  // list node → its marker-box width, so a long list is measured once.
  const boxes = new Map();
  tree.iterate({
    enter(node) {
      if (node.name === "BulletList" || node.name === "OrderedList") {
        stack.push(listBoxEm(node.node, boxes));
        return;
      }
      if (node.name === "ListItem") {
        let lead = 0;
        for (let i = 0; i < stack.length - 1; i++) lead += stack[i];
        listItemDecos(state, node, lead, stack[stack.length - 1] ?? MD_BOX, decos);
        return;
      }
      if (ATX.test(node.name)) {
        // The #s and the space after them, replaced by nothing: the gutter
        // carries the level. Descend anyway — emphasis and code inside a
        // heading still want their own decorations.
        const line = state.doc.lineAt(node.from);
        decos.push(headingLine(+node.name.slice(-1)).range(line.from));
        const mark = node.node.getChild("HeaderMark");
        if (mark) {
          const to = skipSpaces(state.doc, mark.to, state.doc.lineAt(mark.from).to);
          if (to > line.from) {
            // Hidden while you read; back — and held to the body size, so the
            // line doesn't jump — the moment you edit the line.
            decos.push((caretOnLine(state, line) ? headMark : headerHidden).range(line.from, to));
          }
        }
        return;
      }
      if (node.name === "Table") {
        // Block widgets must cover whole lines; the node may start after indent.
        const from = state.doc.lineAt(node.from).from;
        const to = state.doc.lineAt(node.to).to;
        // Inclusive touch test so arrowing onto either edge unfolds the table.
        const touched = state.selection.ranges.some((r) => r.from <= to && r.to >= from);
        if (!touched) decos.push(Decoration.replace({
          widget: new MarkdownTableWidget(state.doc.sliceString(from, to), from),
          block: true,
        }).range(from, to));
        return false;
      }
      if (node.name === "FencedCode" || node.name === "CodeBlock") {
        // Rounded panel behind the whole block: a line decoration per line,
        // with the corner classes on the first and last.
        const first = state.doc.lineAt(node.from).number;
        const last = state.doc.lineAt(node.to).number;
        for (let n = first; n <= last; n++) {
          const line = state.doc.line(n);
          const deco = n === first && n === last ? Decoration.line({ class: "cm-md-codeblock cm-md-codeblock-first cm-md-codeblock-last" })
            : n === first ? codeBlockFirst : n === last ? codeBlockLast : codeBlockLine;
          decos.push(deco.range(line.from));
        }
        return false;
      }
      if (node.name === "InlineCode") {
        decos.push(inlineCodeMark.range(node.from, node.to));
        return false;
      }
      // Punctuation recedes. Zero-length nodes are skipped — a mark with
      // nothing in it paints nothing and only costs a range.
      if (isSyntaxMark(node.name) && node.to > node.from) {
        decos.push(syntaxMark.range(node.from, node.to));
        return false;
      }
    },
    leave(node) {
      if (node.name === "BulletList" || node.name === "OrderedList") stack.pop();
    },
  });
  return Decoration.set(decos, true);
}

// Recomputed on every transaction: the walk is cheap, and the background
// parser announces newly parsed regions via effect-only transactions that a
// docChanged/selection filter would miss (tables would stay raw until the
// next keystroke).
const markdownDecorations = StateField.define({
  create: markdownDecos,
  update: (_deco, tr) => markdownDecos(tr.state),
  provide: (f) => EditorView.decorations.from(f),
});

// --- The markdown margin ---
//
// One gutter, in the fold gutter's own column: the heading's #s, which is
// where they went when markdownDecos took them out of the line. It overlaps
// the fold gutter rather than sitting beside it (the theme does that with a
// negative margin) so the two share a slot and swap: the level while you
// read, the chevron while the pointer is in the margin. It takes no pointer
// events, so the click still reaches the fold toggle beneath it.
// It also carries its level as a class, because the hashes are the heading's
// own mark: an H1's # is set large like the H1, and ###### is small — so the
// margin reads as a scale at a glance rather than as six things to count.
class HeaderLevelMarker extends GutterMarker {
  constructor(level) { super(); this.level = level; this.hashes = "#".repeat(level); }
  eq(other) { return other.level === this.level; }
  toDOM() {
    const el = document.createElement("span");
    el.className = `cm-md-hash cm-md-hash-${this.level}`;
    el.textContent = this.hashes;
    return el;
  }
}

const headerMarkers = new Map(); // level → marker; there are six of them ever
const headerMarker = (n) => {
  if (!headerMarkers.has(n)) headerMarkers.set(n, new HeaderLevelMarker(n));
  return headerMarkers.get(n);
};

/// The heading level of a line, 1–6, or 0 for anything else. The regex alone
/// would put a level on `# comment` inside a fence; the tree says whether
/// those really are a heading's marks.
function headingLevelAt(view, line) {
  const m = /^ {0,3}(#{1,6})\s/.exec(line.text);
  if (!m) return 0;
  const at = syntaxTree(view.state).resolveInner(line.from + m[0].indexOf("#"), 1);
  return at.name === "HeaderMark" ? m[1].length : 0;
}

const mdHeadGutter = gutter({
  class: "cm-md-headGutter",
  lineMarker(view, block) {
    const line = view.state.doc.lineAt(block.from);
    const level = headingLevelAt(view, line);
    if (!level) return null;
    // While the caret is on the line the #s are back inline (markdownDecos);
    // the margin saying it again is the same mark twice.
    if (caretOnLine(view.state, line)) return null;
    return headerMarker(level);
  },
  // Cheap (visible lines only) and the parse arrives in effect-only updates,
  // so recompute rather than guess which update changed a heading.
  lineMarkerChange: () => true,
});

// --- The fold chevron ---
//
// An icon rather than a glyph: CodeMirror's default markers are the text
// characters ⌄ and ›, which come out of the font at whatever the font thinks
// a caret is — small, thin, and sitting wherever the glyph's side bearings
// put it. A stroked path is the same shape at every size, and it is the same
// chevron the tree's section headers use (tree.js). Sized in em, so it takes
// the size of the text it sits beside.
const chevronSvg = (open) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24" aria-hidden="true">` +
  `<path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" ` +
  `d="${open ? "m6 9l6 6l6-6" : "m9 6l6 6l-6 6"}" /></svg>`;

/// The marker's DOM: a block span holding the icon, with the fold's state as
/// its title. `level` puts the heading's level on it as a class, which is how
/// the theme sets it at the heading's size — the chevron takes the hash's
/// place in the margin, so it is set like the hash: an H1's chevron is an
/// H1's size. Level 0 is a fold that is not a heading (a fence, a quote) and
/// stays at the body size.
function chevronDOM(open, level = 0) {
  const el = document.createElement("span");
  el.className = level ? `cm-chev cm-md-chev-${level}` : "cm-chev";
  el.title = open ? "Fold line" : "Unfold line";
  el.innerHTML = chevronSvg(open);
  return el;
}

class FoldChevronMarker extends GutterMarker {
  constructor(open, level) { super(); this.open = open; this.level = level; }
  eq(other) { return other.open === this.open && other.level === this.level; }
  toDOM() { return chevronDOM(this.open, this.level); }
}

const chevronMarkers = new Map(); // "open:level" → marker; fourteen of them ever
const chevronMarker = (open, level) => {
  const key = `${open}:${level}`;
  if (!chevronMarkers.has(key)) chevronMarkers.set(key, new FoldChevronMarker(open, level));
  return chevronMarkers.get(key);
};

const foldAt = (state, line) => {
  let found = null;
  foldedRanges(state).between(line.from, line.to, (from, to) => {
    if (!found || found.from > from) found = { from, to };
  });
  return found;
};

// The prose buffer's fold gutter. CodeMirror's own (foldGutter) makes its
// markers without knowing the line, so the chevron beside an H1 came out at
// the body size — a sixth of the hash it replaced. This one is the same
// gutter (the theme addresses both as cm-foldGutter, and the click toggles
// the same fold) but it looks at the line first and sets the chevron at the
// heading's level.
const mdFoldGutter = gutter({
  class: "cm-foldGutter",
  lineMarker(view, block) {
    const line = view.state.doc.lineAt(block.from);
    const folded = foldAt(view.state, line);
    if (!folded && !foldable(view.state, line.from, line.to)) return null;
    return chevronMarker(!folded, headingLevelAt(view, line));
  },
  // As mdHeadGutter: the fold state and the parse both arrive in
  // transactions a docChanged filter would miss.
  lineMarkerChange: () => true,
  domEventHandlers: {
    click(view, block) {
      const line = view.state.doc.lineAt(block.from);
      const folded = foldAt(view.state, line);
      const range = folded || foldable(view.state, line.from, line.to);
      if (!range) return false;
      view.dispatch({ effects: (folded ? unfoldEffect : foldEffect).of(range) });
      return true;
    },
  },
});

// --- Color swatches ---
// Every color literal (hex, rgb/rgba, hsl/hsla) gets a little clickable
// circle in front of it; clicking opens the picker (colorpicker.js), which
// rewrites the literal live as you drag. Detection is COLOR_RE validated by
// parseColor, shared with the click-time re-match below so the two agree.

// Skip the scan in very large files — the swatches aren't worth a full-text
// regex pass per keystroke there.
const COLOR_SCAN_MAX = 512_000;

class ColorSwatchWidget extends WidgetType {
  constructor(color) { super(); this.color = color; }
  eq(other) { return other.color === this.color; }
  toDOM(view) {
    const el = document.createElement("span");
    el.className = "cm-color-swatch";
    el.style.backgroundColor = this.color;
    el.addEventListener("mousedown", (ev) => {
      // Keep CodeMirror from moving the caret under the popover.
      ev.preventDefault();
      ev.stopPropagation();
      openSwatchPicker(view, el);
    });
    return el;
  }
}

function colorDecos(state) {
  if (state.doc.length > COLOR_SCAN_MAX) return Decoration.none;
  const text = state.doc.toString();
  const decos = [];
  COLOR_RE.lastIndex = 0;
  for (let m; (m = COLOR_RE.exec(text)); ) {
    if (!parseColor(m[0])) continue;
    decos.push(Decoration.widget({
      widget: new ColorSwatchWidget(m[0]),
      side: 1,
    }).range(m.index));
  }
  return Decoration.set(decos);
}

const colorDecorations = StateField.define({
  create: colorDecos,
  update: (deco, tr) => (tr.docChanged ? colorDecos(tr.state) : deco),
  provide: (f) => EditorView.decorations.from(f),
});

// The widget only knows its color; its document position at click time comes
// from the DOM, then the literal is re-matched on that line. Rebuilds during
// the drag keep the swatch's DOM node (eq compares color candidates the same
// way), and `cur` tracks the literal's span as each replacement lands.
function openSwatchPicker(view, el) {
  const pos = view.posAtDOM(el);
  const line = view.state.doc.lineAt(pos);
  COLOR_RE.lastIndex = 0;
  let match = null;
  for (let m; (m = COLOR_RE.exec(line.text)); ) {
    if (line.from + m.index === pos) { match = m[0]; break; }
    if (line.from + m.index > pos) break;
  }
  if (!match) return;
  const cur = { from: pos, to: pos + match.length, text: match };
  openColorPicker({
    anchor: el.getBoundingClientRect(),
    color: match,
    onChange: (out) => {
      // The buffer can change under an open picker (an agent edit reloading the
      // file, a workspace switch). If the tracked span no longer holds the
      // literal we last wrote, stop instead of splicing into foreign text.
      if (view.state.sliceDoc(cur.from, cur.to) !== cur.text) return closeColorPicker();
      view.dispatch({ changes: { from: cur.from, to: cur.to, insert: out } });
      cur.to = cur.from + out.length;
      cur.text = out;
    },
  });
}

// Per-file reconfigurable extensions. Wrap and indent are also reconfigured
// from the settings modal (see the onSettingsChange listener in initEditor).
const langCompartment = new Compartment();
const wrapCompartment = new Compartment();
// The minimap (minimapUi.js): Settings ▸ Editor, live. Never on prose — a
// markdown buffer's map is its outline — nor the read-only head of a huge file.
const minimapCompartment = new Compartment();
const minimapExt = (prose = false) => (getSetting("editorMinimap") && !prose ? minimapExtension(highlight) : []);
/// Is the view's buffer prose? Its face rides the state (baseExtensions).
const viewIsProse = () => !!view?.dom.classList.contains("cm-prose");
const indentCompartment = new Compartment();
// The keybinding preset (editorKeymap setting: default / vim / emacs), also
// swapped live from the modal. Always the FIRST extension in a state: vim's
// README requires it ahead of every other keymap.
const presetCompartment = new Compartment();
const presetExt = () => presetExtensions(getSetting("editorKeymap"));

function wrapEnabled() {
  return getSetting("editorWrap");
}

/// Paint the prose line-number preference (editorProseLineNumbers, written by
/// ⌘⌥L in editorKeymap.js) onto the view. The theme's rule asks for both
/// classes — `&.cm-prose.cm-md-linenums` — so this one is harmless on a code
/// buffer, which is why a single call on the one view covers every tab: the
/// class rides the view, the prose class rides the state, and a markdown
/// buffer opened long after the chord was pressed arrives already numbered.
function paintProseLineNumbers() {
  for (const g of groups) viewOf(g)?.dom.classList.toggle("cm-md-linenums", !!getSetting("editorProseLineNumbers"));
}

function indentExt() {
  return indentUnit.of(" ".repeat(getSetting("editorTabSize")));
}

// Workspace root a file's LSP/search requests should run under: the active
// anchor when the file lives inside it, its own directory otherwise.
function docRoot(p) {
  const anchor = activePath();
  return anchor && p.startsWith(anchor + "/") ? anchor : p.slice(0, p.lastIndexOf("/"));
}

function docExt(p) {
  const dot = p.lastIndexOf(".");
  return dot >= 0 ? p.slice(dot + 1).toLowerCase() : "";
}

// The live buffer's LSP context: which workspace root its server runs under,
// which file, and its extension (how lsp.js picks the server).
const docCtx = () => currentPath
  ? { root: docRoot(currentPath), path: currentPath, ext: docExt(currentPath) }
  : null;

// Diagnostics, hover, completions and signature help (lspUi.js), fed the live
// buffer context.
const lspUi = createLspUi({
  doc: docCtx,
  view: () => view,
  // Diagnostics reach every panel showing the file, each in its own group.
  eachView: (fn) => {
    for (const g of groups) inGroup(g, () => { if (view && currentPath) fn(view, currentPath); });
  },
});

// Completion with nothing installed (completion.js): the LSP source first,
// then the language's snippets and the words in the buffer.
const completion = createCompletion({
  doc: docCtx,
  lsp: lspUi.completionSource,
  enabled: () => getSetting("editorCompletion"),
});

// AI inline completion (ghostTextUi.js): ⌥\ asks the user's own `claude`
// CLI, Tab accepts. The setting is read per request, so no compartment.
const ghostText = createGhostText({ doc: docCtx, mode: () => getSetting("editorGhostText") });

// Sticky scroll (stickyUi.js). Markdown is excluded: its "blocks" are headings
// and lists, and pinning `## Usage` over prose is clutter, not orientation.
const sticky = createSticky({
  view: () => view,
  enabled: () => getSetting("editorSticky"),
  tabSize: () => getSetting("editorTabSize"),
  isCode: () => !!currentPath && !["md", "markdown", "mdx", "txt"].includes(docExt(currentPath)),
  highlight,
});

// Go to symbol (⌘⇧O, symbolPicker.js) and the header breadcrumbs
// (breadcrumbs.js), fed the live buffer context for the documentSymbol
// request; the syntax tree stands in when no server answers.
const symbolNav = createSymbolNav({
  view: () => view,
  doc: docCtx,
  breadcrumbs: () => getSetting("editorBreadcrumbs"),
});

let view = null;          // the EditorView, created lazily on first open
let currentPath = null;   // path of the file currently in the buffer
let bufferRoot = "";      // workspace key the buffer was opened under (anchor path, "" = none)
let cursorTimer = null;   // debounce for persisting the cursor offset
let lastSavedDoc = "";     // doc text as last persisted (to skip no-op writes)

let pathEl, statusEl, actionsEl, notesEl;
// #editor-host (CodeMirror) vs #diff-host (git diffs) vs #preview-host
// (preview.js's image/media/notebook/hex viewers) vs #view-host (a view tab's
// own element — the multibuffer). One shows at a time.
let hostEl, diffEl, previewEl, viewHostEl;
let core = null; // the current group's coordination core (editorCore.js)

// --- Editor groups ---
// One per panel showing files (panels.js): its own EditorView, its own four
// hosts and its own header, so two files can sit side by side. The original
// #editor-pane is the first group; the rest are clones of its markup, ids and
// all — the stylesheet keys on those ids, and everything here looks elements
// up inside a group's root rather than with document.getElementById. The
// phone has one group, always.
//
// The module still reads as if there were one editor: `view`, `currentPath`,
// `core`, the header elements and the rest of PER_GROUP are the *current*
// group's, swapped in by useGroup. So every way in establishes its group
// first — an exported entry point the group last used (F) or the tab's own,
// a view's transactions and listeners that view's group, a timer the group
// that set it — and an async function puts its group back after each await,
// because the user may have moved to another panel in between.
const groups = [];
let G = null; // the group the code is working on
let F = null; // the group last used: where a command without a tab of its own lands
let paneTemplate = null; // #editor-pane as the page shipped it, cloned per group
const groupOfView = new WeakMap();

/// Save the swapped-in per-group state back into the current group.
function saveGroup() {
  if (!G) return;
  G.view = view;
  G.currentPath = currentPath;
  G.bufferRoot = bufferRoot;
  G.cursorTimer = cursorTimer;
  G.lastSavedDoc = lastSavedDoc;
  G.previewToken = previewToken;
  G.disposePreviewFn = disposePreviewFn;
  G.drawingLive = drawingLive;
}

/// Make `g` the group the module's state is about.
function useGroup(g) {
  if (!g || g === G) return;
  saveGroup();
  G = g;
  ({ view, currentPath, bufferRoot, cursorTimer, lastSavedDoc, previewToken, disposePreviewFn, drawingLive, core } = g);
  ({
    pathEl, statusEl, actionsEl, notesEl, hostEl, diffEl, previewEl, viewHostEl, lfsEl, renderBtn,
    backBtn, fwdBtn, conflictEl, conflictTextEl, conflictReloadBtn, conflictKeepBtn, conflictDiffBtn,
  } = g.els);
}

/// Run `fn` with `g` current, then put the previous group back.
function inGroup(g, fn) {
  const prev = G;
  useGroup(g);
  try {
    return fn();
  } finally {
    useGroup(prev);
  }
}

/// A group's live view, which for the current group is the module's own.
const viewOf = (g) => (g === G ? view : g.view);

/// The group a tab belongs in: its panel's (panels.js decides), creating
/// that group on first use. A tab not in any panel — the editor is switched
/// off — stays with the group last used.
function groupOfTab(tab) {
  if (!panelsEnabled()) return groups[0];
  let pid = panelIdOf(`editor:${tab.id}`);
  if (pid == null && tabs.includes(tab)) {
    renderTabs(); // a brand-new tab: let the panels place it
    pid = panelIdOf(`editor:${tab.id}`);
  }
  return pid == null ? F ?? groups[0] : groupFor(pid);
}

/// The group holding `tab` on screen right now — its buffer in that view,
/// or (a preview, a diff, a view tab) its content in those hosts — or null.
const liveGroupOf = (tab) =>
  groups.find((g) => g.core.viewTab === tab || (g.core.activeTab === tab && tab.kind !== "file")) ?? null;

/// Does `g` have anything to do with `tab` — in its view, in front, or
/// being loaded? A tab moving panels must leave all of those behind.
const holds = (g, tab) => g.core.viewTab === tab || g.core.activeTab === tab || g.loading === tab;

function groupFor(panelId) {
  let g = groups.find((x) => x.panelId === panelId);
  if (g) return g;
  // A free group already showing one of this panel's tabs (the editor was
  // off, or the panel is new) takes the panel as it is; then any free group,
  // the page's own first; only then a new clone.
  const free = groups.filter((x) => x.panelId == null);
  g = free.find((x) => x.core.activeTab && panelIdOf(`editor:${x.core.activeTab.id}`) === panelId)
    ?? free.find((x) => !x.core.activeTab)
    ?? free[0]
    ?? newGroup();
  g.panelId = panelId;
  g.root.dataset.panel = String(panelId);
  return g;
}

function newGroup() {
  const root = paneTemplate.cloneNode(true);
  root.classList.add("ed-clone");
  groups[groups.length - 1].root.after(root);
  return makeGroup(root);
}

function makeGroup(root) {
  const q = (id) => root.querySelector(`#${id}`);
  const els = {
    pathEl: q("editor-path"), statusEl: q("editor-status"), actionsEl: q("editor-actions"),
    notesEl: q("editor-notes"), hostEl: q("editor-host"), diffEl: q("diff-host"),
    previewEl: q("preview-host"), viewHostEl: q("view-host"), lfsEl: q("editor-lfs"),
    renderBtn: q("editor-render"), backBtn: q("editor-back"), fwdBtn: q("editor-fwd"),
    conflictEl: q("editor-conflict"), conflictReloadBtn: q("editor-conflict-reload"),
    conflictKeepBtn: q("editor-conflict-keep"), conflictDiffBtn: q("editor-conflict-diff"),
    wrapBtn: q("editor-wrap"), newBtn: q("editor-new"),
  };
  els.conflictTextEl = els.conflictEl.querySelector(".conflict-text");
  const g = {
    root, els, panelId: null, view: null, currentPath: null, bufferRoot: "", cursorTimer: null,
    lastSavedDoc: "", previewToken: 0, disposePreviewFn: null, drawingLive: null,
    loading: null, // the tab activateTab is bringing in
    want: null, // the tab placeGroups has queued

  };
  root.classList.add("ed-group");
  g.core = makeCore(g);
  groups.push(g);
  wireGroup(g);
  if (groups.length > 1) paintNav(); // the trail's chevrons, in its header too
  return g;
}

/// The user touched `g`: it's where the next command lands. The helpers
/// shared by every group (problem counts, breadcrumbs, sticky headers, the
/// git bars) follow it.
function touchGroup(g) {
  const was = F;
  F = g;
  useGroup(g);
  if (was === g || !view || !currentPath) return;
  symbolNav.refresh();
  lspUi.refresh();
  sticky.refresh();
  gitGutter.refresh();
}

/// A group's own controls, and the capture listeners that make whatever the
/// user touches the current group before any handler inside it runs.
function wireGroup(g) {
  const { els, root } = g;
  const here = (fn) => (...a) => {
    touchGroup(g);
    return fn(...a);
  };
  // Saving / saved / failed changes on its own after ⌘S or an agent edit, with
  // nothing else on screen reporting it.
  asStatus(els.statusEl);
  els.backBtn.addEventListener("click", here(() => editorNav(-1)));
  els.fwdBtn.addEventListener("click", here(() => editorNav(1)));
  // "New tab" here means "pick a file" — quick open is that picker. Routed
  // through an event because quickopen.js imports this module.
  els.newBtn.addEventListener("click", here(() => window.dispatchEvent(new Event("quick-open"))));
  els.conflictReloadBtn.addEventListener("click", here(() => resolveConflict(false)));
  els.conflictKeepBtn.addEventListener("click", here(() => resolveConflict(true)));
  els.conflictDiffBtn.addEventListener("click", here(() => {
    const tab = core.viewTab;
    if (tab?.conflict && tab.conn) resolveRemoteConflict(tab, "diff");
  }));
  // Right-clicking the file name copies its path.
  els.pathEl.addEventListener("contextmenu", here((ev) => {
    if (!currentPath) return;
    ev.preventDefault();
    ev.stopPropagation();
    const path = currentPath;
    showMenu(ev.clientX, ev.clientY, [
      { label: "Copy relative path", run: () => copyText(relPath(path) ?? path) },
      { label: "Copy full path", run: () => copyText(path) },
      "-",
      ...pathMenuExtras.flatMap((rows) => rows()), // editorTerminalUi.js: run / cd / type the path
    ]);
  }));
  // The word-wrap toggle: a persisted preference, on by default, and also
  // settable from the settings modal. The button only writes; the
  // onSettingsChange listener in initEditor is what paints it, so the two
  // surfaces stay in step whichever one was used.
  els.wrapBtn.addEventListener("click", () => setSettings({ editorWrap: !wrapEnabled() }));
  els.wrapBtn.classList.toggle("on", wrapEnabled());
  setPressed(els.wrapBtn, wrapEnabled());
  els.renderBtn.addEventListener("click", here(() => toggleRendered()));
  for (const type of ["pointerdown", "keydown", "focusin"])
    root.addEventListener(type, () => touchGroup(g), true);
}

/// Let go of whatever `g` shows, keeping it in its tab: the buffer's state
/// goes back into the tab and the group empties. A tab moving to another
/// panel's group goes through here first, and so does every tab of a panel
/// that closes or an editor switched off. An autosave still on its debounce
/// is written now, not dropped: the save binds the buffer's text before its
/// first await, so it carries what the user typed even though the group
/// empties right after.
function detachGroup(g) {
  inGroup(g, () => {
    const tab = core.viewTab;
    if (tab && view) {
      // Debounced: write it now — the save binds the text before its first
      // await. A write already in flight would make a flush wait, and bind
      // nothing once the group is reset: the save is owed instead, and
      // savedElsewhere / installTab settle it in the tab's new view.
      if (core.saving) tab.saveOnInstall = true;
      else if (core.savePending) core.flushSave();
      tab.state = view.state;
      tab.lastSaved = lastSavedDoc;
      tab.scrollTop = view.scrollDOM.scrollTop;
    }
    clearGroupView();
  });
  g.want = null;
  g.loading = null; // the reset dropped its load
}

/// Lay the groups over their panels (panels.js calls this with every panel
/// holding files): position each, show the ones whose front tab is a file,
/// let a group go when its panel no longer holds any, and have each shown
/// group bring its panel's front tab in.
function placeGroups(entries) {
  const live = new Set();
  for (const e of entries) {
    const g = groupFor(e.panelId);
    live.add(g);
    Object.assign(g.root.style, e.rect);
    // The header's padding where the panel meets the window's edge, so its
    // row lines up with the window's controls (panels.js edgeLayout).
    for (const [k, v] of Object.entries({ l: e.pad?.l, r: e.pad?.r, t: e.pad?.t }))
      g.root.style.setProperty(`--ed-pad-${k}`, v == null ? "" : `${v}px`);
    g.root.classList.toggle("shown", e.front != null);
    g.root.classList.toggle("dim", !!e.dim && e.front != null);
  }
  for (const g of groups) {
    if (live.has(g)) continue;
    g.root.classList.remove("shown", "dim");
    if (g.panelId == null) continue;
    g.panelId = null;
    delete g.root.dataset.panel;
    detachGroup(g);
  }
  // A group still holding a tab whose panel is now another's lets go of it
  // first, so that panel's group finds the buffer back in the tab.
  const elsewhere = (g, t) => t && (!tabs.includes(t) || (panelIdOf(`editor:${t.id}`) ?? g.panelId) !== g.panelId);
  for (const g of groups) {
    if (elsewhere(g, g.core.viewTab) || elsewhere(g, g.core.activeTab) || elsewhere(g, g.loading)) detachGroup(g);
  }
  for (const e of entries) {
    if (e.front == null) continue;
    const g = groupFor(e.panelId);
    const tab = tabs.find((t) => t.id === e.front);
    if (!tab || g.core.activeTab === tab || g.loading === tab || g.want === tab) continue;
    g.want = tab;
    queueMicrotask(() => {
      if (g.want !== tab) return;
      g.want = null;
      // An activation of it that started meanwhile (with a caret to place)
      // is the one that counts.
      if (g.loading === tab || g.core.activeTab === tab || !tabs.includes(tab)) return;
      activateTab(tab);
    });
  }
}

// --- Open files ---
// The pane holds several files at once, one per tab, but only ever one
// EditorView: each tab keeps its own EditorState, and switching swaps the
// state in. That preserves per-file undo history, selection and scroll
// position for free, and costs no DOM — the alternative, a view per file, pays
// for every open tab on every reflow.
//
// A tab is { id, kind, path, title, state, lastSaved, dirty }. `kind` is
// "file", or "diff" for the read-only rendered git diffs the sidebar opens
// here — those carry `text` instead of a state. `state` is null until the tab
// is first activated, so restoring a workspace's tab set costs one file read,
// not one per tab.
const tabs = [];
let strip = null;
let tabSeq = 0;

const fileTab = (path) => tabs.find((t) => t.kind === "file" && t.path === path);
const anyTab = (path) => tabs.find((t) => (t.kind === "file" || t.kind === "preview") && t.path === path);

/// An unloaded file tab. `state` fills in on first activation.
const makeFileTab = (path) => ({
  id: `f${++tabSeq}`,
  kind: "file",
  path,
  title: path.slice(path.lastIndexOf("/") + 1),
  state: null,
  lastSaved: "",
  dirty: false,
  conflict: false, // changed on disk under unsaved edits; autosave paused
});

/// A tab for one of preview.js's viewers. No buffer, no autosave, no watch —
/// `view` names the viewer ("image" | "media" | "notebook" | "pdf" | "hex").
const makePreviewTab = (path, view) => ({
  id: `p${++tabSeq}`,
  kind: "preview",
  view,
  path,
  title: path.slice(path.lastIndexOf("/") + 1),
});

/// The tab a path wants: extension decides, so a .png never takes the trip
/// through fs_read_text just to be rejected. Binaries with no viewer of their
/// own still open as file tabs and fall back through recoverFailedOpen.
/// What previewKind needs to know about this client: whether it is the
/// desktop app (PDFs).
const viewOpts = () => ({ gui: !!window.__TAURI__ });

/// `cursor` set means the caller is jumping to a position, which for an SVG
/// lives in the markup rather than the picture.
const makeTab = (path, cursor) => {
  const view = previewKind(path, viewOpts());
  if (view && cursor != null && opensAsSource(path)) return makeFileTab(path);
  return view ? makePreviewTab(path, view) : makeFileTab(path);
};

// --- Git state for this pane (#61/#65) ---
// The backend status service pushes git://status {root, snapshot} for every
// watched repo (tree.js owns the watch; we only listen). Kept per root so tab
// badges and gutter markers resolve repo-relative entry paths against the
// absolute paths tabs carry: entry matches file F iff root + "/" + path === F.
const gitRoots = new Map(); // root -> Map(repo-relative path -> entry)
const gitAccessOf = new Map(); // root -> gitSnapshot.snapAccess, from its latest snapshot

/// The longest watched root containing `path` — nested worktrees under a
/// parent repo must match their own snapshot, not the parent's.
function gitRootFor(path) {
  let best = null;
  for (const root of gitRoots.keys()) {
    if (path.startsWith(root + "/") && (!best || root.length > best.length)) best = root;
  }
  return best;
}

function gitEntryFor(path) {
  const root = gitRootFor(path);
  return root ? gitRoots.get(root).get(path.slice(root.length + 1)) ?? null : null;
}

/// Status letter a tab wears, or null for a clean/foreign file. Conflicted
/// files show "C" whatever porcelain letter they arrived with.
function tabGitStatus(tab) {
  if (tab.kind !== "file") return null;
  const entry = gitEntryFor(tab.path);
  if (!entry) return null;
  return entry.conflicted ? "C" : entry.status;
}

function renderTabs() {
  strip?.render(
    tabs.map((t) => ({
      id: t.id,
      title: t.title,
      subtitle: t.kind === "file" ? (relPath(t.path) ?? tildify(t.path)) : t.title,
      dirty: !!t.dirty,
      conflict: !!t.conflict,
      gstat: tabGitStatus(t),
      // The panels (panels.js) put a tab back where it was by this; and pick
      // its icon from the file name.
      key: t.path ?? undefined,
      path: t.path ?? undefined,
    })),
    (F ?? G)?.core.activeTab?.id ?? core?.activeTab?.id,
  );
  // Opening or closing a tab is what makes the strip appear and disappear, so
  // the header's file name is decided here rather than on activation alone.
  paintPathLabel();
}

// --- Editor gutter change markers (#61) ---
// A real CodeMirror gutter (gitGutterUi.js) fed by `git diff -U0` of the
// buffer in front against the index (gitGutter.js parses it). Clean and
// out-of-repo files clear; untracked files clear too — the whole file is
// new, and an all-green gutter says nothing a reader doesn't already know.
// The diff runs on the host the tab was opened under (its conn), not the
// active anchor's — a refresh landing mid workspace-switch must not ask the
// new host about the old file. Refreshes: open, every save (the writeText
// hook below), and every git://status for the file's root — debounced, and
// stale answers (the pane moved on) dropped, in createRefreshQueue.
const gitGutter = createGitGutter({
  view: () => view,
  enabled: () => getSetting("editorGitGutter"),
  doc: () => {
    const path = currentPath;
    const root = path ? gitRootFor(path) : null;
    const entry = root ? gitRoots.get(root).get(path.slice(root.length + 1)) : null;
    if (!path || !root || !entry || entry.status === "U") return null;
    return { root, file: path.slice(root.length + 1), conn: core.viewTab?.conn ?? activeConn(), path };
  },
  fetchDiff: gitGutterDiff,
});

// --- Blame at the caret's line (#60) ---
// 300ms after the cursor settles on a new line, ask git_blame_line and paint
// "abc1234 Author, 3d ago · subject" faintly past the end of that line.
// Cached per (file, line, snapshot generation) — the generation bumps on every
// git://status for the file's root, so a commit or discard invalidates without
// a timer. Clicking it opens that commit's diff.
//
// It used to be a span in the pane header, where it was the longest string in
// the busiest row in the app and sat the width of the pane away from the line
// it was talking about. As a lens it costs one widget decoration and reads
// where the fact belongs.
let blameSeq = 0; // drops stale async blame responses
let blameLine = 0;
const blameCache = new Map(); // `${path}:${line}:${gen}` -> blame result|null
const blameGen = new Map(); // root -> generation counter

/// The lens itself: the line it belongs to and what it says. Held as a state
/// field so it travels with the tab's EditorState — switching files drops the
/// previous file's blame without anyone having to clear it.
const setBlameLens = StateEffect.define();

class BlameWidget extends WidgetType {
  constructor(text, hash, root) {
    super();
    this.text = text;
    this.hash = hash; // "" for an uncommitted line: nothing to open
    this.root = root;
  }
  eq(other) { return other.text === this.text && other.hash === this.hash; }
  toDOM() {
    // A zero-width host with the words overflowing out of it: the drawn caret
    // is measured with coordsAtPos(head, assoc || 1), which at the end of the
    // line can land on this widget's box instead of the last character. A
    // host with no width sits exactly at the text's end, so the caret does
    // too — and the lens can never wrap the line under it.
    const span = document.createElement("span");
    span.className = this.hash ? "cm-blame cm-blame-link" : "cm-blame";
    const label = document.createElement("span");
    label.className = "cm-blame-text";
    label.textContent = this.text;
    span.appendChild(label);
    // Not the file's content: a screen reader walking the line should read the
    // code, not the commit that last touched it.
    span.setAttribute("aria-hidden", "true");
    if (this.hash) {
      span.title = "Click to view this commit";
      span.addEventListener("click", () => openBlameCommit(this.hash, this.root));
    }
    return span;
  }
  ignoreEvent() { return true; }
}

/// Placed from the line *number* rather than a stored offset: the lens outlives
/// edits elsewhere in the buffer, and a number needs no mapping through them.
function blameDecos(lens, state) {
  if (!lens || lens.line > state.doc.lines) return Decoration.none;
  const at = state.doc.line(lens.line).to;
  const widget = new BlameWidget(lens.text, lens.hash, lens.root);
  return Decoration.set(Decoration.widget({ widget, side: 1 }).range(at));
}

const blameLens = StateField.define({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setBlameLens)) return e.value;
    return value;
  },
  provide: (f) => EditorView.decorations.from(f, (v) => (view) => blameDecos(v, view.state)),
});

/// Open the commit a blame lens names, as a diff tab.
async function openBlameCommit(hash, root) {
  try {
    const res = await invoke("git_show", { path: root, hash, conn: activeConn() });
    await openDiffInEditor(commitTitle(res.meta), res.diff, { body: res.body });
  } catch (e) {
    toast(e, "err");
  }
}

function paintBlame(b, root, line) {
  // A state with no field is a buffer this module didn't build (or none yet).
  if (!view || view.state.field(blameLens, false) === undefined) return;
  const text = formatBlame(b);
  const next = text
    ? { text, hash: b.isUncommitted || !b.hash ? "" : b.hash, root: root ?? "", line }
    : null;
  const cur = view.state.field(blameLens);
  // Nothing to say and nothing on screen is the common case — an untracked
  // file blames every line to null, and dispatching that would put a
  // transaction through the view on every caret move for nothing.
  if (!next && !cur) return;
  if (next && cur && cur.text === next.text && cur.line === next.line) return;
  view.dispatch({ effects: setBlameLens.of(next) });
}

/// Debounced entry point: runs from the update listener on selection changes.
/// It never paints from here, only schedules — a dispatch inside the view's own
/// update is reentrant, and every path that empties the pane clears the lens
/// for itself.
function scheduleBlame(force) {
  if (!currentPath || !view) return;
  const line = view.state.doc.lineAt(view.state.selection.main.head).number;
  if (!force && line === blameLine) return;
  blameLine = line;
  const g = G;
  clearTimeout(g.blameTimer);
  g.blameTimer = setTimeout(() => {
    g.blameTimer = null;
    inGroup(g, () => updateBlame());
  }, 300);
}

async function updateBlame() {
  const g = G;
  const path = currentPath;
  if (!path || !view) return paintBlame(null, null);
  const root = gitRootFor(path);
  if (!root) return paintBlame(null, null); // not in a watched repo — skip
  const line = view.state.doc.lineAt(view.state.selection.main.head).number;
  const gen = blameGen.get(root) ?? 0;
  const key = `${path}:${line}:${gen}`;
  const seq = ++blameSeq;
  let b = blameCache.get(key);
  if (b === undefined) {
    try {
      b = await invoke("git_blame_line", {
        path: root, file: path.slice(root.length + 1), line, conn: activeConn(),
      });
    } catch {
      b = null; // untracked file / bare line — silence, not an error banner
    }
    if (blameCache.size > 500) blameCache.clear();
    blameCache.set(key, b);
    useGroup(g);
    if (seq !== blameSeq || currentPath !== path) return; // pane moved on
  }
  paintBlame(b, root, line);
}

// --- LFS pointer notice (#72) ---
// A buffer that is (or plausibly is) a Git LFS pointer gets a notice bar
// above the pointer text. Cheap client check first; the backend confirm
// (git_check_lfs) only runs for small buffers — pointer files are ~130 bytes,
// and a large buffer is real (already-pulled) content the notice would wrong.
let lfsEl = null;

function updateLfsNotice() {
  if (!lfsEl) return;
  lfsEl.hidden = true;
  const path = currentPath;
  if (!path || !view) return;
  if (view.state.sliceDoc(0, 100).startsWith("version https://git-lfs")) {
    lfsEl.hidden = false;
    return;
  }
  const root = gitRootFor(path);
  if (!root || view.state.doc.length > 1024) return;
  const g = G;
  invoke("git_check_lfs", { path: root, file: path.slice(root.length + 1), conn: activeConn() })
    .then((yes) => inGroup(g, () => {
      if (yes && currentPath === path) lfsEl.hidden = false;
    }))
    .catch(() => {});
}

// The coordination core: tab activation, the autosave debounce/flush, and the
// staleness checks that keep slow loads and in-flight saves from crossing
// tabs or anchors (editorCore.js). It owns the interleavings; the effects
// below do the CodeMirror/DOM work and keep the painting here. One per editor
// group, its effects bound to that group: an autosave that fires while the
// user is in another panel still reads and writes its own buffer.
const bindFx = (g, fx) =>
  Object.fromEntries(Object.entries(fx).map(([k, v]) =>
    [k, typeof v === "function" ? (...a) => inGroup(g, () => v(...a)) : v]));

// Own-write tracking shared by every group's core (editorCore.js fx.shared).
const ownWrites = { inFlight: new Set(), recentWrites: new Map() };

const makeCore = (g) => createEditorCore(bindFx(g, {
  shared: ownWrites,
  autosaveMs: AUTOSAVE_MS,
  // Remote files go through the saver (remoteSave.js): the read remembers
  // the host's hash, and every save carries it, so a file that changed on the
  // host is a conflict rather than an overwrite, and a save while the
  // workspace is disconnected is kept locally instead of failing.
  readText: (path, conn) =>
    conn ? remoteSaver.open(path, conn).then((r) => r.text) : invoke("fs_read_text", { path, conn }),
  // The post-save refresh keeps the gutter honest right away — the status
  // service's own fs-watch poke lands too, but later and only via events.
  writeText: (path, contents, conn) => {
    const g = G;
    return (conn ? remoteSaver.save(path, conn, contents) : invoke("fs_write_text", { path, contents, conn }))
      .then((r) => {
        inGroup(g, () => { if (path === currentPath && g === F) gitGutter.schedule(); });
        return r;
      });
  },
  /// A remote save the host didn't take: say why on the status line, and for
  /// a conflict put the choices up.
  saveHeld: (tab, result) => {
    if (tab !== core.viewTab) return;
    setStatus(saveStatusText(result, hostName(tab.conn)), "err");
    paintConflict();
  },
  getConn: activeConn,
  getContents: () => view.state.doc.toString(),
  currentPath: () => currentPath,
  lastSavedDoc: () => lastSavedDoc,
  setLastSavedDoc: (v) => { lastSavedDoc = v; },
  status: setStatus,
  onTabsChanged: renderTabs,
  /// A save this group started finished after its tab moved to another
  /// group (detachGroup flushed it on the way out): that group's buffer is
  /// saved up to this text.
  savedElsewhere: (tab, contents) => {
    tab.lastSaved = contents;
    const holder = groups.find((x) => x.core.viewTab === tab);
    if (holder) {
      inGroup(holder, () => {
        if (currentPath !== tab.path) return;
        lastSavedDoc = contents;
        // The core just called it clean; it is only if nothing was typed
        // since the write started (a save in flight when the tab moved).
        tab.dirty = view.state.doc.toString() !== contents;
        if (tab.dirty) core.scheduleSave();
        else setStatus("saved", "saved");
      });
    } else if (tab.state) {
      // Parked between views: a later install picks the owed save up.
      tab.dirty = tab.state.doc.toString() !== contents;
      if (tab.dirty) tab.saveOnInstall = true;
    }
    renderTabs();
  },
  /// Format on \u2318S when the setting is on (#6). Quiet by design: this runs
  /// inside a save, and a file with no server for it must save unchanged
  /// rather than report an error the user didn't ask a question to get.
  beforeSave: async () => {
    if (!getSetting("editorFormatOnSave") || !view) return;
    await formatDocument(view, { quiet: true });
  },

  /// Stash the live buffer back into the tab that owns it, before something
  /// else takes the view.
  captureState: (tab) => {
    if (!tab || tab.kind !== "file" || !view) return;
    tab.state = view.state;
    tab.lastSaved = lastSavedDoc;
    // Scroll position isn't part of EditorState — setState always lands at
    // the top — so it rides along on the tab.
    tab.scrollTop = view.scrollDOM.scrollTop;
  },

  /// The strip highlights the incoming tab right away, even while its file is
  /// still being read.
  beginTab: (tab) => {
    closeColorPicker(); // a picker aimed at the old buffer must not outlive it
    // The outgoing view's buttons go with it — the incoming one publishes its
    // own, and a Save that still points at the diagram you just left is worse
    // than no button at all.
    setViewActions();
    renderTabs();
    if (tab.kind !== "file") return;
    ensureView();
    showPane("editor");
    // The name is all the row shows; the path it came from is the tooltip,
    // and the right-click menu copies either form.
    pathEl.textContent = tab.title;
    pathEl.title = tildify(tab.path);
  },

  /// A tab with no buffer behind it — a rendered diff, or one of preview.js's
  /// viewers. Both blank the same editor-only chrome; only the host they paint
  /// into differs.
  installStatic: (tab) => {
    currentPath = null;
    lastSavedDoc = "";
    pathEl.textContent = tab.title;
    // A diff tab has no file behind it — its own title is the whole of what
    // there is to say about where it came from.
    pathEl.title = tab.kind === "preview" ? tildify(tab.path) : tab.title;
    symbolNav.clear(); // no buffer, no trail
    hideLspHint();
    lspUi.refresh();
    sticky.clear(); // neither one has a buffer to pin headers from
    paintConflict(); // no file owns the view; the bar belongs to none
    gitGutter.clear(); // drops any in-flight diff aimed at the departed buffer
    paintBlame(null, null);
    if (lfsEl) lfsEl.hidden = true;
    paintRenderToggle();
    if (tab.kind === "preview") {
      showPane("preview");
      loadPreview(tab);
      return;
    }
    if (tab.kind === "view") {
      pathEl.title = tab.tooltip ?? tab.title;
      setStatus(tab.statusText ?? "", tab.statusClass ?? "");
      showPane("view");
      viewHostEl.replaceChildren(tab.el);
      tab.onShow?.();
      return;
    }
    setStatus(tab.text.trim() ? "read-only" : "no changes", "");
    showPane("diff");
    renderDiffTab(tab);
  },

  buildState: (tab, text, opts) => {
    buildFileState(tab, text, opts);
    if (tab.conn) putBackBackup(tab);
  },

  /// Put a tab's state into the view and paint everything the header shows.
  installTab: (tab, { cursor, locate } = {}) => {
    currentPath = tab.path;
    bufferRoot = activePath() ?? "";
    lastSavedDoc = tab.lastSaved;
    view.setState(tab.state);
    // The stored state was configured when it was last in front; wrap, indent,
    // the keybinding preset and the theme's dark flag may have changed under
    // it since.
    view.dispatch({
      effects: [
        presetCompartment.reconfigure(presetExt()),
        wrapCompartment.reconfigure(wrapEnabled() ? EditorView.lineWrapping : []),
        indentCompartment.reconfigure(indentExt()),
        themeCompartment.reconfigure(themeExt()),
      ],
    });
    if (!view.state.readOnly) view.dispatch({ effects: minimapCompartment.reconfigure(minimapExt(viewIsProse())) });
    view.scrollDOM.scrollTop = tab.scrollTop ?? 0;
    if (cursor != null || locate) {
      const at = resolveCaret(view.state.doc.toString(), cursor | 0, locate);
      view.dispatch({ selection: { anchor: at }, scrollIntoView: true });
    }
    symbolNav.refresh(); // the trail belongs to the incoming file
    updateLspHint(tab.path); // fire-and-forget; probes are cached
    noteFileOpen(tab.path); // contextual hints: the first-open line, this file's type
    lspUi.refresh(); // squiggles/counts re-key to the buffer now in front
    sticky.refresh(); // the pinned headers belong to the incoming file
    remember(view.state.selection.main.head);
    // A save owed from the view it left (savedElsewhere, detachGroup).
    if (tab.saveOnInstall) {
      delete tab.saveOnInstall;
      if (tab.dirty) core.scheduleSave();
    }
    if (tab.conflict) setStatus("changed on disk — reload or keep your edits", "err");
    else if (tab.truncated) {
      setStatus(`read-only — the first ${humanSize(tab.state.doc.length)} of ${humanSize(tab.size)}`, "");
    } else if (readOnlyPath(tab.path)) setStatus("read-only", "");
    else setStatus(tab.dirty ? "editing…" : "saved", tab.dirty ? "" : "saved");
    paintConflict();
    // On open: clear the old buffer's bars, fetch this file's straight away.
    gitGutter.clear();
    gitGutter.refresh();
    // Blame is per file: drop the old file's cache and seed the new line.
    blameCache.clear();
    blameLine = 0;
    paintBlame(null, null);
    scheduleBlame(true);
    updateLfsNotice();
    paintRenderToggle();
  },

  /// A read failed: the pane shows the error and the tab stays empty.
  loadFailed: (tab, e) => {
    currentPath = null;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "" } });
    setStatus(String(e), "err");
    tab.loadError = e; // restoreRemoteBuffers tells a missing file from a down host
    paintConflict();
    gitGutter.clear();
    paintBlame(null, null);
    if (lfsEl) lfsEl.hidden = true;
    recoverFailedOpen(tab, e);
  },
}));

/// Build a freshly read file's EditorState onto its tab. Also reached from
/// openTruncated, which builds a read-only state from a partial read.
/// Extensions that are really another language wearing a different name. The
/// vendored CodeMirror bundle keys grammars by extension and doesn't know
/// these, and adding them there means rebuilding the bundle — so the mapping
/// lives here, where it costs a lookup.
const LANG_ALIAS = { bpmn: "xml" };

/// The language support for a path, or null.
function languageFor(path) {
  const alias = LANG_ALIAS[docExt(path)];
  return languageForFilename(alias ? `x.${alias}` : path);
}

/// The editor's look, for another CodeMirror view in the pane (the
/// multibuffer): the theme for the current appearance, the syntax colours,
/// and — given a path — that file's language.
export const editorLook = {
  theme: () => themeExt(),
  highlight: () => syntaxHighlighting(highlight),
  language: (path) => languageFor(path),
};

function buildFileState(tab, text, { cursor, locate } = {}) {
  const lang = languageFor(tab.path);
  tab.lastSaved = text;
  tab.state = EditorState.create({
    doc: text,
    extensions: baseExtensions(lang, !!tab.truncated || readOnlyPath(tab.path), usesProseFont(tab.path), tab.path),
    selection: { anchor: resolveCaret(text, cursor | 0, locate) },
  });
}

// --- What happens when the editor can't show a file -----------------------
// Three answers, in order of how much they tell you:
//
//   too large       the first 2 MB, read-only (fs_read_head) — a 400 MB log
//                   is still worth looking at
//   a known format  preview.js renders it (routed at open time, never here)
//   anything else   hand it to the OS — with the app the machine already
//                   associates with the type — and failing that, a hex dump
//
// The hand-off is a GUI-only move: a browser client's "default app" would be
// one on the server, and a remote path doesn't exist on this machine at all.
// Those cases land on the hex view instead, which is the honest floor — you
// see what the bytes are, and the pane says so.
const TOO_LARGE = /file too large/;
const NOT_TEXT = /not a UTF-8 text file/;

/// True when this file could go to a desktop app: the GUI build, a local
/// anchor, and a preference that hasn't ruled it out.
const canHandOff = (conn) =>
  !!window.__TAURI__ && !conn && getSetting("editorOpenExternal") !== "never";

/// Hand `path` to the OS. Asks first unless the preference says always (and
/// the dialog's "Always" is how that preference usually gets set). Resolves
/// true when the file was actually opened somewhere else.
async function handOff(path, title) {
  if (getSetting("editorOpenExternal") === "ask") {
    const pick = await choiceDialog({
      title: `Open ${title} outside the editor?`,
      body: "The editor can't show this file. Hand it to the app your system " +
        "opens this kind of file with?",
      choices: [
        { id: "once", label: "Open" },
        { id: "always", label: "Always" },
      ],
    });
    if (!pick) return false;
    if (pick === "always") setSettings({ editorOpenExternal: "always" });
  }
  try {
    await invoke("fs_open_default", { path, conn: null });
    return true;
  } catch (e) {
    toast(`Could not open: ${e}`, "err");
    return false;
  }
}

/// A file tab's read failed. Fire-and-forget from loadFailed — the error is
/// already painted, so this only ever improves on it.
async function recoverFailedOpen(tab, e) {
  const g = G;
  const msg = String(e);
  if (TOO_LARGE.test(msg) && !tab.conn) return openTruncated(tab);
  if (!NOT_TEXT.test(msg)) return; // a real error (deleted, permissions): keep it
  if (canHandOff(tab.conn) && (await handOff(tab.path, tab.title))) {
    // It lives in another app now; a tab that can never show anything is just
    // clutter. Guard against the tab having been closed while the dialog was up.
    if (tabs.includes(tab)) closeEditorTab(tab.id);
    return;
  }
  useGroup(g);
  becomePreview(tab, "hex");
}

/// Reopen a file too big for fs_read_text as its first 2 MB, read-only. The
/// buffer isn't the whole file, so it must never be written back — that's what
/// the readOnly extensions in baseExtensions are for.
async function openTruncated(tab) {
  const g = G;
  let head;
  try {
    head = await invoke("fs_read_head", { path: tab.path, max: null, conn: null });
  } catch (e) {
    // A binary that also happens to be huge: the head read sniffs it and says
    // so, and the hex view is the right answer after all.
    if (NOT_TEXT.test(String(e))) return recoverFailedOpen(tab, e);
    return;
  }
  if (!tabs.includes(tab)) return; // closed while the head was in flight
  useGroup(g);
  tab.truncated = true;
  tab.size = head.size;
  buildFileState(tab, head.text, {});
  // core.activate, not activateTab: this tab is already the active one (its
  // failed load left it there), and activateTab short-circuits on that.
  await core.activate(tab);
}

/// Turn a failed file tab into a preview tab in place, keeping its id and its
/// position in the strip, and show it.
function becomePreview(tab, view) {
  if (!tabs.includes(tab)) return;
  tab.kind = "preview";
  tab.view = view;
  tab.state = null;
  core.dropTab(tab); // it's not a file tab any more; the core must forget it
  rememberOpen();
  // core.activate, not activateTab: this tab is already the active one, and
  // activateTab short-circuits on that.
  core.activate(tab);
}

// --- Source ⇄ rendered ----------------------------------------------------
// Some files read two ways: an SVG is markup you edit *and* a picture, a
// notebook is JSON *and* a document. Rather than open two tabs for one file,
// the header's toggle flips the tab in place — the buffer is re-read on the
// way back, which costs one read and keeps a single tab per path.

let renderBtn = null;

/// Show the toggle for the tab in front, pressed while it's rendered.
function paintRenderToggle() {
  if (!renderBtn) return;
  const tab = core.activeTab;
  const dual = tab && (tab.kind === "file" || tab.kind === "preview") && dualView(tab.path);
  renderBtn.hidden = !dual;
  if (!dual) return;
  const rendered = tab.kind === "preview";
  const what = viewLabel(dual);
  renderBtn.title = rendered ? "Show the source" : `Show ${what}`;
  renderBtn.setAttribute("aria-label", renderBtn.title);
  renderBtn.classList.toggle("on", rendered);
  setPressed(renderBtn, rendered);
}

/// Turn a rendered tab back into its buffer, in place and keeping its id.
/// becomePreview's mirror image.
function becomeSource(tab) {
  tab.kind = "file";
  tab.view = null;
  tab.state = null; // re-read: the file may have changed while it was shown
  tab.conn ??= activeConn();
  core.dropTab(tab);
  rememberOpen();
  core.activate(tab); // already the active tab, so activateTab would no-op
}

/// Flip the active tab between its source and its rendered view.
export function toggleRendered() {
  useGroup(F);
  const g = G;
  const tab = core.activeTab;
  const dual = tab && dualView(tab.path);
  if (!dual) return;
  if (isDrawing(tab)) {
    // The source is the file, so the drawing's edits go there first; edits
    // the file won't take (a conflict) keep the drawing in front.
    flushDrawing().then(() => inGroup(g, () => {
      if (core.activeTab !== tab || !isDrawing(tab)) return;
      if (tab.dirty || tab.conflict) paintDrawingStatus(tab);
      else becomeSource(tab);
    }));
  } else if (tab.kind === "preview") becomeSource(tab);
  else if (tab.kind === "file") core.flushSave().then(() => inGroup(g, () => becomePreview(tab, dual)));
}

/// ⌘⌥M: the same flip for markdown, which the header's toggle no longer offers
/// (preview.js MARKDOWN_EXTS — the editor draws the document as you type, so
/// the button was showing you what you were already looking at). The
/// capability is still worth having for a long document you want to *read*, so
/// it keeps the chord, and this is the one route to it: dualView returns null
/// for markdown, so toggleRendered bails and previewKind never opens one on
/// its own. It flips both ways, because with the button gone nothing else
/// offers the way back.
export function showMarkdownPreview() {
  useGroup(F);
  const g = G;
  const tab = core.activeTab;
  if (!tab || dualView(tab.path)) return; // a file with a real toggle: not ours
  if (tab.kind === "preview") {
    if (tab.view === "markdown") becomeSource(tab);
    return;
  }
  if (tab.kind !== "file" || !isMarkdown(tab.path)) return;
  core.flushSave().then(() => inGroup(g, () => becomePreview(tab, "markdown")));
}

// --- Preview tabs ---------------------------------------------------------

/// Bumped by every preview load, so a slow read that resolves after the user
/// has moved on paints nothing.
let previewToken = 0;
let disposePreviewFn = null;

/// Drop the object URLs the preview in the pane is holding.
function disposePreview() {
  drawingLive = null;
  transcriptLive = null;
  disposePreviewFn?.();
  disposePreviewFn = null;
}

// --- Drawings (excali-rust ex-602) ---
// A .excalidraw tab's buffer is the <excali-editor> in the preview pane, so
// the code editor's save rules are carried by the tab itself: tab.drawing is
// its drawingDoc.js (dirty state, the echo of our own write, conflicts, a
// kept draft), and the view (excalidrawEditor.js) autosaves through it. The
// tab wears the same unsaved dot, its file is in the same watch set, and a
// change on disk under unsaved edits puts up the same conflict bar.

const isDrawing = (t) => t?.kind === "preview" && t.view === "drawing";

/// The drawing view in the pane right now, as excalidrawEditor.js handed it
/// over ({ tab, save, reload }), or null.
let drawingLive = null;

function drawingDoc(tab) {
  tab.drawing ??= createDrawingDoc(tab, {
    read: () => invoke("fs_read_text", { path: tab.path, conn: tab.conn ?? null }),
    write: (contents) => invoke("fs_write_text", { path: tab.path, contents, conn: tab.conn ?? null }),
    onChange: () => {
      renderTabs();
      const g = liveGroupOf(tab);
      if (g) inGroup(g, () => {
        paintDrawingStatus(tab);
        paintConflict();
      });
    },
  });
  return tab.drawing;
}

/// A .excalidrawlib chosen on this machine, as text; null when none was. The
/// app's native picker reads it through the local fs_read_text; a browser
/// page has no path to this machine's disk, so its own file input reads it.
async function pickLibraryFile() {
  const dialog = window.__TAURI__?.dialog;
  if (dialog) {
    const path = await pickPath({
      multiple: false,
      directory: false,
      title: "Import library",
      filters: [{ name: "Excalidraw library", extensions: ["excalidrawlib"] }],
    });
    return typeof path === "string" ? invoke("fs_read_text", { path, conn: null }) : null;
  }
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".excalidrawlib,application/vnd.excalidrawlib+json,application/json";
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (file) file.text().then(resolve, reject);
      else resolve(null);
    });
    input.addEventListener("cancel", () => resolve(null));
    input.click();
  });
}

/// The status line for a drawing, in the code editor's words.
function paintDrawingStatus(tab) {
  if (tab.conflict) setStatus("changed on disk — reload or keep your edits", "err");
  else setStatus(tab.dirty ? "editing…" : "saved", tab.dirty ? "" : "saved");
}

/// Save the drawing in front now, if it has unsaved edits, and wait out any
/// save in flight: what core.flushSave is for a text buffer.
async function flushDrawing() {
  const tab = core.activeTab;
  if (!isDrawing(tab)) return;
  if (drawingLive?.tab === tab) await drawingLive.save();
  await tab.drawing?.idle();
}

/// Take the file's version of a drawing: a clean drawing whose file changed,
/// or the conflict bar's Reload from disk.
async function reloadDrawing(tab) {
  let text;
  try {
    text = await drawingDoc(tab).reload();
  } catch {
    return; // file gone/unreadable; keep the scene as it is
  }
  const g = liveGroupOf(tab);
  if (!g) return; // not in front: it reads the file when it comes back
  useGroup(g);
  if (drawingLive?.tab !== tab) return;
  try {
    await drawingLive.reload(text);
  } catch (e) {
    inGroup(g, () => setStatus(String(e?.message ?? e), "err"));
    return;
  }
  inGroup(g, () => { if (core.activeTab === tab) setStatus("reloaded — changed on disk", "saved"); });
}

/// The conflict bar's choice for a drawing. Keep mine writes the scene over
/// the file's version; Reload takes the file's version and drops the edits.
async function resolveDrawingConflict(tab, keep) {
  const g = G;
  const doc = drawingDoc(tab);
  if (!keep) return reloadDrawing(tab);
  try {
    if (drawingLive?.tab === tab) await drawingLive.save({ force: true });
    else if (doc.draft != null) await doc.save(doc.draft, { force: true });
  } catch (e) {
    inGroup(g, () => setStatus(`save failed: ${e}`, "err"));
  }
}

// --- Claude Code session logs ----------------------------------------------
// preview.js's "transcript" view (claudeLogView.js). A long session's log
// can pass fs_read_text's 12 MB cap, so it is read with fs_read_head at that
// size instead: the transcript of its first 12 MB, saying where it stops,
// beats an error.

const CLAUDE_LOG_MAX = 12 * 1024 * 1024;

/// The transcript view in the pane right now ({ tab, reveal, log }), or null.
let transcriptLive = null;

/// `{ text, truncated }` for a session log; `truncated` is a sentence, or null.
export async function readClaudeLog(path, conn = null) {
  const head = await invoke("fs_read_head", { path, max: CLAUDE_LOG_MAX, conn });
  const truncated = head.truncated
    ? `Showing the first ${humanSize(head.text.length)} of ${humanSize(head.size)} — the later turns are past what the pane reads.`
    : null;
  return { text: head.text, truncated };
}

/// Open a session log at turn `n` (a search hit): in its transcript, scrolled
/// there, whether or not the log was already open. A log toggled to its raw
/// JSON comes back as the transcript.
export async function openClaudeLogAt(path, n) {
  useGroup(F);
  const tab = anyTab(path);
  if (tab && transcriptLive?.tab === tab) {
    await openInEditor(path);
    if (transcriptLive?.tab === tab) transcriptLive.reveal(n);
    return;
  }
  if (!tab) {
    const fresh = makeTab(path);
    fresh.turn = n;
    tabs.push(fresh);
    F = groupOfTab(fresh);
    await activateTab(fresh);
    useGroup(F);
    rememberOpen();
    return;
  }
  tab.turn = n;
  await openInEditor(path); // a transcript behind another tab reloads at the turn
  useGroup(F);
  if (core.activeTab === tab && tab.kind === "file") {
    await core.flushSave();
    useGroup(F);
    becomePreview(tab, "transcript");
  }
}

/// Fetch what `tab.view` needs and paint it. Notebooks are text; everything
/// else is bytes.
async function loadPreview(tab) {
  const g = G;
  const tok = ++previewToken;
  disposePreview();
  previewEl.textContent = "";
  setStatus("opening…", "");
  // Bound once, like a file tab's conn: the read (and the buttons below it)
  // belong to the anchor the preview was opened under, not to whichever one is
  // active when a slow read lands.
  tab.conn ??= activeConn();
  const conn = tab.conn;
  let payload;
  try {
    // Notebooks, scenes, documents and pages are all text their viewer parses;
    // the rest decode bytes (preview.js owns the list).
    payload = tab.view === "transcript"
      ? await readClaudeLog(tab.path, conn)
      : readsText(tab.view)
        ? { text: await invoke("fs_read_text", { path: tab.path, conn }) }
        : { bytes: new Uint8Array(await invoke("fs_read_bytes", { path: tab.path, conn })) };
    // A search hit's turn is used once: the tab reopened later starts at the top.
    if (tab.turn != null) {
      payload.turn = tab.turn;
      delete tab.turn;
    }
    // A page's relative assets are served by the `hutasset:` scheme, and the
    // scheme serves nothing it wasn't pointed at — one directory per page,
    // granted here, on whichever machine the page is (a server's are read
    // through its session). The grant answers the URL host the <base> uses.
    if (tab.view === "html") {
      const dir = assetBase(tab.path) && tab.path.slice(0, tab.path.lastIndexOf("/"));
      if (dir) payload.assetHost = await invoke("asset_grant_dir", { dir, conn }).catch(() => null);
    }
  } catch (e) {
    // The pane still opens: the error belongs *in* the preview, next to the
    // button that hands the file to something that can read it.
    payload = { error: String(e) };
  }
  useGroup(g);
  if (tok !== previewToken || core.activeTab !== tab) return;
  if (tab.view === "drawing" && payload.text != null) {
    // A kept draft (unsaved edits the file never took) opens instead of the
    // file, still unsaved.
    const doc = drawingDoc(tab);
    payload = { text: doc.opened(payload.text), unsaved: doc.draft != null };
  }
  const actions = [];
  // "Show the source" isn't repeated here: it's #editor-render in the header,
  // one row up and already pressed while the rendered side is showing.
  if (canHandOff(conn)) {
    actions.push({
      id: "preview-open",
      icon: "external",
      title: "Open in the default app",
      run: () => invoke("fs_open_default", { path: tab.path, conn: null })
        .catch((err) => toast(`Could not open: ${err}`, "err")),
    });
  }
  // The BPMN and drawing editors write back; every other view is read-only,
  // and passing a save they can't use would be a lie about what the pane does.
  const hooks = {
    // Everything the preview and its view offer lands in the pane header. A
    // slow view that publishes after the user has moved on paints nothing —
    // the same staleness check the read itself passed.
    actions: (list) => inGroup(g, () => {
      if (tok !== previewToken || core.activeTab !== tab) return;
      setViewActions(list);
    }),
    // The transcript's way to a later search hit in the same log.
    ...(tab.view === "transcript"
      ? {
        transcript: (live) => inGroup(g, () => {
          if (tok === previewToken && core.activeTab === tab) transcriptLive = { tab, ...live };
        }),
        // "Branch in new tab": a new claude in a new terminal tab
        // (claudeBranchUi.js, loaded on first click — this module stays clear
        // of the terminals'). The tab opens on the machine the terminals are
        // on, which has to be the one the log (and so the session) is on.
        branch: (b) => {
          const host = (c) => (c ? connKey(c) : "");
          if (host(conn) !== host(activeConn())) {
            toast("This session is on another machine than the terminal — switch to its project to branch it.", "err");
            return;
          }
          import("./claudeBranchUi.js").then((m) => m.launchBranch(b));
        },
      }
      : {}),
    ...(tab.view === "bpmn"
      ? { save: (contents) => invoke("fs_write_text", { path: tab.path, contents, conn }) }
      : {}),
    // The drawing's saves go through its drawingDoc; a save the view makes
    // as it goes away still lands (or is kept as the draft) after the pane
    // has moved on, so only `ready` checks the token.
    ...(tab.view === "drawing"
      ? {
        save: (contents, opts) => drawingDoc(tab).save(contents, opts),
        dirty: (dirty) => drawingDoc(tab).edited(dirty),
        ready: (live) => inGroup(g, () => {
          if (tok === previewToken && core.activeTab === tab) drawingLive = { tab, ...live };
        }),
        library: {
          store: createLibraryStore({ invoke, conn: conn ?? null }),
          pickFile: pickLibraryFile,
          host: conn ? hostName(conn) : null,
        },
      }
      : {}),
  };
  disposePreviewFn = renderPreview(previewEl, tab, payload, actions, hooks);
  // The size used to sit in the preview's own bar; it rides the status line
  // now, which is where every other fact about the open file already is.
  const size = payload.bytes ? ` · ${humanSize(payload.bytes.length)}` : "";
  setStatus(
    payload.error ? payload.error : tab.view === "bpmn" || tab.view === "drawing" ? "" : `read-only${size}`,
    payload.error ? "err" : "",
  );
  if (!payload.error && tab.view === "drawing" && (tab.dirty || tab.conflict)) paintDrawingStatus(tab);
  paintConflict();
}

// --- Live diff tabs (#62) ---
// A diff tab opened from the git sidebar carries meta {live, root, file,
// staged, conn}: it renders hunk-structured (renderHunkDiff) with per-hunk
// stage/unstage buttons, and it re-fetches whenever a git://status snapshot
// changes its file's entry — an edit, stage, or commit refreshes the open tab
// in place, preserving scroll. Commit tabs carry meta {body} instead: the
// commit message body renders above the (static) diff.

function renderDiffTab(tab) {
  diffEl.textContent = "";
  if (tab.meta?.body?.trim()) diffEl.appendChild(div("diff-commit-body", tab.meta.body.trim()));
  const host = div("diff-body");
  diffEl.appendChild(host);
  if (tab.meta?.live) renderHunkDiff(host, tab.text, { actions: hunkActions(tab) });
  else renderUnifiedDiff(host, tab.text);
}

/// The per-hunk buttons a live tab's hunk bars carry. Staged views unstage;
/// unstaged views stage. Discard-hunk is deliberately absent: it would need a
/// backend command that reverse-applies a patch to the worktree, and none
/// exists yet (TODO #62) — git_unstage_hunk only touches the index. Where git
/// doesn't write (a jj workspace, a plain git repo) the hunks carry no buttons.
function hunkActions(tab) {
  const m = tab.meta;
  if (!indexActions(gitAccessOf.get(m.root)).stage) return [];
  const run = (cmd) => async (patch) => {
    try {
      await invoke(cmd, { path: m.root, patch, conn: m.conn ?? null });
    } catch (e) {
      toast(e, "err");
    }
    invoke("git_status_poke", { root: m.root, conn: m.conn ?? null }).catch(() => {});
    refreshDiffTab(tab); // the status event also lands, but this is immediate
  };
  return m.staged
    ? [{ label: "Unstage hunk", title: "Remove just this hunk from the index", run: run("git_unstage_hunk") }]
    : [{ label: "Stage hunk", title: "Stage just this hunk", run: run("git_stage_hunk") }];
}

/// Refetch a live tab's diff and repaint it if it's the tab on screen,
/// keeping the scroll position.
async function refreshDiffTab(tab) {
  const m = tab.meta;
  let text;
  try {
    text = await invoke("git_file_diff", {
      path: m.root, file: m.file, staged: m.staged, conn: m.conn ?? null,
    });
  } catch {
    return; // transient failure — keep what's on screen
  }
  if (!tabs.includes(tab)) return; // closed while fetching
  tab.text = text;
  const g = liveGroupOf(tab);
  if (g && tab.kind === "diff") inGroup(g, () => {
    const scroll = diffEl.scrollTop;
    renderDiffTab(tab);
    setStatus(text.trim() ? "read-only" : "no changes", "");
    diffEl.scrollTop = scroll;
  });
}

/// Bring `tab` to the front, loading its file if this is its first showing.
/// Everything the header displays is a function of the active tab; the core
/// serializes the switch (flushing the outgoing buffer's autosave first) and
/// drops this activation if a newer one starts while the load is in flight.
async function activateTab(tab, cursor, locate) {
  if (!tab) return;
  // In its own panel's group. A group elsewhere still holding it (the tab
  // just moved panels) hands its buffer back to the tab first.
  const g = groupOfTab(tab);
  for (const x of groups) if (x !== g && holds(x, tab)) detachGroup(x);
  useGroup(g);
  // Already in front with nowhere new to put the caret: leave the buffer (and
  // its scroll position) alone. Diff tabs fall through — re-activating one is
  // how a refreshed diff repaints — and so does a file tab whose read failed
  // (it owns no view): opening it again is how the user retries, say once a
  // host that was down at launch is back.
  if (tab === core.viewTab && tab === core.activeTab && cursor == null && !locate) return g;
  // placeGroups must not queue a second activation of the same tab — the
  // later one would win and drop this one's caret.
  g.loading = tab;
  try {
    await core.activate(tab, { cursor, locate });
  } finally {
    if (g.loading === tab) g.loading = null;
  }
  useGroup(g);
  return g;
}

/// Close a tab, flushing its pending save first. Closing the last one empties
/// the pane rather than refusing — an editor with nothing open is a valid
/// state here (it's what a fresh workspace shows).
export async function closeEditorTab(id) {
  const tab = tabs.find((t) => t.id === id);
  if (!tab) return;
  // The group showing it, if any; its save and its drawing settle first.
  const g = groups.find((x) => x.core.activeTab === tab || x.core.viewTab === tab) ?? null;
  if (g) {
    useGroup(g);
    await core.flushSave();
    useGroup(g);
    await flushDrawing();
  }
  const i = tabs.indexOf(tab);
  if (i < 0) return; // closed twice while the save settled
  flushBackup(tab); // while the view still holds its buffer
  tabs.splice(i, 1);
  if (tab.kind === "view") {
    tab.onClose?.();
    for (const x of groups) if (x.els.viewHostEl.contains(tab.el)) x.els.viewHostEl.replaceChildren();
  }
  closeLspDoc(tab);
  rememberOpen();
  if (!g) return renderTabs();
  useGroup(g);
  core.dropTab(tab);
  // In the panels the tab beside it in the same panel comes forward (the
  // panel picks it, placeGroups brings it in); a panel left without files
  // gives its group back.
  if (panelsEnabled()) {
    if (!tabs.some((t) => groupOfTab(t) === g)) inGroup(g, () => clearGroupView());
    renderTabs();
    return;
  }
  if (tabs.length) await activateTab(tabs[Math.min(i, tabs.length - 1)]);
  else clearEditor();
}

export function closeActiveEditorTab() {
  useGroup(F);
  if (core.activeTab) closeTabByUser(core.activeTab.id);
}

/// A close the user asked for (⌘⇧W, the tab's ×). Closing the LAST tab this
/// way closes the panel too, as the terminal's last tab does: an editor
/// showing "no file open" is only a slower way to say there is nothing here,
/// and the start screen says it with somewhere to go next. Closes the code
/// makes itself (a file handed off to another app, a discarded orphan) leave
/// the panel alone.
async function closeTabByUser(id) {
  // A view tab's edits live nowhere else (a multibuffer holds them until ⌘S),
  // so closing one with edits asks first.
  const tab = tabs.find((t) => t.id === id);
  if (tab?.kind === "view" && tab.dirty) {
    const ok = await confirmDialog({
      title: `Close ${tab.title}?`,
      body: "It has edits that aren't saved to their files yet. Closing it discards them.",
      confirmLabel: "Discard edits",
      danger: true,
    });
    if (!ok) return;
  }
  await closeEditorTab(id);
  if (!tabs.length) window.dispatchEvent(new CustomEvent("hide-panel", { detail: "editor" }));
}

/// ⌃⇥ / ⌃⇧⇥ within the editor pane.
export function cycleEditorTab(dir) {
  useGroup(F);
  if (tabs.length < 2) return;
  const i = tabs.indexOf(core.activeTab);
  activateTab(tabs[(i + dir + tabs.length) % tabs.length]);
}

export function selectEditorTabIndex(n) {
  useGroup(F);
  if (tabs.length) activateTab(tabs[Math.min(n, tabs.length - 1)]);
}

/// The three states the header doesn't spend a word on, and what a screen
/// reader hears instead. "saved" is where a file spends nearly all of its life
/// and "no changes" is a diff with nothing in it — neither is news, so both go
/// blank, and "editing…" becomes the dot the unsaved tab already wears. Every
/// other message (an error, read-only, a conflict, "opening…") is the reason
/// the row exists and keeps its full text.
const QUIET_STATUS = new Map([
  ["saved", "saved"],
  ["no changes", "no changes"],
  ["editing…", "unsaved changes"],
]);

function setStatus(text, cls) {
  if (!statusEl) return;
  const spoken = QUIET_STATUS.get(text);
  if (!spoken) {
    statusEl.className = cls || "";
    statusEl.textContent = text;
    return;
  }
  // A dot says nothing out loud, so the word rides along out of sight: the
  // live region is aria-atomic (asStatus), which means it reads the element
  // whole and the hidden span is what it finds.
  statusEl.className = text === "editing…" ? "quiet dirty" : "quiet";
  statusEl.textContent = "";
  const sr = document.createElement("span");
  sr.className = "sr-only";
  sr.textContent = spoken;
  statusEl.appendChild(sr);
}

/// The header's contributed-actions slot. A view that opens in the pane — a
/// diagram, a drawing, a page — puts its buttons here rather than growing a
/// bar of its own (viewActions.js), and they leave with the tab that brought
/// them. Called with [] from every path that changes what the pane shows.
/// Readouts join the row's text on the left; buttons join the right cluster.
function setViewActions(list = []) {
  renderActions(notesEl, list.filter((a) => a?.kind === "status"));
  renderActions(actionsEl, list.filter((a) => a?.kind !== "status"));
}

/// The file name belongs in exactly one place. With two tabs or more the strip
/// says it, so the header's copy is redundant and steps aside; with one tab
/// (or none) the strip is hidden and the header is the only label there is.
function paintPathLabel() {
  if (!pathEl) return;
  pathEl.hidden = !panelsEnabled() && tabs.length > 1;
}

// --- Per-workspace open-file memory ---
// Each anchor (workspace) remembers its open tabs under editorOpen:
// { [anchorPath]: [path, …] } ("" = no anchor active), and the file in front
// + its caret under editorFiles: { [anchorPath]: { file, cursor } }. The two
// keys are separate because editorFiles predates tabs.
//
// editorOpen is the truth about what reopens, across a restart as across a
// workspace switch, the way a workspace's shells come back (terminals.js
// termSplits): exactly the tabs that were open, and none that were closed.
// An empty list means every file was closed — nothing comes back, not even
// editorFiles' front file, which stays only as the start screen's most
// recent file (startScreenModel.js recentFiles). A workspace with no
// editorOpen entry (saved before this rule) reopens its front file alone.
let tabsRoot = ""; // the workspace `tabs` belong to — what rememberOpen writes under

/// Persist the open file and preview tabs (diffs are transient — they aren't
/// reopened). A preview reopens as one because makeTab re-derives the viewer
/// from the path, so only the path is worth storing either way.
function rememberOpen() {
  const open = tabs.filter((t) => t.kind === "file" || t.kind === "preview").map((t) => t.path);
  saveUiState({ editorOpen: { ...(getUiState().editorOpen || {}), [tabsRoot]: open } });
  syncFileWatch(); // the watch set is exactly the open (local) files
}

function rememberedFor(key) {
  const map = getUiState().editorFiles;
  if (map) return map[key] ?? null;
  // Pre-workspace state persisted one global file — adopt it into this
  // workspace once; writing the map here consumes the legacy entry.
  const { editorFile, editorCursor } = getUiState();
  if (!editorFile) return null;
  const entry = { file: editorFile, cursor: editorCursor | 0 };
  saveUiState({ editorFiles: { [key]: entry } });
  return entry;
}

function remember(cursor) {
  if (!currentPath) return;
  const map = { ...(getUiState().editorFiles || {}) };
  map[bufferRoot] = { file: currentPath, cursor };
  saveUiState({ editorFiles: map });
}

// Persist the caret offset (debounced) so the file reopens where it was left.
function scheduleCursorPersist() {
  if (cursorTimer) clearTimeout(cursorTimer);
  const g = G;
  cursorTimer = setTimeout(() => inGroup(g, () => {
    cursorTimer = null;
    if (view && currentPath) remember(view.state.selection.main.head);
  }), 400);
}

/// The extension set every buffer gets. `lang` is baked in per state rather
/// than reconfigured on switch — each tab creates its own state for its own
/// file, so the language never changes under one.
/// `readOnly` is the truncated head of a file too big to open whole: the
/// buffer isn't the file, so nothing may be typed into it (and with no edits
/// there is nothing for autosave to write back over the other 50 MB).
/// `path` is for the run gutter (#9), whose ▶s depend on what the file is.
function baseExtensions(lang, readOnly = false, prose = false, path = null) {
  return [
    presetCompartment.of(presetExt()), // first, see presetCompartment
    ...(readOnly ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : []),
    // Per document, not per setting: the face follows the file's kind, so it
    // rides the state rather than a compartment.
    ...(prose ? [EditorView.editorAttributes.of({ class: "cm-prose" })] : []),
    // The run / test gutter (#9, runGutterView.js): ▶ / ✓ / ✗, leftmost.
    // Not for the truncated head of a huge file — it is not the file.
    ...(readOnly ? [] : runGutterExtension(path)),
    ...gitGutter.extensions(), // before lineNumbers: the change bars sit left of them
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    // Prose folds from its own gutter, which sets the chevron at the heading's
    // size; code keeps CodeMirror's, with the same icon in place of its text
    // glyph. Then, only for prose, the head gutter: the theme slides it back
    // over the fold column so the level and the chevron share one slot.
    ...(prose ? [codeFolding(), mdFoldGutter, mdHeadGutter]
      : [foldGutter({ markerDOM: (open) => chevronDOM(open) })]),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    indentCompartment.of(indentExt()),
    syntaxHighlighting(highlight),
    bracketMatching(),
    closeBrackets(),
    autocompletion(),
    ...lspUi.extensions(),
    ...completion.extensions(), // must precede langCompartment: LSP > snippets/words > language's own
    ...ghostText.extensions(), // ghostTextUi.js: its keys are Prec.highest, so position is immaterial
    ...sticky.extensions(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    ...editorFindExtensions(),
    langCompartment.of(lang ? [lang] : []),
    wrapCompartment.of(wrapEnabled() ? EditorView.lineWrapping : []),
    minimapCompartment.of(readOnly ? [] : minimapExt(prose)),
    markdownDecorations,
    colorDecorations,
    blameLens, // the caret line's commit, painted past the end of the line
    // The VS Code-shaped table (editorKeymap.js) — above defaultKeymap so its
    // reading of a shared chord wins. Shares no chord with the app keys below.
    editorKeymap(),
    // Contextual hints (hintsUi.js): watches selection / typing / chords.
    hintsExtension(),
    keymap.of([
      // The explicit save is the one that may reformat (editorFormatOnSave);
      // autosave deliberately doesn't.
      { key: "Mod-s", run: (v) => { inGroup(groupOfView.get(v) ?? G, () => core.saveNow({ format: true })); return true; } },
      // Quick fixes / refactors at the caret, and every use of the symbol
      // under it. Both are async, so they claim the key and report their own
      // outcome in the status line rather than blocking here.
      { key: "Mod-.", run: (v) => { showCodeActions(v); return true; } },
      { key: "Shift-F12", run: (v) => { showReferences(v); return true; } },
      // The two editor conventions everyone arrives with: F2 renames, ⇧⌥F
      // formats. Both are async and report into the status line.
      { key: "F2", run: (v) => { renameSymbol(v); return true; } },
      { key: "Shift-Alt-f", run: (v) => { formatDocument(v); return true; } },
      // Only swallows Escape when a signature popover is actually up, so it
      // still closes the completion tooltip and the find panel otherwise.
      { key: "Escape", run: () => lspUi.dismissSignature() },
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...searchKeymap,
      ...historyKeymap,
      ...foldKeymap,
      ...completionKeymap,
      indentWithTab,
    ]),
    themeCompartment.of(themeExt()),
    // Cmd+click a symbol → jump to its definition (text-search based; see
    // find_definition in nav.rs). Returning true stops CodeMirror's own
    // mousedown handling so the click doesn't also move the selection.
    EditorView.domEventHandlers({
      mousedown(ev, v) {
        if (!ev.metaKey || ev.button !== 0) return false;
        const pos = v.posAtCoords({ x: ev.clientX, y: ev.clientY });
        if (pos == null) return false;
        ev.preventDefault();
        // The click that follows this mousedown would hit menu.js's
        // window-level closeMenu and instantly dismiss the hit picker if the
        // search returns fast — swallow that one click.
        window.addEventListener("click", (e) => e.stopImmediatePropagation(),
          { capture: true, once: true });
        jumpToDefinition(v, pos, ev);
        return true;
      },
    }),
    // In the group whose view this is: a buffer in another panel can change
    // (a reload, an agent's edit) while the user works in this one.
    EditorView.updateListener.of((u) => inGroup(groupOfView.get(u.view) ?? G, () => {
      if (u.docChanged) {
        // Only on the flip — this runs on every keystroke. The edit belongs
        // to the tab whose state is in the view, which during a slow load is
        // not necessarily the one the strip highlights.
        const owner = core.viewTab;
        if (owner && !owner.dirty) {
          owner.dirty = true;
          renderTabs(); // the tab wears the unsaved dot
        }
        // Text the file already holds (take theirs, a reload) is not an
        // edit: nothing to save, nothing to back up.
        if (!replacingBuffer) {
          if (owner?.conn) scheduleBackup(owner);
          core.scheduleSave();
        }
      }
      if (u.docChanged || u.selectionSet) scheduleCursorPersist();
      if (u.selectionSet) scheduleBlame(false); // caret moved lines → re-blame
      // Breadcrumbs: debounced caret follow, idle refetch after edits — the
      // shared bar follows the group in use.
      if (G === F) symbolNav.update(u);
    })),
  ];
}

let vimExInstalled = false;

function ensureView() {
  if (view) return view;
  // Once per app: vim's :w is the explicit save, formatter and all, like ⌘S.
  // It runs from a keystroke in a view, whose group is current by then.
  if (!vimExInstalled) {
    vimExInstalled = true;
    installVimEx(() => core.saveNow({ format: true }));
  }
  const g = G;
  view = new EditorView({
    parent: hostEl,
    state: EditorState.create({ doc: "", extensions: baseExtensions() }),
    // Every update in the group it belongs to (see Editor groups).
    dispatchTransactions: (trs, v) => inGroup(g, () => v.update(trs)),
  });
  groupOfView.set(view, g);
  g.view = view;
  paintProseLineNumbers(); // the preference predates this view; it applies to it
  return view;
}

// Path relative to the active anchor, or null when the file lives outside it.
function relPath(p) {
  const root = activePath();
  return root && p.startsWith(root + "/") ? p.slice(root.length + 1) : null;
}

// Caret offset for freshly loaded text: a `{line, col}` locate (1-based, from
// a terminal path link or a search hit) lands on that position clamped to the
// document; otherwise `at` clamped to the text.
function resolveCaret(text, at, locate) {
  if (locate) {
    const lines = text.split("\n");
    const line = Math.min(Math.max(1, locate.line | 0), lines.length);
    let off = 0;
    for (let i = 0; i < line - 1; i++) off += lines[i].length + 1;
    return off + Math.min(Math.max(0, (locate.col | 0) - 1), lines[line - 1].length);
  }
  return Math.min(Math.max(0, at), text.length);
}

// --- Go to definition (cmd+click) ---
// Two tiers. Semantic first: lspDefinition() runs the user's language server
// (lsp.js resolves how to launch it) and returns real cross-file locations.
// When no server can run — or it finds nothing — the Rust find_definition
// command text-searches the anchor (or the file's directory when the file
// lives outside it) for definition-shaped lines. One hit jumps straight
// there; several open a picker menu at the click point.

async function jumpToDefinition(v, pos, ev) {
  const g = G;
  if (!currentPath) return;
  const word = v.state.wordAt(pos);
  if (!word) return;
  const symbol = v.state.sliceDoc(word.from, word.to);
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(symbol)) return;

  const root = docRoot(currentPath);
  const ext = docExt(currentPath);

  setStatus(`finding ${symbol}…`, "");

  const lineObj = v.state.doc.lineAt(pos);
  const lspHits = await lspDefinition({
    root, path: currentPath, ext,
    line: lineObj.number - 1, character: pos - lineObj.from,
    text: v.state.doc.toString(),
  });
  useGroup(g);
  if (lspHits) {
    if (lspHits.length === 1) return openAt(lspHits[0]);
    showMenu(ev.clientX, ev.clientY, lspHits.map((h) => ({
      label: `${relPath(h.path) ?? tildify(h.path)}:${h.line + 1}`,
      run: () => openAt(h),
    })));
    setStatus("saved", "saved");
    return;
  }

  let hits;
  try {
    hits = await invoke("find_definition", { root, symbol, ext });
  } catch (e) {
    useGroup(g);
    setStatus(String(e), "err");
    return;
  }
  useGroup(g);
  // Drop the line that was clicked — jumping to yourself isn't a definition.
  const hereLine = v.state.doc.lineAt(pos).number;
  hits = hits.filter((h) => !(h.path === currentPath && h.line === hereLine));
  if (!hits.length) {
    setStatus(`no definition found for “${symbol}”`, "err");
    return;
  }
  if (hits.length === 1) return openHit(hits[0]);
  showMenu(ev.clientX, ev.clientY, hits.map((h) => ({
    label: `${relPath(h.path) ?? tildify(h.path)}:${h.line} — ${h.preview}`,
    run: () => openHit(h),
  })));
  setStatus("saved", "saved");
}

// Open an LSP hit: { path, line, character }, 0-based UTF-16 — CodeMirror
// document positions are UTF-16 code units too, so `line.from + character`
// lands exactly.
async function openAt(h) {
  // line/character only resolve against the loaded document, so a cross-file
  // hit opens first and seeks after. openInEditor has already recorded that
  // jump; only the same-file case still needs a trail entry of its own.
  const same = h.path === currentPath;
  if (!same) {
    await openInEditor(h.path, 0); // leaves the file's group current
    if (h.path !== currentPath) return; // open failed (deleted, binary, …)
  }
  const doc = view.state.doc;
  const l = doc.line(Math.min(h.line + 1, doc.lines));
  const target = Math.min(l.from + h.character, l.to);
  if (same) navSameFile(target);
  view.dispatch({ selection: { anchor: target }, scrollIntoView: true });
  view.focus();
  setStatus("saved", "saved");
}

function openHit(h) {
  if (h.path === currentPath) {
    const target = Math.min(h.offset, view.state.doc.length);
    navSameFile(target);
    view.dispatch({ selection: { anchor: target }, scrollIntoView: true });
    view.focus();
    setStatus("saved", "saved");
  } else {
    openInEditor(h.path, h.offset);
  }
}

// --- Find references (⇧F12) ---
// Cmd+click answers "where does this come from"; this answers the other half,
// "who uses it". There is no text-search fallback the way go-to-definition has
// one: a grep for a symbol name is a plausible-looking list with no idea which
// hits are the same binding, and offering that under the name "references"
// would be a worse answer than saying the server isn't available.
async function showReferences(v) {
  const g = G;
  if (!currentPath) return;
  const pos = v.state.selection.main.head;
  const word = v.state.wordAt(pos);
  if (!word) return setStatus("put the caret on a symbol first", "err");
  const symbol = v.state.sliceDoc(word.from, word.to);

  setStatus(`finding uses of ${symbol}…`, "");
  const line = v.state.doc.lineAt(pos);
  const ctx = docCtx();
  const hits = await lspReferences({
    ...ctx,
    line: line.number - 1, character: pos - line.from,
    text: v.state.doc.toString(),
  });
  // A slow server plus a tab switch: these are the outgoing file's references,
  // and a panel titled for a symbol nobody is looking at any more is worse
  // than none.
  useGroup(g);
  if (ctx.path !== currentPath) return;
  if (hits === null) {
    setStatus(
      activeConn() ? "references need a local project" : "no language server for this file",
      "err",
    );
    return;
  }
  if (!hits.length) {
    setStatus(`no references to “${symbol}”`, "err");
    return;
  }
  setStatus("saved", "saved");
  openReferences({
    symbol,
    hits,
    conn: activeConn(),
    open: (hit) => {
      window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
      openAt(hit);
    },
  });
}

// --- Code actions (⌘.) ---
// Quick fixes and refactors for the selection (or the caret's line when
// nothing is selected), in a menu at the caret. On demand only: a lightbulb
// means asking the server for actions every time the caret settles, which is
// a request per cursor move for an affordance that's mostly absent — the
// diagnostic hover carries the "⌘. for fixes" reminder instead.
async function showCodeActions(v) {
  const g = G;
  if (!currentPath) return;
  const sel = v.state.selection.main;
  const from = v.state.doc.lineAt(sel.from);
  const to = v.state.doc.lineAt(sel.to);
  // An empty selection asks over the whole line: servers attach a fix to the
  // diagnostic's range, and the caret is rarely sitting exactly inside it.
  const range = sel.empty
    ? {
        start: { line: from.number - 1, character: 0 },
        end: { line: from.number - 1, character: from.length },
      }
    : {
        start: { line: from.number - 1, character: sel.from - from.from },
        end: { line: to.number - 1, character: sel.to - to.from },
      };

  setStatus("looking for fixes…", "");
  const ctx = docCtx();
  const result = await lspCodeActions({
    ...ctx,
    range,
    diagnostics: lspUi.rawDiagnosticsIn(currentPath, range),
    text: v.state.doc.toString(),
  });
  // The buffer may have changed hands during the request.
  useGroup(g);
  if (ctx.path !== currentPath) return;
  if (result === null) {
    setStatus("no language server for this file", "err");
    return;
  }
  const rows = mapCodeActions(result);
  if (!rows.length) {
    setStatus("no fixes available here", "err");
    return;
  }
  setStatus("saved", "saved");

  // At the caret, like the cmd+click picker — that's where the eye is.
  const at = v.coordsAtPos(sel.head) ?? { left: 0, bottom: 0 };
  showMenu(at.left, at.bottom + 4, rows.map((r) => ({
    label: r.disabled ? `${r.title} — ${r.disabled}` : r.title,
    disabled: !!r.disabled,
    run: () => runCodeAction(ctx, r),
  })));
}

/// Run a chosen action: apply its edit, run its command, or both (the spec
/// allows both, edit first). An action that arrived without an edit gets one
/// resolve attempt — servers routinely defer the expensive part until here.
async function runCodeAction(ctx, row) {
  const g = G;
  let action = row.action;
  // Resolve when there's no edit yet and one could still arrive: the server
  // said it deferred (`data`), or the action carries no command either and so
  // would otherwise do nothing at all.
  if (!action.edit && (action.data !== undefined || !action.command)) {
    const resolved = await lspResolveCodeAction(ctx, action);
    useGroup(g);
    if (resolved) action = resolved;
  }
  if (action.edit) {
    const ok = await applyWorkspaceEdit(action.edit, row.title);
    useGroup(g);
    if (!ok) return;
  }
  if (action.command) {
    const c = action.command;
    setStatus(`${row.title}…`, "");
    const reply = await lspExecuteCommand(ctx, c.command, c.arguments ?? []);
    useGroup(g);
    // The visible result of a command is a workspace/applyEdit coming back at
    // us (handled by the lsp://apply-edit listener), so "done" here only means
    // the server accepted it.
    if (reply === null) setStatus(`${row.title} failed`, "err");
    else if (!action.edit) setStatus("saved", "saved");
    return;
  }
  // Resolved to nothing and no command to run: say so rather than leaving the
  // menu's click looking like it worked.
  if (!action.edit) setStatus(`${row.title}: the server returned no changes`, "err");
}

// --- Rename (#5) ---
// F2 on a symbol: ask the server where the identifier is and what it's called,
// prompt for the new name, then apply the WorkspaceEdit that comes back
// through exactly the same path a code action's edit takes — which is the
// whole reason this is small. A rename touches every file the symbol appears
// in, so nothing here guesses: an unclear prepareRename reply is a refusal.
async function renameSymbol(v) {
  const g = G;
  if (!currentPath) return;
  const pos = v.state.selection.main.head;
  const word = v.state.wordAt(pos);
  if (!word) return setStatus("put the caret on a symbol first", "err");
  const here = v.state.sliceDoc(word.from, word.to);
  if (activeConn()) return setStatus("rename needs a local project", "err");

  const line = v.state.doc.lineAt(pos);
  const ctx = docCtx();
  const at = { line: line.number - 1, character: pos - line.from };
  setStatus("checking…", "");
  const prep = await lspPrepareRename({ ...ctx, ...at, text: v.state.doc.toString() });
  useGroup(g);
  if (ctx.path !== currentPath) return; // the buffer changed hands mid-request
  if (!prep.server) return setStatus("no language server for this file", "err");

  // A server that answered gets to refuse; one that errored on prepareRename
  // has almost certainly not implemented it, and rename may still work — so
  // the caret's own word stands in for the span it would have given us.
  let current = here;
  if (prep.ok) {
    const target = renameTarget(prep.result);
    if (!target.allowed) return setStatus("this can't be renamed", "err");
    if (target.placeholder) current = target.placeholder;
    else if (target.range) {
      const from = v.state.doc.line(target.range.start.line + 1);
      const to = v.state.doc.line(target.range.end.line + 1);
      current = v.state.sliceDoc(
        from.from + target.range.start.character,
        to.from + target.range.end.character,
      );
    }
  }
  setStatus("saved", "saved");

  const answer = await promptDialog({
    title: `Rename ${current}`,
    body: "Every use of this symbol the language server knows about will change.",
    value: current,
    confirmLabel: "Rename",
    validate: (next) => validateRename(next, current),
  });
  useGroup(g);
  if (answer === null) return;
  const newName = renameName(answer);
  if (currentPath !== ctx.path) return setStatus("the file changed — rename again", "err");

  setStatus(`renaming ${current}…`, "");
  // Re-read the buffer: the prompt was up, and the file may have been edited
  // (or autosaved) behind it. The server must see what we're editing now.
  const edit = await lspRename(
    { ...ctx, ...at, text: v.state.doc.toString() },
    newName,
  );
  useGroup(g);
  if (edit === null) return setStatus("the server couldn't rename that", "err");
  await applyWorkspaceEdit(edit, `rename to ${newName}`);
}

// --- Formatting (#6) ---
// ⇧⌥F formats the buffer, and `editorFormatOnSave` does it on the way to disk.
// Both go through the same TextEdit[] the server returns, applied as one
// transaction so a format is a single undo — a formatter that costs you your
// history is one nobody uses twice.
//
// On save the failure mode has to be silence: no server, a server that can't
// format this language, or a formatter that errors must all leave the save
// alone rather than block it or shout. An explicit ⇧⌥F says so out loud,
// because there a human is waiting for an answer.
async function formatDocument(v, { quiet = false } = {}) {
  const g = G;
  if (!currentPath || activeConn()) return false;
  const ctx = docCtx();
  const text = v.state.doc.toString();
  if (!quiet) setStatus("formatting…", "");
  const edits = await lspFormatting({
    ...ctx, text,
    tabSize: getSetting("editorTabSize"),
    insertSpaces: true,
  });
  useGroup(g);
  if (ctx.path !== currentPath) return false;
  if (edits === null) {
    if (!quiet) setStatus("no language server for this file", "err");
    return false;
  }
  const list = Array.isArray(edits) ? edits : [];
  if (!list.length) {
    if (!quiet) setStatus("already formatted", "saved");
    return false;
  }
  // The buffer may have moved on while the server thought about it; applying
  // stale offsets would scramble the file.
  if (v.state.doc.toString() !== text) {
    if (!quiet) setStatus("the file changed while formatting", "err");
    return false;
  }
  const { files, dropped } = parseWorkspaceEdit({ changes: { [pathToUri(currentPath)]: list } });
  const file = files[0];
  if (!file) {
    if (!quiet) setStatus("the formatter returned nothing usable", "err");
    return false;
  }
  view.dispatch({ changes: editOffsets(text, file.edits) });
  if (!quiet) {
    setStatus(dropped ? `formatted — ${dropped} overlapping edits skipped` : "formatted", "saved");
  }
  return true;
}

/// Absolute path → file:// URI. The inverse of workspaceEdit.js's uriToPath,
/// needed because formatting replies with bare TextEdits and the shared
/// normalizer is keyed by URI.
const pathToUri = (p) => `file://${encodeURI(p).replace(/[?#]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`;

// --- Applying a WorkspaceEdit ---
// The changes behind a code action, and the same path a server-initiated
// workspace/applyEdit takes (lsp://apply-edit — how command-only actions
// deliver their result).
//
// Two destinations, and picking the wrong one loses work: a file open in a tab
// is edited through its EditorState — so the change is undoable, marks the tab
// dirty, and rides the normal autosave — while a file that isn't open is
// read/modified/written on disk. Writing to disk under an open buffer would be
// silently overwritten by that buffer's next autosave.
async function applyWorkspaceEdit(edit, label = "edit", conn = activeConn()) {
  const g = G;
  const { files, unsupported, dropped } = parseWorkspaceEdit(edit);
  if (!files.length) {
    setStatus(unsupported.length ? `${label}: ${unsupported[0]}` : `${label}: nothing to apply`, "err");
    return false;
  }
  const failed = [];
  for (const f of files) {
    try {
      await applyFileEdits(f, conn);
    } catch (e) {
      failed.push(`${baseName(f.path)}: ${e}`);
    }
  }
  useGroup(g);
  if (failed.length) {
    setStatus(`${label} — ${failed.join("; ")}`, "err");
    return false;
  }
  const summary = editSummary(files, unsupported, dropped);
  setStatus(`${label} — ${summary}`, unsupported.length || dropped ? "err" : "saved");
  // Anything the apply couldn't do is a partial result, and the status line
  // scrolls past; a toast is what people actually see.
  if (unsupported.length) toast(`${label}: skipped ${unsupported.join(", ")}`);
  return true;
}

/// One file's edits, into its open buffer when it has one and onto disk when
/// it doesn't. Only a tab on `conn`'s machine is the file's: the same path
/// open from another host is another file.
async function applyFileEdits(file, conn) {
  const tab = tabs.find((t) => t.kind === "file" && t.path === file.path && sameHost(tabConn(t), conn));
  const live = tab && liveGroupOf(tab);
  if (live && viewOf(live)) {
    // In front, in whichever panel: a plain transaction, so it joins the
    // undo history.
    inGroup(live, () => view.dispatch({ changes: editOffsets(view.state.doc.toString(), file.edits) }));
    return;
  }
  if (tab?.state) {
    // Open, but parked in another tab — edit its stored state in place. The
    // tab is marked dirty so the change is visible and autosaves when it next
    // comes forward.
    const text = tab.state.doc.toString();
    tab.state = tab.state.update({ changes: editOffsets(text, file.edits) }).state;
    tab.dirty = true;
    renderTabs();
    return;
  }
  // A tab that exists but was never loaded holds no buffer of its own, so the
  // on-disk write is still correct; it reads the new text when activated.
  const text = await invoke("fs_read_text", { path: file.path, conn });
  const next = applyEdits(text, editOffsets(text, file.edits));
  if (next === text) return;
  await invoke("fs_write_text", { path: file.path, contents: next, conn });
}

/// Rewrite one file's whole text, through whichever of the three routes owns
/// it — the same discipline applyFileEdits follows, and for the same reason: a
/// disk write under an open buffer is undone by that buffer's next autosave.
/// `mkNext(text)` returns { text, ... } and the rest of its shape is passed
/// back to the caller, so a replace can report what it applied. A closed
/// file's write is hash-checked against the read it was computed from: if
/// the file changed in between, this throws a `conflict:` error and writes
/// nothing.
///
/// The buffer route replaces the document wholesale rather than splicing each
/// line: it's one undo step for the whole file, which is what someone who just
/// ran a project-wide replace and changed their mind actually wants.
export async function rewriteFileText(path, conn, mkNext) {
  const tab = fileTab(path);
  const live = tab && liveGroupOf(tab);
  if (live && viewOf(live)) {
    return inGroup(live, () => {
      const text = view.state.doc.toString();
      const result = mkNext(text);
      if (result.text !== text) {
        view.dispatch({ changes: { from: 0, to: text.length, insert: result.text } });
      }
      return result;
    });
  }
  if (tab?.state) {
    const text = tab.state.doc.toString();
    const result = mkNext(text);
    if (result.text !== text) {
      tab.state = tab.state.update({
        changes: { from: 0, to: text.length, insert: result.text },
      }).state;
      tab.dirty = true;
      renderTabs();
    }
    return result;
  }
  // A closed file: read it with its hash and write against that hash, so a
  // change made between the two (an agent still working, another window)
  // fails the write with hut-core's `conflict:` error (remoteSave.js
  // parseConflict) instead of being overwritten. The caller surfaces it.
  // A backend that answers withHash with bare text gets the hash computed
  // here (remoteSave.js does the same).
  const read = await invoke("fs_read_text", { path, withHash: true, conn });
  const text = typeof read === "string" ? read : read.text;
  const result = mkNext(text);
  if (result.text !== text) {
    const baseHash = (typeof read === "string" ? null : read.hash) ?? (await sha256Hex(text));
    await invoke("fs_write_text", { path, contents: result.text, baseHash, conn });
  }
  return result;
}

// --- Navigation history ---
// Cmd+click a symbol and the pane can be three files deep in two seconds, with
// no way back: the buffer is replaced wholesale and nothing remembers where
// you were. A flat [{path, cursor}] trail plus ⌃- / ⌃⇧- (bound in keys.js)
// fixes that, against openInEditor's existing (path, cursor) signature.
//
// The entry at navAt is always "where we are now", so its cursor is refreshed
// from the live caret on the way out of a location — going back lands on the
// character you left, not the one you arrived at.

const NAV_MAX = 50;
const navTrail = [];
let navAt = -1;
let navigating = false; // suppresses recording while replaying the trail
let backBtn, fwdBtn;

/// Dim each chevron when there's nowhere to go that way, and name the
/// destination in its tooltip so the trail is legible without walking it.
function paintNav() {
  for (const [btn, target, label] of groups.flatMap((g) => [
    [g.els.backBtn, navTrail[navAt - 1], "Back"],
    [g.els.fwdBtn, navTrail[navAt + 1], "Forward"],
  ])) {
    btn.disabled = !target;
    const key = label === "Back" ? "⌃-" : "⌃⇧-";
    btn.title = target ? `${label} to ${baseName(target.path)} (${key})` : `${label} (${key})`;
  }
}

const baseName = (p) => p.slice(p.lastIndexOf("/") + 1);

function navRecord(from, to) {
  if (from) {
    if (navAt < 0) navTrail[(navAt = 0)] = from;
    else if (navTrail[navAt].path === from.path) navTrail[navAt].cursor = from.cursor;
  }
  if (navAt >= 0 && navTrail[navAt].path === to.path && navTrail[navAt].cursor === to.cursor)
    return paintNav(); // already standing there
  navTrail.length = navAt + 1; // a new jump drops whatever was ahead
  navTrail.push(to);
  if (navTrail.length > NAV_MAX) navTrail.shift();
  navAt = navTrail.length - 1;
  paintNav();
}

/// Step `delta` along the trail (-1 back, +1 forward). No-op at either end, so
/// the keys are harmless before anything has been navigated.
export async function editorNav(delta) {
  useGroup(F);
  const to = navTrail[navAt + delta];
  if (!to) return;
  if (view && currentPath && navTrail[navAt]?.path === currentPath)
    navTrail[navAt].cursor = view.state.selection.main.head;
  navAt += delta;
  paintNav();
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  navigating = true;
  try {
    if (to.path === currentPath) {
      view.dispatch({
        selection: { anchor: Math.min(to.cursor, view.state.doc.length) },
        scrollIntoView: true,
      });
    } else {
      await openInEditor(to.path, to.cursor);
    }
  } finally {
    navigating = false;
  }
  useGroup(F);
  view?.focus();
}

/// Same-file jumps (a definition in the open buffer) move the caret without
/// going through openInEditor, so they record their own trail entry.
function navSameFile(target) {
  navRecord(
    { path: currentPath, cursor: view.state.selection.main.head },
    { path: currentPath, cursor: target },
  );
}

// Open `path` in the editor pane. A file already open comes forward in its own
// tab rather than being loaded twice; anything else gets a new tab. Flushes a
// pending autosave of the outgoing buffer first (activateTab does), so no edits
// are lost on switch.
// `cursor` (optional) restores a caret offset — used when reopening on launch.
// `locate` (optional) places the caret at a `{line, col}` instead — used by
// terminal path links and project search hits.
// A path that previews (an image, a notebook) opens as a preview tab instead
// of a buffer; one that reads both ways opens as source, and the header's
// toggle flips it (toggleRendered).
export async function openInEditor(path, cursor, locate) {
  if (!path) return;
  // A file the OS owns outright (a PDF on the desktop build) never becomes a
  // tab: it opens where it belongs and the pane is left as it was.
  if (osOwns(path) && canHandOff(activeConn())) {
    await handOff(path, path.slice(path.lastIndexOf("/") + 1));
    return;
  }
  // Where we're leaving from, captured before the pane changes hands: the
  // group last used.
  useGroup(F);
  const from = view && currentPath
    ? { path: currentPath, cursor: view.state.selection.main.head }
    : null;

  // One tab per path either way: a toggled tab changes kind in place, so an
  // existing tab for this file is the one to bring forward whichever it is.
  let tab = anyTab(path);
  if (!tab) tabs.push((tab = makeTab(path, cursor)));
  F = groupOfTab(tab); // where the user is now
  await activateTab(tab, cursor, locate);
  useGroup(F);
  if (tab.kind === "preview") return rememberOpen(); // no buffer, no caret, no trail
  if (currentPath !== path) return; // the read failed; activateTab reported it
  rememberOpen();
  if (!navigating) navRecord(from, { path, cursor: view.state.selection.main.head });
}

/// Park `text` in a scratch file and open it as an ordinary editor tab (#10).
///
/// A real file rather than a bespoke buffer, because everything the editor can
/// already do — highlight by extension, find, save, reopen after a restart —
/// then applies without knowing this feature exists. They live in
/// ~/.term-hut/scratch/ (see src-tauri/src/scratch.rs) and are named after the
/// command that produced them.
///
/// The tab is pinned local: the file is on this machine, and a remote anchor
/// being active must not send the read down an SSH connection.
export async function openTextInEditor(title, ext, text) {
  let path;
  try {
    path = await invoke("scratch_write", { title, ext, contents: text });
  } catch (e) {
    toast(`Couldn't save that output: ${e}`, "err");
    return null;
  }
  await openLocalInEditor(path);
  return path;
}

/// Open a file on this machine (the server's, in a served page) as an
/// ordinary tab, whatever the active anchor is: a scratch file, or the
/// config file (configSync.js), which an SSH workspace must not go looking
/// for on its host.
export async function openLocalInEditor(path) {
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  let tab = anyTab(path);
  if (!tab) {
    tab = makeTab(path);
    tab.conn = null; // local, whatever the active anchor is
    tabs.push(tab);
  }
  await activateTab(tab);
  rememberOpen();
}

// --- Git diff mode ---
// The pane doubles as a read-only diff viewer for the sidebar's git view:
// #diff-host swaps in for the CodeMirror host, and the next openInEditor
// swaps back. currentPath goes null so autosave/reload logic stays inert.
// #preview-host (preview.js) rides the same switch.

/// Which of the pane's three hosts is showing: "editor" | "diff" | "preview".
function showPane(which) {
  if (hostEl) hostEl.style.display = which === "editor" ? "" : "none";
  if (diffEl) diffEl.hidden = which !== "diff";
  if (previewEl) previewEl.hidden = which !== "preview";
  if (viewHostEl) viewHostEl.hidden = which !== "view";
  if (which !== "preview") disposePreview();
}

/// Show a rendered `git diff` in the editor pane, in its own tab. Re-diffing
/// the same file refreshes that tab instead of stacking another one.
/// `meta` (optional): {live, root, file, staged, conn} makes the tab live —
/// hunk actions + auto-refresh off git://status; {body} renders a commit
/// message body above the diff.
export async function openDiffInEditor(title, text, meta = null) {
  let tab = tabs.find((t) => t.kind === "diff" && t.title === title);
  if (!tab) {
    tab = { id: `d${++tabSeq}`, kind: "diff", title, text };
    tabs.push(tab);
  }
  tab.text = text;
  if (meta) tab.meta = meta;
  if (tab.meta?.live) {
    // Fingerprint of the file's status entry, so the listener below refetches
    // only when this file actually moved in a snapshot.
    tab.meta.fp = JSON.stringify(gitRoots.get(tab.meta.root)?.get(tab.meta.file) ?? null);
  }
  await activateTab(tab); // re-activating a diff tab re-renders it

}

// Reload the current buffer from disk, keeping the caret near where it was.
// With unsaved local edits it never clobbers the buffer: it flags the conflict
// (autosave pauses, the bar shows the choices) unless `discard` — the bar's
// "reload from disk" — says the user already chose the disk's version.
async function reloadFromDisk({ discard = false } = {}) {
  const g = G;
  if (!view || !currentPath) return;
  const tab = core.viewTab;
  if (!discard && view.state.doc.toString() !== lastSavedDoc) {
    // The user typed since the last save and the file changed under them.
    // Not a silent race anymore: pause autosave and surface the choice.
    if (tab) core.markConflict(tab);
    setStatus("changed on disk — reload or keep your edits", "err");
    paintConflict();
    return;
  }
  let text;
  try {
    // Through the core so the read carries the conn this buffer was opened
    // under — the active anchor may already have moved on.
    text = await core.readActive();
  } catch {
    return; // file gone/unreadable; keep the buffer as-is
  }
  useGroup(g);
  if (core.viewTab !== tab) return; // the pane moved on while we read
  if (!discard && text === lastSavedDoc) return; // nothing actually changed
  // The replacement first: the update listener marks the tab dirty on any
  // change, so the clean state is set after it, not before.
  replaceBuffer(text, {
    selection: { anchor: resolveCaret(text, view.state.selection.main.head) },
    scrollIntoView: true,
  });
  lastSavedDoc = text;
  if (tab) {
    tab.lastSaved = text;
    tab.dirty = false;
    renderTabs();
  }
  setStatus("reloaded — changed on disk", "saved");
}

/// Re-read the open buffer from disk on request (the editor pane's reset).
/// Same rules as any other reload: unsaved edits are never clobbered, and a
/// file that hasn't changed is left alone rather than redrawn.
export async function reloadActiveFile() {
  useGroup(F);
  await reloadFromDisk();
}

// --- External changes (fs://file-changed) ---
// The backend watches the parent directories of every open local file
// (fs_watch_files) and emits the touched paths. Each event runs through the
// core's decision (editorCore.externalChange): the echo of our own autosave/⌘S
// is ignored, a clean buffer reloads in place (caret and scroll kept), a dirty
// one pauses autosave and shows the conflict bar instead of being silently
// overwritten by the next save.

let conflictEl; // the bar with the two choices; hidden unless viewTab.conflict
let conflictTextEl, conflictReloadBtn, conflictKeepBtn, conflictDiffBtn;

/// The bar tracks whichever tab owns the view: switching to a conflicted tab
/// shows it, switching away hides it, resolution removes it. A remote tab's
/// conflict is the save-conflict dialog (remoteSave.js CONFLICT_CHOICES):
/// the host moved on, so the choices read keep mine / take theirs / diff.
function paintConflict() {
  if (!conflictEl) return;
  const tab = conflictTab();
  conflictEl.hidden = !tab?.conflict;
  if (!tab?.conflict) return;
  // A drawing's conflict is always the local one: its save checks the file
  // itself (drawingDoc.js) rather than going through the remote saver.
  const remote = !!tab.conn && tab.kind === "file";
  conflictTextEl.textContent = remote
    ? saveStatusText({ status: "conflict" }, hostName(tab.conn))
    : "File changed on disk — you have unsaved edits.";
  if (remote) {
    // The dialog's choices, in its order: keep mine, take theirs, diff.
    const btn = { keep_mine: conflictKeepBtn, take_theirs: conflictReloadBtn, diff: conflictDiffBtn };
    for (const { id, label } of CONFLICT_CHOICES) {
      btn[id].textContent = label;
      conflictEl.appendChild(btn[id]);
    }
  } else {
    conflictReloadBtn.textContent = "Reload from disk (discard my edits)";
    conflictKeepBtn.textContent = "Keep mine (overwrite)";
    conflictEl.append(conflictReloadBtn, conflictKeepBtn, conflictDiffBtn);
  }
  conflictDiffBtn.hidden = !remote;
}

/// The tab the conflict bar speaks for: the buffer in the view, or the
/// drawing in front.
const conflictTab = () => core.viewTab ?? (isDrawing(core.activeTab) ? core.activeTab : null);

/// The user picked a side for the conflicted buffer in the view.
/// keep=false — "Reload from disk": the buffer takes the disk's version.
/// keep=true — "Keep mine": the buffer force-writes over the disk's version
/// (the own-write window keeps that write's echo from re-flagging).
async function resolveConflict(keep) {
  const g = G;
  const tab = conflictTab();
  if (!tab?.conflict) return;
  if (isDrawing(tab)) return resolveDrawingConflict(tab, keep);
  if (tab.conn) return resolveRemoteConflict(tab, keep ? "keep_mine" : "take_theirs");
  core.clearConflict(tab);
  paintConflict();
  if (keep) await core.saveNow({ force: true });
  else await reloadFromDisk({ discard: true });
  useGroup(g);
  renderTabs();
}

/// The save-conflict dialog's choice for a remote tab (remoteSave.js).
/// keep_mine writes the buffer over exactly the version the conflict
/// reported (a further change is another conflict, never an overwrite);
/// take_theirs replaces the buffer with the host's text; diff opens both
/// sides in a diff tab and changes nothing.
///
/// Keep mine writes the text as it was when clicked; anything typed while the
/// host answered stays unsaved (the tab dirty, the autosave and the backup
/// rescheduled), since the conflict refused every autosave in the meantime.
async function resolveRemoteConflict(tab, choice) {
  const g = G;
  const mine = view.state.doc.toString();
  const host = hostName(tab.conn);
  let r;
  try {
    r = await remoteSaver.resolve(tab.path, tab.conn, choice, mine);
  } catch (e) {
    toast(`Couldn't reach ${host}: ${e}`, "err");
    return;
  }
  useGroup(g);
  if (r.status === "diff") {
    const name = tab.path.split("/").pop();
    await openDiffInEditor(`${name} — ${host} → yours`, conflictDiffText(r.theirs, r.mine));
    return;
  }
  if (core.viewTab !== tab) return; // the pane moved on while we talked to the host
  if (r.status === "conflict") {
    setStatus(saveStatusText(r, host), "err");
    return;
  }
  const text = r.status === "replaced" ? r.text : mine;
  core.clearConflict(tab);
  if (r.status === "replaced") {
    replaceBuffer(text, { selection: { anchor: Math.min(view.state.selection.main.head, text.length) } });
  }
  lastSavedDoc = text;
  tab.lastSaved = text;
  tab.dirty = view.state.doc.toString() !== text;
  if (tab.dirty) {
    scheduleBackup(tab);
    core.scheduleSave();
  }
  paintConflict();
  renderTabs();
  setStatus(tab.dirty ? "editing…" : "saved", tab.dirty ? "" : "saved");
}

// --- Remote buffers: local backup, re-check, restore ---
// A dirty remote buffer is copied to localStorage (remoteBackup.js) a beat
// after each edit, so neither a dropped link nor quitting the app loses it;
// on reconnect every unsaved remote buffer is re-read (never written) and the
// ones that changed on the host are flagged; and a workspace that opens with
// backups left over puts them back into their tabs, unsaved, still carrying
// the base hash they were loaded at.

const BACKUP_MS = 300;
const backupTimers = new Map(); // tab -> timer
let replacingBuffer = false; // replaceBuffer's own dispatch: no save, no backup
let restoringBatch = false; // restoreRemoteBuffers is opening: it says so once

/// Replace the whole buffer in the view with `text` the file already holds
/// (the host's version, a reload from disk): not an edit, so it schedules no
/// save and no backup. `spec` adds the selection and scrolling.
function replaceBuffer(text, spec = {}) {
  replacingBuffer = true;
  try {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, ...spec });
  } finally {
    replacingBuffer = false;
  }
}

/// A remote file just read for `tab` that has a pending backup (remoteSave.js
/// `open` tracked it dirty at the backup's base): put the backed-up text into
/// the fresh state, unsaved. The loaded host text stays the tab's last-saved
/// text, so nothing is written until the user saves — and that save is still
/// conflict-checked against the base the edits were made on.
function putBackBackup(tab) {
  if (remoteSaver.state(tab.path, tab.conn) !== "dirty") return;
  const kept = remoteBackups.get(tab.conn, tab.path);
  if (!kept) return;
  const doc = tab.state.doc;
  tab.state = tab.state.update({ changes: { from: 0, to: doc.length, insert: kept.text } }).state;
  tab.dirty = true;
  renderTabs();
  if (!restoringBatch) {
    toast(`Restored unsaved edits to ${tab.path.split("/").pop()} on ${hostName(tab.conn)} — save to write them`, "info");
  }
}

function scheduleBackup(tab) {
  clearTimeout(backupTimers.get(tab));
  backupTimers.set(tab, setTimeout(() => {
    backupTimers.delete(tab);
    backupNow(tab);
  }, BACKUP_MS));
}

/// Hand `tab`'s text to the saver's backup: the live buffer while the tab
/// owns the view, else the state it was stashed with when it lost it.
function backupNow(tab) {
  const live = groups.find((g) => g.core.viewTab === tab);
  const text = live && viewOf(live) ? viewOf(live).state.doc.toString() : tab.state?.doc.toString();
  if (text != null) remoteSaver.edit(tab.path, tab.conn, text);
}

/// Run `tab`'s pending backup now rather than when its timer fires. Called
/// before the view is taken from a tab without stashing its buffer back (a
/// workspace switch, a closed tab): the timer would then find only the text
/// the tab was opened (or last left) with, and backing that up — or, when it
/// matches the host, dropping the backup as clean — loses the latest edits.
function flushBackup(tab) {
  const timer = backupTimers.get(tab);
  if (timer === undefined) return;
  clearTimeout(timer);
  backupTimers.delete(tab);
  backupNow(tab);
}

/// A remote workspace is back: re-check its unsaved buffers against the host
/// and flag the ones that changed there, then — for the workspace on screen —
/// put back the backups no tab holds yet (a launch while the host was
/// unreachable couldn't open them). Nothing is saved until the user saves.
async function remoteReconnected(conn) {
  await recheckRemoteBuffers(conn);
  if (activeRoot && remoteKey(activeConn()) === remoteKey(conn)) await restoreRemoteBuffers(conn, activeRoot);
}

async function recheckRemoteBuffers(conn) {
  const key = remoteKey(conn);
  let results;
  try {
    results = await remoteSaver.recheck(conn);
  } catch {
    return;
  }
  for (const r of results) {
    if (!r.changed) continue;
    const tab = tabs.find((t) => t.kind === "file" && t.path === r.path && t.conn && remoteKey(t.conn) === key);
    if (!tab) continue;
    const live = liveGroupOf(tab);
    inGroup(live ?? G, () => {
      core.markConflict(tab);
      if (tab === core.viewTab) setStatus(saveStatusText({ status: "conflict" }, hostName(conn)), "err");
    });
  }
  for (const g of groups) inGroup(g, () => paintConflict());
}

/// Put back the unsaved buffers a previous session (or a dead link) left for
/// the workspace at `root` on `conn`: each opens in its tab, and the open
/// itself puts the backed-up text in, unsaved, at its original base hash
/// (putBackBackup), so the save the user eventually makes is still
/// conflict-checked. The file that was in front before comes back to the
/// front afterwards: the restored tabs open behind it. A file the host can't
/// serve right now keeps its backup for next time, tracked so the re-check
/// after a reconnect covers it; one the host says it no longer has asks
/// whether to drop the edits (offerDiscard). A file already loaded in a tab
/// (a restore on reconnect, next to live buffers) is left alone: its buffer
/// is newer than its backup.
async function restoreRemoteBuffers(conn, root) {
  const key = remoteKey(conn);
  const loaded = (path) => tabs.some((t) =>
    t.kind === "file" && t.path === path && (liveGroupOf(t) || t.state) && remoteKey(t.conn) === key);
  const left = remoteSaver.restore(conn, root).filter((b) => !loaded(b.path));
  if (!left.length) return;
  useGroup(F);
  const front = core.activeTab;
  let restored = 0;
  restoringBatch = true;
  try {
    for (const b of left) {
      if (activeRoot !== root) return; // switched away mid-restore
      await openInEditor(b.path);
      const tab = anyTab(b.path);
      if (tab && liveGroupOf(tab) && tab.dirty) restored++;
      else if (tab && !tab.state && missingOnHost(tab.loadError)) offerDiscard(tab, conn);
    }
  } finally {
    restoringBatch = false;
  }
  if (activeRoot !== root) return;
  if (front && tabs.includes(front)) await activateTab(front);
  if (!restored) return;
  toast(
    `Restored ${restored} unsaved file${restored === 1 ? "" : "s"} on ${hostName(conn)} — save to write ${restored === 1 ? "it" : "them"}`,
    "info",
  );
}

/// A restored backup of a file the host no longer has: say so, and offer to
/// drop the edits (and the tab that can't show them). Left alone, they stay —
/// the file may yet come back, so nothing goes without the user's word. The
/// offer outlasts the popup: the bell's entry still discards on a click.
function offerDiscard(tab, conn) {
  const name = tab.path.split("/").pop();
  notify({
    cat: "info",
    key: `orphan:${remoteKey(conn)}:${tab.path}`,
    text: `${name} is gone from ${hostName(conn)} — your unsaved edits to it are kept here`,
    ms: 10_000,
    action: {
      label: "Discard",
      run: () => {
        remoteSaver.discard(tab.path, conn);
        if (tabs.includes(tab)) closeEditorTab(tab.id);
      },
    },
  });
}

/// Whether a tab's file is on this machine. A tab's conn is bound when it
/// first loads, and `null` there means local (a scratch tab in a host's
/// workspace is pinned so); only a tab never loaded yet (`undefined`) is
/// the active workspace's.
const tabConn = (t) => (t.conn === undefined ? activeConn() : t.conn);
const isLocalTab = (t) => tabConn(t) == null;

/// A file tab closed (or the pane emptied): close its document on the
/// language servers its requests opened it on, so a host's conch-server stops
/// holding it for a restarted daemon. A tab never loaded made no requests.
function closeLspDoc(t) {
  if (t.kind === "file" && t.conn !== undefined) lspClose(t.path, t.conn);
}

/// Watch the open local files for outside changes. The set names its conn
/// (this machine), so the backend never takes these paths to the host the
/// tree is on. A host's open files aren't watched yet: its conch-server could
/// (`fs_watch_files` naming that host's conn), but the backend keeps one
/// open-file set per window and this local one holds it, so remote buffers
/// still get no outside-change notice.
function syncFileWatch() {
  const paths = tabs.filter((t) => (t.kind === "file" || isDrawing(t)) && isLocalTab(t)).map((t) => t.path);
  invoke("fs_watch_files", { paths, conn: null }).catch(() => {});
}

// Focus the editor (called by the view toggle when Editor becomes active).
// Rows other modules add to the path-bar menu. A registry rather than an
// import: editorTerminalUi.js reaches terminals.js and tree.js, which want
// xterm and the sidebar on load, and editor.js is imported by tests that
// have neither. main.js's initEditorTerminal registers after the DOM exists.
const pathMenuExtras = [];
export const addPathMenuRows = (rows) => pathMenuExtras.push(rows);

/// What the editor→terminal bridge (editorTerminalUi.js) needs of the tab in
/// front: its path, the host it lives on, and — for a loaded text file — the
/// buffer, for the selection. Null when no tab has a path a shell could use.
export function editorContext() {
  useGroup(F);
  const tab = core.activeTab;
  if (!tab?.path) return null;
  const buffer = tab.kind === "file" && currentPath === tab.path ? view : null;
  return { path: tab.path, conn: tab.conn ?? activeConn(), view: buffer };
}

/// The file timeline's (⌘⌥Y, localHistoryUi.js) handle on the file in front:
/// its path and host, the live buffer's text, and `apply`, which puts a
/// restored version into the buffer as one undoable change and saves it at
/// once. Null without a loaded, editable text file in front.
export function historyTarget() {
  useGroup(F);
  const g = G;
  const tab = core.activeTab;
  if (!tab || tab.kind !== "file" || !view || currentPath !== tab.path || tab.truncated) return null;
  const inFront = () => inGroup(g, () => core.viewTab === tab && currentPath === tab.path);
  return {
    path: tab.path,
    conn: tab.conn ?? activeConn() ?? null,
    text: () => (inFront() ? viewOf(g).state.doc.toString() : null),
    apply: async (text) => {
      if (!inFront()) return false;
      useGroup(g);
      // Only the span that differs is replaced, so the caret and the undo
      // step stay where the change is.
      const cur = view.state.doc.toString();
      let a = 0;
      while (a < cur.length && a < text.length && cur[a] === text[a]) a++;
      let b = 0;
      while (b < cur.length - a && b < text.length - a && cur[cur.length - 1 - b] === text[text.length - 1 - b]) b++;
      view.dispatch({
        changes: { from: a, to: cur.length - b, insert: text.slice(a, text.length - b) },
        selection: { anchor: a },
        scrollIntoView: true,
        userEvent: "input.restore",
      });
      await core.saveNow();
      return true;
    },
  };
}

/// File ▸ Save (⌘S from the menu bar): what the buffer's own Mod-s does.
export function saveActiveFile() {
  useGroup(F);
  if (core.activeTab?.kind === "view") {
    core.activeTab.save?.();
    return;
  }
  if (isDrawing(core.activeTab)) {
    if (drawingLive?.tab === core.activeTab) drawingLive.save();
    return;
  }
  if (view) core.saveNow({ format: true });
}

export function focusEditor() {
  useGroup(F);
  if (view) view.focus();
}

// The live view of the group last used, or null before the first open — the
// command palette runs editorKeymap.js's commands against it
// (commandPalette.js).
export const activeEditorView = () => (F ? viewOf(F) : view);

// Empty the pane: nothing is open. Tabs, buffer, header and status all reset
// so nothing from the previous workspace lingers.
function clearEditor() {
  // Pending backups read the live buffer, which is about to go.
  for (const tab of [...backupTimers.keys()]) flushBackup(tab);
  for (const g of groups) inGroup(g, () => clearGroupView());
  tabs.forEach(closeLspDoc);
  tabs.length = 0;
  renderTabs();
  syncFileWatch(); // nothing open, nothing watched
  blameCache.clear();
  closeColorPicker();
}

/// Empty the current group: no tab in its view, nothing in its header.
function clearGroupView() {
  core.reset(); // outstanding loads/saves must not touch the fresh pane
  previewToken++; // ditto an in-flight preview read
  disposePreview();
  if (previewEl) previewEl.textContent = "";
  viewHostEl?.replaceChildren();
  currentPath = null;
  lastSavedDoc = "";
  gitGutter.clear();
  paintConflict();
  paintBlame(null, null);
  if (lfsEl) lfsEl.hidden = true;
  hideLspHint();
  lspUi.refresh();
  sticky.clear();
  paintRenderToggle(); // no tab in front: the toggle has nothing to flip
  setViewActions(); // and no view in the pane to contribute any
  if (!view) return; // nothing was ever opened
  showPane("editor");
  pathEl.textContent = "";
  pathEl.title = "";
  setStatus("no file open", "");
  replaceBuffer("");
}

// Follow the active workspace: each anchor remembers its own open file, so a
// switch flushes any pending save, then swaps in that workspace's file (or an
// empty pane). The initial emit from initAnchors doubles as launch restore —
// the pane may be hidden; the buffer loads regardless so it's ready when shown.
let activeRoot; // undefined until the first emit, so launch always restores

async function followWorkspace(anchor) {
  const key = anchor?.path ?? "";
  if (key === activeRoot) return; // re-render (add/remove), not a switch
  activeRoot = key;
  // The trail is per-workspace: going "back" into the previous anchor's files
  // (possibly on another host) is not what back means.
  navTrail.length = 0;
  navAt = -1;
  paintNav();
  // Flush the leaving buffer's autosave (and wait out an in-flight write).
  // The save is keyed to the conn its tab was opened under, so it lands on
  // the old anchor's host even though the switch has already happened.
  await Promise.all(groups.map((g) => g.core.flushSave()));
  await Promise.all(groups.map((g) => inGroup(g, () => flushDrawing())));
  useGroup(F);
  if (key !== activeRoot) return; // switched again while the save flushed
  const remembered = rememberedFor(key);
  // View tabs (a multibuffer) belong to the workspace they were opened in
  // (tab.root) and hold edits nowhere else, so they're parked rather than
  // dropped, and come back with it.
  for (const t of tabs) {
    if (t.kind !== "view") continue;
    parkedViews.set(t.root, [...(parkedViews.get(t.root) ?? []), t]);
  }
  clearEditor(); // the previous workspace's tabs don't come along
  tabsRoot = key;
  // The tabs that were open (see "Per-workspace open-file memory"): the
  // saved list when there is one, else the legacy front file alone.
  const saved = getUiState().editorOpen?.[key];
  const open = Array.isArray(saved)
    ? saved.filter((p) => typeof p === "string" && p)
    : remembered?.file ? [remembered.file] : [];
  if (open.length) {
    // Restore the whole tab set, but read only the file that was in front —
    // the rest load when they're first shown (activateTab).
    bufferRoot = key;
    const front = open.includes(remembered?.file) ? remembered.file : open[0];
    for (const path of open) tabs.push(makeTab(path));
    // finds its tab in place
    await openInEditor(front, front === remembered?.file ? remembered.cursor : undefined);
  }
  useGroup(F);
  const parked = parkedViews.get(key);
  if (parked?.length && activeRoot === key) {
    parkedViews.delete(key);
    tabs.push(...parked);
    if (!core.activeTab) await activateTab(parked[0]);
    else renderTabs();
  }
  if (anchor?.connection && activeRoot === key) await restoreRemoteBuffers(anchor.connection, key);
  // In the panels the editor shows exactly when it holds tabs (main.js).
  if (panelsEnabled() && activeRoot === key)
    window.dispatchEvent(new CustomEvent("panel-tabs", { detail: { name: "editor", count: tabs.length } }));
}

const parkedViews = new Map(); // workspace root -> its view tabs while away

// --- View tabs --------------------------------------------------------------
// A tab whose content is an element some other module owns — the search
// multibuffer (searchMulti.js), and #3's agent review after it. The pane
// shows `el` in #view-host while the tab is in front; the module keeps the
// tab's dirty flag and status text current through updateViewTab, and ⌘S /
// the menu's Save reach its `save`.
//
// spec: { key, title, tooltip?, el, save?(), onShow?(), onClose?(), root? }
// (`root` defaults to the active workspace; the tab is parked with it.)
// A tab with the same `key` is brought forward instead of opening another.

export async function openViewTab(spec) {
  let tab = tabs.find((t) => t.kind === "view" && t.key === spec.key);
  if (!tab) {
    tab = { id: `v${++tabSeq}`, kind: "view", dirty: false, root: activePath() ?? "", ...spec };
    tabs.push(tab);
  }
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  await activateTab(tab);
  return tab;
}

/// The view tab with `key`, if one is open in this workspace.
export const findViewTab = (key) => tabs.find((t) => t.kind === "view" && t.key === key) ?? null;

/// Repaint what the strip and the header show for a view tab: its dirty dot,
/// title, and (when it's in front) the status line.
export function updateViewTab(tab, { dirty, title, statusText, statusClass } = {}) {
  if (dirty !== undefined) tab.dirty = !!dirty;
  if (title !== undefined) tab.title = title;
  if (statusText !== undefined) tab.statusText = statusText;
  if (statusClass !== undefined) tab.statusClass = statusClass;
  renderTabs();
  const g = groups.find((x) => x.core.activeTab === tab);
  if (g) inGroup(g, () => {
    if (title !== undefined && pathEl) pathEl.textContent = tab.title;
    if (statusText !== undefined) setStatus(tab.statusText, tab.statusClass ?? "");
  });
}

export async function closeViewTab(tab) {
  if (tabs.includes(tab)) await closeEditorTab(tab.id);
}

/// A file's text as the editor sees it: its open buffer when it has one (the
/// unsaved edits are the truth there), else the file on `conn`'s host. The
/// read half of rewriteFileText — a multibuffer cut from this text writes
/// back through that function and agrees with it on what "current" is.
export async function readFileText(path, conn) {
  const tab = fileTab(path);
  const live = tab && liveGroupOf(tab);
  if (live && viewOf(live)) return viewOf(live).state.doc.toString();
  if (tab?.state) return tab.state.doc.toString();
  return invoke("fs_read_text", { path, conn });
}

// --- Quit and background flush (quitFlush.js) ------------------------------

/// Write every pending autosave and drawing save now, wait out the writes in
/// flight, and hand remote buffers' pending backups to the saver. What the
/// app quitting (or a phone backgrounding the app) needs first.
export async function flushEditors() {
  for (const tab of [...backupTimers.keys()]) flushBackup(tab);
  await Promise.all(groups.map((g) => g.core.flushSave()));
  await Promise.all(groups.map((g) => inGroup(g, () => flushDrawing())));
}

/// Local file tabs holding edits that are on no disk: a save that failed, or
/// a conflict (the file changed under unsaved edits, autosave paused). A
/// remote tab's unsaved text is kept by the saver's backup, so it isn't one.
export function unsavedLocalTabs() {
  return tabs.filter((t) => t.kind === "file" && !t.conn && (t.dirty || t.conflict));
}

/// The quit prompt's Save: write each tab's buffer over its file (a
/// conflicted one too — the user chose theirs over the disk's). Returns the
/// tabs still unsaved afterwards (a write that failed again).
export async function saveTabsForQuit(list) {
  for (const tab of list) {
    const g = groups.find((x) => x.core.viewTab === tab);
    if (g) {
      useGroup(g);
      g.core.clearConflict(tab);
      await g.core.saveNow({ force: true });
      continue;
    }
    const text = tab.state?.doc.toString();
    if (text == null) continue;
    try {
      await invoke("fs_write_text", { path: tab.path, contents: text, conn: null });
      tab.lastSaved = text;
      tab.dirty = false;
      tab.conflict = false;
    } catch (e) {
      console.error("save before quit:", tab.path, e);
    }
  }
  renderTabs();
  return unsavedLocalTabs();
}

export function initEditor() {
  // The first group is the page's own #editor-pane; its untouched markup is
  // the template every other group is cloned from (see Editor groups).
  const pane = document.getElementById("editor-pane");
  paneTemplate = pane.cloneNode(true);
  for (const n of paneTemplate.querySelectorAll(".pane-tabs, .pane-grip")) n.remove();
  const first = makeGroup(pane);
  useGroup(first);
  F = first;
  // The header modules (lsp.js, lspUi.js, breadcrumbs.js, hintsUi.js) paint
  // into the group being worked on.
  setEdResolver((id) => (G ?? first).root.querySelector(`#${id}`));
  paintNav();
  // A tab chosen in a panel: its own group is where the user is now — set
  // before the activation's awaits, so focus() below lands there too.
  const groupOfId = (id) => {
    const tab = tabs.find((t) => t.id === id);
    return tab ? groupOfTab(tab) : F;
  };
  const onSelect = (id) => {
    const tab = tabs.find((t) => t.id === id);
    if (!tab) return;
    F = groupOfTab(tab);
    activateTab(tab);
  };
  strip = panelsEnabled()
    ? ownerStrip("editor", {
        onSelect,
        onClose: closeTabByUser,
        focus: (id) => {
          F = groupOfId(id) ?? F;
          focusEditor();
        },
        place: placeGroups,
      })
    : new TabStrip("editor-pane", { onSelect, onClose: closeTabByUser });
  // Swap buffers with the active workspace; the first emit restores on launch.
  onAnchorChange(followWorkspace);
  // Flush a pending save if the window is closing.
  window.addEventListener("beforeunload", () => {
    for (const g of groups) {
      g.core.flushSave();
      inGroup(g, () => flushDrawing());
    }
  });

  onRemoteReconnected(remoteReconnected);

  // External file changes for open buffers. Coalesced like the tree's watcher
  // — git checkouts and saves land in bursts — then each touched open tab
  // runs through the core's decision. Reloads only ever target the buffer in
  // the view ("reload" implies tab === viewTab); background tabs just drop
  // their cached state and re-read when they next come forward.
  let pendingChanged = new Set();
  let changedTimer = null;
  listen("fs://file-changed", (e) => {
    for (const p of e.payload?.paths ?? []) pendingChanged.add(p);
    changedTimer ??= setTimeout(() => {
      changedTimer = null;
      const paths = pendingChanged;
      pendingChanged = new Set();
      for (const path of paths) {
        // A drawing: the same decision, made by its drawingDoc. A clean one in
        // front reloads in place; one in the background reads the file when
        // it next comes forward anyway.
        const drawing = tabs.find((t) => isDrawing(t) && t.path === path);
        if (drawing?.drawing && isLocalTab(drawing)) {
          const decision = drawing.drawing.external();
          const live = liveGroupOf(drawing);
          if (decision === "reload" && live) reloadDrawing(drawing);
          else if (decision === "conflict" && live) inGroup(live, () => paintConflict());
          continue;
        }
        const tab = fileTab(path);
        if (!tab || !isLocalTab(tab)) continue;
        // The decision belongs to the group whose view holds the buffer, if
        // any; a background tab's is the same from any group.
        inGroup(liveGroupOf(tab) ?? G, () => {
          const decision = core.externalChange(tab);
          if (decision === "reload") reloadFromDisk();
          else if (decision === "refresh") { tab.state = null; tab.scrollTop = 0; }
          else if (decision === "conflict") {
            paintConflict();
            if (tab === core.viewTab)
              setStatus("changed on disk — reload or keep your edits", "err");
          }
        });
      }
    }, 150);
  });

  // A server-initiated workspace/applyEdit, forwarded by src-tauri/src/lsp.rs.
  // This is how a command-only code action delivers its changes: the reply to
  // executeCommand carries nothing, and the edit arrives out of band. It's
  // the same applier the action's own `edit` goes through — including the
  // open-buffer-vs-disk rule, which is the part that must not be duplicated.
  // A host's conch-server names the host the edit is for, so it lands there
  // even when another workspace has come to the front since.
  listen("lsp://apply-edit", (e) => {
    if (!e.payload) return;
    const { edit, conn } = editOrigin(e.payload, activeConn());
    applyWorkspaceEdit(edit, "code action", conn);
  });

  // Git snapshots (#61/#65): the status service pushes one per watched root
  // on change (tree.js owns the watch). Badges repaint on every event; the
  // gutter re-diffs (debounced 200ms) whenever the event's root contains the
  // open file — including when the file just *left* the changeset, which is
  // how the bars clear after a commit or discard.
  listen("git://status", (e) => {
    const { root, snapshot } = e.payload ?? {};
    if (!root) return;
    // A git failure must not read as "clean" — keep the last-good entries,
    // the same choice tree.js makes for its badges.
    if (snapshot?.error) return;
    gitRoots.set(root, new Map((snapshot?.entries ?? []).map((en) => [en.path, en])));
    gitAccessOf.set(root, snapAccess(snapshot));
    renderTabs();
    useGroup(F); // the gutter and blame below follow the group in use
    if (currentPath && currentPath.startsWith(root + "/")) gitGutter.schedule();
    // Live diff tabs (#62): refetch any whose file's entry moved in this
    // snapshot — including entries that vanished (committed/discarded).
    const entries = gitRoots.get(root);
    for (const t of tabs) {
      if (t.kind !== "diff" || !t.meta?.live || t.meta.root !== root) continue;
      const fp = JSON.stringify(entries.get(t.meta.file) ?? null);
      if (fp === t.meta.fp) continue;
      t.meta.fp = fp;
      refreshDiffTab(t);
    }
    // Blame (#60): the repo moved; cached lines for it are stale.
    blameGen.set(root, (blameGen.get(root) ?? 0) + 1);
    if (currentPath && currentPath.startsWith(root + "/")) scheduleBlame(true);
  });

  paintRenderToggle();

  // ⌘⌥M, announced by editorKeymap.js because that table holds no editor. The
  // rendered document has no button — see showMarkdownPreview — so this is the
  // whole of its user interface, in both directions.
  window.addEventListener("editor-show-markdown", () => showMarkdownPreview());

  const paintToggles = () => {
    for (const g of groups) {
      g.els.wrapBtn.classList.toggle("on", wrapEnabled());
      setPressed(g.els.wrapBtn, wrapEnabled());
    }
  };
  paintToggles();

  onSettingsChange((changed) => {
    if ("editorWrap" in changed) paintToggles();
    // ⌘⌥L writes the preference and this paints it — the same split the wrap
    // button uses, so the chord and a future settings row can't disagree.
    if ("editorProseLineNumbers" in changed) paintProseLineNumbers();
    // Every group's view, not just the one in use.
    for (const g of groups) inGroup(g, () => {
      if (!view) return;
      if ("editorWrap" in changed) {
        view.dispatch({
          effects: wrapCompartment.reconfigure(wrapEnabled() ? EditorView.lineWrapping : []),
        });
      }
      if ("editorTabSize" in changed) {
        view.dispatch({ effects: indentCompartment.reconfigure(indentExt()) });
      }
      if ("editorMinimap" in changed && !view.state.readOnly) {
        view.dispatch({ effects: minimapCompartment.reconfigure(minimapExt(viewIsProse())) });
      }
      if ("editorKeymap" in changed) {
        view.dispatch({ effects: presetCompartment.reconfigure(presetExt()) });
      }
    });
    useGroup(F);
    if (!view) return;
    if ("editorGitGutter" in changed) gitGutter.applySetting();
    // Sticky headers depend on both: the indent width is how their nesting is
    // measured, and wrapping moves every line they sit above.
    if ("editorSticky" in changed || "editorTabSize" in changed || "editorWrap" in changed) {
      if (getSetting("editorSticky")) sticky.refresh();
      else sticky.clear();
    }
    if ("editorBreadcrumbs" in changed) symbolNav.refresh(); // paints or hides per the new value
  });
}


