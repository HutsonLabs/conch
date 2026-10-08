// Pure half of the file timeline (⌘⌥Y, improvement #6): the line diff between
// two versions of a file as unified-diff text (what diff.js renders, word
// shading included), putting one hunk of an older version back into the
// current text, and how the backend's history entries read in the list —
// grouped by day, labelled by who made them. No DOM, no invoke —
// localHistoryUi.js paints and talks to the backend.
//
// Entry shape (hut_core::history::Entry, camelCase):
//   { ts, path, hash, size, origin: "saved"|"external"|"agent"|"restore",
//     added, deleted, agent?, turn?, summary?, from?, run? }

/// A diff past this many edits is shown as one replacement: the Myers walk
/// is O((N+M)·D) and a rewritten file says nothing more line by line.
const MAX_EDITS = 2000;

/// Text → lines, and whether it ended in a newline. "" is no lines at all.
export function splitLines(text) {
  const s = String(text ?? "");
  if (s === "") return { lines: [], eol: false };
  const lines = s.split("\n");
  const eol = lines[lines.length - 1] === "";
  if (eol) lines.pop();
  return { lines, eol };
}

export const joinLines = (lines, eol) => (lines.length ? lines.join("\n") + (eol ? "\n" : "") : "");

/// The shortest edit script from `a` to `b` (arrays of lines), as ops
/// [{ op: "eq"|"del"|"add", line }]. Common head and tail are matched first;
/// the middle is Myers' greedy walk, and past MAX_EDITS the middle is one
/// delete-all / add-all.
export function diffLines(a, b) {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head
    && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const A = a.slice(head, a.length - tail);
  const B = b.slice(head, b.length - tail);
  const ops = a.slice(0, head).map((line) => ({ op: "eq", line }));
  ops.push(...myers(A, B));
  ops.push(...a.slice(a.length - tail).map((line) => ({ op: "eq", line })));
  return ops;
}

function myers(A, B) {
  const N = A.length, M = B.length;
  const replaceAll = () => [
    ...A.map((line) => ({ op: "del", line })),
    ...B.map((line) => ({ op: "add", line })),
  ];
  if (!N || !M) return replaceAll();
  const max = Math.min(N + M, MAX_EDITS);
  const off = max + 1;
  let v = new Int32Array(2 * max + 3);
  const trace = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])
        ? v[off + k + 1]
        : v[off + k - 1] + 1;
      let y = x - k;
      while (x < N && y < M && A[x] === B[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= N && y >= M) return backtrack(trace, v, A, B, d, off);
    }
  }
  return replaceAll();
}

/// Walk the saved frontiers back from (N, M) to (0, 0), emitting ops in
/// order.
function backtrack(trace, last, A, B, dEnd, off) {
  const out = [];
  let x = A.length, y = B.length;
  for (let d = dEnd; d > 0; d--) {
    const v = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? k + 1 : k - 1;
    const prevX = v[off + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { out.push({ op: "eq", line: A[x - 1] }); x--; y--; }
    if (x === prevX) out.push({ op: "add", line: B[y - 1] });
    else out.push({ op: "del", line: A[x - 1] });
    x = prevX; y = prevY;
  }
  while (x > 0 && y > 0) { out.push({ op: "eq", line: A[x - 1] }); x--; y--; }
  return out.reverse();
}

/// Unified diff text from `oldText` to `newText` with `context` lines of
/// context, under `--- a/<name>` / `+++ b/<name>` headers. "" when the two
/// are the same.
export function unifiedDiff(oldText, newText, { name = "file", context = 3 } = {}) {
  const a = splitLines(oldText), b = splitLines(newText);
  const ops = diffLines(a.lines, b.lines);
  if (!ops.some((o) => o.op !== "eq") && a.eol === b.eol) return "";
  // Old/new line numbers (1-based) at each op.
  let oi = 1, ni = 1;
  const at = ops.map((o) => {
    const pos = { o: oi, n: ni };
    if (o.op !== "add") oi++;
    if (o.op !== "del") ni++;
    return pos;
  });
  const changed = ops.map((o, i) => (o.op !== "eq" ? i : -1)).filter((i) => i >= 0);
  const out = [`--- a/${name}`, `+++ b/${name}`];
  if (!changed.length) {
    // Only the final newline differs: say so on the last line.
    const last = a.lines.length;
    out.push(`@@ -${last},1 +${last},1 @@`, `-${a.lines[last - 1] ?? ""}`, `+${b.lines[last - 1] ?? ""}`);
    return out.join("\n") + "\n";
  }
  // Group changes whose context windows touch into hunks.
  let i = 0;
  while (i < changed.length) {
    let j = i;
    while (j + 1 < changed.length && changed[j + 1] - changed[j] <= 2 * context + 1) j++;
    const from = Math.max(0, changed[i] - context);
    const to = Math.min(ops.length - 1, changed[j] + context);
    const body = [];
    let oc = 0, nc = 0;
    for (let k = from; k <= to; k++) {
      const o = ops[k];
      body.push((o.op === "add" ? "+" : o.op === "del" ? "-" : " ") + o.line);
      if (o.op !== "add") oc++;
      if (o.op !== "del") nc++;
    }
    const oStart = oc ? at[from].o : at[from].o - 1;
    const nStart = nc ? at[from].n : at[from].n - 1;
    out.push(`@@ -${oStart},${oc} +${nStart},${nc} @@`, ...body);
    i = j + 1;
  }
  return out.join("\n") + "\n";
}

/// Put one hunk's OLD side back into `text`: find the hunk's new side (its
/// context and "+" lines) in the text, nearest the line the hunk names, and
/// replace it with the old side (context and "-" lines). Null when the text
/// no longer holds that run of lines.
export function revertHunk(text, hunk) {
  const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(hunk?.header ?? "");
  if (!m) return null;
  const body = hunk.lines.filter((l) => !l.startsWith("\\"));
  const oldSide = body.filter((l) => !l.startsWith("+")).map((l) => l.slice(1));
  const newSide = body.filter((l) => !l.startsWith("-")).map((l) => l.slice(1));
  const { lines, eol } = splitLines(text);
  const want = newSide.length ? +m[1] - 1 : +m[1];
  const fits = (s) => s >= 0 && s + newSide.length <= lines.length
    && newSide.every((l, k) => lines[s + k] === l);
  let start = -1;
  for (let d = 0; d <= lines.length; d++) {
    if (fits(want - d)) { start = want - d; break; }
    if (fits(want + d)) { start = want + d; break; }
  }
  if (start < 0) return null;
  lines.splice(start, newSide.length, ...oldSide);
  return joinLines(lines, eol || (!text && oldSide.length > 0));
}

// --- the list ----------------------------------------------------------------

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const pad = (n) => String(n).padStart(2, "0");

/// "09:31", local time.
export const clock = (ts) => {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

const dayStart = (ts) => {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

/// "Today", "Yesterday", else "Mon 5 Oct" (with the year when it isn't
/// this one).
export function dayLabel(ts, now = Date.now()) {
  const days = Math.round((dayStart(now) - dayStart(ts)) / 86_400_000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  const d = new Date(ts);
  const year = d.getFullYear() !== new Date(now).getFullYear() ? ` ${d.getFullYear()}` : "";
  return `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}${year}`;
}

/// Entries (newest first) → [{ label, entries }] by local day, in order.
export function groupByDay(entries, now = Date.now()) {
  const out = [];
  for (const e of entries) {
    const label = dayLabel(e.ts, now);
    if (out.at(-1)?.label !== label) out.push({ label, entries: [] });
    out.at(-1).entries.push(e);
  }
  return out;
}

/// Who made the version, as the list's first line says it.
export function entryTitle(e, all = []) {
  switch (e.origin) {
    case "saved": return "you · saved";
    case "agent": {
      const turn = e.turn ? ` · turn ${e.turn}` : "";
      return `agent${turn}${e.summary ? ` “${e.summary}”` : ""}`;
    }
    case "restore": {
      const src = all.find((x) => x.ts === e.from && x.origin !== "restore");
      const whole = src && src.hash === e.hash;
      const when = e.from ? clock(e.from) : "an earlier";
      return whole ? `restored the ${when} version` : `restored part of ${when}`;
    }
    default: return "external change";
  }
}

/// The small second line: time, agent id, churn.
export function entryMeta(e) {
  const parts = [clock(e.ts)];
  if (e.agent) parts.push(e.agent);
  if (e.added || e.deleted) parts.push(`+${e.added} −${e.deleted}`);
  return parts.join(" · ");
}

/// The compare header's badge for a version.
export function badge(e) {
  if (!e) return "current";
  if (e.origin === "agent") return `agent${e.turn ? ` turn ${e.turn}` : ""} · ${clock(e.ts)}`;
  if (e.origin === "saved") return `you · ${clock(e.ts)}`;
  if (e.origin === "restore") return `restore · ${clock(e.ts)}`;
  return `external · ${clock(e.ts)}`;
}

/// Which version to select first: the newest, unless the buffer holds it
/// already (comparing the buffer with itself says nothing) and there is an
/// older one. -1 for an empty list.
export function firstPick(entries, newestIsCurrent) {
  if (!entries.length) return -1;
  return newestIsCurrent && entries.length > 1 ? 1 : 0;
}

/// Whether a restore reached the disk: `entries` (newest first, re-read
/// after its save) starts with the restore the host recorded for the
/// announced hash. The host records a restore only when its save lands, so
/// a missing entry means the save didn't happen (a conflict, a held remote
/// save). With no announcement (history off or unreachable) there is
/// nothing to check: true.
export function restoreLanded(entries, announced, fromTs) {
  if (!announced?.hash) return true;
  const top = entries?.[0];
  return !!top && top.origin === "restore" && top.hash === announced.hash && top.from === fromTs;
}

/// "214 MB" — the store's size for the footer.
export function megabytes(bytes) {
  const mb = (bytes ?? 0) / (1024 * 1024);
  return mb >= 10 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`;
}
