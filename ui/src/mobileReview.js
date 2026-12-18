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
// A file route renders `renderFile` (review B, C, D): the file's head, its
// hunks under heads that fold (fold state is this device's view state,
// mobileStore reviewFolds, Q4: it marks nothing reviewed), each line signed
// and numbered with the words that changed boxed, and the pager over the
// files in the thumb zone. `fileParts(target, path)` reads the file's diffs
// (the commits that touched it, oldest first, then the work tree).
//
// A line's menu (review E): press and hold a line (`pressLines`; half a
// second, cancelled by a scroll's movement, never from Back's edge) and it
// lifts, the rest dims, and its menu opens — Quote in session, Copy line,
// Copy path:line, Open the file here (mobileReviewModel.js lineMenu). Quote
// opens the agent's session with "path:line " in the compose line
// (ctx.compose): nothing is sent until you press Return. The bubble beside
// the pager does the same with "In <path>: ". VoiceOver has no long press:
// while it runs each line is a button that opens the same menu (a
// double-tap), as are a right click and the keyboard's menu key.
import { invoke } from "./tauri.js";
import { el } from "./dom.js";
import { toast } from "./toast.js";
import { agentCards, agentCardsLoaded, onAgentCards, refreshAgentCards } from "./agentStore.js";
import { reviewTarget, anchorOfCard, detachedStatus } from "./agentModel.js";
import { turnsOf } from "./agentReview.js";
import { anchorsSnapshot, connKey, activeAnchor, setActiveAnchor } from "./anchors.js";
import { replaceTop } from "./mobileNav.js";
import { storeGet, storeSet, STORE_KEYS } from "./mobileStore.js";
import { copyText } from "./clipboard.js";
import { languageForFilename, highlightTree, tags as t } from "../vendor/codemirror/codemirror.js";
import { hostName } from "./remoteUi.js";
import { menu as sheetMenu } from "./mobileSheet.js";
import { ICONS, kitIcon } from "./mobileIcons.js";
import {
  reviewModel, ownerOf, startOf, parseDiffStat, splitPath, routeTitle,
  fileDiffModel, toggleFold, foldAll, withTokens,
  lineMenu, PRESS_MS, pressCanStart, pressMoved,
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

/// The branch's commits, newest first (git log's order): ahead of main (on
/// a branch), else ahead of its upstream. `{ log, of }`.
async function branchCommits(cwd, conn, branch, startedSec) {
  const tries = branch && !["main", "master"].includes(branch) ? [["main..HEAD", "main"], ["@{u}..HEAD", null]] : [["@{u}..HEAD", null]];
  for (const [rev, of] of tries) {
    const log = await invoke("git_log", { path: cwd, limit: MAX_COMMITS, rev, conn }).catch(() => null);
    if (!Array.isArray(log)) continue;
    const mine = startedSec ? log.filter((c) => (c.date ?? 0) >= startedSec - 60) : log;
    return { log: mine, of, n: log.length };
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
  for (const c of [...log].reverse()) { // oldest first, so a file's status and commits read in order
    const stat = shown.get(c.hash) ?? [];
    commits.unshift({ hash: c.hash, shortHash: c.shortHash ?? c.hash.slice(0, 7), subject: c.subject ?? "", dateMs: (c.date ?? 0) * 1000, files: stat.map((f) => f.path) });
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
let fileView = null; // the file on screen: { target, file, model(), fold(), reload() }

/// Read the review on screen again (its ⋯ › Refresh; the mockup shots).
export async function refreshReview() {
  if (fileView) return fileView.reload();
  const target = repaint?.target;
  if (!target) return;
  repaint.paint();
  await entry(target).loading;
  await load(target, { fresh: true });
  repaint?.paint();
}

/// A file's diffs as git wrote them: `[{ text, source: { id, short } }]`,
/// the commits that touched it (oldest first), then what the work tree
/// still changes.
export async function fileParts(target, path) {
  const r = await load(target);
  const d = r.data;
  const f = d?.files.find((x) => x.path === path);
  if (!f) return [];
  const parts = [];
  for (const hash of f.commits) {
    const s = await invoke("git_show", { path: d.cwd, hash, file: path, conn: d.conn }).catch(() => null);
    const c = d.commits.find((x) => x.hash === hash);
    if (s?.diff) parts.push({ text: s.diff, source: { id: hash, short: c?.shortHash ?? hash.slice(0, 7) } });
  }
  if (f.uncommitted) {
    const t = await invoke("git_file_diff", { path: d.cwd, file: path, staged: false, conn: d.conn }).catch(() => "");
    if (t) parts.push({ text: t, source: { id: "uncommitted", short: "uncommitted" } });
  }
  return parts;
}

/// A file's diff as one text (Copy as patch).
export async function fileDiff(target, path) {
  return (await fileParts(target, path)).map((p) => p.text).join("\n");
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

/// Open the agent's session by its card's ref (agentStore.js: every card
/// carries the ref the phone opens it by); a card without one (aged out, or
/// not in a project of yours here) falls back to its project's Sessions.
function openSession(ctx, d, target) {
  const ref = agentCards().find((c) => c.id === target)?.ref ?? d?.card?.ref ?? null;
  if (ref) return ctx.openSession(ref);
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
  open.disabled = !d?.anchor && !d?.card?.ref;
  open.addEventListener("click", () => openSession(ctx, d, route.target));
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

// --- a file's diff (review B, C, D) ---------------------------------------------------

// Syntax colour, as codeBlocks.js does it (the editor's Lezer grammars by the
// file's name), for the few classes review.css colours.
const TAG_CLASS = new Map([
  [t.keyword, "k"], [t.string, "s"], [t.regexp, "s"], [t.attributeValue, "s"], [t.comment, "c"],
  [t.function(t.variableName), "f"], [t.function(t.propertyName), "f"],
]);
const HIGHLIGHTER = {
  style(tags) {
    for (const tag of tags) for (const sub of tag.set) if (TAG_CLASS.has(sub)) return TAG_CLASS.get(sub);
    return null;
  },
};

/// The parser for `path`'s language, or null for plain text.
function parserFor(path) {
  try {
    const support = languageForFilename(splitPath(path).name);
    const lang = support?.language ?? support;
    return lang?.parser ?? null;
  } catch {
    return null;
  }
}

/// `text`'s syntax ranges ([{ from, to, cls }]); none when it can't parse.
function rangesOf(parser, text) {
  if (!parser || !text) return [];
  const out = [];
  try {
    highlightTree(parser.parse(text), HIGHLIGHTER, (from, to, cls) => out.push({ from, to, cls }));
  } catch {
    return []; // a parser crash must never lose the text
  }
  return out;
}

/// One line of the diff: the number (the file as it is now; hidden at the
/// AX sizes), the sign, the text with the changed words boxed. VoiceOver
/// reads "Added, line 92: " first (the gutter is decoration).
function lineEl(r, parser, near = null) {
  const d = el("div", `m-df-l ${r.kind}`);
  LINES.set(d, { row: r, near });
  if (r.ln != null) d.dataset.ln = String(r.ln);
  if (r.old != null) d.dataset.old = String(r.old);
  const ln = el("span", "ln", r.ln == null ? "" : String(r.ln));
  const sg = el("span", "sg", r.sign);
  ln.setAttribute("aria-hidden", "true");
  sg.setAttribute("aria-hidden", "true");
  const tx = el("span", "tx");
  tx.append(el("span", "m-df-vh", r.spoken));
  for (const part of withTokens(r.parts, rangesOf(parser, r.text))) {
    const box = part.changed ? el("span", "w") : tx;
    for (const tok of part.tokens) box.append(tok.cls ? el("span", tok.cls, tok.text) : document.createTextNode(tok.text));
    if (part.changed) tx.append(box);
  }
  d.append(ln, sg, tx);
  return d;
}

/// Each drawn line's row (diffRows) and, for a removed one, the line after.
const LINES = new WeakMap();

/// While VoiceOver runs (html[data-vo]) there's no long press: each line is
/// a button that opens its menu with a double-tap (the line read first,
/// then "button, menu").
function lineButtons(diff) {
  const vo = document.documentElement.hasAttribute("data-vo") && document.documentElement.dataset.vo !== "false";
  for (const d of diff.querySelectorAll(".m-df-l")) {
    if (vo) {
      d.setAttribute("role", "button");
      d.setAttribute("aria-haspopup", "menu");
      d.tabIndex = 0;
    } else {
      d.removeAttribute("role");
      d.removeAttribute("aria-haspopup");
      d.removeAttribute("tabindex");
    }
  }
  return vo;
}

/// Press and hold a line of `diff` for `open(line)`: PRESS_MS still, the
/// finger moving less than PRESS_SLOP (more is a scroll, and the browser's
/// pointercancel ends it too), never from the left edge (Back's swipe). The
/// lift that follows swallows the click it would make. VoiceOver's
/// double-tap, a right click and the menu key open it as well.
function pressLines(diff, open) {
  let press = null;
  const cancel = () => {
    if (!press) return;
    clearTimeout(press.timer);
    press.line.classList.remove("m-df-pressing");
    press = null;
  };
  diff.addEventListener("pointerdown", (e) => {
    cancel();
    if (e.pointerType === "mouse" && e.button !== 0) return;
    const line = e.target.closest?.(".m-df-l");
    if (!line || !pressCanStart(e.clientX)) return;
    press = { id: e.pointerId, x: e.clientX, y: e.clientY, line };
    line.classList.add("m-df-pressing");
    press.timer = setTimeout(() => {
      const { line: at } = press;
      cancel();
      const swallow = (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
      };
      document.addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => document.removeEventListener("click", swallow, { capture: true }), 900);
      open(at);
    }, PRESS_MS);
  });
  diff.addEventListener("pointermove", (e) => {
    if (press && e.pointerId === press.id && pressMoved(e.clientX - press.x, e.clientY - press.y)) cancel();
  });
  for (const ev of ["pointerup", "pointercancel", "pointerleave"]) diff.addEventListener(ev, cancel);
  document.addEventListener("scroll", cancel, { capture: true, passive: true });
  diff.addEventListener("contextmenu", (e) => {
    const line = e.target.closest?.(".m-df-l");
    if (!line) return;
    e.preventDefault();
    cancel();
    open(line);
  });
  diff.addEventListener("click", (e) => {
    const line = e.target.closest?.(".m-df-l");
    if (line?.getAttribute("role") === "button") open(line);
  });
  diff.addEventListener("keydown", (e) => {
    const line = e.target.closest?.(".m-df-l");
    if (!line || line !== e.target) return;
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10") || (line.getAttribute("role") === "button" && (e.key === "Enter" || e.key === " "))) {
      e.preventDefault();
      open(line);
    }
  });
  return () => document.removeEventListener("scroll", cancel, { capture: true });
}

/// One hunk: its head (a 44pt button that folds it, inside a heading so
/// VoiceOver's headings rotor steps hunk to hunk), what a fold hides, its
/// lines.
function hunkEl(h, parser, onFold) {
  const sec = el("section", `m-df-hunk${h.folded ? " folded" : ""}`);
  const hd = el("h3", "m-df-h");
  const b = el("button", "m-df-hh");
  b.type = "button";
  b.dataset.key = h.key;
  b.setAttribute("aria-label", h.label);
  b.setAttribute("aria-description", h.hint); // git's raw @@ (Q3)
  b.setAttribute("aria-expanded", String(!h.folded));
  const chev = icon(h.folded ? "chevron-right" : "chevron-down", "chev");
  const hs = el("span", "hs");
  hs.append(...nums(h.added, h.deleted));
  b.append(chev, el("span", "at", h.at));
  if (h.fn) b.append(el("span", "fn", h.fn));
  b.append(hs);
  b.addEventListener("click", () => onFold(h.key));
  hd.append(b);
  sec.append(hd);
  if (h.folded) {
    const f = el("div", "m-df-fold", h.hidden);
    f.setAttribute("aria-hidden", "true"); // the head says it's collapsed
    f.addEventListener("click", () => onFold(h.key));
    sec.append(f);
  } else {
    const body = el("div", "m-df-lines");
    // A removed line has no number now: Open goes to the line after it.
    h.lines.forEach((r, i) => body.append(lineEl(r, parser, r.ln == null ? h.lines.slice(i).find((x) => x.ln != null)?.ln ?? null : null)));
    sec.append(body);
  }
  return sec;
}

/// The files as the list shows them (the pager's order): the agent's, under
/// the commit filter the list has.
function listedPaths(r) {
  if (!r.data) return [];
  return reviewModel({ ...r.data, filter: r.filter, nowMs: Date.now() }).files.rows.map((x) => x.path);
}

/// Go to another file of the review, in place (the pager pages; Back still
/// goes to the list).
function pageTo(ctx, path) {
  ctx.setNav(replaceTop(ctx.nav, { file: path }));
}

/// The pager (previous file, the count, next file) and the bubble that
/// takes you to the session to say something about this file.
function pagerEl(ctx, route, m, d) {
  const bar = el("div", "m-rv-tool");
  const pager = el("nav", "m-rv-pager m-glass");
  pager.setAttribute("aria-label", "Files");
  const p = m?.pager;
  const arrow = (dir, to, label) => {
    const b = el("button", `m-rv-pg ${dir}`);
    b.type = "button";
    b.setAttribute("aria-label", label);
    b.append(icon(dir === "prev" ? "chevron-left" : "chevron-right"));
    // Dimmed, not hidden (review B note 5): still found, says it's the end.
    if (!to) b.setAttribute("aria-disabled", "true");
    b.addEventListener("click", () => to && pageTo(ctx, to.path));
    return b;
  };
  const mid = el("button", "m-rv-pmid");
  mid.type = "button";
  mid.setAttribute("aria-label", p?.label ?? "Show all files");
  mid.append(el("b", null, p?.count || "Files"));
  if (p?.nextText) {
    const n = el("span", "next");
    n.append(el("span", null, p.nextText), icon("chevron-up"));
    mid.append(n);
  }
  mid.addEventListener("click", () => {
    const paths = listedPaths(entry(route.target));
    const entries = paths.map((path) => ({
      label: splitPath(path).name, sub: splitPath(path).dir || null, checked: path === route.file,
      onSelect: () => path !== route.file && pageTo(ctx, path),
    }));
    if (!entries.length) return ctx.pop();
    try {
      ctx.menu(mid, entries, { label: "Files" });
    } catch {
      sheetMenu(mid, entries, { label: "Files" });
    }
  });
  pager.append(arrow("prev", p?.prev, p?.prevLabel ?? "Previous file"), mid, arrow("next", p?.next, p?.nextLabel ?? "Next file"));
  const say = el("button", "m-rv-open m-rv-say m-glass");
  say.type = "button";
  say.setAttribute("aria-label", "Say something about this file in the session");
  say.append(icon("bubble"));
  say.disabled = !d?.anchor && !d?.card?.ref && !agentCards().some((c) => c.id === route.target && c.ref);
  say.addEventListener("click", () => sayInSession(ctx, d, route));
  bar.append(pager, say);
  return bar;
}

/// The bubble: open the agent's session to say what to change, the compose
/// line started "In <path>: ".
function sayInSession(ctx, d, route) {
  inSession(ctx, d, route.target, `In ${route.file}: `);
}

/// The agent's session by its card's ref, then (once it's in front) the
/// compose line open holding `prefill`, focused, for you to finish: nothing
/// is sent until Return. Without a ref the project's Sessions open and
/// nothing is started (there's no telling which terminal is the agent's).
async function inSession(ctx, d, target, prefill) {
  const ref = agentCards().find((c) => c.id === target)?.ref ?? d?.card?.ref ?? null;
  await openSession(ctx, d, target);
  if (!ref) return;
  const t0 = Date.now();
  while (document.body.dataset.mview !== "session" && Date.now() - t0 < 8000) await new Promise((r) => setTimeout(r, 50));
  if (document.body.dataset.mview !== "session") return;
  await new Promise((r) => requestAnimationFrame(() => r()));
  ctx.compose(prefill);
}

/// A line's menu (review E): the line lifted, the rest dimmed, the menu
/// under it headed "mobile.css · line 517 · added".
function lineMenuAt(ctx, route, d, diff, line) {
  const at = LINES.get(line);
  if (!at || diff.classList.contains("m-df-lifting")) return;
  const ref = agentCards().find((c) => c.id === route.target)?.ref ?? d?.card?.ref ?? null;
  const m = lineMenu(route.file, [at.row], { near: at.near, canQuote: !!ref, canOpen: !!d?.anchor });
  const act = {
    quote: () => inSession(ctx, d, route.target, m.quote),
    copy: () => copied(m.text, m.entries.find((e) => e.id === "copy").label === "Copy lines" ? "Lines copied" : "Line copied"),
    copyRef: () => copied(m.ref, `Copied ${m.ref}`),
    open: () => openFileAt(ctx, d.anchor, route.file, m.at),
  };
  const entries = m.entries.map((e) => ({ label: e.label, icon: e.icon, onSelect: act[e.id] }));
  line.classList.add("pressed");
  diff.classList.add("m-df-lifting");
  // The menu hangs from the line, at the code's start (the mockup's 64pt).
  const r = line.getBoundingClientRect();
  const from = { left: r.left + 64, right: r.left + 65, width: 1, top: r.top, bottom: r.bottom, height: r.height };
  let h;
  try {
    h = ctx.menu(from, entries, { label: m.label });
  } catch {
    h = sheetMenu(from, entries, { label: m.label });
  }
  const cap = el("div", "m-rv-mcap", m.caption);
  cap.setAttribute("aria-hidden", "true"); // the menu's name says it
  h?.el?.classList.add("m-rv-lmenu");
  h?.el?.prepend(cap);
  if (m.entries[0]?.id === "quote") h?.el?.querySelector(".m-menu-row")?.classList.add("m-rv-first");
  // The line lifted over the veil (the menu's catcher, dimmed: review.css),
  // where it was; the menu stays above it.
  const lifted = el("div", "m-df m-rv-lifted");
  lifted.setAttribute("aria-hidden", "true");
  const copy = line.cloneNode(true);
  copy.classList.remove("pressed", "m-df-pressing");
  for (const a of ["role", "tabindex", "aria-haspopup", "aria-expanded", "data-ln", "data-old"]) copy.removeAttribute(a);
  lifted.append(copy);
  lifted.style.top = `${r.top}px`;
  if (h?.el) {
    lifted.style.zIndex = h.el.style.zIndex;
    h.el.before(lifted);
  }
  const done = () => {
    lifted.remove();
    line.classList.remove("pressed");
    diff.classList.remove("m-df-lifting");
  };
  if (h?.closed) h.closed.then(done);
  else done();
}

/// Open the file in the project's editor at `line` (Open the file here).
async function openFileAt(ctx, a, path, line) {
  if (!a) return;
  if (activeAnchor()?.id !== a.id) setActiveAnchor(a.id);
  ctx.push({ view: "project", id: a.id, seg: "sessions", pane: "editor" });
  const { openInEditor } = await import("./editor.js");
  openInEditor(`${a.path.replace(/\/+$/, "")}/${path}`, undefined, { line: Math.max(1, line ?? 1), col: 1 });
}

/// A file of the review (review B, C, D): its head, its hunks, the pager.
export function renderFile(screen, route, ctx) {
  const root = el("div", "m-rv file");
  const { dir, name } = splitPath(route.file);
  const { chrome, nav, tool } = chromeEl();
  nav.append(titleEl(name, dir));
  const headEl = el("div", "m-rv-fhead");
  const diff = el("div", "m-df");
  diff.setAttribute("aria-label", `The changes to ${name}`);
  diff.setAttribute("role", "region");
  root.append(headEl, diff);
  screen.append(root);
  const r = entry(route.target);
  const parser = parserFor(route.file);
  const unpress = pressLines(diff, (line) => lineMenuAt(ctx, route, r.data, diff, line));
  const voWatch = new MutationObserver(() => lineButtons(diff));
  voWatch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-vo"] });
  let parts = null;
  let folds = storeGet(STORE_KEYS.reviewFolds) ?? {};
  let alive = true;

  const model = () => {
    const d = r.data;
    const f = d?.files.find((x) => x.path === route.file) ?? null;
    return fileDiffModel({ path: route.file, parts: parts ?? [], file: f, agent: d?.agent ?? {}, folds, paths: listedPaths(r) });
  };

  function paintHead(m) {
    nav.replaceChildren(titleEl(m.title, m.subtitle || dir));
    const path = el("div", "m-rv-fpath");
    path.append(document.createTextNode(dir ? `${dir}/` : ""), el("b", null, name));
    const meta = el("div", "m-rv-fmeta");
    meta.append(...nums(m.head.added, m.head.deleted));
    // Each part with its separator, so the AX sizes can drop the changes
    // and the commit (accessibility C) and their "·" with them.
    for (const x of m.head.meta) {
      const part = el("span", `m-rv-fm ${x.kind}`);
      part.append(sep(), el("span", x.mono ? "m-rv-mono" : null, x.text));
      meta.append(part);
    }
    const box = el("div", "m-rv-fbody");
    box.append(path, meta);
    headEl.setAttribute("aria-label", m.head.label);
    headEl.setAttribute("role", "group");
    headEl.replaceChildren(ftag(m.head.letter), box);
  }

  function paint() {
    if (!alive) return;
    const m = model();
    paintHead(m);
    tool.replaceChildren(pagerEl(ctx, route, m, r.data));
    if (!parts) {
      const p = el("p", "m-rv-note", "Reading the changes…");
      p.setAttribute("role", "status");
      diff.replaceChildren(p);
      return;
    }
    if (m.empty) return diff.replaceChildren(el("p", "m-rv-note", m.empty));
    diff.replaceChildren(...m.hunks.map((h) => hunkEl(h, parser, fold)));
    lineButtons(diff);
  }

  /// Fold or unfold one hunk (`key`), or every hunk (`all`: true / false).
  /// View state on this device only (Q4): nothing is marked reviewed.
  function fold(key, all = null) {
    folds = storeGet(STORE_KEYS.reviewFolds) ?? {};
    folds = all == null ? toggleFold(folds, key) : foldAll(folds, model().hunks.map((h) => h.key), all);
    storeSet(STORE_KEYS.reviewFolds, folds);
    paint();
    if (key) diff.querySelector(`.m-df-hh[data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
  }

  async function reread(fresh = false) {
    if (fresh) {
      await r.loading;
      await load(route.target, { fresh: true });
    } else await load(route.target);
    if (!alive) return;
    paint();
    const got = await fileParts(route.target, route.file);
    if (!alive) return;
    parts = got;
    paint();
  }

  const me = { target: route.target, file: route.file, model, fold, paint, reload: () => reread(true) };
  fileView = me;
  paint();
  reread();
  return () => {
    alive = false;
    unpress();
    voWatch.disconnect();
    if (fileView === me) fileView = null;
    chrome.remove();
  };
}

/// The top bar's trailing button: ⋯. On the summary: Refresh, Copy summary.
/// On a file: Copy as patch (git's diff, raw @@ and all, Q3), Copy path,
/// Fold all / Unfold all, Refresh.
export function reviewActions(route, ctx) {
  const b = el("button", "m-gc m-glass m-rv-more");
  b.type = "button";
  b.setAttribute("aria-label", route.file ? "More: copy as patch, copy path, fold all" : "More: refresh, copy summary");
  b.innerHTML = ICONS.more;
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    let entries;
    if (route.file) {
      const v = fileView?.file === route.file && fileView?.target === route.target ? fileView : null;
      const all = v?.model().allFolded ?? false;
      entries = [
        { label: "Copy as patch", icon: "copy", onSelect: () => copyPatch(route) },
        { label: "Copy path", onSelect: () => copied(route.file, "Path copied") },
        { label: all ? "Unfold all" : "Fold all", onSelect: () => v?.fold(null, !all) },
        { label: "Refresh", onSelect: () => refreshReview() },
      ];
    } else {
      entries = [
        { label: "Refresh", onSelect: () => refreshReview() },
        { label: "Copy summary", icon: "copy", onSelect: () => copySummary(route.target) },
      ];
    }
    try {
      ctx.menu(b, entries, { label: route.file ? splitPath(route.file).name : "Review" });
    } catch {
      sheetMenu(b, entries, { label: "Review" });
    }
  });
  return [b];
}

async function copied(text, done) {
  if (await copyText(text)) toast(done, "ok");
  else toast("Couldn't copy", "err");
}

/// The file's diff as git wrote it: what you paste into a session or a
/// terminal to say "this".
async function copyPatch(route) {
  const m = fileView?.file === route.file ? fileView.model() : null;
  const text = m?.patch || (await fileDiff(route.target, route.file));
  if (!text) return toast("No changes to copy", "info");
  await copied(text, "Patch copied");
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
