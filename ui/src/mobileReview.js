// The iPhone's Review (design/iphone/review.html A, A′), the DOM over
// mobileReviewModel.js: what one agent changed, in one screen — the summary,
// every file it touched (a letter for the kind of change, the turn that
// made it, +/−), its commits (a tap narrows the files to that commit's), and
// apart, what changed in the tree while it ran but wasn't its doing. A file
// row pushes `{ view: "review", target, file }`; "Read the changes" pushes
// the first one. Styles: ui/mobile/review.css.
//
// The route's `target` is an agent card's id (agentStore.js agentCards; a
// detached agent's is `agent|<server key>|<agent id>`, which is found again
// through agents_list when the card has aged out). The data is read from the
// agent's host as the desktop's review reads it (agentReviewUi.js): the
// uncommitted changes from git_review_base, its commits from git_log and
// git_show, the counts from the diffs, and whose each file is from its local
// history (history_list; agentReview.js planChain / attribution).
//
// Read-only: no Keep, Undo, Stage or Approve here (that's the desktop's
// review). To ask for a change you open the session and say so.
//
// REV2's seam: a file route renders `renderFile` — the file's head and its
// diff as text, a placeholder the diff screen replaces; `fileDiff(target,
// path)` reads that diff (from the commits that touched the file, then the
// work tree).
import { invoke } from "./tauri.js";
import { el } from "./dom.js";
import { toast } from "./toast.js";
import { agentCards, agentCardsLoaded, onAgentCards, refreshAgentCards } from "./agentStore.js";
import { reviewTarget, anchorOfCard, detachedStatus } from "./agentModel.js";
import { turnsOf } from "./agentReview.js";
import { anchorsSnapshot, connKey, activeAnchor, setActiveAnchor } from "./anchors.js";
import { hostName } from "./remoteUi.js";
import { menu as sheetMenu } from "./mobileSheet.js";
import { ICONS, kitIcon } from "./mobileIcons.js";
import {
  reviewModel, ownerOf, startOf, parseDiffStat, splitPath, letterOf, fileRow, routeTitle,
} from "./mobileReviewModel.js";

const BATCH = 6; // host reads at once (an SSH host is the slow case)
const MAX_COMMITS = 30;

const base = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop();

/// `items` through `fn`, BATCH at a time.
async function batched(items, fn) {
  for (let i = 0; i < items.length; i += BATCH) await Promise.all(items.slice(i, i + BATCH).map(fn));
}

// --- which agent --------------------------------------------------------------------

/// The server whose key is `key` ("" is this machine).
function connFor(key) {
  if (!key) return null;
  const s = anchorsSnapshot();
  return [...(s.servers ?? []), ...(s.anchors ?? []).map((a) => a.connection)].find((c) => c && connKey(c) === key) ?? null;
}

/// How long a review waits for its agent's card to come with a later pass:
/// one restored at launch runs before the first pass has reached its server.
const CARD_WAIT_MS = 15_000;

/// The card with this id from the passes to come (agentStore.js
/// onAgentCards), the one reviewable as soon as one has it; null after `ms`.
function cardSoon(target, ms = CARD_WAIT_MS) {
  return new Promise((resolve) => {
    let off = null;
    let done = false;
    const finish = (card) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      off?.();
      resolve(card);
    };
    const timer = setTimeout(() => finish(null), ms);
    off = onAgentCards((cards) => {
      const card = cards.find((c) => c.id === target);
      if (card && reviewTarget(card)) finish(card);
    });
    if (done) off();
  });
}

/// The card and the agent (agentModel.reviewTarget's shape) for a target:
/// the card if a pass has it, else a detached agent's row (agents_list),
/// else the card once a pass brings it (a server not reached yet).
async function resolve(target) {
  if (!agentCardsLoaded()) await Promise.race([refreshAgentCards(), new Promise((r) => setTimeout(r, 4000))]);
  const card = agentCards().find((c) => c.id === target) ?? null;
  const agent = card ? reviewTarget(card) : null;
  if (agent) return { card, agent };
  const m = /^agent\|(.*)\|([^|]+)$/.exec(String(target ?? ""));
  if (m) {
    const conn = connFor(m[1]);
    const rows = await invoke("agents_list", { conn }).catch(() => null);
    const row = (Array.isArray(rows) ? rows : []).find((r) => r.id === m[2]);
    if (row) return { card, agent: { ...row, conn } };
  }
  const later = await cardSoon(target);
  return { card: later ?? card, agent: later ? reviewTarget(later) : null };
}

// --- reading the host ---------------------------------------------------------------

/// The branch's commits, oldest first: ahead of main (on a branch), else
/// ahead of its upstream. `{ log, of }`.
async function branchCommits(cwd, conn, branch, startedSec) {
  const tries = branch && !["main", "master"].includes(branch) ? [["main..HEAD", "main"], ["@{u}..HEAD", null]] : [["@{u}..HEAD", null]];
  for (const [rev, of] of tries) {
    const log = await invoke("git_log", { path: cwd, limit: MAX_COMMITS, rev, conn }).catch(() => null);
    if (!Array.isArray(log)) continue;
    const mine = startedSec ? log.filter((c) => (c.date ?? 0) >= startedSec - 60) : log;
    return { log: mine.reverse(), of, n: log.length };
  }
  return { log: [], of: null, n: 0 };
}

/// Everything the summary shows, read fresh.
async function readReview(target) {
  const { card, agent } = await resolve(target);
  if (!agent?.meta?.cwd) throw new Error("That agent is gone, or has no working directory to review");
  const conn = agent.conn ?? null;
  const cwd = agent.meta.cwd.replace(/\/+$/, "") || "/";
  const startedSec = agent.meta.started_at ?? null;

  const rb = await invoke("git_review_base", { path: cwd, conn }).catch(() => null);
  const branch = rb?.branch ?? agent.meta.branch ?? null;
  const { log, of, n } = await branchCommits(cwd, conn, branch, startedSec);

  // The files: every commit's, then the work tree's.
  const files = new Map();
  const fileOf = (path, status) => {
    if (!files.has(path)) files.set(path, { path, status, added: 0, deleted: 0, commits: [], uncommitted: false, mtime: null, btime: null });
    return files.get(path);
  };
  const commits = [];
  const shown = new Map();
  await batched(log, async (c) => {
    const s = await invoke("git_show", { path: cwd, hash: c.hash, conn }).catch(() => null);
    shown.set(c.hash, parseDiffStat(s?.diff ?? ""));
  });
  for (const c of log) {
    const stat = shown.get(c.hash) ?? [];
    commits.push({ hash: c.hash, shortHash: c.shortHash ?? c.hash.slice(0, 7), subject: c.subject ?? "", dateMs: (c.date ?? 0) * 1000, files: stat.map((f) => f.path) });
    for (const f of stat) {
      const e = fileOf(f.path, f.status);
      e.added += f.added;
      e.deleted += f.deleted;
      e.commits.push(c.hash);
      if (f.status === "deleted") e.status = "deleted";
      else if (e.status === "deleted") e.status = "modified";
    }
  }
  await batched((rb?.files ?? []).filter((f) => !f.skip), async (f) => {
    const fresh = f.status === "untracked" || f.status === "added";
    const diffs = await Promise.all([
      invoke("git_file_diff", { path: cwd, file: f.path, staged: false, conn }).catch(() => ""),
      fresh ? "" : invoke("git_file_diff", { path: cwd, file: f.path, staged: true, conn }).catch(() => ""),
    ]);
    const e = fileOf(f.path, f.status);
    if (f.status === "deleted" || (e.status !== "added" && !e.commits.length)) e.status = f.status;
    for (const d of diffs) for (const s of parseDiffStat(d ?? "")) {
      e.added += s.added;
      e.deleted += s.deleted;
    }
    e.uncommitted = true;
    e.mtime = f.mtime ?? null;
    e.btime = f.btime ?? null;
  });

  // Whose each one is, from its local history.
  const history = new Map();
  await batched([...files.keys()], async (p) => {
    const got = await invoke("history_list", { path: `${cwd}/${p}`, conn }).catch(() => null);
    history.set(p, got?.entries ?? []);
  });
  const started = startOf(agent.meta, [...history.values()], agent.id);
  const out = [];
  for (const f of files.values()) {
    const who = ownerOf({
      entries: history.get(f.path) ?? [], agentId: agent.id, startedMs: started,
      status: f.status, mtime: f.mtime, btime: f.btime, committed: f.commits.length > 0,
    });
    out.push({ ...f, ...who, status: f.status === "untracked" ? "added" : f.status });
  }
  const turns = turnsOf([...history.values()], agent.id);
  const last = [...turns.values()].sort((a, b) => b.turn - a.turn)[0];

  const anchors = anchorsSnapshot().anchors ?? [];
  const hostKey = conn ? connKey(conn) : "";
  const anchor = anchorOfCard(card ?? { hostKey, agentCwd: cwd, cwd }, anchors, connKey);
  return {
    conn, cwd, anchor, card,
    agent: {
      runtime: card?.agent ?? agent.meta.runtime ?? "claude",
      // The project as it's named here (its folder); a pane's listing names
      // it by its session-safe form ("term-hut").
      project: anchor ? base(anchor.path) : card?.project ?? base(cwd),
      server: conn ? hostName(conn) : "",
      branch,
      status: card?.status ?? detachedStatus(agent, Date.now()) ?? "done",
      mtimeMs: agent.mtime ? agent.mtime * 1000 : null,
      turns: Math.max(agent.turns ?? 0, last?.turn ?? 0),
      // What it last said: a detached agent's meta has it, a session's card
      // read it off its screen.
      headline: agent.meta.lastLine ?? card?.lastLine ?? null,
    },
    said: last?.summary ?? "",
    files: out,
    commits,
    ahead: n ? { n, of } : null,
  };
}

// --- the review per target (kept while you read its files) ---------------------------

const reviews = new Map(); // target -> { data, error, loading, filter }

function entry(target) {
  if (!reviews.has(target)) reviews.set(target, { data: null, error: null, loading: null, filter: null });
  return reviews.get(target);
}

function load(target, { fresh = false } = {}) {
  const r = entry(target);
  if (r.loading) return r.loading;
  if (r.data && !fresh) return Promise.resolve(r);
  r.loading = readReview(target)
    .then((data) => ((r.data = data), (r.error = null)))
    .catch((e) => ((r.error = String(e?.message ?? e)), console.error(e)))
    .finally(() => (r.loading = null))
    .then(() => r);
  return r.loading;
}

let repaint = null; // the review on screen's repaint, null when it's away

/// Read the review on screen again (its ⋯ › Refresh; the mockup shots).
export async function refreshReview() {
  const target = repaint?.target;
  if (!target) return;
  repaint.paint();
  await entry(target).loading;
  await load(target, { fresh: true });
  repaint?.paint();
}

/// A file's diff as text (REV2's seam): what the commits that touched it
/// changed, then what the work tree still changes.
export async function fileDiff(target, path) {
  const r = await load(target);
  const d = r.data;
  const f = d?.files.find((x) => x.path === path);
  if (!f) return "";
  const parts = [];
  for (const hash of f.commits) {
    const s = await invoke("git_show", { path: d.cwd, hash, file: path, conn: d.conn }).catch(() => null);
    if (s?.diff) parts.push(s.diff);
  }
  if (f.uncommitted) {
    const t = await invoke("git_file_diff", { path: d.cwd, file: path, staged: false, conn: d.conn }).catch(() => "");
    if (t) parts.push(t);
  }
  return parts.join("\n");
}

// --- drawing ----------------------------------------------------------------------------

const icon = (name, cls = "") => {
  const s = el("span", `m-rv-i ${cls}`.trim());
  s.setAttribute("aria-hidden", "true");
  s.innerHTML = kitIcon(name);
  return s;
};

const sep = () => {
  const s = el("span", "m-rv-sep", "·");
  s.setAttribute("aria-hidden", "true");
  return s;
};

/// Parts joined by "·", as a row's second line.
function metaLine(cls, parts, mono = 0) {
  const m = el("span", cls);
  parts.forEach((p, i) => {
    if (i) m.append(sep());
    m.append(el("span", i < mono ? "m-rv-mono" : null, p));
  });
  return m;
}

function nums(added, deleted) {
  const frag = [];
  if (added) frag.push(el("span", "m-rv-num plus", added));
  if (deleted) frag.push(el("span", "m-rv-num minus", deleted));
  return frag;
}

function head(title, count, extra = null) {
  const h = el("div", "m-rv-head");
  h.append(el("h2", null, title), el("span", "m-rv-count", String(count)));
  if (extra) h.append(extra);
  return h;
}

function ftag(letter) {
  const t = el("span", `m-rv-ftag ${letter.toLowerCase()}`, letter);
  t.setAttribute("aria-hidden", "true");
  return t;
}

function fileRowEl(r, onOpen) {
  const b = el("button", "m-rv-row file");
  b.type = "button";
  b.dataset.path = r.path;
  b.setAttribute("aria-label", r.label);
  const body = el("span", "m-rv-body");
  body.append(el("span", "m-rv-title", r.name), metaLine("m-rv-meta", r.meta, r.dir ? 1 : 0));
  const trail = el("span", "m-rv-trail");
  trail.append(...nums(r.added, r.deleted), icon("chevron-right", "chev"));
  b.append(ftag(r.letter), body, trail);
  b.addEventListener("click", () => onOpen(r.path));
  return b;
}

function summaryEl(m) {
  const s = m.summary;
  const sec = el("section", "m-rv-sum");
  sec.setAttribute("aria-label", "Summary");
  const top = el("div", "m-rv-top");
  const st = el("span", `m-state pill ${s.state.tone}`);
  const g = el("i", `m-glyph ${s.state.glyph}`);
  g.setAttribute("aria-hidden", "true");
  st.append(g, document.createTextNode(s.state.word));
  top.append(st);
  if (s.time) top.append(el("time", null, s.time));
  sec.append(top);
  if (s.headline) sec.append(el("h2", null, s.headline));
  if (s.said.lead || s.said.last) {
    const p = el("p", "m-rv-said");
    if (s.said.lead) p.append(document.createTextNode(`${s.said.lead} `));
    if (s.said.last) p.append(el("b", null, s.said.last));
    sec.append(p);
  }
  const meta = el("div", "m-rv-smeta");
  s.meta.forEach((x, i) => {
    if (i) meta.append(sep());
    meta.append(el("span", x.branch ? "m-rv-branch" : null, x.text));
  });
  sec.append(meta);
  const tot = el("div", "m-rv-totals");
  const words = el("span", "m-rv-tlabel");
  words.append(el("span", null, s.totals.files), ...nums(s.totals.added, s.totals.deleted));
  // One sentence for VoiceOver ("5 files, 89 lines added, 8 removed"); the
  // bar beside it is decoration.
  words.setAttribute("role", "group");
  words.setAttribute("aria-label", s.totals.label);
  const stat = el("span", "m-rv-stat");
  stat.setAttribute("aria-hidden", "true");
  for (const k of s.stat) stat.append(el("i", k || null));
  tot.append(words, stat);
  sec.append(tot);
  return sec;
}

function filesEl(m, r, act) {
  const sec = el("section", "m-rv-sec files");
  let chip = null;
  if (m.files.filter) {
    chip = el("button", "m-rv-filter");
    chip.type = "button";
    chip.setAttribute("aria-label", `${m.files.filter.text}: show all files`);
    chip.append(el("span", null, m.files.filter.text), icon("xmark"));
    chip.addEventListener("click", () => act.filter(null));
  }
  sec.append(head(m.files.title, m.files.count, chip));
  if (m.empty) {
    sec.append(el("p", "m-rv-note", m.empty));
    return sec;
  }
  const list = el("div", "m-rv-list files");
  for (const row of m.files.rows) list.append(fileRowEl(row, act.open));
  sec.append(list);
  return sec;
}

function commitsEl(m, act) {
  const c = m.commits;
  const sec = el("section", "m-rv-sec commits");
  sec.append(head(c.title, c.count));
  const list = el("div", "m-rv-list");
  for (const row of c.rows) {
    const b = el("button", `m-rv-row commit${row.pressed ? " on" : ""}`);
    b.type = "button";
    b.dataset.id = row.id;
    b.setAttribute("aria-label", row.label);
    b.setAttribute("aria-pressed", String(row.pressed));
    const lead = el("span", "m-rv-lead");
    lead.append(icon(row.id === "uncommitted" ? "pencil" : "commit"));
    const body = el("span", "m-rv-body");
    body.append(el("span", "m-rv-title commit", row.subject), metaLine("m-rv-meta", row.meta, row.id === "uncommitted" ? 0 : 1));
    b.append(lead, body);
    if (row.pressed) b.append(icon("check", "on"));
    b.addEventListener("click", () => act.filter(row.pressed ? null : row.id));
    list.append(b);
  }
  sec.append(list);
  if (c.foot) {
    const f = el("p", "m-rv-foot");
    f.append(document.createTextNode("On "), el("span", "m-rv-branch", c.foot.branch), document.createTextNode(c.foot.text));
    sec.append(f);
  }
  return sec;
}

function notMineEl(m, act) {
  const n = m.notMine;
  const sec = el("section", "m-rv-sec others");
  sec.append(head(n.title, n.count));
  const list = el("div", "m-rv-list files");
  for (const row of n.rows) list.append(fileRowEl(row, act.open));
  sec.append(list, el("p", "m-rv-foot", n.foot));
  return sec;
}

/// The nav row's centred title, and its subtitle.
function titleEl(title, sub) {
  const t = el("div", "m-rv-ntitle");
  t.setAttribute("aria-hidden", "true"); // the screen's heading says it
  t.append(el("span", null, title));
  if (sub) t.append(el("small", null, sub));
  return t;
}

/// Open the agent's session: its project's Sessions (the session list is
/// where you answer it).
function openSession(ctx, d) {
  const a = d?.anchor;
  if (!a) return toast("That agent's project isn't one of yours on this phone", "info");
  if (activeAnchor()?.id !== a.id) setActiveAnchor(a.id);
  ctx.push({ view: "project", id: a.id, seg: "sessions" });
}

function toolbarEl(ctx, route, m, d) {
  const bar = el("div", "m-rv-tool");
  const read = el("button", "m-rv-read");
  read.type = "button";
  read.append(icon("diff"), el("span", null, "Read the changes"));
  read.disabled = !m?.first;
  read.addEventListener("click", () => m?.first && ctx.push({ view: "review", target: route.target, file: m.first }));
  const open = el("button", "m-rv-open m-glass");
  open.type = "button";
  open.setAttribute("aria-label", "Open the session");
  open.append(icon("terminal"));
  open.disabled = !d?.anchor;
  open.addEventListener("click", () => openSession(ctx, d));
  bar.append(read, open);
  return bar;
}

/// The review's screen for `route` (no `file`): the summary and the lists.
export function renderReview(screen, route, ctx) {
  if (route.file) return renderFile(screen, route, ctx);
  const r = entry(route.target);
  const root = el("div", "m-rv");
  const body = el("div", "m-rv-content");
  root.append(body);
  screen.append(root);
  const { chrome, nav, tool } = chromeEl();

  const act = {
    open: (path) => ctx.push({ view: "review", target: route.target, file: path }),
    filter: (id) => {
      r.filter = id;
      paint();
      const files = body.querySelector(".m-rv-sec.files");
      if (id && files) files.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    },
  };

  function paint() {
    const d = r.data;
    const m = d ? reviewModel({ ...d, filter: r.filter, nowMs: Date.now() }) : null;
    nav.replaceChildren(titleEl("Review", m?.subtitle ?? ""));
    if (m) {
      body.replaceChildren(summaryEl(m), filesEl(m, r, act));
      if (m.commits) body.append(commitsEl(m, act));
      if (m.notMine) body.append(notMineEl(m, act));
    } else if (r.error) {
      const p = el("p", "m-rv-note err", `Couldn't read the changes: ${r.error}`);
      p.setAttribute("role", "alert");
      body.replaceChildren(p);
    } else {
      const p = el("p", "m-rv-note", "Reading what the agent changed…");
      p.setAttribute("role", "status");
      body.replaceChildren(p);
    }
    tool.replaceChildren(toolbarEl(ctx, route, m, d));
  }

  const me = { target: route.target, paint };
  repaint = me;
  paint();
  load(route.target).then(() => repaint === me && paint());
  return () => {
    if (repaint === me) repaint = null;
    chrome.remove();
  };
}

/// The nav row's title and the toolbar float over the screen's scroll edges
/// (mobileUi.js's .m-edge-*), so they live beside the screen in the frame,
/// not in it; the view removes them as it leaves.
function chromeEl() {
  const chrome = el("div", "m-rv-chrome");
  const nav = el("div", "m-rv-ntitle-slot");
  const tool = el("div", "m-rv-tool-slot");
  chrome.append(nav, tool);
  (document.getElementById("m-app") ?? document.body).append(chrome);
  return { chrome, nav, tool };
}

/// A file of the review (REV2 replaces this with the diff screen): its
/// head — the letter, the path, its counts — and its diff as text.
export function renderFile(screen, route, ctx) {
  const root = el("div", "m-rv file");
  const { dir, name } = splitPath(route.file);
  const { chrome, nav } = chromeEl();
  nav.append(titleEl(name, dir));
  const headEl = el("div", "m-rv-fhead");
  const pre = el("pre", "m-rv-diff");
  pre.setAttribute("aria-label", `The changes to ${name}`);
  root.append(headEl, pre);
  screen.append(root);
  let alive = true;
  const r = entry(route.target);
  load(route.target).then(async () => {
    if (!alive) return;
    const f = r.data?.files.find((x) => x.path === route.file);
    const row = f ? fileRow(f, r.data.agent) : { letter: letterOf("modified"), meta: [], added: null, deleted: null, label: name };
    const path = el("div", "m-rv-fpath");
    path.append(document.createTextNode(dir ? `${dir}/` : ""), el("b", null, name));
    const meta = el("div", "m-rv-fmeta");
    meta.append(...nums(row.added, row.deleted));
    const box = el("div", "m-rv-fbody");
    box.append(path, meta);
    headEl.setAttribute("aria-label", row.label);
    headEl.setAttribute("role", "group");
    headEl.replaceChildren(ftag(row.letter), box);
    const text = await fileDiff(route.target, route.file);
    if (alive) pre.textContent = text || "No changes to show";
  });
  return () => {
    alive = false;
    chrome.remove();
  };
}

/// The top bar's trailing button: ⋯ (Refresh, Copy summary).
export function reviewActions(route, ctx) {
  const b = el("button", "m-gc m-glass m-rv-more");
  b.type = "button";
  b.setAttribute("aria-label", "More: refresh, copy summary");
  b.innerHTML = ICONS.more;
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    const entries = [
      { label: "Refresh", onSelect: () => refreshReview() },
      { label: "Copy summary", icon: "copy", onSelect: () => copySummary(route.target) },
    ];
    try {
      ctx.menu(b, entries, { label: "Review" });
    } catch {
      sheetMenu(b, entries, { label: "Review" });
    }
  });
  return [b];
}

/// The summary as text: the headline, what it said, the files.
async function copySummary(target) {
  const d = entry(target).data;
  if (!d) return;
  const m = reviewModel({ ...d, nowMs: Date.now() });
  const lines = [
    m.summary.headline,
    [m.summary.said.lead, m.summary.said.last].filter(Boolean).join(" "),
    `${m.summary.meta.map((x) => x.text).join(" · ")} — ${m.summary.totals.files} ${m.summary.totals.added} ${m.summary.totals.deleted}`,
    "",
    ...m.files.rows.map((r) => `${r.letter} ${r.path} ${[r.added, r.deleted].filter(Boolean).join(" ")}`),
  ].filter((x, i) => x || i === 3);
  try {
    await navigator.clipboard.writeText(lines.join("\n"));
    toast("Summary copied", "ok");
  } catch (e) {
    toast(`Couldn't copy: ${e}`, "err");
  }
}

export { routeTitle };
