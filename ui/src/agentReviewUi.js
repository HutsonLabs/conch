// The agent change review (improvement #3): one scrolling, read-only
// multibuffer of everything an agent changed in its working tree, grouped by
// the turn that changed it and labelled with what the agent said it was
// doing, beside a list of those turns and files with how far the review has
// got ("2 of 4 reviewed"). Each hunk can be undone, staged or kept, each file
// undone or kept, without leaving the keyboard:
//
//   j / k        next / previous hunk        ]f / [f   next / previous file
//   ⌥⌫           undo the hunk               ⌥⇧⌫       undo the file
//   ⌥S           stage the hunk              ↩         open the file there
//   ⌥↩           keep the hunk               ⌥⇧↩       keep the file
//
// Opened with ⌘⇧Y (the workspace's agent) or the command palette. A view tab (editor.js
// openViewTab) hosts it; while the agent is still working it re-reads the
// tree every few seconds, and new changes appear in place.
//
// term.hut never answers or drives the agent: everything here acts on files
// in the working tree, through the same routes the rest of the app uses, so
// an SSH agent's review reads and writes on its own host —
//   the base        git_review_base (changes vs HEAD; HEAD's text asked for
//                   only where history has no base) and the file's local
//                   history (history_list / history_read, #6), which knows
//                   what the file was before the agent's first turn touched
//                   it and which turn made each version. A change nothing
//                   ties to the agent is shown read-only, "not attributed".
//   Undo            the hunk's reverse, applied to the file's text through
//                   editor.js rewriteFileText (an open buffer is edited as a
//                   buffer, one ⌘Z away; a closed file is written on its
//                   host against the hash it was read with, so an agent
//                   write in between is a conflict, never clobbered; local
//                   history keeps what it replaced). A file the agent
//                   created is moved to the Trash.
//   Stage           git's own hunks for the same lines, applied to the
//                   index with git_stage_hunk — the git view's mechanism
//                   (not in a jj workspace, which has no index)
//   Keep            a verdict only, kept per agent in localStorage
//
// The pure half (hunks, per-line turn attribution, grouping, the reviewed
// state) is agentReview.js; this file reads, paints and acts.
import { invoke } from "./tauri.js";
import { div, el, tildify } from "./dom.js";
import { toast } from "./toast.js";
import {
  openViewTab, findViewTab, updateViewTab, closeViewTab, readFileText, rewriteFileText, openInEditor, editorLook,
} from "./editor.js";
import { createExcerptView, stateLocate } from "./excerptView.js";
import { revertHunk } from "./localHistory.js";
import { parseUnifiedDiff, buildHunkPatch } from "./gitHunks.js";
import { snapAccess, indexActions } from "./gitSnapshot.js";
import { hostName } from "./remoteUi.js";
import {
  diffHunks, lineProvenance, hunkTurn, planChain, turnsOf, groupByTurn, hunkExcerpt, hunkKey,
  reviewState, decide, noteUndone, fileStatus, listRows, progress, pruneState, overlappingGitHunks,
  stepTo, hunkStat, NO_TURN, UNATTRIBUTED, attribution,
} from "./agentReview.js";
import { parseConflict } from "./remoteSave.js";
import { reviewPick, reviewTarget } from "./agentModel.js";
import { keymap, Prec, EditorView, gutter, GutterMarker } from "../vendor/codemirror/codemirror.js";

const READ_BATCH = 8; // files read at once — an SSH host is the slow case
const LIVE_MS = 3000; // re-check while the agent works
const IDLE_MS = 15000; // …and, slower, once it has stopped
const AGENT_EVERY = 5; // ticks between re-reads of the agent's own row
const NARROW_REM = 40; // below this the list stacks above the diff (CSS below)

/// hut-core's content hash (hex SHA-256) of an empty file.
const EMPTY_HASH = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const CHANGED = "That file changed since the review read it — nothing was written; the review has read it again";
const NOT_MINE = "Not attributed to this agent — the review won't undo it; open the file to change it yourself";

// --- which agent ----------------------------------------------------------

/// The agent's host, for keys and labels: null for this machine.
const connOf = (agent) => agent?.conn ?? null;
const agentLabel = (a) => a?.meta?.label || tildify(a?.meta?.cwd ?? "").split("/").pop() || a?.id || "agent";
const working = (a) => a?.live === true;

/// The agents on `conn`'s host (null: this machine), each stamped with the
/// conn it was read through — `agents_list` rows don't carry their host.
async function agentsOn(conn) {
  const rows = await invoke("agents_list", { conn });
  return (Array.isArray(rows) ? rows : []).map((a) => ({ ...a, conn }));
}

/// ⌘⇧Y: close the review in front, else review the active workspace's
/// agent — from the shared model (agentModel.reviewPick: the bound agent,
/// else a session or detached agent in the project, the one that most needs
/// you first), else agents_list's latest in its directory (or under it) on
/// the same host, however long ago it ran.
export async function toggleAgentReview() {
  const front = [...open.values()].find((r) => r.visible());
  if (front) {
    await closeViewTab(front.tab);
    return;
  }
  const A = await import("./anchors.js");
  const anchor = A.activeAnchor();
  if (!anchor) {
    toast("Open a project first — the review shows what its agent changed", "info");
    return;
  }
  // The shared model first (agentModel.js): a Claude session in one of the
  // project's terminals is reviewed like a detached agent — local history
  // credits its edits from its transcript — and is usually the one at work.
  const S = await import("./agentStore.js");
  if (!S.agentCardsLoaded()) await Promise.race([S.refreshAgentCards(), new Promise((r) => setTimeout(r, 4000))]);
  const card = reviewPick(S.agentCards(), anchor, A.connKey);
  if (card) {
    await reviewAgent(reviewTarget(card));
    return;
  }
  let agents;
  try {
    agents = await agentsOn(anchor.connection ?? null);
  } catch (e) {
    toast(`Couldn't list the agents — ${e}`, "err");
    return;
  }
  const within = (cwd) => !!cwd && (cwd === anchor.path || cwd.startsWith(anchor.path.replace(/\/$/, "") + "/"));
  const pick = agents.find((a) => a.id === anchor.agentId)
    ?? agents.filter((a) => within(a.meta?.cwd)).sort((x, y) => (y.mtime ?? 0) - (x.mtime ?? 0))[0];
  if (!pick) {
    toast("No agent has worked in this project", "info");
    return;
  }
  await reviewAgent(pick);
}

// --- the tab ---------------------------------------------------------------

const open = new Map(); // tab key -> review

/// Open (or bring forward) the review of agent `agent` (an agentsOn row).
export async function reviewAgent(agent) {
  if (!agent?.meta?.cwd) {
    toast(`${agentLabel(agent)} has no working directory to review`, "info");
    return null;
  }
  const conn = connOf(agent);
  const key = `review:${conn ? JSON.stringify(conn) : ""}:${agent.id}`;
  const existing = findViewTab(key);
  if (existing) {
    await openViewTab({ key });
    open.get(key)?.refresh();
    return existing;
  }
  ensureStyles();
  const r = createReview(agent, key);
  const tab = await openViewTab({
    key,
    title: `Review: ${agentLabel(agent)}`,
    tooltip: `What ${agent.kind === "session" ? agentLabel(agent) : agent.id} changed in ${agent.meta.cwd}${conn ? ` on ${hostName(conn)}` : ""}`,
    el: r.el,
    onShow: () => r.shown(),
    onClose: () => {
      open.delete(key);
      r.destroy();
    },
  });
  r.attach(tab);
  open.set(key, r);
  r.refresh();
  return tab;
}

// --- persistence -------------------------------------------------------------

const storeKey = (agent) => `hut.agentReview.${connOf(agent) ? JSON.stringify(connOf(agent)) : "local"}.${agent.id}`;

function loadState(agent) {
  try {
    return reviewState(JSON.parse(localStorage.getItem(storeKey(agent)) ?? "null"));
  } catch {
    return reviewState(null);
  }
}

function saveState(agent, state) {
  try {
    localStorage.setItem(storeKey(agent), JSON.stringify(state));
  } catch {
    /* a full or disabled store costs the verdicts' survival, nothing else */
  }
}

// --- reading the host ----------------------------------------------------------

/// `items` through `fn`, READ_BATCH at a time.
async function batched(items, fn) {
  for (let i = 0; i < items.length; i += READ_BATCH) await Promise.all(items.slice(i, i + READ_BATCH).map(fn));
}

/// Everything the review shows, read fresh: { files: [{ path, abs, status,
/// base, current, created, undoable, hunks }], turns, skipped, capped,
/// branch }. A file that can't be read as text (an untracked binary, one
/// gone since the listing) is named in `skipped` rather than failing the
/// review. Each hunk carries `attributed`: false puts it in the read-only
/// "not attributed" group, and a file is `undoable` as a whole (and
/// `created`, so trashable) only when every hunk of it is the agent's.
///
/// The listing (git_review_base) carries no HEAD text; HEAD's side is asked
/// for only for the files local history can't give a base, and kept in
/// `heads` (per commit) across the live loop's re-reads.
async function readChanges(agent, blobs, heads = new Map()) {
  const conn = connOf(agent);
  const cwd = agent.meta.cwd.replace(/\/$/, "");
  // Without a start time nobody's later save can be told apart from one
  // made before the agent: nothing is ruled out as someone else's, and
  // nothing without the agent's own versions is attributed to it.
  const started = agent.meta.started_at ? agent.meta.started_at * 1000 : Infinity;
  const base = await invoke("git_review_base", { path: cwd, conn });
  const oid = base?.head_oid ?? null;
  const files = [];
  const skipped = [];
  const allEntries = [];
  const blob = async (hash) => {
    if (!blobs.has(hash)) blobs.set(hash, await invoke("history_read", { hash, conn }));
    return blobs.get(hash);
  };
  const fail = (f, e) => skipped.push(`${f.path} (${String(e).slice(0, 80)})`);

  // 1. Each file as it is now, its history, and whose change it is.
  const read = [];
  await batched(base?.files ?? [], async (f) => {
    if (f.skip) {
      skipped.push(`${f.path} (${f.skip})`);
      return;
    }
    const abs = `${cwd}/${f.path}`;
    try {
      const current = f.status === "deleted" ? "" : await readFileText(abs, conn);
      const entries = (await invoke("history_list", { path: abs, conn }).catch(() => null))?.entries ?? [];
      const plan = planChain(entries, agent.id, started);
      if (plan.foreign) return; // someone else's change, not this agent's
      const who = attribution(entries, plan, { startedMs: started, status: f.status, mtime: f.mtime, btime: f.btime });
      if (plan.mine) allEntries.push(entries);
      read.push({ f, abs, current, plan, who });
    } catch (e) {
      fail(f, e);
    }
  });

  // 2. HEAD's side, only where no history version is the base and HEAD has
  // the file — one more call for whichever of those aren't cached yet.
  const headKey = (p) => `${oid}\0${p}`;
  const fromHead = (r) => !r.who.baseHash && !!oid && (r.f.status === "modified" || r.f.status === "deleted");
  const want = read.filter((r) => fromHead(r) && !heads.has(headKey(r.f.path))).map((r) => r.f.path);
  if (want.length) {
    for (const k of heads.keys()) if (!k.startsWith(`${oid}\0`)) heads.delete(k);
    const got = await invoke("git_review_base", { path: cwd, heads: want, conn });
    for (const g of got?.files ?? []) heads.set(headKey(g.path), { head: g.head ?? null, skip: g.skip ?? null });
  }

  // 3. The hunks, each credited to a turn — or to nobody.
  await batched(read, async ({ f, abs, current, plan, who }) => {
    try {
      let baseText = "";
      if (who.baseHash) baseText = await blob(who.baseHash);
      else if (fromHead({ f, who })) {
        const h = heads.get(headKey(f.path));
        if (!h || h.skip || h.head == null) {
          skipped.push(`${f.path} (${h?.skip ?? "no HEAD text"})`);
          return;
        }
        baseText = h.head;
      }
      const versions = [{ text: baseText }];
      if (plan.mine) for (const s of plan.steps) versions.push({ text: await blob(s.hash), tag: s.turn });
      if (versions.at(-1).text !== current) versions.push({ text: current, tag: null });
      const prov = lineProvenance(versions);
      const hunks = diffHunks(baseText, current).map((h) => {
        const turn = plan.mine ? hunkTurn(h, prov) : NO_TURN;
        // In a file the agent has versions of, a hunk no turn of it is
        // credited with is someone else's lines (or ones nobody recorded).
        const attributed = who.attributed && (!plan.mine || turn !== NO_TURN);
        return { ...h, turn: attributed ? turn : UNATTRIBUTED, attributed, key: hunkKey(f.path, h) };
      });
      if (!hunks.length) return;
      const undoable = hunks.every((h) => h.attributed);
      // A file is the agent's creation when its base had nothing in it, git
      // doesn't know it at HEAD, and all of it is the agent's: undoing all
      // of it is a delete.
      const created = undoable && !who.baseHash && !baseText && (f.status === "untracked" || f.status === "added");
      files.push({ path: f.path, abs, status: f.status, base: baseText, current, created, undoable, hunks });
    } catch (e) {
      fail(f, e);
    }
  });
  files.sort((a, b) => a.path.localeCompare(b.path));
  return {
    files,
    turns: turnsOf(allEntries, agent.id),
    skipped,
    capped: !!base?.capped,
    branch: base?.branch ?? null,
    access: snapAccess(base),
  };
}

// --- the review ----------------------------------------------------------------

/// A row number in the review's gutter: the new side's line, or the old
/// side's for a removed line.
class Num extends GutterMarker {
  constructor(text, cls) {
    super();
    this.text = text;
    this.cls = cls;
  }
  eq(o) { return o.text === this.text && o.cls === this.cls; }
  toDOM() {
    const s = document.createElement("span");
    s.textContent = this.text;
    if (this.cls) s.className = this.cls;
    return s;
  }
}

/// The gutter over excerpts whose `data.hunk.rows` are agentReview.js rows
/// (the commit review, commitReview.js, draws its lines the same way).
export const rowGutter = gutter({
  class: "cm-rv-nums",
  lineMarker(view, line) {
    const at = stateLocate(view.state, line.from);
    const row = at?.excerpt?.data?.hunk?.rows[at.line - 1];
    if (!row) return null;
    return row.kind === "del" ? new Num(String(row.o + 1), "del") : new Num(String(row.n + 1), "");
  },
  lineMarkerChange: (u) => u.docChanged || u.startState.doc !== u.state.doc,
  initialSpacer: () => new Num("0000", ""),
});

const GLYPH = { pending: "●", partial: "◐", kept: "✓", staged: "✓", reviewed: "✓", undone: "↺" };
const WORD = { kept: "kept", staged: "staged", reviewed: "reviewed", undone: "undone", partial: "", pending: "" };

function createReview(agent, key) {
  let a = agent; // the agent's row, refreshed now and then
  const conn = connOf(a);
  const cwd = a.meta.cwd.replace(/\/$/, "");
  const state = loadState(a);
  const blobs = new Map(); // history blob hash -> text, for this tab's life
  const heads = new Map(); // "commit\0path" -> HEAD's side, kept while HEAD stays put
  let tab = null;
  let data = { files: [], turns: new Map(), skipped: [], capped: false, branch: null, access: "legacy" };
  let groups = [];
  let specs = []; // FileSpecs as shown, in order
  let busy = false; // an action or a read is in flight
  let timer = null;
  let ticks = 0;
  let sig = ""; // the last diff-stat signature read
  let destroyed = false;

  const root = div("mb rv");
  const bar = div("mb-bar rv-bar");
  const title = el("span", "rv-title");
  const where = el("span", "rv-where");
  const refreshBtn = el("button", "mb-btn", "Refresh");
  refreshBtn.type = "button";
  refreshBtn.title = "Read the working tree again";
  bar.append(title, where, refreshBtn);
  const body = div("rv-body");
  const side = div("rv-list");
  side.setAttribute("aria-label", "Turns and files");
  const host = div("mb-host rv-host");
  const empty = div("rv-empty");
  empty.hidden = true;
  host.appendChild(empty);
  body.append(side, host);
  const foot = div("mb-foot");
  const hints = el("span", "mb-hints",
    "j k hunks · ]f next file · ⌥⌫ undo · ⌥S stage · ⌥↩ keep · ⌥⇧ the file · ↩ open · ⌘⇧Y close");
  const live = el("span", "rv-live");
  foot.append(hints, live);
  root.append(bar, body, foot);

  // --- the multibuffer ---

  const verdictOf = (k) => state.hunks[k] ?? null;

  /// What a file header and its bars repaint from: the row's status and its
  /// hunks' verdicts (excerptView rebuilds a widget when this changes).
  const statusFor = (spec) => {
    const keys = spec.data.hunks.map((h) => h.key);
    return { st: fileStatus(state, spec.data.rel, keys, spec.data.turn), v: keys.map(verdictOf) };
  };

  const btn = (label, keys, run, cls = "") => {
    const b = el("button", `rv-act ${cls}`.trim(), label);
    b.type = "button";
    b.title = keys;
    b.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      run();
    });
    return b;
  };

  function renderHeader(file, ctx) {
    const wrap = div("rv-head");
    if (file.data.first) wrap.appendChild(div("rv-turn", file.data.groupLabel));
    const h = div("cm-mb-header rv-file");
    const st = ctx.status?.st ?? "pending";
    h.appendChild(el("span", `rv-glyph ${st}`, GLYPH[st] ?? "●"));
    const cut = file.data.rel.lastIndexOf("/");
    const name = el("span", "cm-mb-name", file.data.rel.slice(cut + 1));
    name.title = `Open ${file.data.rel}`;
    name.addEventListener("mousedown", (e) => {
      e.preventDefault();
      openAt(file.data.abs, firstLine(file.data.hunks[0]));
    });
    h.appendChild(name);
    if (cut > 0) h.appendChild(el("span", "cm-mb-dir", file.data.rel.slice(0, cut)));
    if (file.data.turn > 0) h.appendChild(el("span", "rv-chip", `turn ${file.data.turn}`));
    if (file.data.turn === UNATTRIBUTED) h.appendChild(el("span", "rv-chip none", "not the agent's"));
    if (file.data.created) h.appendChild(el("span", "rv-chip new", "new file"));
    if (file.data.status === "deleted") h.appendChild(el("span", "rv-chip del", "deleted"));
    const stat = file.data.hunks.reduce((n, x) => {
      const s = hunkStat(x);
      return { added: n.added + s.added, deleted: n.deleted + s.deleted };
    }, { added: 0, deleted: 0 });
    const meta = el("span", "cm-mb-meta");
    meta.append(el("span", "rv-add", `+${stat.added}`), " ", el("span", "rv-del", `−${stat.deleted}`));
    if (WORD[st]) meta.append(` · ${WORD[st]}`);
    h.appendChild(meta);
    // Undo file only where every change in the file is the agent's: else it
    // would put back someone else's edits too (its own hunks still undo).
    if (file.data.undoable) {
      h.append(btn(file.data.created ? "Trash file" : "Undo file",
        "⌥⇧⌫ — put the whole file back as it was before the agent", () => undoFile(file)));
    }
    h.append(btn("Keep file", "⌥⇧↩ — mark every hunk of this file reviewed", () => keepFile(file), "keep"));
    wrap.appendChild(h);
    return wrap;
  }

  function renderExcerptBar(file, ex, ctx) {
    const v = ctx.status?.v?.[ctx.ei] ?? null;
    const b = div(`rv-hunk${v ? ` ${v}` : ""}`);
    b.appendChild(el("span", "rv-hunk-h", ex.data.hunk.header));
    if (v) b.appendChild(el("span", "rv-verdict", v));
    if (ex.data.hunk.attributed) b.append(btn("Undo", "⌥⌫ — put this hunk back as it was", () => undoHunk(file, ex.data.hunk)));
    // A jj workspace has no index to stage into.
    if (indexActions(data.access).stage) b.append(btn("Stage", "⌥S — stage these lines in git", () => stageHunk(file, ex.data.hunk)));
    b.append(btn("Keep", "⌥↩ — mark this hunk reviewed", () => keepHunks(file, [ex.data.hunk]), "keep"));
    return b;
  }

  /// The spec and hunk under the caret.
  function caret() {
    const at = handle.locate();
    if (!at) return null;
    return { spec: at.file, hunk: at.excerpt.data.hunk, row: at.excerpt.data.hunk.rows[at.line - 1] };
  }
  const onCaret = (fn) => () => {
    const c = caret();
    if (c && !busy) fn(c);
    return true;
  };

  const hunkStarts = () => handle.files().flatMap((f) => f.excerpts.map((e) => e.docFrom));
  const fileStarts = () => handle.files().map((f) => f.excerpts[0].docFrom);
  const jump = (pos) => {
    if (pos < 0) return true;
    handle.view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: "start", yMargin: 48 }),
    });
    return true;
  };
  const step = (starts, dir) => () => jump(stepTo(starts(), handle.view.state.selection.main.head, dir));

  const handle = createExcerptView({
    parent: host,
    files: [],
    readOnly: true,
    lineNumbers: false,
    theme: editorLook.theme,
    extensions: [
      Prec.high(keymap.of([
        { key: "j", run: step(hunkStarts, 1) },
        { key: "k", run: step(hunkStarts, -1) },
        { key: "] f", run: step(fileStarts, 1) },
        { key: "[ f", run: step(fileStarts, -1) },
        { key: "Alt-Backspace", run: onCaret((c) => undoHunk(c.spec, c.hunk)) },
        { key: "Shift-Alt-Backspace", run: onCaret((c) => undoFile(c.spec)) },
        { key: "Alt-s", run: onCaret((c) => indexActions(data.access).stage && stageHunk(c.spec, c.hunk)) },
        { key: "Alt-Enter", run: onCaret((c) => keepHunks(c.spec, [c.hunk])) },
        { key: "Shift-Alt-Enter", run: onCaret((c) => keepFile(c.spec)) },
        { key: "Enter", run: onCaret((c) => openAt(c.spec.data.abs, rowLine(c.row, c.hunk))) },
      ])),
      rowGutter,
      editorLook.highlight(),
    ],
    renderHeader,
    renderExcerptBar,
    // The widgets' buttons close over the hunks they were drawn for, so a
    // hunk that changed under them is a new widget.
    widgetKey: (file, ex) => (ex
      ? `${ex.data.hunk.key}|${ex.data.hunk.attributed}`
      : `${file.data.groupLabel}|${file.data.first}|${file.data.undoable}|${file.data.created}|${file.data.hunks.map((h) => h.key).join(",")}`),
  });

  // --- painting ---

  function build() {
    groups = groupByTurn(data.files, data.turns);
    specs = [];
    for (const g of groups) {
      g.files.forEach((f, i) => {
        specs.push({
          path: `${g.turn}:${f.path}`,
          label: f.path,
          readOnly: true,
          data: {
            rel: f.path, abs: f.abs, turn: g.turn, first: i === 0, groupLabel: g.label,
            status: f.status, created: f.created, undoable: f.undoable, base: f.base, current: f.current,
            hunks: f.hunks,
          },
          excerpts: f.hunks.map((h) => hunkExcerpt(h, { hunk: h })),
        });
      });
    }
    // Keep the reader where they were: the same hunk if it's still here,
    // else the same scroll offset.
    const at = handle.files().length ? caret() : null;
    const top = handle.view.scrollDOM.scrollTop;
    handle.setFiles(specs);
    for (const s of specs) handle.setFileStatus(s.path, statusFor(s));
    const back = at && handle.files().flatMap((f) => f.excerpts).find((e) => e.data.hunk.key === at.hunk.key);
    if (back) handle.view.dispatch({ selection: { anchor: back.docFrom } });
    requestAnimationFrame(() => {
      handle.view.requestMeasure();
      handle.view.scrollDOM.scrollTop = top;
    });
    empty.hidden = specs.length > 0;
    paint();
  }

  /// The list, the toolbar, the footer and the tab's status line.
  function paint() {
    const rows = listRows(groups, state, data.turns);
    const prog = progress(rows);
    title.textContent = `Review · ${a.kind === "session" ? "Claude session" : a.id}`;
    where.textContent = [agentLabel(a), tildify(cwd) + (data.branch ? ` · ${data.branch}` : ""),
      conn ? hostName(conn) : null].filter(Boolean).join("  ");
    side.textContent = "";
    const total = rows.reduce((n, g) => n + g.files.length, 0);
    const head = div("rv-list-head", `${agentLabel(a)} · ${total} ${total === 1 ? "file" : "files"}`);
    // Narrow (a phone, a thin panel), the list sits above the diff and folds
    // away to give it the room; its head unfolds it again.
    head.addEventListener("click", () => {
      if (narrow()) side.classList.toggle("folded");
    });
    side.appendChild(head);
    for (const g of rows) {
      side.appendChild(div("rv-list-turn", g.label));
      for (const f of g.files) {
        const r = div(`rv-row ${f.status}`);
        r.appendChild(el("span", `rv-glyph ${f.status}`, GLYPH[f.status] ?? "●"));
        r.appendChild(el("span", "rv-row-name", f.path.slice(f.path.lastIndexOf("/") + 1)));
        r.title = f.path;
        const meta = el("span", "rv-row-meta");
        if (f.status === "pending" || f.status === "partial") {
          meta.append(el("span", "rv-add", `+${f.added}`), " ", el("span", "rv-del", `−${f.deleted}`));
        } else {
          meta.textContent = WORD[f.status];
        }
        r.appendChild(meta);
        r.addEventListener("mousedown", (e) => {
          e.preventDefault();
          const range = handle.rangeOf(`${g.turn}:${f.path}`, 0);
          if (range) {
            // Narrow, picking a file drills into its diff.
            if (narrow()) side.classList.add("folded");
            jump(range.from);
            handle.focus();
          }
        });
        side.appendChild(r);
      }
    }
    side.appendChild(div("rv-progress", prog.text));
    const notes = [];
    if (data.skipped.length) notes.push(`${data.skipped.length} not shown: ${data.skipped.slice(0, 3).join(", ")}`);
    if (data.capped) notes.push("showing the first 300 changed files");
    if (notes.length) side.appendChild(div("rv-note", notes.join(" · ")));
    empty.textContent = `Nothing to review — ${agentLabel(a)} has no changes left in ${tildify(cwd)}.`;
    live.textContent = working(a) ? "agent still running · new changes appear live" : `agent ${a.state ?? "stopped"}`;
    live.classList.toggle("on", working(a));
    if (tab) updateViewTab(tab, { statusText: prog.total ? prog.text : "nothing to review", statusClass: "" });
  }

  const repaintFiles = (paths) => {
    for (const s of specs) if (!paths || paths.includes(s.data.rel)) handle.setFileStatus(s.path, statusFor(s));
    saveState(a, state);
    paint();
  };

  // --- reading ---

  async function refresh({ quiet = false } = {}) {
    if (busy || destroyed) return;
    busy = true;
    try {
      const next = await readChanges(a, blobs, heads);
      if (destroyed) return;
      data = next;
      pruneState(state, data.files.flatMap((f) => f.hunks.map((h) => h.key)));
      saveState(a, state);
      build();
    } catch (e) {
      if (!quiet) toast(`Couldn't read ${tildify(cwd)} — ${e}`, "err");
    } finally {
      busy = false;
    }
  }

  /// The live loop: a cheap diff-stat signature every few seconds, and a
  /// full read only when it moved. The agent's own state is re-read now and
  /// then, which slows the loop once it has stopped.
  async function tick() {
    timer = null;
    if (destroyed) return;
    if (visible() && !busy) {
      if (++ticks % AGENT_EVERY === 0) {
        if (a.kind === "session") {
          // A session's state is the shared model's card for it.
          const S = await import("./agentStore.js");
          const me = S.agentCards().map(reviewTarget).find((x) => x?.id === a.id);
          a = me ? { ...a, live: me.live, state: me.state, mtime: me.mtime } : { ...a, live: false, state: "ended" };
        } else {
          const rows = await agentsOn(conn).catch(() => null);
          const me = rows?.find((x) => x.id === a.id);
          if (me) a = me;
        }
      }
      const stat = await invoke("git_diff_stat", { path: cwd, conn }).catch(() => null);
      // A rewrite that keeps a file's line counts doesn't move the stat;
      // the agent's stream does, as it writes (re-read every AGENT_EVERY).
      const next = JSON.stringify([stat?.files ?? null, a.mtime ?? 0]);
      if (stat && next !== sig) {
        sig = next;
        await refresh({ quiet: true });
      } else {
        paint();
      }
    }
    if (!destroyed) timer = setTimeout(tick, working(a) ? LIVE_MS : IDLE_MS);
  }

  const visible = () => root.isConnected && root.offsetParent !== null;
  /// The stacked layout (the CSS's container query, NARROW_REM).
  const narrow = () => root.clientWidth > 0 && root.clientWidth < NARROW_REM * 16;

  // --- acting ---

  const openAt = async (abs, line) => {
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
    await openInEditor(abs, undefined, { line: Math.max(1, line), col: 1 });
  };
  const firstLine = (h) => h.rows.find((r) => r.kind !== "ctx" && r.n != null)?.n + 1 || h.newStart || 1;
  const rowLine = (row, h) => (row?.n != null ? row.n + 1 : firstLine(h));

  /// Run one action with the review locked, then read the tree again.
  async function act(fn) {
    if (busy) return;
    busy = true;
    let reread = true;
    try {
      reread = (await fn()) !== false;
    } catch (e) {
      // A hash-checked write refused: the file changed between the read the
      // undo was computed from and the write (the agent is still working).
      // Nothing was written; the re-read below shows what it holds now.
      if (parseConflict(e)) toast(CHANGED, "err");
      else toast(String(e), "err");
    } finally {
      busy = false;
    }
    if (reread) await refresh({ quiet: true });
  }

  function keepHunks(spec, hunks) {
    decide(state, hunks.map((h) => h.key), "kept");
    repaintFiles([spec.data.rel]);
    // The next hunk still waiting, so ⌥↩ walks the review.
    const next = handle.files().flatMap((f) => f.excerpts).find((e) => !verdictOf(e.data.hunk.key));
    if (next) jump(next.docFrom);
  }

  const keepFile = (spec) => keepHunks(spec, spec.data.hunks);

  function undoHunk(spec, hunk) {
    const d = spec.data;
    if (!hunk.attributed) {
      toast(NOT_MINE, "info");
      return;
    }
    // The whole of a file the agent created, or of one it deleted, is the
    // file itself.
    if ((d.created && d.hunks.length === 1) || (d.status === "deleted" && d.undoable)) return undoFile(spec);
    return act(async () => {
      let ok = false;
      await rewriteFileText(d.abs, conn, (text) => {
        const next = revertHunk(text, hunk);
        ok = next != null;
        return { text: next ?? text };
      });
      if (!ok) {
        toast(CHANGED, "err");
        return true;
      }
      noteUndone(state, d.rel, d.turn);
      toast(`Undid a hunk of ${d.rel} — its history (⌘⌥Y) keeps what was replaced`, "info");
      return true;
    });
  }

  function undoFile(spec) {
    const d = spec.data;
    if (!d.undoable) {
      toast(d.turn === UNATTRIBUTED ? NOT_MINE
        : `${d.rel} also has changes not attributed to the agent — undo its hunks one by one`, "info");
      return;
    }
    return act(async () => {
      if (d.created) {
        // Only the file the review saw the agent create: anything since is
        // a reason to look again, not to trash.
        if ((await readFileText(d.abs, conn)) !== d.current) {
          toast(CHANGED, "err");
          return true;
        }
        await invoke("fs_trash", { path: d.abs, conn });
        toast(`Moved ${d.rel} to the Trash — the agent created it`, "info");
      } else if (d.status === "deleted") {
        // fs_create never replaces a file, so one the agent put back since
        // is an error, not overwritten; the write is then checked against
        // the empty file just made.
        await invoke("fs_create", { path: d.abs, isDir: false, conn });
        await invoke("fs_write_text", { path: d.abs, contents: d.base, baseHash: EMPTY_HASH, conn });
        toast(`Restored ${d.rel}, which the agent deleted`, "info");
      } else {
        // The base, only over the text the review showed: a file that moved
        // since would lose changes nobody has seen.
        let ok = false;
        await rewriteFileText(d.abs, conn, (text) => {
          ok = text === d.current;
          return { text: ok ? d.base : text };
        });
        if (!ok) {
          toast(CHANGED, "err");
          return true;
        }
        toast(`Put ${d.rel} back as it was before the agent — its history (⌘⌥Y) keeps the agent's version`, "info");
      }
      // Every turn's row of the file: it is all back.
      for (const s of specs) if (s.data.rel === d.rel) noteUndone(state, d.rel, s.data.turn);
      return true;
    });
  }

  function stageHunk(spec, hunk) {
    const d = spec.data;
    return act(async () => {
      const diff = await invoke("git_file_diff", { path: cwd, file: d.rel, staged: false, conn });
      const gitFile = parseUnifiedDiff(diff).find((f) => f.hunks.length);
      const hits = overlappingGitHunks(hunk, gitFile);
      for (const g of hits) await invoke("git_stage_hunk", { path: cwd, patch: buildHunkPatch(gitFile, g), conn });
      decide(state, [hunk.key], "staged");
      repaintFiles([d.rel]);
      if (!hits.length) toast("Those lines are already in the index — marked staged", "info");
      return false; // staging changes the index, not the review
    });
  }

  refreshBtn.addEventListener("mousedown", (e) => {
    e.preventDefault();
    refresh();
  });

  return {
    el: root,
    get tab() { return tab; },
    visible,
    attach(t) {
      tab = t;
      paint();
      timer = setTimeout(tick, LIVE_MS);
    },
    shown() {
      paint();
      requestAnimationFrame(() => {
        handle.view.requestMeasure();
        handle.focus();
      });
    },
    refresh: () => refresh(),
    destroy() {
      destroyed = true;
      clearTimeout(timer);
      handle.destroy();
    },
  };
}

// --- styles --------------------------------------------------------------------
// Rides along here like newAgent.js's: the .mb shell, .cm-mb-header and
// .mb-foot come from index.html (#8's multibuffer); this adds the review's
// turn list, hunk bars, +/− line colours and verdict glyphs. Catppuccin tokens
// only, so every theme, light ones included, follows.
const CSS = `
.rv-bar{margin:0.375rem 1rem}
.rv-title{flex:none;color:var(--text);font-weight:600}
.rv-where{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  font-family:var(--font-mono);color:var(--subtext)}
.mb.rv{container:rv-review / inline-size}
.rv-body{flex:1;min-height:0;display:flex}
.rv-list{flex:none;width:15rem;overflow-y:auto;border-right:1px solid var(--border);
  padding:0.25rem 0 0.5rem;font-size:0.6875rem;color:var(--text-alt);background:var(--bg-alt)}
html:not(.mobile):not([data-glass="solid"]) .rv-list{background:color-mix(in srgb,var(--surface) 28%,transparent)}
.rv-list-head{padding:0.375rem 0.75rem;color:var(--text);font-weight:600}
.rv-list-turn{padding:0.5rem 0.75rem 0.1875rem;font-size:0.625rem;letter-spacing:0.02em;
  color:var(--ctp-mauve);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rv-row{display:flex;align-items:baseline;gap:0.375rem;padding:0.1875rem 0.75rem 0.1875rem 1rem;cursor:pointer}
.rv-row:hover{background:var(--row-stripe)}
.rv-row-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--font-mono)}
.rv-row-meta{flex:none;font-size:0.625rem;color:var(--subtext);font-variant-numeric:tabular-nums}
.rv-row.kept .rv-row-name,.rv-row.staged .rv-row-name,.rv-row.reviewed .rv-row-name,
.rv-row.undone .rv-row-name{color:var(--subtext)}
.rv-progress{margin:0.75rem 0.75rem 0;padding-top:0.5rem;border-top:1px solid var(--border);color:var(--text)}
.rv-note{margin:0.375rem 0.75rem 0;color:var(--subtext);line-height:1.4}
.rv-glyph{flex:none;width:0.75rem;text-align:center;color:var(--ctp-peach)}
.rv-glyph.kept,.rv-glyph.staged,.rv-glyph.reviewed{color:var(--green)}
.rv-glyph.undone{color:var(--ctp-overlay1)}
.rv-glyph.partial{color:var(--ctp-yellow)}
.rv-add{color:var(--green)}
.rv-del{color:var(--red)}
.rv-host{position:relative}
.rv-empty{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;
  padding:2rem;font-size:0.75rem;color:var(--subtext);text-align:center}
.rv-empty[hidden]{display:none}
.rv-live{white-space:nowrap}
.rv-live.on{color:var(--green)}
/* A block widget's max-content would widen .cm-content (which never
   shrinks) past the pane; inline-size containment makes the bars take the
   content's width instead, and their own text clips. */
.rv-head,.rv-hunk{contain:inline-size;overflow:hidden}
.rv-head{user-select:none}
.rv-file{flex-wrap:wrap;row-gap:0.25rem}
.rv-file .cm-mb-dir{flex:0 1 auto}
.rv-turn{padding:0.75rem 0.75rem 0.25rem;font:600 0.75rem var(--font-ui);color:var(--ctp-mauve);
  background:var(--bg)}
.rv-file{align-items:center}
.rv-chip{flex:none;font-size:0.625rem;padding:0 0.3125rem;border-radius:0.25rem;
  color:var(--ctp-mauve);background:color-mix(in srgb,var(--ctp-mauve) 14%,transparent)}
.rv-chip.new{color:var(--green);background:color-mix(in srgb,var(--ctp-green) 14%,transparent)}
.rv-chip.del{color:var(--red);background:color-mix(in srgb,var(--ctp-red) 14%,transparent)}
.rv-chip.none{color:var(--subtext);background:color-mix(in srgb,var(--ctp-overlay1) 14%,transparent)}
.rv-act{flex:none;border:1px solid var(--border);background:transparent;color:var(--text-alt);
  font:0.625rem var(--font-ui);padding:0.0625rem 0.4375rem;border-radius:0.3125rem;cursor:pointer}
.rv-act:hover{border-color:var(--accent);color:var(--accent)}
.rv-act.keep:hover{border-color:var(--green);color:var(--green)}
.rv-hunk{display:flex;align-items:center;gap:0.375rem;padding:0.1875rem 0.75rem;
  font:0.6875rem var(--font-mono);color:var(--ctp-overlay1);user-select:none;
  background:color-mix(in srgb,var(--ctp-blue) 7%,transparent);border-top:1px solid var(--border)}
.rv-hunk-h{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rv-verdict{flex:none;color:var(--green);font-family:var(--font-ui)}
.rv-hunk.kept,.rv-hunk.staged{opacity:0.7}
.cm-rv-add{background:color-mix(in srgb,var(--ctp-green) 13%,transparent)}
.cm-rv-del{background:color-mix(in srgb,var(--ctp-red) 13%,transparent)}
.cm-rv-wadd{background:color-mix(in srgb,var(--ctp-green) 30%,transparent);border-radius:0.125rem}
.cm-rv-wdel{background:color-mix(in srgb,var(--ctp-red) 30%,transparent);border-radius:0.125rem}
.cm-rv-nums .cm-gutterElement{padding:0 0.5rem 0 0.75rem;color:var(--ctp-overlay0);
  font-variant-numeric:tabular-nums;text-align:right}
.cm-rv-nums .cm-gutterElement .del{color:color-mix(in srgb,var(--red) 70%,transparent)}
/* A phone, or a thin panel: the list stacks above the diff, capped so the
   diff keeps most of the height, and folds to its head (tap it) — picking a
   file folds it too, drilling into that file's hunks. */
@container rv-review (max-width: 40rem){
  .rv-body{flex-direction:column}
  .rv-list{width:auto;max-height:40%;border-right:0;border-bottom:1px solid var(--border)}
  .rv-list.folded{max-height:none;overflow:hidden;padding-bottom:0}
  .rv-list.folded>:not(.rv-list-head){display:none}
  .rv-list-head{display:flex;gap:0.5rem;cursor:pointer}
  .rv-list-head::after{content:"▾";margin-left:auto;color:var(--subtext)}
  .rv-list.folded .rv-list-head::after{content:"▸"}
  .rv-row{padding-top:0.375rem;padding-bottom:0.375rem}
  .rv-bar .rv-where{display:none}
}
html.mobile .mb.rv .mb-hints{display:none}
`;

export function ensureStyles() {
  if (document.getElementById?.("agent-review-style")) return;
  const s = document.createElement("style");
  s.id = "agent-review-style";
  s.textContent = CSS;
  document.head.appendChild(s);
}
