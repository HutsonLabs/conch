// Line-level diff rendering for Edit / MultiEdit / Write tool calls, so the
// chat shows *what changed* (red/green) instead of a raw JSON blob.
import { div, el } from "./dom.js";
import { asButton } from "./a11y.js";
import {
  parseUnifiedDiff,
  buildHunkPatch,
  pairChanges,
  wordDiffParts,
  hunkSegments,
} from "./gitHunks.js";

const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
export const isEditTool = (name) => EDIT_TOOLS.has(name);

const MAX_DP = 600; // above this many lines, skip LCS and show a plain block
const MAX_ROWS = 90; // cap rendered rows per diff

// Longest-common-subsequence line diff → ops of ["ctx"|"add"|"del", line].
function lcsDiff(a, b) {
  const n = a.length,
    m = b.length;
  if (n > MAX_DP || m > MAX_DP) {
    return [...a.map((l) => ["del", l]), ...b.map((l) => ["add", l])];
  }
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] =
        a[i] === b[j]
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const ops = [];
  let i = 0,
    j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push(["ctx", a[i]]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push(["del", a[i++]]);
    } else {
      ops.push(["add", b[j++]]);
    }
  }
  while (i < n) ops.push(["del", a[i++]]);
  while (j < m) ops.push(["add", b[j++]]);
  return ops;
}

const lines = (s) => String(s ?? "").split("\n");

function opsFor(name, input) {
  if (name === "Write") {
    // No prior content available; show the written content as additions.
    return lines(input.content).map((l) => ["add", l]);
  }
  if (name === "NotebookEdit") {
    return lines(input.new_source).map((l) => ["add", l]);
  }
  if (name === "MultiEdit" && Array.isArray(input.edits)) {
    const ops = [];
    input.edits.forEach((e, k) => {
      if (k) ops.push(["gap", ""]);
      ops.push(...lcsDiff(lines(e.old_string), lines(e.new_string)));
    });
    return ops;
  }
  // Edit
  return lcsDiff(lines(input.old_string), lines(input.new_string));
}

// Parse unified `git diff` text into the line ranges the editor's gutter
// change markers paint (#61). Pure — no DOM — so it's unit-testable.
//
// Returns { added, modified, deleted } in 1-based *new-file* line numbers:
//   added:    [{from, to}] — runs of `+` lines with no `-` lines beside them
//   modified: [{from, to}] — runs of `+` lines that replaced `-` lines
//   deleted:  [line]       — pure deletions; the gap sits *after* this line
//                            (0 means the deletion was at the top of the file)
// `\ No newline at end of file` markers are skipped; anything that isn't a
// hunk body line (diff --git headers between hunks, etc.) ends the hunk.
export function diffGutterRanges(text) {
  const out = { added: [], modified: [], deleted: [] };
  let inHunk = false;
  let newLine = 0; // next new-file line number the walk will land on
  let del = 0; // pending `-` lines not yet flushed
  let addFrom = 0, addCount = 0; // pending `+` run
  const flush = () => {
    if (addCount) {
      (del ? out.modified : out.added).push({ from: addFrom, to: addFrom + addCount - 1 });
    } else if (del) {
      out.deleted.push(newLine - 1); // gap after the last new-file line walked
    }
    del = 0;
    addCount = 0;
  };
  for (const line of String(text ?? "").split("\n")) {
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m) {
      flush();
      inHunk = true;
      newLine = parseInt(m[1], 10);
      // A pure-deletion hunk (`+c,0`) names the line *before* the gap, and no
      // body line will advance the walk — bump so flush lands the marker on c.
      if (m[2] === "0") newLine++;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("\\")) continue; // "\ No newline at end of file"
    if (line.startsWith("+")) {
      if (!addCount) addFrom = newLine;
      addCount++;
      newLine++;
    } else if (line.startsWith("-")) {
      del++;
    } else if (line.startsWith(" ") || line === "") {
      flush();
      newLine++;
    } else {
      flush();
      inHunk = false; // next file's headers, or trailing noise
    }
  }
  flush();
  return out;
}

// File-level metadata lines in `git diff` output — dropped when rendering,
// since the pane header already names the file.
const DIFF_NOISE = [
  "diff --git", "index ", "--- ", "+++ ", "new file", "deleted file",
  "old mode", "new mode", "similarity", "rename ", "copy ", "\\ No newline",
];

// Render raw unified `git diff` text into `container` (replacing its
// contents), reusing the same .diff classes as tool-call diffs. No row cap —
// this feeds the editor pane, which scrolls.
export function renderUnifiedDiff(container, text) {
  container.textContent = "";
  const wrap = div("diff");
  for (const line of String(text ?? "").split("\n")) {
    if (DIFF_NOISE.some((p) => line.startsWith(p))) continue;
    if (line.startsWith("@@")) {
      wrap.appendChild(div("dmore", line));
      continue;
    }
    const kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
    const prefix = kind === "add" ? "+ " : kind === "del" ? "- " : "  ";
    wrap.appendChild(div("dl " + kind, prefix + line.slice(1)));
  }
  container.appendChild(wrap);
}

/// One diff body line with optional intra-line shading: `parts` (from
/// wordDiffParts) shades the changed tokens; without it the line is plain.
function diffLine(kind, text, parts) {
  const prefix = kind === "add" ? "+ " : kind === "del" ? "- " : "  ";
  const row = div("dl " + kind);
  if (!parts) {
    row.textContent = prefix + text;
    return row;
  }
  row.appendChild(document.createTextNode(prefix));
  for (const seg of parts) {
    if (seg.changed) row.appendChild(el("span", "dw", seg.text));
    else row.appendChild(document.createTextNode(seg.text));
  }
  return row;
}

// One folded context run: click it and the lines it stands for take its place.
// The lines are built on demand — a diff whose context is never opened never
// pays for it — and the row removes itself, so the fold is one-way by design
// (nothing was hidden that the reader didn't ask to see again).
function ctxFoldRow(hunk, seg, parts) {
  const n = seg.to - seg.from;
  const row = el("button", "dfold", `⋯ ${n} unchanged line${n === 1 ? "" : "s"}`);
  row.addEventListener("click", (ev) => {
    ev.stopPropagation();
    const frag = document.createDocumentFragment();
    for (let k = seg.from; k < seg.to; k++) {
      const l = hunk.lines[k];
      if (l.startsWith("\\")) continue;
      frag.appendChild(diffLine("ctx", l === "" ? "" : l.slice(1), parts.get(k)));
    }
    row.replaceWith(frag);
  });
  return row;
}

// Hunk-structured rendering for live git file diffs (#62): each hunk gets a
// header bar carrying the @@ line plus per-hunk action buttons (Stage hunk /
// Unstage hunk), and paired changed lines get intra-line word-diff shading.
// `actions` is [{ label, title, danger?, run(patch) }]; each button hands its
// action the minimal patch (file headers + that hunk) that git_stage_hunk /
// git_unstage_hunk applies. Same .diff classes as everything else here.
//
// `collapsible` makes each hunk its own disclosure (open, but closable) and
// `foldContext` collapses the unchanged runs inside it — the shape a diff
// *arriving as a tool result* wants (resultFold.js), where the reader is
// scanning many hunks rather than reviewing one file. The git pane keeps the
// flat rendering it has always had.
export function renderHunkDiff(
  container,
  text,
  { actions = [], collapsible = false, foldContext = false } = {}
) {
  container.textContent = "";
  const wrap = div("diff");
  const files = parseUnifiedDiff(text);
  if (!files.some((f) => f.hunks.length)) {
    wrap.appendChild(div("dmore", "no changes"));
    container.appendChild(wrap);
    return;
  }
  const many = files.filter((f) => f.hunks.length).length > 1;
  for (const file of files) {
    if (!file.hunks.length) continue;
    if (many) {
      const target = file.header.find((l) => l.startsWith("+++ b/"))?.slice(6)
        ?? file.header.find((l) => l.startsWith("--- a/"))?.slice(6);
      if (target) wrap.appendChild(div("dfile", target));
    }
    for (const hunk of file.hunks) {
      const bar = div("dhunk");
      if (collapsible) bar.appendChild(el("span", "dcaret", "▸"));
      bar.appendChild(el("span", "dhunk-h", hunk.header));
      for (const a of actions) {
        const b = el("button", "dhunk-act" + (a.danger ? " danger" : ""), a.label);
        if (a.title) b.title = a.title;
        b.addEventListener("click", (ev) => {
          ev.stopPropagation();
          a.run(buildHunkPatch(file, hunk));
        });
        bar.appendChild(b);
      }
      wrap.appendChild(bar);
      // Word-diff shading for paired -/+ lines. TODO(#62): a "Discard hunk"
      // action needs a backend command that reverse-applies a patch to the
      // worktree; none exists yet, so the unstaged bar offers Stage only.
      const parts = new Map(); // line index -> {kind, parts}
      for (const [d, a] of pairChanges(hunk.lines)) {
        const wd = wordDiffParts(hunk.lines[d].slice(1), hunk.lines[a].slice(1));
        if (!wd) continue;
        parts.set(d, wd.del);
        parts.set(a, wd.add);
      }
      // Collapsible hunks get a body element to hide; the flat rendering keeps
      // appending straight into the wrap, so nothing about it changes.
      const host = collapsible ? div("dhunk-body open") : wrap;
      if (collapsible) {
        bar.classList.add("foldable", "open");
        bar.addEventListener("click", (ev) => {
          // Not on an action button — Stage hunk must not also close the hunk.
          if (ev.target.closest(".dhunk-act")) return;
          ev.stopPropagation();
          const open = host.classList.toggle("open");
          bar.classList.toggle("open", open);
          bar.setAttribute("aria-expanded", String(open));
        });
        asButton(bar, { expanded: true });
      }
      const segs = foldContext
        ? hunkSegments(hunk.lines)
        : hunk.lines.map((_, i) => ({ type: "line", index: i }));
      for (const seg of segs) {
        if (seg.type === "fold") {
          host.appendChild(ctxFoldRow(hunk, seg, parts));
          continue;
        }
        const line = hunk.lines[seg.index];
        if (line.startsWith("\\")) continue; // "\ No newline at end of file"
        const kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
        host.appendChild(diffLine(kind, line === "" ? "" : line.slice(1), parts.get(seg.index)));
      }
      if (collapsible) wrap.appendChild(host);
    }
  }
  container.appendChild(wrap);
}

// Render a diff for `input` into `container` (replacing its contents).
export function renderDiff(container, name, input) {
  container.textContent = "";
  const wrap = div("diff");
  if (input.file_path) wrap.appendChild(div("dfile", input.file_path));
  const ops = opsFor(name, input);
  let shown = 0;
  for (const [kind, text] of ops) {
    if (shown >= MAX_ROWS) {
      wrap.appendChild(div("dmore", `… ${ops.length - shown} more lines`));
      break;
    }
    if (kind === "gap") {
      wrap.appendChild(div("dmore", "⋯"));
      continue;
    }
    const prefix = kind === "add" ? "+ " : kind === "del" ? "- " : "  ";
    wrap.appendChild(div("dl " + kind, prefix + text));
    shown++;
  }
  container.appendChild(wrap);
}
