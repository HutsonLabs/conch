// The diff inbox (#10), DOM half: one place to audit everything your agents
// have changed and not committed, without opening each repo.
//
// The problem it solves: an agent run of any length leaves its work spread
// across a worktree, and the fleet card only ever says how much of it there is
// (+412 −87). That number is enough to know something happened and useless for
// deciding whether it was right. The inbox turns it into a list: every changed
// file, the live diff of each (not a claim about it), per-hunk sign-off, and a
// jump into the editor at the changed line.
//
// Three rules it lives by:
//   · Off until asked. The toggle on the fleet bar is hidden until some agent
//     has uncommitted work, and the panel itself is an overlay.
//   · The diff is the FILE's uncommitted diff, not "the agent's edits" — git
//     cannot tell the two apart, and a hunk you typed yourself sits in the same
//     list. The copy says so rather than implying an attribution git can't make.
//   · Every read and every write carries the conn of the workspace the agent
//     runs in, captured with the file — never the active anchor's. A diff taken
//     against whichever workspace happens to be in front is a diff of the wrong
//     repo, and a revert written there is a corruption.
//
// The feed is the fleet poll (dashboard.js): each tick hands this module one
// agent's `git status` for its cwd. Nothing here polls, and nothing here knows
// what a runtime is.
//
// The model, the review store and every revert decision are pure and live in
// diffInbox.js (pinned by ui/test/diffInbox.test.js). Diff parsing is
// gitHunks.js's and diff rendering is diff.js's renderHunkDiff — this file
// writes neither.
import { invoke } from "./tauri.js";
import { div, el, mkBtn } from "./dom.js";
import { toast, confirmDialog } from "./toast.js";
import { asDialog, setPressed } from "./a11y.js";
import { parseUnifiedDiff } from "./gitHunks.js";
import { renderHunkDiff } from "./diff.js";
import { getUiState, saveUiState } from "./uistate.js";
import { normDir, displayPath, sameHost } from "./hostPaths.js";
import {
  createEditSet,
  editSetSummary,
  pageSlice,
  capNote,
  hunkId,
  isReviewed,
  withReviewed,
  reviewProgress,
  hunkNewLine,
  hunksAsDiff,
  revertBlocker,
  planHunkRevert,
  planFileRevert,
  INBOX_PAGE,
  HUNK_PAGE,
} from "./diffInbox.js";

// The editor and the anchor list arrive lazily, behind seams the suite can
// fill. Both are large graphs (CodeMirror; the SSH modal, menus and the trust
// flow) and neither has any business loading because a toolbar button was
// built — the editor is only needed once someone clicks Open, and the anchors
// only to answer "is that file on the machine you are looking at?".
//
// Until anchors.js lands, that question answers "no", which disables an Open
// button for the microtask it takes to arrive.
let anchorsMod = null;
let editorMod = null;
export function _setAnchorsForTest(m) {
  anchorsMod = m;
}
export function _setEditorForTest(m) {
  editorMod = m;
}
const currentConn = () => anchorsMod?.activeConn?.() ?? null;
const editorApi = async () => (editorMod ??= await import("./editor.js"));

// --- What the inbox holds -----------------------------------------------------
// One entry per agent that has uncommitted work, keyed by agent id: the id is
// the only handle that survives a rename, a host switch and a restart, which
// is what the review marks have to hang off.

const inbox = new Map(); // agentId -> { id, label, root, conn, hostKey, set }

let btnEl = null;

/// Mount the toggle on the fleet bar. Called once, from dashboard.js buildBar.
///
/// Review marks are wiped here rather than migrated. They used to be keyed by
/// conversation and are keyed by agent id now, so every mark on disk points at
/// something this build cannot resolve — and a mark that silently attaches to
/// the wrong file is worse than an empty inbox. One launch of unsigned hunks
/// is the whole cost.
export function mountDiffInbox(button) {
  btnEl = button;
  saveUiState({ diffInbox: {} });
  if (!anchorsMod) import("./anchors.js").then((m) => (anchorsMod ??= m)).catch(() => {});
  button.addEventListener("click", () => openDiffInbox());
  refreshDiffInbox();
}

/// The porcelain letter git_changed_files reports, as a word for the row.
/// Anything unrecognised keeps its letter rather than being renamed "changed":
/// a row that guesses is worse than one that quotes git.
export function statusWord(entry) {
  if (entry?.conflicted) return "conflicted";
  switch (entry?.status) {
    case "M": return "modified";
    case "A": return "added";
    case "D": return "deleted";
    case "R": return "renamed";
    case "U": return "untracked";
    default: return String(entry?.status ?? "");
  }
}

/// File one agent's uncommitted work, as the fleet poll last read it.
///
/// `entries` is git_changed_files' output for `agent.cwd` — repo-relative
/// paths — so the set is REPLACED rather than added to: a file that has been
/// committed or reverted since the last tick must leave the inbox, and the
/// only thing that knows it has is git's answer this tick.
export function noteAgentEdits(agent, entries) {
  const id = agent?.id;
  const root = normDir(agent?.cwd ?? "");
  if (!id || !root) return;
  const list = entries ?? [];
  if (!list.length) {
    inbox.delete(id);
    refreshDiffInbox();
    return;
  }
  const hit = inbox.get(id) ?? { set: createEditSet() };
  const rec = {
    id,
    label: agent.label || id,
    root,
    conn: agent.conn ?? null,
    hostKey: agent.hostKey ?? "local",
    set: hit.set,
  };
  rec.set.clear();
  const at = Date.now();
  for (const e of list) {
    if (!e?.path) continue;
    rec.set.note({
      path: `${root}/${e.path}`,
      root,
      conn: rec.conn,
      hostKey: rec.hostKey,
      status: statusWord(e),
      at,
    });
  }
  // The cap is stated, never silent: a review surface that quietly forgets
  // files is worse than one that admits it can't hold them all.
  if (rec.set.dropped) console.warn(`diff inbox: ${capNote("file", rec.set.dropped)}`);
  inbox.set(id, rec);
  refreshDiffInbox();
}

/// Drop the agents the fleet no longer lists. An agent dir that has been
/// deleted has no work to review, and a stale section would invite a revert
/// against a repo nobody is watching any more.
export function pruneAgentEdits(liveIds) {
  const live = new Set(liveIds ?? []);
  let gone = false;
  for (const id of [...inbox.keys()]) {
    if (live.has(id)) continue;
    inbox.delete(id);
    expandedFor(id).clear();
    gone = true;
  }
  if (gone) refreshDiffInbox();
}

/// Every agent with work, newest-touched first — the panel's render order and
/// the toggle's count in one place.
function sections() {
  return [...inbox.values()]
    .map((rec) => ({ rec, files: rec.set.files() }))
    .filter((s) => s.files.length);
}

const totalFiles = (list) => list.reduce((n, s) => n + s.files.length, 0);

/// Repaint the toggle, and the panel if it is open.
function refreshDiffInbox() {
  if (!btnEl) return;
  const list = sections();
  const n = totalFiles(list);
  btnEl.hidden = !n;
  const count = btnEl.querySelector(".hk-count");
  if (count) {
    count.hidden = !n;
    count.textContent = String(n);
  }
  const who = list.length === 1 ? list[0].rec.label : `${list.length} agents`;
  btnEl.title = n ? `Uncommitted edits — ${editSetSummary(new Array(n))} across ${who}`
                  : "Uncommitted edits";
  btnEl.setAttribute("aria-label", btnEl.title);
  setPressed(btnEl, !!overlay);
  if (overlay) render();
}

// --- The panel --------------------------------------------------------------

let overlay = null; // non-null exactly while the panel is open
let listEl = null;
let statusEl = null;
let releaseDialog = null;

// Per-file view state, keyed by the edit set's file key. Kept OUTSIDE the
// overlay so reopening the panel lands where the reader left it.
const expanded = new Map(); // agentId -> Set(fileKey)
const loaded = new Map(); // fileKey -> { text, file, staged, error, page }
let filePage = 1; // how many pages of the file list have been asked for

const expandedFor = (id) => {
  let s = expanded.get(id);
  if (!s) expanded.set(id, (s = new Set()));
  return s;
};

const reviewed = (agentId, fileKey, id) =>
  isReviewed(getUiState().diffInbox, agentId, fileKey, id);

function setReviewed(agentId, fileKey, id, on) {
  saveUiState({
    diffInbox: withReviewed(getUiState().diffInbox, agentId, fileKey, id, on),
  });
}

function closeDiffInbox() {
  if (!overlay) return;
  releaseDialog?.();
  releaseDialog = null;
  overlay.remove();
  overlay = null;
  listEl = statusEl = null;
  if (btnEl) setPressed(btnEl, false);
}

/// Fetch one file's live diff. The unstaged diff is the truth about what is on
/// disk vs the index; when it is empty the change has already been staged (or
/// committed), and the staged diff is shown instead — read-only, because
/// reverting it would have to move the index too and this feature does not
/// touch the index.
async function loadFile(rec) {
  if (!rec.root) return { error: "outside the workspace — no diff available" };
  const args = { path: rec.root, file: rec.path.slice(rec.root.length + 1), conn: rec.conn };
  try {
    let text = await invoke("git_file_diff", { ...args, staged: false });
    let staged = false;
    if (!text.trim()) {
      text = await invoke("git_file_diff", { ...args, staged: true });
      staged = true;
    }
    const files = parseUnifiedDiff(text);
    const file = files.find((f) => f.hunks.length) ?? null;
    return { text, file, staged: staged && !!file, page: 1 };
  } catch (e) {
    return { error: String(e) };
  }
}

async function toggleFile(agentId, rec) {
  const open = expandedFor(agentId);
  if (open.has(rec.key)) {
    open.delete(rec.key);
    render();
    return;
  }
  open.add(rec.key);
  render();
  if (!loaded.has(rec.key)) {
    loaded.set(rec.key, await loadFile(rec));
    if (overlay) render();
  }
}

/// Re-fetch a file after something changed it (a revert), and tell the rest of
/// the app: the editor's buffer for that path is now behind disk, and the git
/// status service should re-scan the repo.
async function refetch(rec) {
  loaded.set(rec.key, await loadFile(rec));
  editorApi().then((m) => m.agentEdited(rec.path)).catch(() => {});
  invoke("git_status_poke", { root: rec.root, conn: rec.conn }).catch(() => {});
  if (overlay) render();
}

// --- Revert -----------------------------------------------------------------
// The only destructive thing in this feature. Every path through it reads the
// file FRESH, plans against that text, and writes only a plan that verified.

async function writeRevert(rec, plan, what) {
  try {
    await invoke("fs_write_text", { path: rec.path, contents: plan.text, conn: rec.conn });
  } catch (e) {
    toast(`Revert failed: ${e}`, "err");
    return;
  }
  toast(`Reverted ${what}`, "ok");
  await refetch(rec);
}

async function revertHunk(rec, patch) {
  // The patch renderHunkDiff hands back is a self-contained one-hunk diff, so
  // re-parsing it gives exactly the {header, hunks:[h]} shape the planner
  // wants — no second parser, and no way for the button and the plan to
  // disagree about which hunk was clicked.
  const parsed = parseUnifiedDiff(patch)[0];
  const hunk = parsed?.hunks?.[0];
  if (!hunk) return;
  const blocked = revertBlocker(parsed, hunk);
  if (blocked) {
    toast(`Can't revert this hunk: ${blocked}`, "err");
    return;
  }
  let text;
  try {
    text = await invoke("fs_read_text", { path: rec.path, conn: rec.conn });
  } catch (e) {
    toast(`Couldn't read the file: ${e}`, "err");
    return;
  }
  const plan = planHunkRevert(text, parsed, hunk);
  if (!plan.ok) {
    toast(`Can't revert this hunk: ${plan.reason}`, "err");
    return;
  }
  // The hunk verified byte for byte but not where it said it would be — the
  // file moved since the diff was taken. That is safe to apply and worth
  // saying out loud before it happens.
  if (plan.shifted) {
    const ok = await confirmDialog({
      title: "This hunk has moved",
      body:
        `The file changed since this diff was taken, but these exact lines are still in it ` +
        `(now at line ${plan.at + 1}). Revert them there?`,
      confirmLabel: "Revert hunk",
      danger: true,
    });
    if (!ok) return;
  }
  await writeRevert(rec, plan, "1 hunk");
}

async function revertFile(rec) {
  const st = loaded.get(rec.key);
  const file = st?.file;
  if (!file) return;
  const ok = await confirmDialog({
    title: `Revert every change in ${rec.path.slice(rec.path.lastIndexOf("/") + 1)}?`,
    // Said plainly because it is the one thing about this panel that can
    // surprise someone: the diff is the FILE's uncommitted diff, so a hunk you
    // typed yourself sits in the same list as the agent's and goes with them.
    body:
      `All ${file.hunks.length} hunks below will be undone — that is every uncommitted change ` +
      `in this file, including any you made by hand. Nothing is written unless every hunk ` +
      `still matches the file exactly.`,
    confirmLabel: "Revert file",
    danger: true,
  });
  if (!ok) return;
  let text;
  try {
    text = await invoke("fs_read_text", { path: rec.path, conn: rec.conn });
  } catch (e) {
    toast(`Couldn't read the file: ${e}`, "err");
    return;
  }
  const plan = planFileRevert(text, file);
  if (!plan.ok) {
    // Named, not generic: the reader needs to know WHICH hunk stopped it so
    // they can revert the rest by hand or refresh and retry.
    toast(`Nothing reverted — hunk ${plan.hunk + 1} (${plan.header}): ${plan.reason}`, "err");
    return;
  }
  await writeRevert(rec, plan, `${plan.hunks} hunks`);
}

// --- Paint ------------------------------------------------------------------

/// Jump into the editor at a line. Guarded on the file being on the SAME
/// FILESYSTEM as the active workspace: the editor opens through the active
/// anchor's connection, so opening a remote agent's file while a local
/// workspace is in front would read a local path that isn't the same file
/// (hostPaths.js's rule — a path comparison only means anything within one
/// filesystem).
function openable(rec) {
  return sameHost(rec.conn, currentConn());
}

function openAt(rec, line) {
  if (!openable(rec)) {
    toast("Switch to that workspace to open this file", "err");
    return;
  }
  closeDiffInbox();
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  editorApi()
    .then((m) => m.openInEditor(rec.path, undefined, line ? { line } : undefined))
    .catch((e) => toast(String(e), "err"));
}

function fileHeader(agent, rec) {
  const open = expandedFor(agent.id).has(rec.key);
  const st = loaded.get(rec.key);
  const head = div("dinbox-file" + (open ? " open" : ""));
  head.appendChild(el("span", "dcaret", "▸"));
  const cut = rec.path.lastIndexOf("/");
  head.appendChild(el("span", "qopen-name", rec.path.slice(cut + 1)));
  head.appendChild(
    el("span", "qopen-dir", displayPath(rec.path.slice(0, cut), { root: rec.root }))
  );
  // A remote workspace is named on the row: two rows can be the same path on
  // two machines, and only this says which is which.
  if (rec.conn) head.appendChild(el("span", "dinbox-host", rec.conn.host));
  if (rec.status) head.appendChild(el("span", "dinbox-count", rec.status));
  if (st?.staged) head.appendChild(el("span", "dinbox-tag", "staged"));
  if (st?.file) {
    const p = reviewProgress(getUiState().diffInbox, agent.id, rec.key, st.file.hunks);
    const badge = el("span", "dinbox-rev" + (p.done ? " done" : ""), `${p.reviewed}/${p.total}`);
    badge.title = "Hunks you have marked reviewed";
    head.appendChild(badge);
  }
  head.setAttribute("role", "button");
  head.tabIndex = 0;
  head.setAttribute("aria-expanded", String(open));
  const toggle = (ev) => {
    if (ev.target.closest(".dinbox-act")) return; // the row's own buttons
    toggleFile(agent.id, rec);
  };
  head.addEventListener("click", toggle);
  head.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      toggleFile(agent.id, rec);
    }
  });

  const acts = div("dinbox-acts");
  const openBtn = mkBtn("Open", "dinbox-act", () => openAt(rec, null));
  openBtn.title = openable(rec)
    ? "Open this file in the editor"
    : "This file is on another machine — switch to that workspace first";
  openBtn.disabled = !openable(rec);
  acts.appendChild(openBtn);
  if (st?.file && !st.staged) {
    const rev = mkBtn("Revert file", "dinbox-act danger", () => revertFile(rec));
    rev.title = "Undo every hunk below, all or nothing";
    acts.appendChild(rev);
  }
  head.appendChild(acts);
  return head;
}

/// One file's hunks, paged. Only the hunks on screen are built: a 300-hunk
/// file renders HUNK_PAGE of them and says how many are left, rather than
/// laying out thousands of rows nobody scrolls to.
function fileBody(agent, rec) {
  const body = div("dinbox-body");
  const st = loaded.get(rec.key);
  if (!st) {
    body.appendChild(div("dinbox-note", "loading diff…"));
    return body;
  }
  if (st.error) {
    body.appendChild(div("dinbox-note err", st.error));
    return body;
  }
  if (!st.file) {
    // git listed the file but has no diff for it: an untracked file (git
    // diffs nothing it has never seen), or it was committed between the poll
    // and this click.
    body.appendChild(
      div("dinbox-note", rec.status === "untracked"
        ? "untracked — git has no diff for a file it has never seen"
        : "no uncommitted changes — this was committed or already undone")
    );
    return body;
  }
  const page = pageSlice(st.file.hunks, st.page ?? 1, HUNK_PAGE);
  const host = div("dinbox-diff");
  renderHunkDiff(host, hunksAsDiff(st.file, page.items), {
    collapsible: true,
    foldContext: true,
    actions: hunkActions(agent, rec, st),
  });
  body.appendChild(host);
  if (page.more) {
    const more = mkBtn(
      `Show ${Math.min(page.more, HUNK_PAGE)} more hunks (${page.more} left)`,
      "dinbox-more",
      () => {
        st.page = (st.page ?? 1) + 1;
        render();
      }
    );
    body.appendChild(more);
  }
  return body;
}

/// The per-hunk buttons. renderHunkDiff hands each action the minimal patch for
/// its hunk (buildHunkPatch), which is all three of these need.
function hunkActions(agent, rec, st) {
  const acts = [
    {
      label: "Open",
      title: "Open the editor at this hunk",
      run: (patch) => {
        const h = parseUnifiedDiff(patch)[0]?.hunks?.[0];
        openAt(rec, h ? hunkNewLine(h) : null);
      },
    },
    {
      // Read at click time rather than baked into the label: the whole body is
      // re-rendered on toggle, so the label is always rebuilt from the store.
      label: "Reviewed",
      title: "Mark this hunk reviewed (or unmark it)",
      run: (patch) => {
        const h = parseUnifiedDiff(patch)[0]?.hunks?.[0];
        if (!h) return;
        const id = hunkId(h);
        setReviewed(agent.id, rec.key, id, !reviewed(agent.id, rec.key, id));
        render();
      },
    },
  ];
  // Staged changes are not ours to undo — see loadFile.
  if (!st.staged) {
    acts.push({
      label: "Revert",
      title: "Undo just this hunk in the working tree",
      danger: true,
      run: (patch) => revertHunk(rec, patch),
    });
  }
  return acts;
}

/// Paint reviewed hunks after the fact. renderHunkDiff owns the hunk bars, and
/// teaching it about review state would push an inbox concept into the shared
/// diff renderer that the editor and the git pane also use. Instead the bars
/// are walked in the same order as the hunks they came from — one pass, same
/// list, no second source of truth.
function markReviewed(agent, rec, host, hunks) {
  const bars = host.querySelectorAll(".dhunk");
  hunks.forEach((h, i) => {
    const bar = bars[i];
    if (!bar) return;
    if (!reviewed(agent.id, rec.key, hunkId(h))) return;
    bar.classList.add("dhunk-reviewed");
    const b = [...bar.querySelectorAll(".dhunk-act")].find((x) => x.textContent === "Reviewed");
    if (b) {
      b.classList.add("on");
      b.textContent = "Reviewed ✓";
    }
  });
}

/// One agent's heading: who, where, and how much. The host is on the heading
/// rather than every row when the whole section shares it.
function agentHeader(agent, files) {
  const head = div("dinbox-agent");
  head.appendChild(el("span", "dagent-name", agent.label));
  head.appendChild(el("span", "dagent-dir", displayPath(agent.root, {})));
  head.appendChild(el("span", "dagent-count", editSetSummary(files)));
  return head;
}

function render() {
  if (!listEl) return;
  const scroll = listEl.scrollTop;
  const list = sections();
  listEl.textContent = "";
  if (!list.length) {
    listEl.appendChild(
      div(
        "dinbox-empty",
        "No agent has uncommitted work right now. Anything an agent changes in its " +
          "worktree and hasn't committed shows up here for review."
      )
    );
    statusEl.textContent = "";
    statusEl.hidden = true;
    return;
  }
  // One page across the whole inbox, not per agent: the cost being paged
  // against is rows on screen, and a reader with forty files does not care
  // which agent they came from.
  let budget = pageSlice(new Array(totalFiles(list)), filePage, INBOX_PAGE).shown;
  let more = 0;
  let dropped = 0;
  for (const { rec, files } of list) {
    dropped += rec.set.dropped;
    if (budget <= 0) {
      more += files.length;
      continue;
    }
    const show = files.slice(0, budget);
    more += files.length - show.length;
    budget -= show.length;
    listEl.appendChild(agentHeader(rec, files));
    for (const f of show) {
      listEl.appendChild(fileHeader(rec, f));
      if (!expandedFor(rec.id).has(f.key)) continue;
      const body = fileBody(rec, f);
      listEl.appendChild(body);
      const st = loaded.get(f.key);
      const host = body.querySelector(".dinbox-diff");
      if (st?.file && host) {
        markReviewed(rec, f, host, pageSlice(st.file.hunks, st.page ?? 1, HUNK_PAGE).items);
      }
    }
  }
  if (more) {
    listEl.appendChild(
      mkBtn(`Show ${Math.min(more, INBOX_PAGE)} more files (${more} left)`, "dinbox-more", () => {
        filePage++;
        render();
      })
    );
  }
  // Both counts are stated, never implied: what is on screen, and what the cap
  // has already thrown away (the same sentence the console got).
  const parts = [editSetSummary(new Array(totalFiles(list)))];
  if (more) parts.push(`${totalFiles(list) - more} shown`);
  const capped = capNote("file", dropped);
  if (capped) parts.push(capped);
  statusEl.textContent = parts.filter(Boolean).join(" · ");
  statusEl.hidden = !statusEl.textContent;
  listEl.scrollTop = scroll;
}

export function openDiffInbox() {
  if (overlay) return closeDiffInbox(); // the toggle closes what it opened
  filePage = 1;
  overlay = div("modal-overlay dinbox-overlay");
  const panel = div("modal dinbox");
  const title = el("h2", "modal-title", "Uncommitted edits");
  const sub = el(
    "span",
    "dinbox-sub",
    "Every file your agents have changed and not committed. Each shows the file's live " +
      "uncommitted diff — your own changes to the same file are in it too."
  );
  const head = div("dinbox-head");
  head.append(title, sub);
  listEl = div("dinbox-list");
  statusEl = el("div", "dinbox-status");
  panel.append(head, listEl, statusEl);
  overlay.appendChild(panel);
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) closeDiffInbox();
  });
  panel.addEventListener("keydown", (e) => {
    // The panel owns the keyboard while it's up (the overlay contract every
    // other modal here keeps).
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      closeDiffInbox();
    }
  });
  document.body.appendChild(overlay);
  releaseDialog = asDialog(overlay, panel, { label: "Uncommitted edits" });
  panel.focus();
  render();
  if (btnEl) setPressed(btnEl, true);
}

/// Test seam: the module holds one inbox for the life of the page, and bun's
/// suite shares a module registry.
export function _resetForTest() {
  inbox.clear();
  expanded.clear();
  loaded.clear();
  filePage = 1;
  btnEl = null;
  closeDiffInbox();
}
