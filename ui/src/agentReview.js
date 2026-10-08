// Pure half of the agent change review (improvement #3): everything an agent
// changed in its working tree, cut into hunks, each hunk credited to the turn
// that last touched it, grouped by turn, with a reviewed state per hunk that
// survives a reload. No DOM, no invoke — agentReviewUi.js reads the host and
// paints; ui/test/agentReview.test.js pins this file.
//
// Where the "before" comes from. A hunk is the file's change since just
// before the agent first touched it:
//
//   - the local history (#6, hut_core::history) keeps a version of the file
//     for every change the tree watcher saw, and credits a change made while
//     an agent was mid-turn to that agent and turn. When the file has such
//     versions, the version just before the agent's first one is the base,
//     and the versions after it are the chain each line is traced through.
//   - otherwise the base is the latest version from before the agent
//     started, else the file at HEAD (git_review_base), and the change has
//     no recorded turn. It is the agent's only on evidence (attribution
//     below); without it the change is listed read-only as "not
//     attributed", never undone or trashed from the review. So are the
//     hunks of an agent's file that no turn of it is credited with.
//
// Attribution is per line and exact to the history's granularity: each step
// of the chain (base → v1 → … → the file now) is a line diff, a line added in
// a step is born there, a base line deleted in one is removed there, and a
// hunk belongs to the latest agent turn among the lines it adds and removes.
// A step the history credits to someone else (a save in the editor, another
// agent) attributes to nobody; a hunk made only of such lines, or of lines
// changed after the last recorded version, is "no recorded turn".
import { diffLines, splitLines, clock } from "./localHistory.js";
import { pairChanges, wordDiffParts } from "./gitHunks.js";

/// Lines of context around a hunk.
export const CONTEXT = 3;

/// The longest chain traced per file (consecutive versions of one turn are
/// merged first); past it the oldest steps are merged into the first.
export const MAX_CHAIN = 40;

/// The group key for changes with no recorded turn.
export const NO_TURN = 0;

/// The group key for changes nothing ties to the agent (someone else's
/// edits, untracked files it may never have touched): shown read-only, never
/// undone or trashed from the review.
export const UNATTRIBUTED = -1;

/// Groups in order: turns newest first, then "no recorded turn", then the
/// unattributed changes.
const groupRank = (t) => (t > 0 ? 0 : t === NO_TURN ? 1 : 2);
const groupOrder = (a, b) => groupRank(a) - groupRank(b) || b - a;

// --- hunks -----------------------------------------------------------------

/// The hunks from `oldText` to `newText`: [{ header, lines, oldStart, oldLen,
/// newStart, newLen, rows }] where `lines` are unified-diff body lines (what
/// localHistory.js revertHunk and gitHunks.js buildHunkPatch take) and
/// `rows` the same lines as { kind: "add"|"del"|"ctx", text, o, n } with
/// 0-based old / new line indices (null on the side a line isn't on).
/// A change to nothing but the final newline is no hunk.
export function diffHunks(oldText, newText, context = CONTEXT) {
  const a = splitLines(oldText ?? "");
  const b = splitLines(newText ?? "");
  const ops = diffLines(a.lines, b.lines);
  let o = 0, n = 0;
  const rows = ops.map((op) => {
    const r = {
      kind: op.op === "add" ? "add" : op.op === "del" ? "del" : "ctx",
      text: op.line,
      o: op.op === "add" ? null : o,
      n: op.op === "del" ? null : n,
    };
    if (op.op !== "add") o++;
    if (op.op !== "del") n++;
    return r;
  });
  const changed = rows.map((r, i) => (r.kind !== "ctx" ? i : -1)).filter((i) => i >= 0);
  const hunks = [];
  let i = 0;
  while (i < changed.length) {
    let j = i;
    while (j + 1 < changed.length && changed[j + 1] - changed[j] <= 2 * context + 1) j++;
    const from = Math.max(0, changed[i] - context);
    const to = Math.min(rows.length - 1, changed[j] + context);
    const body = rows.slice(from, to + 1);
    const oldLen = body.filter((r) => r.kind !== "add").length;
    const newLen = body.filter((r) => r.kind !== "del").length;
    // Unified diff numbering: 1-based, and a side with no lines names the
    // line before the change.
    const firstO = body.find((r) => r.o != null)?.o;
    const firstN = body.find((r) => r.n != null)?.n;
    const oldStart = oldLen ? firstO + 1 : rowsBefore(rows, from, "o");
    const newStart = newLen ? firstN + 1 : rowsBefore(rows, from, "n");
    hunks.push({
      header: `@@ -${oldStart},${oldLen} +${newStart},${newLen} @@`,
      lines: body.map((r) => (r.kind === "add" ? "+" : r.kind === "del" ? "-" : " ") + r.text),
      oldStart, oldLen, newStart, newLen,
      rows: body,
    });
    i = j + 1;
  }
  return hunks;
}

/// How many lines of side `k` ("o" / "n") come before row `at`.
function rowsBefore(rows, at, k) {
  for (let i = at - 1; i >= 0; i--) if (rows[i][k] != null) return rows[i][k] + 1;
  return 0;
}

/// Lines a hunk adds and removes.
export const hunkStat = (h) => ({
  added: h.rows.filter((r) => r.kind === "add").length,
  deleted: h.rows.filter((r) => r.kind === "del").length,
});

// --- provenance ------------------------------------------------------------

/// Trace every line through `versions` ([{ text, tag }], the base first; its
/// tag is unused). Returns { born, removed }: born[n] is the tag of the step
/// that added line n of the last version (undefined: it was in the base),
/// removed[o] the tag of the step that deleted base line o (undefined: still
/// there). A null tag is a step nobody is credited with.
export function lineProvenance(versions) {
  const base = splitLines(versions[0]?.text ?? "").lines;
  let ids = base.map((_, b) => ({ b }));
  let prev = base;
  const removed = new Array(base.length);
  for (let s = 1; s < versions.length; s++) {
    const tag = versions[s].tag ?? null;
    const cur = splitLines(versions[s].text ?? "").lines;
    const next = [];
    let k = 0;
    for (const op of diffLines(prev, cur)) {
      if (op.op === "eq") next.push(ids[k++]);
      else if (op.op === "del") {
        const id = ids[k++];
        if (id.b != null) removed[id.b] = tag;
      } else next.push({ t: tag });
    }
    ids = next;
    prev = cur;
  }
  return { born: ids.map((id) => (id.b != null ? undefined : id.t)), removed };
}

/// The turn a hunk belongs to: the latest turn among the steps that added
/// its "+" lines and removed its "−" lines, or NO_TURN when none of them is
/// credited to one.
export function hunkTurn(hunk, prov) {
  let turn = NO_TURN;
  for (const r of hunk.rows) {
    const t = r.kind === "add" ? prov.born[r.n] : r.kind === "del" ? prov.removed[r.o] : null;
    if (typeof t === "number" && t > turn) turn = t;
  }
  return turn;
}

// --- the history chain -----------------------------------------------------

const isMine = (e, agentId) => e.origin === "agent" && e.agent === agentId;

/// Which versions of one file to read, from its local-history entries (any
/// order) for agent `agentId`, started at `startedMs`:
///
///   { mine, foreign, base, steps }
///   mine     the agent has versions of this file
///   foreign  it hasn't, and someone else changed the file since the agent
///            started (a save in the editor, another agent): not its change
///   base     the version just before the agent's first one ({ hash }), or
///            null — the file at HEAD stands in
///   steps    [{ hash, turn }] after the base, oldest first: the agent's
///            versions with their turn, anyone else's with turn null; one
///            per run of the same turn (its last), at most MAX_CHAIN
export function planChain(entries, agentId, startedMs = 0) {
  const list = [...(entries ?? [])].sort((x, y) => x.ts - y.ts);
  const first = list.findIndex((e) => isMine(e, agentId));
  if (first < 0) {
    // An uncredited change on disk ("external") may well be the agent's own,
    // made while nothing was watching; a save, a restore or another agent's
    // turn is not.
    const foreign = list.some((e) => e.ts >= startedMs
      && (e.origin === "saved" || e.origin === "restore" || (e.origin === "agent" && e.agent !== agentId)));
    return { mine: false, foreign, base: null, steps: [] };
  }
  const base = first > 0 ? { hash: list[first - 1].hash } : null;
  const steps = [];
  for (const e of list.slice(first)) {
    const turn = isMine(e, agentId) ? (e.turn ?? NO_TURN) : null;
    if (steps.length && steps.at(-1).turn === turn) steps[steps.length - 1] = { hash: e.hash, turn };
    else steps.push({ hash: e.hash, turn });
  }
  // Past the cap, the oldest steps fold into one carrying the turn of the
  // last of them: coarser, never wrong about which turn came later.
  if (steps.length > MAX_CHAIN) steps.splice(0, steps.length - MAX_CHAIN + 1, steps[steps.length - MAX_CHAIN]);
  return { mine: true, foreign: false, base, steps };
}

/// Whether a changed file is the agent's to undo, and what its "before" is,
/// given its local-history `entries`, the agent's `plan` (planChain) and the
/// listing's facts about it: { attributed, baseHash } — baseHash a history
/// version to diff from, or null for the file at HEAD (nothing, if new).
///
/// The agent's own versions are attribution. Without them a change is the
/// agent's only on positive evidence: the file changed after the agent
/// started (a version recorded since, or its mtime), and — when there is no
/// version from before the agent to diff from, so HEAD would be the base —
/// nothing says the difference from HEAD is older: a file new to git must
/// have been born after the agent started. Where a version from before the
/// agent exists it is the base, so the user's earlier edits stay out of the
/// diff. No start time, no evidence: nothing is attributed on a guess.
export function attribution(entries, plan, { startedMs = Infinity, status, mtime = null, btime = null } = {}) {
  if (plan?.mine) return { attributed: true, baseHash: plan.base?.hash ?? null };
  const list = [...(entries ?? [])].sort((x, y) => x.ts - y.ts);
  const before = list.filter((e) => e.ts < startedMs).at(-1) ?? null;
  const baseHash = before?.hash ?? null;
  if (!Number.isFinite(startedMs)) return { attributed: false, baseHash };
  const touched = list.some((e) => e.ts >= startedMs) || (mtime != null && mtime >= startedMs);
  if (!touched) return { attributed: false, baseHash };
  if (before) return { attributed: true, baseHash };
  if (status === "untracked" || status === "added") {
    const born = btime ?? mtime;
    if (born == null || born < startedMs) return { attributed: false, baseHash: null };
  }
  return { attributed: true, baseHash: null };
}

/// The turns the agent's versions name, from every file's entries: Map
/// turn -> { turn, ts (its first version), summary (its latest words) }.
export function turnsOf(entriesByFile, agentId) {
  const out = new Map();
  for (const entries of entriesByFile) {
    for (const e of entries ?? []) {
      if (!isMine(e, agentId) || !e.turn) continue;
      const t = out.get(e.turn) ?? { turn: e.turn, ts: e.ts, summaryTs: 0, summary: "" };
      t.ts = Math.min(t.ts, e.ts);
      if (e.summary && e.ts >= t.summaryTs) {
        t.summary = e.summary;
        t.summaryTs = e.ts;
      }
      out.set(e.turn, t);
    }
  }
  return out;
}

// --- grouping --------------------------------------------------------------

/// Reviewed files → groups by turn, newest turn first, then "no recorded
/// turn", then the unattributed. A file whose hunks span turns appears under each, with that turn's
/// hunks. files: [{ path, hunks: [{ turn, ... }], ... }]; turns: turnsOf.
/// → [{ turn, label, files: [{ ...file, hunks }] }]
export function groupByTurn(files, turns = new Map()) {
  const by = new Map();
  for (const f of files) {
    for (const h of f.hunks) {
      const t = h.turn ?? NO_TURN;
      if (!by.has(t)) by.set(t, new Map());
      const g = by.get(t);
      if (!g.has(f.path)) g.set(f.path, { ...f, hunks: [] });
      g.get(f.path).hunks.push(h);
    }
  }
  return [...by.keys()]
    .sort(groupOrder)
    .map((turn) => ({ turn, label: turnLabel(turn, turns.get(turn)), files: [...by.get(turn).values()] }));
}

/// "Turn 3 · 09:12 · “clamp split ratios”", or the no-turn / unattributed
/// group's name.
export function turnLabel(turn, info) {
  if (turn === NO_TURN) return "No recorded turn";
  if (turn === UNATTRIBUTED) return "Not attributed to this agent · read-only";
  const parts = [`Turn ${turn}`];
  if (info?.ts) parts.push(clock(info.ts));
  if (info?.summary) parts.push(`“${info.summary}”`);
  return parts.join(" · ");
}

// --- the multibuffer's excerpts --------------------------------------------

/// One hunk as a read-only excerpt for excerptView.js: its rows as lines,
/// +/− line classes, word-level marks on paired changed lines. startLine is
/// 0 so a located line minus one is the row index (the review's gutter reads
/// the row's own numbers).
export function hunkExcerpt(hunk, data) {
  const text = hunk.rows.map((r) => r.text).join("\n");
  const lineClasses = [];
  hunk.rows.forEach((r, line) => {
    if (r.kind !== "ctx") lineClasses.push({ line, class: r.kind === "add" ? "cm-rv-add" : "cm-rv-del" });
  });
  const starts = [];
  let at = 0;
  for (const r of hunk.rows) {
    starts.push(at);
    at += r.text.length + 1;
  }
  const marks = [];
  for (const [d, a] of pairChanges(hunk.lines)) {
    const wd = wordDiffParts(hunk.rows[d].text, hunk.rows[a].text);
    if (!wd) continue;
    for (const [row, parts, cls] of [[d, wd.del, "cm-rv-wdel"], [a, wd.add, "cm-rv-wadd"]]) {
      let off = starts[row];
      for (const p of parts) {
        if (p.changed) marks.push({ from: off, to: off + p.text.length, class: cls });
        off += p.text.length;
      }
    }
  }
  return {
    startLine: 0,
    endLine: hunk.rows.length - 1,
    text,
    hiddenBefore: 0,
    readOnly: true,
    lineClasses,
    marks,
    data,
  };
}

// --- reviewed state --------------------------------------------------------

/// 32-bit FNV-1a, hex: a hunk's identity is its path and content, so a hunk
/// that moves keeps its verdict and one that changes is asked about again.
export function fnv(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export const hunkKey = (path, hunk) => `${path}#${fnv(hunk.lines.join("\n"))}`;

/// A fresh (or restored) review state: verdicts per hunk key ("kept",
/// "staged") and the rows — a file under a turn — that had something undone
/// ("turn\tpath" -> { turn, path }): one emptied that way stays in the list,
/// as done.
export function reviewState(saved) {
  return {
    hunks: { ...(saved?.hunks ?? {}) },
    undone: { ...(saved?.undone ?? {}) },
  };
}

/// Record a verdict for every hunk in `keys`.
export function decide(state, keys, verdict) {
  for (const k of keys) state.hunks[k] = verdict;
  return state;
}

const rowKey = (turn, path) => `${turn}\t${path}`;

/// Note that `path`, shown under `turn`, had something undone.
export function noteUndone(state, path, turn) {
  state.undone[rowKey(turn, path)] = { turn, path };
  return state;
}

/// A file entry's status in the list: "undone" (nothing left of it, and
/// that was an undo), "staged" / "kept" (every hunk has that verdict),
/// "reviewed" (every hunk has one, mixed), "partial", or "pending".
export function fileStatus(state, path, keys, turn = NO_TURN) {
  const undone = !!state.undone[rowKey(turn, path)];
  if (!keys.length) return undone ? "undone" : "pending";
  const v = keys.map((k) => state.hunks[k]);
  if (v.every((x) => x === "staged")) return "staged";
  if (v.every((x) => x === "kept")) return "kept";
  if (v.every(Boolean)) return "reviewed";
  return v.some(Boolean) || undone ? "partial" : "pending";
}

const DONE = new Set(["undone", "staged", "kept", "reviewed"]);

/// The rows the turn list shows: the groups' files plus every undone file
/// that has left the diff (under the turn it was shown in), each with its
/// status. → [{ turn, label, files: [{ path, keys, status, added, deleted }] }]
export function listRows(groups, state, turns = new Map()) {
  const out = groups.map((g) => ({
    turn: g.turn,
    label: g.label,
    files: g.files.map((f) => {
      const keys = f.hunks.map((h) => h.key);
      const st = f.hunks.reduce((acc, h) => {
        const s = hunkStat(h);
        return { added: acc.added + s.added, deleted: acc.deleted + s.deleted };
      }, { added: 0, deleted: 0 });
      return { path: f.path, keys, status: fileStatus(state, f.path, keys, g.turn), ...st };
    }),
  }));
  const shown = new Set(groups.flatMap((g) => g.files.map((f) => rowKey(g.turn, f.path))));
  for (const { turn, path } of Object.values(state.undone)) {
    if (shown.has(rowKey(turn, path))) continue;
    let g = out.find((x) => x.turn === turn);
    if (!g) {
      g = { turn, label: turnLabel(turn, turns.get(turn)), files: [] };
      out.push(g);
      out.sort((a, b) => groupOrder(a.turn, b.turn));
    }
    g.files.push({ path, keys: [], status: "undone", added: 0, deleted: 0 });
  }
  return out;
}

/// "2 of 4 reviewed" — counted per row, so a file that spans two turns is
/// two rows, as the list shows it.
export function progress(rows) {
  const all = rows.flatMap((g) => g.files);
  const done = all.filter((f) => DONE.has(f.status)).length;
  return { done, total: all.length, text: `${done} of ${all.length} reviewed` };
}

/// Drop verdicts for hunks not in `liveKeys` (the agent changed them again,
/// or they were undone), so the saved state doesn't grow for the life of an
/// agent.
export function pruneState(state, liveKeys) {
  const live = new Set(liveKeys);
  for (const k of Object.keys(state.hunks)) if (!live.has(k)) delete state.hunks[k];
  return state;
}

// --- staging ---------------------------------------------------------------

/// A hunk header's new-side range as inclusive 1-based lines; a side with
/// no lines is the point after its named line.
export function newRange(header) {
  const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(header ?? "");
  if (!m) return null;
  const start = +m[1];
  const len = m[2] == null ? 1 : +m[2];
  return len ? { from: start, to: start + len - 1 } : { from: start, to: start };
}

/// The hunks of git's own diff (index → work tree, gitHunks.js
/// parseUnifiedDiff's file) that overlap `hunk` on the work tree's side:
/// what Stage applies to the index. Our hunk is against the agent's base,
/// git's against the index — the work tree is the side they share.
export function overlappingGitHunks(hunk, gitFile) {
  const ours = { from: hunk.newStart, to: hunk.newStart + Math.max(hunk.newLen, 1) - 1 };
  return (gitFile?.hunks ?? []).filter((g) => {
    const r = newRange(g.header);
    return r && r.from <= ours.to && ours.from <= r.to;
  });
}

// --- navigation ------------------------------------------------------------

/// The next (dir 1) or previous (dir -1) start in sorted `starts` from
/// position `at`; wraps around. -1 when there are none.
export function stepTo(starts, at, dir) {
  if (!starts.length) return -1;
  if (dir > 0) return starts.find((s) => s > at) ?? starts[0];
  for (let i = starts.length - 1; i >= 0; i--) if (starts[i] < at) return starts[i];
  return starts[starts.length - 1];
}
