// Line-level diff rendering for Edit / MultiEdit / Write tool calls, so the
// chat shows *what changed* (red/green) instead of a raw JSON blob.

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

// Render a diff for `input` into `container` (replacing its contents).
export function renderDiff(container, name, input) {
  container.textContent = "";
  const wrap = document.createElement("div");
  wrap.className = "diff";
  if (input.file_path) {
    const f = document.createElement("div");
    f.className = "dfile";
    f.textContent = input.file_path;
    wrap.appendChild(f);
  }
  const ops = opsFor(name, input);
  let shown = 0;
  for (const [kind, text] of ops) {
    if (shown >= MAX_ROWS) {
      const more = document.createElement("div");
      more.className = "dmore";
      more.textContent = `… ${ops.length - shown} more lines`;
      wrap.appendChild(more);
      break;
    }
    if (kind === "gap") {
      const g = document.createElement("div");
      g.className = "dmore";
      g.textContent = "⋯";
      wrap.appendChild(g);
      continue;
    }
    const row = document.createElement("div");
    row.className = "dl " + kind;
    const prefix = kind === "add" ? "+ " : kind === "del" ? "- " : "  ";
    row.textContent = prefix + text;
    wrap.appendChild(row);
    shown++;
  }
  container.appendChild(wrap);
}
