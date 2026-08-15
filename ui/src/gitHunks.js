// Pure helpers for hunk-level git operations (#62): parse unified diff text
// into per-file hunks, rebuild the minimal patch git apply needs for exactly
// one hunk, pair up adjacent -/+ runs, and compute an intra-line word diff
// (token LCS) for changed line pairs. No DOM, no invoke — unit-testable.

/// Parse unified `git diff` output into files and hunks.
/// Returns [{ header: [lines before the first @@], hunks: [{ header, lines }] }].
/// `lines` are the raw hunk body lines (" ", "+", "-", "\\" prefixes; a bare ""
/// is kept as empty context). Anything after a hunk that isn't a body line
/// starts the next file's header.
export function parseUnifiedDiff(text) {
  const files = [];
  let cur = null; // current file record
  let hunk = null;
  const raw = String(text ?? "").split("\n");
  if (raw.length && raw[raw.length - 1] === "") raw.pop(); // trailing newline artifact
  for (const line of raw) {
    if (line.startsWith("diff --git ")) {
      cur = { header: [line], hunks: [] };
      files.push(cur);
      hunk = null;
      continue;
    }
    if (line.startsWith("@@ ") || /^@@ -\d/.test(line)) {
      if (!cur) files.push((cur = { header: [], hunks: [] }));
      hunk = { header: line, lines: [] };
      cur.hunks.push(hunk);
      continue;
    }
    if (hunk) {
      if (
        line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")
        || line.startsWith("\\") || line === ""
      ) {
        hunk.lines.push(line);
        continue;
      }
      hunk = null; // header of the next file (diff --no-index output etc.)
    }
    if (!cur || cur.hunks.length) {
      // A non-body line after hunks began = next file without "diff --git".
      cur = { header: [line], hunks: [] };
      files.push(cur);
    } else {
      cur.header.push(line);
    }
  }
  // Drop trailing empty "context" lines a split artifact could leave behind —
  // real empty context arrives as " " (a single space), never "".
  for (const f of files) {
    for (const h of f.hunks) {
      while (h.lines.length && h.lines[h.lines.length - 1] === "") h.lines.pop();
    }
  }
  return files;
}

/// The minimal patch for one hunk: the file's headers plus that hunk, ending
/// with a newline (git apply requires it; the backend appends one if missing,
/// but the pure function should already be correct).
export function buildHunkPatch(file, hunk) {
  const headers = file.header.filter((l) => l !== "");
  return [...headers, hunk.header, ...hunk.lines].join("\n") + "\n";
}

/// Pair up the changed lines of one hunk for intra-line shading: a run of
/// consecutive "-" lines immediately followed by a run of "+" lines pairs
/// i-th deletion with i-th addition, for i < min(dels, adds).
/// Returns [[delLineIndex, addLineIndex], …] (indices into hunk.lines).
export function pairChanges(lines) {
  const pairs = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].startsWith("-")) {
      const dels = [];
      while (i < lines.length && lines[i].startsWith("-")) dels.push(i++);
      const adds = [];
      while (i < lines.length && lines[i].startsWith("+")) adds.push(i++);
      for (let k = 0; k < Math.min(dels.length, adds.length); k++) {
        pairs.push([dels[k], adds[k]]);
      }
    } else {
      i++;
    }
  }
  return pairs;
}

/// Which of a hunk's lines render up front, and which collapse behind a
/// "N unchanged lines" row. Returns segments in order:
///   { type: "line", index }        — render hunk.lines[index]
///   { type: "fold", from, to }     — hunk.lines[from…to) are context, folded
///
/// A context run keeps `pad` lines on each side that has a change to anchor to
/// — the top and bottom of the hunk keep nothing, since the hunk header
/// already says where we are and there is no change above/below to sit next
/// to. A run that wouldn't save at least one line is left alone: swapping two
/// unchanged lines for a "1 unchanged line" row is worse than showing them.
/// Pure, so the folding rule is pinned by tests rather than by the eye.
export function hunkSegments(lines, pad = 2) {
  const isCtx = (l) => !(l.startsWith("+") || l.startsWith("-"));
  const out = [];
  let i = 0;
  while (i < lines.length) {
    if (!isCtx(lines[i])) {
      out.push({ type: "line", index: i++ });
      continue;
    }
    let j = i;
    while (j < lines.length && isCtx(lines[j])) j++;
    const lead = i === 0 ? 0 : pad;
    const tail = j === lines.length ? 0 : pad;
    if (j - i <= lead + tail + 1) {
      for (let k = i; k < j; k++) out.push({ type: "line", index: k });
    } else {
      for (let k = i; k < i + lead; k++) out.push({ type: "line", index: k });
      out.push({ type: "fold", from: i + lead, to: j - tail });
      for (let k = j - tail; k < j; k++) out.push({ type: "line", index: k });
    }
    i = j;
  }
  return out;
}

/// Tokenize for the word diff: identifier runs, whitespace runs, punctuation
/// runs — so "foo.bar" diffs at the name level, not per character.
export function wordTokens(s) {
  return s.match(/[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_]+/g) ?? [];
}

const WORD_DIFF_CAP = 500; // chars; past this the LCS isn't worth the DP

/// Intra-line word diff between a deleted line and its paired added line
/// (both without their -/+ prefix). Returns { del, add } where each side is
/// [{ text, changed }] segments in order — or null when the lines are too
/// long, or share nothing (full-line shading already says it all).
export function wordDiffParts(oldLine, newLine, cap = WORD_DIFF_CAP) {
  if (oldLine.length > cap || newLine.length > cap) return null;
  const a = wordTokens(oldLine);
  const b = wordTokens(newLine);
  const n = a.length, m = b.length;
  if (!n || !m) return null;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  // No non-whitespace token in common → shading the whole line adds nothing.
  if (!dp[0][0] || !hasCommonSubstance(a, b, dp)) return null;
  const del = [], add = [];
  const push = (arr, text, changed) => {
    const last = arr[arr.length - 1];
    if (last && last.changed === changed) last.text += text;
    else arr.push({ text, changed });
  };
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      push(del, a[i], false);
      push(add, b[j], false);
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      push(del, a[i++], true);
    } else {
      push(add, b[j++], true);
    }
  }
  while (i < n) push(del, a[i++], true);
  while (j < m) push(add, b[j++], true);
  return { del, add };
}

/// The LCS walk can "share" nothing but whitespace; that's not commonality
/// worth shading around.
function hasCommonSubstance(a, b, dp) {
  let i = 0, j = 0;
  const n = a.length, m = b.length;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      if (a[i].trim()) return true;
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  return false;
}
