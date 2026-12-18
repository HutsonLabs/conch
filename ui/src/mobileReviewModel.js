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
// Read-only. Nothing here keeps, undoes, stages or approves anything; you
// answer the agent in its session.
import { planChain, attribution } from "./agentReview.js";
import { clock } from "./localHistory.js";
import { stateOf } from "./mobileStates.js";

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
/// them (oldest first), the uncommitted after, the bigger change first.
function ordered(files, commits) {
  const at = new Map(commits.map((c, i) => [c.hash, i]));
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
///   commits  [{ hash, shortHash, subject, dateMs, files: [path] }], oldest first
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
