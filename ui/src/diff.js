// Line-level diff rendering: the shared renderer behind the editor's diff
// tabs and the git pane's hunks. Red/green lines, optional
// per-hunk bars with actions, and word-level highlighting inside a line.
import { div, el } from "./dom.js";
import {
  parseUnifiedDiff,
  buildHunkPatch,
  pairChanges,
  wordDiffParts,
} from "./gitHunks.js";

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

// Hunk-structured rendering for live git file diffs (#62): each hunk gets a
// header bar carrying the @@ line plus per-hunk action buttons (Stage hunk /
// Unstage hunk), and paired changed lines get intra-line word-diff shading.
// `actions` is [{ label, title, danger?, run(patch) }]; each button hands its
// action the minimal patch (file headers + that hunk) that git_stage_hunk /
// git_unstage_hunk applies. Same .diff classes as everything else here.
export function renderHunkDiff(container, text, { actions = [] } = {}) {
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
      for (const [i, line] of hunk.lines.entries()) {
        if (line.startsWith("\\")) continue; // "\ No newline at end of file"
        const kind = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "ctx";
        wrap.appendChild(diffLine(kind, line === "" ? "" : line.slice(1), parts.get(i)));
      }
    }
  }
  container.appendChild(wrap);
}

