// The iPhone's Review, pure (design/iphone/review.html A, A′;
// ui/test/mobileReviewModel.test.js): what one agent changed, as one screen —
// the summary (its state as shape + word, what it said it did, runtime ·
// branch · server · turns, the totals), every file it touched with a letter
// for the kind of change (M, A, D: never colour alone), the turn that made
// it and its +/− counts, read by VoiceOver as one sentence; its commits,
// each a filter that narrows the files to its own; and, apart, what changed
// in the tree while it ran but wasn't its doing ("not this agent's"),
// listed so nothing is hidden and never counted in its totals.
//
// No DOM, no invoke: mobileReview.js reads the host (git_review_base,
// git_log, git_show, git_file_diff, history_list, as the desktop's review
// does) and paints this. Whose a file is comes from agentReview.js
// (planChain, attribution): the same rules as the desktop's review.
//
// One file's diff (review B, C, D; accessibility C, D): its head (the
// letter, the path, +/−, how many changes, the turn, the commit), its hunks
// each under a head that says where it starts and the function it's in
// ("−84 +91 · placeRow(kb)", Q3; git's raw @@ is the VoiceOver hint and what
// Copy as patch copies), its lines with their sign, the file's line number
// (a removed line has none; at the accessibility sizes the numbers give
// their column to the code, and are still read out) and the words that
// changed; whether each hunk is folded (view state on this device, keyed by
// hunk, Q4: folding marks nothing reviewed); and the pager over the files.
//
// Read-only. Nothing here keeps, undoes, stages or approves anything; you
// answer the agent in its session.
import { planChain, attribution, hunkKey } from "./agentReview.js";
import { parseUnifiedDiff, pairChanges, wordDiffParts } from "./gitHunks.js";
import { clock } from "./localHistory.js";
import { stateOf } from "./mobileStates.js";
import { edgeStart } from "./mobileNav.js";

/// The totals' bar: five blocks, like a diffstat.
export const STAT_BLOCKS = 5;

const MINUS = "−"; // U+2212, as the mockups print it
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/// The five blocks for `added` / `deleted`: "a" added, "d" removed, ""
/// nothing. A side with any lines gets at least one block.
export function statBlocks(added, deleted) {
  const total = (added ?? 0) + (deleted ?? 0);
  if (!total) return Array(STAT_BLOCKS).fill("");
  let a = Math.round((STAT_BLOCKS * added) / total);
  if (deleted > 0 && a > STAT_BLOCKS - 1) a = STAT_BLOCKS - 1;
  if (added > 0 && a < 1) a = 1;
  return Array.from({ length: STAT_BLOCKS }, (_, i) => (i < a ? "a" : "d"));
}

/// A file's change as a letter: M modified, A added (new), D deleted.
export function letterOf(status) {
  switch (status) {
    case "added":
    case "untracked":
      return "A";
    case "deleted":
      return "D";
    default:
      return "M";
  }
}

const KIND_WORD = { M: "modified", A: "new file", D: "deleted" };

/// A repo path as its folder and its name.
export function splitPath(path) {
  const p = String(path ?? "");
  const at = p.lastIndexOf("/");
  return at < 0 ? { dir: "", name: p } : { dir: p.slice(0, at), name: p.slice(at + 1) };
}

/// "now", "22m", "2h", "3d": how long ago `ms` was, as a row's trail says it.
export function compactAgo(ms, nowMs) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  const min = Math.floor(Math.max(0, nowMs - ms) / 60_000);
  if (min < 1) return "now";
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

/// The same, spelled out for VoiceOver: "22 minutes ago".
function spokenAgo(ms, nowMs) {
  const c = compactAgo(ms, nowMs);
  if (!c) return "";
  if (c === "now") return "just now";
  const n = Number(c.slice(0, -1));
  const unit = { m: "minute", h: "hour", d: "day" }[c.at(-1)];
  return `${plural(n, unit)} ago`;
}

/// "18m ago", or "just now".
export function agoText(ms, nowMs) {
  const c = compactAgo(ms, nowMs);
  return !c ? "" : c === "now" ? "just now" : `${c} ago`;
}

const SENTENCES = /[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g;

/// What the agent said, its last sentence apart (the mockup draws it bold:
/// it's usually the result — "Added 6 tests; all 214 pass.").
export function saidParts(text) {
  const t = String(text ?? "").trim();
  const parts = (t.match(SENTENCES) ?? []).map((s) => s.trim()).filter(Boolean);
  if (parts.length <= 1) return { lead: "", last: t };
  return { lead: parts.slice(0, -1).join(" "), last: parts.at(-1) };
}

/// A unified diff (git show's, git diff's) as one entry per file:
/// `[{ path, status, added, deleted }]`.
export function parseDiffStat(text) {
  const out = [];
  let cur = null;
  let inHunk = false;
  for (const line of String(text ?? "").split("\n")) {
    if (line.startsWith("diff --git ")) {
      const m = / b\/(.+)$/.exec(line);
      cur = { path: m ? m[1] : line.slice(11), status: "modified", added: 0, deleted: 0 };
      out.push(cur);
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    if (!inHunk) {
      if (line.startsWith("new file mode")) cur.status = "added";
      else if (line.startsWith("deleted file mode")) cur.status = "deleted";
      else if (line.startsWith("+++ b/")) cur.path = line.slice(6);
      if (line.startsWith("@@")) inHunk = true;
      continue;
    }
    if (line.startsWith("+")) cur.added++;
    else if (line.startsWith("-")) cur.deleted++;
  }
  return out;
}

const isMine = (e, agentId) => e?.origin === "agent" && e.agent === agentId;

/// When the agent started, in ms: its own `started_at` (seconds), else its
/// first recorded version in any file, else never (nothing is ruled out as
/// someone else's on a guess).
export function startOf(meta, entriesByFile, agentId) {
  if (meta?.started_at) return meta.started_at * 1000;
  let first = Infinity;
  for (const entries of entriesByFile ?? [])
    for (const e of entries ?? []) if (isMine(e, agentId) && e.ts < first) first = e.ts;
  return first;
}

const WHO = { saved: "you, in the editor", restore: "a restore", agent: "another agent" };

/// Whose change a file is, from its local-history `entries`: `{ mine, turn,
/// who, at }`. The agent's own versions make it its (with the latest turn
/// that touched it); a save, a restore or another agent since it started
/// make it someone else's (who, and when); a file in one of its commits with
/// no history is its; an uncommitted one is its only on evidence
/// (agentReview.js attribution).
export function ownerOf({ entries = [], agentId, startedMs = Infinity, status, mtime = null, btime = null, committed = false }) {
  const plan = planChain(entries, agentId, startedMs);
  if (plan.mine) {
    const turn = entries.filter((e) => isMine(e, agentId)).reduce((t, e) => Math.max(t, e.turn ?? 0), 0);
    return { mine: true, turn, who: null, at: null };
  }
  if (plan.foreign) {
    const e = [...entries]
      .filter((x) => x.ts >= startedMs && (x.origin === "saved" || x.origin === "restore" || (x.origin === "agent" && x.agent !== agentId)))
      .sort((x, y) => y.ts - x.ts)[0];
    return { mine: false, turn: 0, who: WHO[e.origin], at: clock(e.ts) };
  }
  if (committed) return { mine: true, turn: 0, who: null, at: null };
  if (attribution(entries, plan, { startedMs, status, mtime, btime }).attributed) return { mine: true, turn: 0, who: null, at: null };
  return { mine: false, turn: 0, who: "no record of who", at: null };
}

// --- rows ---------------------------------------------------------------------

const counts = (f) => ({
  added: f.added > 0 ? `+${f.added}` : null,
  deleted: f.deleted > 0 ? `${MINUS}${f.deleted}` : null,
});

/// One file's row: `{ path, name, dir, letter, kind, meta, added, deleted,
/// label }`. `meta` is what the row's second line prints, in order.
export function fileRow(f, agent = {}) {
  const { dir, name } = splitPath(f.path);
  const letter = letterOf(f.status);
  const meta = dir ? [dir] : [];
  if (f.mine === false) {
    if (f.who) meta.push(f.who);
    if (f.at) meta.push(f.at);
  } else {
    if (letter !== "M") meta.push(KIND_WORD[letter]);
    if (f.turn > 0) meta.push(`turn ${f.turn}`);
  }
  return { path: f.path, name, dir, letter, kind: letter.toLowerCase(), meta, ...counts(f), label: fileLabel(f, agent) };
}

/// The row as VoiceOver reads it, one sentence: "mobileTyping.js in ui/src,
/// modified, 17 lines added, 3 removed".
export function fileLabel(f, agent = {}) {
  const { dir, name } = splitPath(f.path);
  const where = dir ? `${name} in ${dir}` : name;
  if (f.mine === false) {
    const by = f.who ? `changed by ${f.who.replace(/,/g, "")}` : "changed";
    const n = [f.added ? `${f.added} added` : null, f.deleted ? `${f.deleted} removed` : null].filter(Boolean).join(", ");
    return `${where}, ${by}, not by ${agent.runtime ?? "the agent"}.${n ? ` ${n}` : ""}`;
  }
  const n = [];
  if (f.added) n.push(`${plural(f.added, "line")} added`);
  if (f.deleted) n.push(f.added ? `${f.deleted} removed` : `${plural(f.deleted, "line")} removed`);
  return [where, KIND_WORD[letterOf(f.status)], ...n].join(", ");
}

/// One commit's row: its subject, then hash · files · when.
export function commitRow(c, { nowMs, filter = null } = {}) {
  const n = plural(c.files?.length ?? 0, "file");
  return {
    id: c.hash,
    subject: c.subject,
    meta: [c.shortHash, n, compactAgo(c.dateMs, nowMs)].filter(Boolean),
    pressed: filter === c.hash,
    label: [c.subject, `commit ${c.shortHash}`, n, spokenAgo(c.dateMs, nowMs)].filter(Boolean).join(", "),
  };
}

/// The files a filter keeps: a commit's own, or the uncommitted ones.
export function filterFiles(files, filter) {
  if (!filter) return files;
  if (filter === "uncommitted") return files.filter((f) => f.uncommitted);
  return files.filter((f) => (f.commits ?? []).includes(filter));
}

/// The files in the order the work was done: by the first commit that has
/// them (the oldest; `commits` is newest first), the uncommitted after, the
/// bigger change first.
function ordered(files, commits) {
  const at = new Map(commits.map((c, i) => [c.hash, commits.length - 1 - i]));
  const rank = (f) => Math.min(...(f.commits ?? []).map((h) => at.get(h) ?? Infinity), Infinity);
  return [...files].sort((a, b) => rank(a) - rank(b) || (b.added + b.deleted) - (a.added + a.deleted) || a.path.localeCompare(b.path));
}

/// A review route's title: Back's label, the inline title.
export function routeTitle(route) {
  return route?.file ? splitPath(route.file).name : "Review";
}

/// The screen: `{ title, subtitle, summary, files, commits, notMine, first,
/// empty }`.
///
///   agent    { runtime, project, server, branch, status (a card's), mtimeMs,
///            turns, headline }
///   said     what it said it did (its latest turn's summary)
///   files    [{ path, status, added, deleted, turn, commits: [hash],
///            uncommitted, mine, who, at }]
///   commits  [{ hash, shortHash, subject, dateMs, files: [path] }], newest
///            first (as git log lists them, and the mockup's note says)
///   ahead    { n, of } — how far the branch is ahead, and of what; or null
///   filter   a commit's hash, "uncommitted", or null
export function reviewModel({ agent = {}, said = "", files = [], commits = [], ahead = null, filter = null, nowMs = Date.now() }) {
  const runtime = agent.runtime || "agent";
  const mine = ordered(files.filter((f) => f.mine !== false), commits);
  const others = files.filter((f) => f.mine === false).sort((a, b) => a.path.localeCompare(b.path));
  const uncommitted = mine.filter((f) => f.uncommitted);

  // The summary.
  const added = mine.reduce((n, f) => n + (f.added ?? 0), 0);
  const deleted = mine.reduce((n, f) => n + (f.deleted ?? 0), 0);
  let words = saidParts(said);
  let headline = agent.headline || "";
  if (!headline) {
    const all = [words.lead, words.last].filter(Boolean).join(" ");
    const parts = all.match(SENTENCES)?.map((s) => s.trim()) ?? [];
    headline = parts[0] ?? "";
    words = saidParts(parts.slice(1).join(" "));
  }
  const meta = [{ text: runtime }];
  if (agent.branch) meta.push({ text: agent.branch, branch: true });
  if (agent.server) meta.push({ text: agent.server });
  if (agent.turns > 0) meta.push({ text: plural(agent.turns, "turn") });
  const summary = {
    state: stateOf({ status: agent.status ?? "done" }),
    time: agoText(agent.mtimeMs, nowMs),
    headline,
    said: words,
    meta,
    totals: {
      files: plural(mine.length, "file"),
      added: `+${added}`,
      deleted: `${MINUS}${deleted}`,
      label: `${plural(mine.length, "file")}, ${plural(added, "line")} added, ${deleted} removed`,
    },
    stat: statBlocks(added, deleted),
  };

  // The commits, and the filter they set.
  const ids = new Set([...commits.map((c) => c.hash), ...(uncommitted.length ? ["uncommitted"] : [])]);
  const on = filter && ids.has(filter) ? filter : null;
  const rows = commits.map((c) => commitRow(c, { nowMs, filter: on }));
  if (uncommitted.length) {
    const n = plural(uncommitted.length, "file");
    rows.unshift({ id: "uncommitted", subject: "Uncommitted changes", meta: [n], pressed: on === "uncommitted", label: `Uncommitted changes, ${n}` });
  }
  const left = uncommitted.length ? `${plural(uncommitted.length, "file")} uncommitted.` : "Nothing uncommitted.";
  const commitsSec = rows.length
    ? {
      title: "Commits",
      count: rows.length,
      rows,
      foot: agent.branch ? { branch: agent.branch, text: `${ahead?.n ? `, ${ahead.n} ahead${ahead.of ? ` of ${ahead.of}` : ""}` : ""}. ${left}` } : null,
    }
    : null;

  const shown = filterFiles(mine, on);
  const filterText = !on ? null : on === "uncommitted" ? "Uncommitted" : `In ${commits.find((c) => c.hash === on)?.shortHash ?? on.slice(0, 7)}`;
  return {
    title: "Review",
    subtitle: [runtime, agent.project].filter(Boolean).join(" · "),
    summary,
    files: {
      title: "Files",
      count: shown.length,
      rows: shown.map((f) => fileRow(f, agent)),
      filter: on ? { id: on, text: filterText } : null,
    },
    commits: commitsSec,
    notMine: others.length
      ? {
        title: "Not this agent's",
        count: others.length,
        rows: others.map((f) => fileRow(f, { ...agent, runtime })),
        foot: `Changed in this tree while ${runtime} ran, but not by it. Listed so nothing is hidden; it isn't counted above.`,
      }
      : null,
    first: shown[0]?.path ?? null,
    empty: mine.length ? null : `${runtime} hasn't changed any files here`,
  };
}

// --- one file's diff (review B, C, D) -------------------------------------------

const HUNK_HEAD = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/;

/// A hunk's head from git's `@@ -84,6 +91,12 @@ placeRow(kb)` (Q3): where it
/// starts, old and new, as "−84 +91", and the function git names (or "").
/// `raw` is the line as git wrote it, for VoiceOver's hint. Null when it
/// isn't a hunk header.
export function hunkHead(header) {
  const m = HUNK_HEAD.exec(String(header ?? ""));
  if (!m) return null;
  const oldStart = +m[1], newStart = +m[3];
  return {
    oldStart, oldLen: m[2] == null ? 1 : +m[2], newStart, newLen: m[4] == null ? 1 : +m[4],
    at: `${MINUS}${oldStart} +${newStart}`, fn: m[5].trim(), raw: header,
  };
}

const SIGN = { add: "+", del: MINUS, ctx: " " };

/// How much of a changed line must stay for its words to be boxed: a line
/// rewritten (most of it new) is changed whole, and boxes all over it would
/// say nothing (review B's placeRow draws none; D's one-word edits do).
export const WORD_KEEP = 0.5;
const kept = (parts) => parts.filter((p) => !p.changed).reduce((n, p) => n + p.text.trim().length, 0);

/// A hunk's lines (gitHunks.js parseUnifiedDiff's `{ header, lines }`) as
/// rows: `{ kind: "add"|"del"|"ctx", sign, ln, old, text, parts, spoken }`.
/// `ln` is the line in the file as it is now (null on a removed line), `old`
/// the line it was; `parts` the text as `[{ text, changed }]`, the changed
/// words marked on a removed line and the added line it pairs with;
/// `spoken` what VoiceOver reads before the text ("Added, line 92: ").
export function diffRows(hunk) {
  const h = hunkHead(hunk.header) ?? { oldStart: 1, newStart: 1 };
  const lines = (hunk.lines ?? []).filter((l) => !l.startsWith("\\"));
  let o = h.oldStart, n = h.newStart;
  const rows = lines.map((l) => {
    const kind = l[0] === "+" ? "add" : l[0] === "-" ? "del" : "ctx";
    const text = l.slice(1);
    const r = { kind, sign: SIGN[kind], ln: kind === "del" ? null : n, old: kind === "add" ? null : o, text, parts: [{ text, changed: false }] };
    if (kind !== "add") o++;
    if (kind !== "del") n++;
    r.spoken = kind === "add" ? `Added, line ${r.ln}: ` : kind === "del" ? `Removed, was line ${r.old}: ` : `Line ${r.ln}: `;
    return r;
  });
  for (const [d, a] of pairChanges(lines)) {
    const wd = wordDiffParts(rows[d].text, rows[a].text);
    if (!wd || kept(wd.add) < WORD_KEEP * Math.max(rows[d].text.trim().length, rows[a].text.trim().length)) continue;
    rows[d].parts = wd.del;
    rows[a].parts = wd.add;
  }
  return rows;
}

/// One hunk: `{ key, at, fn, added, deleted, folded, hidden, label, hint,
/// source, turn, lines }`. `key` is its fold key (path and content, so a hunk
/// that changes opens again); `hidden` what a folded one says it hides;
/// `label` the head as VoiceOver reads it, `hint` git's raw @@ line.
export function hunkModel(path, hunk, { index = 0, total = 1, folds = {}, source = null, turn = 0 } = {}) {
  const h = hunkHead(hunk.header) ?? { at: "", fn: "", newStart: 0, raw: hunk.header ?? "" };
  const lines = diffRows(hunk);
  const added = lines.filter((r) => r.kind === "add").length;
  const deleted = lines.filter((r) => r.kind === "del").length;
  const key = hunkKey(path, hunk);
  const folded = !!folds?.[key];
  const label = [
    `Change ${index + 1} of ${total}`,
    h.fn || null,
    `at line ${h.newStart}`,
    added ? `${added} added` : null,
    deleted ? `${deleted} removed` : null,
  ].filter(Boolean).join(", ");
  return {
    key, at: h.at, fn: h.fn,
    added: added ? `+${added}` : null, deleted: deleted ? `${MINUS}${deleted}` : null,
    folded, hidden: folded ? `${plural(lines.length, "line")} folded · tap to show` : null,
    label, hint: h.raw, source: source?.short ?? null, turn, lines,
  };
}

/// Fold (or unfold) one hunk: a new fold map. The newest MAX_FOLDS are kept.
export const MAX_FOLDS = 500;
export function toggleFold(folds, key) {
  const next = { ...(folds ?? {}) };
  if (next[key]) delete next[key];
  else next[key] = true;
  const keys = Object.keys(next);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX_FOLDS))) delete next[k];
  return next;
}

/// Fold (`on`) or unfold every one of `keys`.
export function foldAll(folds, keys, on) {
  let next = { ...(folds ?? {}) };
  for (const k of keys) delete next[k];
  if (on) for (const k of keys) next = toggleFold(next, k);
  return next;
}

/// The pager over `paths` (the files as the list shows them) at `path`.
export function pagerModel(paths, path) {
  const index = (paths ?? []).indexOf(path);
  const at = (i) => (i >= 0 && i < paths.length ? { path: paths[i], name: splitPath(paths[i]).name } : null);
  const prev = index > 0 ? at(index - 1) : null;
  const next = index >= 0 ? at(index + 1) : null;
  const count = index >= 0 ? `${index + 1} of ${paths.length}` : "";
  return {
    index, total: paths?.length ?? 0, count,
    label: count ? `File ${count}. Show all files` : "Show all files",
    prev, prevLabel: prev ? `Previous file: ${prev.name}` : "Previous file",
    next, nextLabel: next ? `Next file: ${next.name}` : "Next file", nextText: next ? `${next.name} next` : "",
  };
}

/// The diff's gutter (accessibility C, D): at an accessibility text size the
/// line numbers leave and their width goes to the code; the sign stays, as
/// it carries the meaning. review.css draws the same columns.
export function gutter(ax) {
  return /^AX\d$/.test(String(ax ?? "")) ? { numbers: false, columns: "0 26px 1fr" } : { numbers: true, columns: "34px 18px 1fr" };
}

/// Syntax colour (`ranges`: `[{ from, to, cls }]` over the whole line) laid
/// into word parts: each part gets `tokens` `[{ text, cls }]`, cut at its
/// edges, so a changed word stays one box.
export function withTokens(parts, ranges = []) {
  let at = 0;
  return parts.map((p) => {
    const from = at, to = at + p.text.length;
    at = to;
    const cuts = [];
    let pos = from;
    for (const r of ranges) {
      const a = Math.max(r.from, from), b = Math.min(r.to, to);
      if (a >= b) continue;
      if (a > pos) cuts.push({ text: p.text.slice(pos - from, a - from), cls: null });
      cuts.push({ text: p.text.slice(a - from, b - from), cls: r.cls });
      pos = b;
    }
    if (pos < to || !cuts.length) cuts.push({ text: p.text.slice(pos - from), cls: null });
    return { ...p, tokens: cuts };
  });
}

/// One file's diff screen: `{ title, subtitle, head, hunks, allFolded,
/// patch, pager, empty }`.
///
///   path    the file
///   parts   [{ text, source: { id, short } }]: its diffs as git wrote them,
///           the commits' (oldest first), then the work tree's
///   file    its entry in the review (reviewModel's `files`)
///   agent   reviewModel's `agent`
///   folds   mobileStore reviewFolds
///   paths   the files as the list shows them, for the pager
export function fileDiffModel({ path, parts = [], file = null, agent = {}, folds = {}, paths = [] }) {
  const f = file ?? { path, status: "modified", added: 0, deleted: 0, turn: 0 };
  const { dir, name } = splitPath(path);
  const row = fileRow(f, agent);
  const raw = [];
  for (const p of parts) for (const d of parseUnifiedDiff(p.text)) for (const h of d.hunks) raw.push({ h, source: p.source });
  const hunks = raw.map(({ h, source }, i) => hunkModel(path, h, { index: i, total: raw.length, folds, source, turn: f.turn ?? 0 }));

  const changes = hunks.length ? plural(hunks.length, "change") : null;
  const meta = [];
  if (f.mine === false) {
    if (f.who) meta.push({ text: f.who, kind: "who" });
    if (f.at) meta.push({ text: f.at, kind: "at" });
  } else {
    if (changes) meta.push({ text: changes, kind: "changes" });
    if (f.turn > 0) meta.push({ text: `turn ${f.turn}`, kind: "turn" });
    const commits = parts.filter((p) => p.source?.id && p.source.id !== "uncommitted");
    if (commits.length === 1) meta.push({ text: commits[0].source.short, kind: "commit", mono: true });
    else if (commits.length > 1) meta.push({ text: plural(commits.length, "commit"), kind: "commit" });
    if (parts.some((p) => p.source?.id === "uncommitted")) meta.push({ text: "uncommitted", kind: "commit" });
  }
  const said = meta.map((x) => (x.kind === "commit" && x.mono ? `commit ${x.text}` : x.text.replace(/,/g, "")));
  const subtitle = f.mine === false
    ? (f.who ?? "")
    : [f.turn > 0 ? `turn ${f.turn}` : null, changes].filter(Boolean).join(" · ");
  return {
    title: name,
    subtitle,
    head: { letter: row.letter, kind: row.kind, dir, name, added: row.added, deleted: row.deleted, meta, label: [row.label, ...said].join(", ") },
    hunks,
    allFolded: hunks.length > 0 && hunks.every((h) => h.folded),
    patch: parts.map((p) => p.text).join("\n"),
    pager: pagerModel(paths, path),
    empty: hunks.length ? null : "No changes to show",
  };
}

// --- a line's menu (review E) ----------------------------------------------------

/// Press and hold a line for its menu: half a second (as iOS's context
/// menus), cancelled by PRESS_SLOP of movement, so a scroll never opens it.
export const PRESS_MS = 500;
export const PRESS_SLOP = 10;
/// Whether a press at `x` may become a long press: not from the left edge,
/// whose swipe is Back's (mobileNav.js edgeStart).
export const pressCanStart = (x) => !edgeStart(x);
export const pressMoved = (dx, dy) => Math.hypot(dx, dy) > PRESS_SLOP;

const span = (a, b) => (a === b ? `${a}` : `${a}-${b}`);

/// What `rows` (one line of diffRows, or a run of them) are called:
/// `{ ref, quote, caption, text, at }`. `ref` is "path:517", or "path:516-518"
/// over a run, in the file's numbers as it is now; a removed line has none
/// now, so it says the one it had, marked: "path:516 (removed)". `quote` is
/// `ref` and a space, for the compose line (you finish the sentence).
/// `caption` heads the menu ("mobile.css · line 517 · added"); `text` is the
/// lines as they read; `at` the line Open goes to (`near`, the line after,
/// for a removed one).
export function lineRef(path, rows, { near = null } = {}) {
  const { name } = splitPath(path);
  const now = rows.map((r) => r.ln).filter((n) => n != null);
  const removed = !now.length;
  const nums = removed ? rows.map((r) => r.old).filter((n) => n != null) : now;
  const a = Math.min(...nums), b = Math.max(...nums);
  const ref = `${path}:${span(a, b)}${removed ? " (removed)" : ""}`;
  let caption;
  if (rows.length === 1) {
    const r = rows[0];
    caption = r.kind === "del" ? `${name} · was line ${r.old} · removed`
      : `${name} · line ${r.ln} · ${r.kind === "add" ? "added" : "unchanged"}`;
  } else caption = `${name} · ${removed ? "was " : ""}lines ${a}–${b}${removed ? " · removed" : ""}`;
  return { ref, quote: `${ref} `, caption, text: rows.map((r) => r.text).join("\n"), at: removed ? (near ?? a) : a, a, b, removed };
}

/// A line's menu (review E): `{ caption, label, quote, ref, text, at,
/// entries }`, `entries` `[{ id, label, icon }]` in the mockup's order —
/// Quote in session (opens the agent's session with `quote` in the compose
/// line; nothing is sent until Return), Copy line, Copy path:line, Open the
/// file here (the editor). `canQuote` false when there's no session to open,
/// `canOpen` when the project isn't one of yours here. Read-only: nothing
/// approves, keeps or undoes. `label` names the menu for VoiceOver.
export function lineMenu(path, rows, { near = null, canQuote = true, canOpen = true } = {}) {
  const r = lineRef(path, rows, { near });
  const { name } = splitPath(path);
  const label = r.removed && rows.length === 1 ? `Removed line, was ${r.a}, of ${name}`
    : r.a === r.b ? `Line ${r.a} of ${name}` : `Lines ${r.a} to ${r.b} of ${name}`;
  const entries = [
    canQuote ? { id: "quote", label: "Quote in session", icon: "bubble" } : null,
    { id: "copy", label: rows.length > 1 ? "Copy lines" : "Copy line", icon: "doc" },
    { id: "copyRef", label: "Copy path:line", icon: "copy" },
    canOpen ? { id: "open", label: "Open the file here", icon: "chevron-right" } : null,
  ].filter(Boolean);
  return { ...r, label, entries };
}
