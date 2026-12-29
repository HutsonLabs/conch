// File tree sidebar. Lazy-loads directories via the Rust fs_list command.
// Clicking a file opens it in the editor immediately. The IDE server can also
// ask us to reveal a file (openFile tool).
//
// The root is the active anchor (anchors.js), not the shell's cwd — the tree
// follows explicit anchor selection, never `cd`.
//
// Directory listings are reconciled, not rebuilt: rows are keyed by name
// (treeReconcile.js), so a reload patches/moves/removes the minimum and an
// expanded subdirectory keeps its open descendants. Every fs_list call
// carries a monotonic token (fsTokens.js); stale responses — overtaken
// listings or leftovers from a previous anchor — are dropped, never painted.
// The set of expanded directories persists per anchor root in uistate.
//
// Entries can be created, renamed and deleted in place: the toolbar creates at
// the root, right-click acts on the entry (or the multi-selection). Names are
// typed into an inline row rather than a modal, and deletes go to the Trash
// (see fs_trash) so a misclick is recoverable.
import { setSettings, settings, onSettingsChange } from "./settings.js";
import { VIEWS, TAB_KEYS, visibleViews, showSwitcher, activeView, thumbIndex } from "./sidebarTabs.js";
import { invoke, listen } from "./tauri.js";
import { fileManagerName, backendIsHere } from "./platform.js";
import { copyText } from "./clipboard.js";
import { activePath, activeConn, connKey, onAnchorChange, addFolder } from "./anchors.js";
import { openInEditor, openDiffInEditor } from "./editor.js";
import { createDrawing } from "./newDrawing.js";
import { fileIcon, folderIcon, iconsReady } from "./icons.js";
import { closeMenu, showMenu, showMenuBelow } from "./menu.js";
import { el } from "./dom.js";
import { toast, confirmDialog, choiceDialog, promptDialog } from "./toast.js";
import { setPressed, asButton, asDialog } from "./a11y.js";
import { refPills, commitTitle, relDate } from "./gitFormat.js";
import {
  snapshotMaps, bannerFor, isNotRepo, snapVcs, snapAccess, indexActions, canWrite,
  commitEnabled, historyActions, needsBookmark, pushNameProblem,
} from "./gitSnapshot.js";
import { accessCard } from "./changesModel.js";
import { createChangesPanel } from "./changesPanel.js";
import { useJj } from "./kitUi.js";
import { guardCommit } from "./pullGuard.js";
import { fetchRepo, lastFetchedAt } from "./autoFetchUi.js";
import { getUiState, saveUiState } from "./uistate.js";
import { diffEntries } from "./treeReconcile.js";
import {
  makeSelection, selectOnly, selectToggle, selectRange, pruneSelection, topLevelOnly,
} from "./treeSelection.js";
import { filterMatch, typeAheadIndex, ancestorDirs } from "./treeFilter.js";
import { makeTokenGate } from "./fsTokens.js";
import { fileTooltip } from "./treeMeta.js";
import { gitPokeDebounce } from "./gitPokeDebounce.js";
import {
  initSessionsView, newSession, openFirstSession, sessionsFilter, sessionsMoreMenu, setSessionsFilter, showSessionsView,
} from "./agentSessionsUi.js";

/// Status-letter badge for one changed file (M/A/D/R/U).
const gstatBadge = (st) => el("span", "gstat " + st.toLowerCase(), st);

/// `+N −M` churn badge, or null when there's nothing worth showing — binary
/// files and mode-only changes report 0/0, and "+0 −0" is pure noise next to a
/// status letter that already said "this changed". Same glyphs/colours as the
/// titlebar's repo-wide readout so "+ is additions" reads the same app-wide.
function gnumBadge(st) {
  if (!st || (!st.added && !st.deleted)) return null;
  const span = el("span", "gnum");
  if (st.added) span.appendChild(el("span", "dadd", `+${st.added}`));
  if (st.deleted) span.appendChild(el("span", "ddel", `−${st.deleted}`));
  return span;
}

/// Open a file in the editor pane and make sure that pane is visible
/// (idempotent — main.js owns panels).
function openFileInEditor(path) {
  openInEditor(path);
  window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
}

// Inline the (unflavored) SVG so its --vscode-ctp-* CSS vars resolve against
// the document. An image element would render but stay uncolored. Used by the
// git view and the inline-edit row; tree rows go through the parsed-once
// template cache below instead.
function iconSpan(markup) {
  const span = document.createElement("span");
  span.className = "ficon";
  span.innerHTML = markup;
  return span;
}

// --- Icon node cache -------------------------------------------------------
// The icon set is fetched data, and every row used to pay an innerHTML parse
// for its icon. Instead each distinct markup string is parsed once into a
// template node and rows get cheap cloneNode(true) copies; the folder
// open/close swap replaces the node, it never re-parses.

const iconTpl = new Map(); // markup -> parsed SVG element (never in the DOM)

function iconNode(markup) {
  if (!markup) return null;
  let node = iconTpl.get(markup);
  if (!node) {
    const t = document.createElement("template");
    t.innerHTML = markup;
    node = t.content.firstElementChild;
    if (!node) return null;
    iconTpl.set(markup, node);
  }
  return node.cloneNode(true);
}

function setIconMarkup(span, markup) {
  const node = iconNode(markup);
  span.replaceChildren(...(node ? [node] : []));
}

/// Rows render without waiting for the ~535 KB icon fetch — text first paint —
/// and this fills the empty icon spans in once the data lands.
function hydrateIcons() {
  for (const item of rootEl.querySelectorAll(".tree-item[data-name]")) {
    const span = item.querySelector(":scope > .ficon");
    if (!span || span.firstChild) continue;
    const isDir = item.classList.contains("dir");
    const open = isDir && item.getAttribute("aria-expanded") === "true";
    setIconMarkup(span, isDir ? folderIcon(item.dataset.name, open) : fileIcon(item.dataset.name));
  }
}

const sidebar = document.getElementById("sidebar");
const rootEl = document.getElementById("tree-root");
let rootPath = null;

// Directory path -> the element its entries are rendered into. Lets a single
// directory be reconciled after a change without touching the rest of the
// tree.
const dirContainers = new Map();
// Directory path -> a function that expands it (and resolves once its children
// are listed). Lets a create-inside-a-collapsed-folder reuse the same lazy-load
// the click handler uses, instead of racing a second listing against it.
const dirOpeners = new Map();
// Absolute path -> its row element, kept in lockstep with the DOM by the
// reconciler. Reveal, selection painting and clipboard styling all resolve
// rows through this instead of querySelector scans.
const rowIndex = new Map();

// Staleness gate for every fs_list this module issues (#52). setTreeRoot
// bumps the generation, so listings racing in from the previous anchor die.
const listGate = makeTokenGate();

// --- Git status ----------------------------------------------------------
// Repo-relative path -> status letter (M/A/D/R/U/C), plus every directory that
// contains a change. Feeds the tree's diff indicators and the git view; kept
// fresh by the backend status service, which pushes a git://status snapshot
// for the watched root whenever anything changed (see ensureGitWatch below).
// Untracked directories arrive from porcelain with a trailing slash.

const gitRootEl = document.getElementById("git-root");
// The phone (html.mobile) keeps the old one-row toolbar and a filter that
// "/" reveals; the desktop's glass sidebar has a bar under the tabs whose
// filter is always there, and stage-all on the Changes header (index.html).
const mobile = document.documentElement.classList.contains("mobile");
const stageAllBtn = document.getElementById("git-stage-all");

/// showMenuBelow for the phone drawer's bottom bar: the menu opens upward
/// from the button.
function showMenuAbove(ev, btn, entries) {
  showMenuBelow(ev, btn, entries);
  const menus = document.querySelectorAll("body > .tree-menu");
  const menu = menus[menus.length - 1];
  if (!menu) return;
  const r = btn.getBoundingClientRect();
  menu.style.top = `${Math.max(6, r.top - menu.getBoundingClientRect().height - 4)}px`;
}
/// The filter bar's menus: it sits under the tabs on the desktop, at the
/// bottom of the phone's drawer.
const showBarMenu = (ev, btn, entries) => (mobile ? showMenuAbove : showMenuBelow)(ev, btn, entries);
let gitFiles = new Map();
let gitDirs = new Set();
let gitEntries = []; // full porcelain entries incl. index/work split
let gitStats = new Map(); // rel -> {added, deleted}
let gitDirStats = new Map(); // dir rel -> rolled-up totals of everything beneath
let gitStatsMeta = null; // whole stats block, for the untracked-cap note

// Slim dismissible banner above the sidebar views: a git failure (the last
// good state stays on screen behind it — a broken repo must not read as
// "clean"), or an in-progress merge/rebase/cherry-pick from git_status.op.
// Dismissing hides that exact message; a different one comes back.
const gitBannerEl = document.getElementById("git-banner");
let gitBannerDismissed = "";

function setGitBanner(kind, text) {
  if (!text) {
    gitBannerEl.hidden = true;
    gitBannerEl.dataset.msg = "";
    gitBannerDismissed = "";
    return;
  }
  if (gitBannerDismissed === text) return;
  if (!gitBannerEl.hidden && gitBannerEl.dataset.msg === text) return;
  gitBannerEl.dataset.msg = text;
  gitBannerEl.className = kind; // "err" | "op"
  gitBannerEl.textContent = "";
  gitBannerEl.appendChild(el("span", "git-banner-text", text));
  const x = el("button", "git-banner-x", "×");
  x.title = "Dismiss";
  x.addEventListener("click", () => {
    gitBannerDismissed = text;
    gitBannerEl.hidden = true;
  });
  gitBannerEl.appendChild(x);
  gitBannerEl.hidden = false;
}

// --- Status service wiring (#53) ------------------------------------------
// One backend poller per watched repo root (git_status_watch) pushes a
// git://status {root, snapshot} event whenever the snapshot changed — plus
// immediately on watch. This side just applies snapshots: no poll, no
// fingerprint, no single-flight, because there's exactly one producer per
// root and it already debounces and dedupes.

let watchedRoot = null;
let watchedConn = null;
// What the watched repo is under and what may be written there, from its
// latest snapshot (gitSnapshot.snapAccess): "jj" shows the Changes panel
// (changesPanel.js), "legacy" git's staging and commit box, and "read-only"
// and "needs-jj" a list under a card that says why.
let gitVcs = "git";
let gitAccess = "legacy";
let gitOp = null; // the snapshot's jj operation token
const canIndex = () => indexActions(gitAccess);

/// The jj panel, made on first use.
let jjPanel = null;
const changesPanel = () => (jjPanel ??= createChangesPanel({
  root: () => rootPath,
  conn: () => activeConn(),
  entries: () => gitEntries,
  poke: pokeGit,
  showLive: (rel) => showFileDiff(rel, false),
  openDiff: async (title, text) => {
    await openDiffInEditor(title, text, {});
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  },
  filter: () => filterQuery,
  discard: discardEntry,
  copy: copyToClipboard,
  icon: (name, isDir) => {
    const icon = el("span", "ficon");
    setIconMarkup(icon, isDir ? folderIcon(name, false) : fileIcon(name));
    return icon;
  },
  section: sectionToggle,
}));

const watchKey = (path, conn) => (path ? `${conn ? connKey(conn) : "local"}|${path}` : null);

/// Point the status service at the (possibly new) active root. Idempotent;
/// unwatches the previous root first, so the backend runs one poller per
/// anchor actually on screen — not one per render.
function ensureGitWatch(path, conn) {
  if (watchKey(path, conn) === watchKey(watchedRoot, watchedConn)) return;
  if (watchedRoot) {
    invoke("git_status_unwatch", { root: watchedRoot, conn: watchedConn }).catch(() => {});
  }
  watchedRoot = path ?? null;
  watchedConn = conn ?? null;
  fsPoke.cancel(); // the old root's changes are no news for the new one
  clearGitState(); // the old repo's badges must not decorate the new tree
  if (watchedRoot) {
    // The watch replies with an immediate snapshot event, which repaints.
    invoke("git_status_watch", { root: watchedRoot, conn: watchedConn }).catch(() => {});
    refreshSubmodules(); // once per root; snapshots refine it (#72)
  }
}

/// The status watches this window holds, as `[{root, conn}]`: the one on
/// the active root, if any. A `remote://refresh` pokes them (remoteUi.js).
export function gitWatches() {
  return watchedRoot ? [{ root: watchedRoot, conn: watchedConn }] : [];
}

/// Ask the service for an immediate (backend-debounced) tick. Every
/// post-action invalidation funnels through here — the repaint arrives as
/// the resulting git://status event, or not at all if nothing changed.
function pokeGit() {
  if (!watchedRoot) return;
  invoke("git_status_poke", { root: watchedRoot, conn: watchedConn }).catch(() => {});
}

/// The fs watcher's pokes, debounced per burst (gitPokeDebounce.js). A local
/// repo's poke carries the changed directories so the backend can drop one
/// that only touched gitignored build output.
const fsPoke = gitPokeDebounce((dirs) => {
  if (!watchedRoot) return;
  const args = { root: watchedRoot, conn: watchedConn };
  if (dirs && !watchedConn) args.dirs = dirs;
  invoke("git_status_poke", args).catch(() => {});
});

function clearGitState() {
  gitFiles = new Map();
  gitDirs = new Set();
  gitEntries = [];
  gitStats = new Map();
  gitDirStats = new Map();
  gitStatsMeta = null;
  subMods = new Map();
  histCommits = [];
  histDone = false;
  histLoading = false;
  stashes = [];
  gitVcs = "git";
  gitAccess = "legacy";
  gitOp = null;
  jjPanel?.leave(); // saves a description still being typed
  paintIndexButtons();
  gitRootEl.textContent = "";
  setGitBanner(null, "");
  setGitAvailable(true); // until the new root's first snapshot says otherwise
  updateCommitBox();
}

/// Enable or disable the git view's tab. A folder outside any repo has no git
/// view to show: the tab stays in place but inert (aria-disabled, not
/// `disabled`, so it still gets the hover its tooltip needs), its tooltip
/// says to run git init, and a sidebar already on the git view goes back to
/// the files.
function setGitAvailable(ok) {
  const tab = document.getElementById("git-toggle");
  if (!tab || (tab.getAttribute("aria-disabled") !== "true") === ok) return;
  tab.setAttribute("aria-disabled", String(!ok));
  tab.title = ok ? "Git changes" : "";
  if (!ok && document.getElementById("sidebar")?.dataset.view === "git") {
    document.getElementById("files-view")?.click();
  }
}

// --- Submodule pills (#72) --------------------------------------------------
// One git_submodule_status per watched root (cheap: [] without .gitmodules),
// re-fetched when a snapshot's entries touch paths under a known submodule.
// decorateItem wears the result as a small "sub" pill on the submodule's
// root row in the FILES tree.

let subMods = new Map(); // repo-relative submodule path -> {dirty, initialized}

async function refreshSubmodules() {
  const root = watchedRoot;
  const conn = watchedConn;
  if (!root) return;
  let list;
  try {
    list = await invoke("git_submodule_status", { path: root, conn });
  } catch {
    return; // not a repo / transient failure — no pills is the right degrade
  }
  if (root !== watchedRoot) return;
  subMods = new Map((list ?? []).map((s) => [s.path, s]));
  if (rootPath && rootPath === watchedRoot) {
    for (const item of rootEl.querySelectorAll(".tree-item.dir")) decorateItem(item);
  }
}

function subPill(sub) {
  const pill = el("span", "subpill", "sub");
  const state = sub.dirty ? " · dirty" : sub.initialized === false ? " · uninitialized" : "";
  pill.title = `Git submodule${state}`;
  pill.classList.toggle("warn", !!sub.dirty || sub.initialized === false);
  return pill;
}

/// Fold one git://status snapshot into the state maps and repaint. The only
/// writer of the git state since the polling refresh was removed.
async function applySnapshot(snap) {
  await iconsReady; // icon data is fetched, not imported — don't paint rows blank
  const banner = bannerFor(snap);
  setGitBanner(banner?.kind ?? null, banner?.text ?? "");
  setGitAvailable(!isNotRepo(snap));
  // On failure keep the last-good entries/badges on screen rather than
  // blanking the view into a fake "no changes".
  if (snap?.error) return;
  gitVcs = snapVcs(snap);
  gitAccess = snapAccess(snap);
  gitOp = snap?.jjOp ?? null;
  paintIndexButtons();
  const m = snapshotMaps(snap);
  gitEntries = m.entries;
  gitFiles = m.files;
  gitDirs = m.dirs;
  gitStats = m.stats;
  gitDirStats = m.dirStats;
  gitStatsMeta = snap?.stats ?? null;
  updateCommitBox();
  // Submodule pills (#72): a change under a known submodule means its
  // dirty/initialized state may have flipped — re-probe once.
  if (subMods.size) {
    for (const sub of subMods.keys()) {
      if (m.entries.some((e) => e.path === sub || e.path.startsWith(sub + "/"))) {
        refreshSubmodules();
        break;
      }
    }
  }
  // The sidebar may be closed (rootPath null) or mid-switch — the maps are
  // still worth keeping fresh, but there's nothing to repaint.
  if (!rootPath || rootPath !== watchedRoot) return;
  for (const item of rootEl.querySelectorAll(".tree-item")) decorateItem(item);
  if (sidebar.dataset.view === "git") {
    renderGitView();
    // Snapshots arrive only on change, so the repo moved: refresh whichever
    // extra sections are open (page 1 only for history — cheap).
    if (histOpen) refreshHistory();
    if (stashOpen && canIndex().stash) refreshStashes();
  }
}

/// Add (or clear) the git indicator on one tree row: a status letter plus its
/// churn on files, the rolled-up churn on directories that contain a change.
/// A directory falls back to the bare dot only when it has no numbers to show
/// (binary-only edits, an untracked tree past the stat cap) — the dot and the
/// counts say the same thing, so they never appear together.
function decorateItem(item) {
  const path = item.dataset.path;
  if (!path || !rootPath || !path.startsWith(rootPath + "/")) return;
  const rel = path.slice(rootPath.length + 1);
  // Every badge this function can add, so repeated polls repaint instead of
  // stacking a fresh set of badges onto the row each time.
  for (const b of item.querySelectorAll(".gstat, .gdot, .gnum, .subpill")) b.remove();
  if (item.classList.contains("dir")) {
    const sub = subMods.get(rel);
    if (sub) item.appendChild(subPill(sub)); // submodule root rows (#72)
    if (!gitDirs.has(rel) && !gitFiles.has(rel + "/")) return;
    item.appendChild(gnumBadge(gitDirStats.get(rel)) || el("span", "gdot"));
  } else {
    const st = gitFiles.get(rel);
    if (!st) return;
    item.appendChild(gstatBadge(st));
    const n = gnumBadge(gitStats.get(rel));
    if (n) item.appendChild(n);
  }
}

/// Run a stage/unstage-style git command against one repo-relative path, then
/// poke the status service — both sections repaint off the resulting event.
async function gitAction(cmd, file) {
  try {
    await invoke(cmd, { path: rootPath, file, conn: activeConn() });
  } catch (e) {
    toast(e, "err");
  }
  pokeGit();
}

/// Discard one unstaged entry. Tracked files restore from the index; untracked
/// ones go to the Trash (same recoverability as tree deletes).
async function discardEntry(rel, status) {
  const name = rel.endsWith("/") ? rel.slice(0, -1) : rel;
  if (status === "U") {
    // Untracked: git has no copy to restore from, so the delete is the whole
    // story — hence the same prompt the tree's own delete uses.
    if (!(await confirmDialog(trashPrompt(rel.endsWith("/") ? "folder" : "file", name)))) return;
    try {
      await invoke("fs_trash", { path: `${rootPath}/${name}`, conn: activeConn() });
    } catch (e) {
      toast(e, "err");
    }
    pokeGit();
  } else {
    const ok = await confirmDialog({
      title: `Discard changes to “${name}”?`,
      body: gitVcs === "jj"
        ? "The file goes back to its state in the parent change (@-). Undo can bring the edits back."
        : "The file goes back to its staged state. This can't be undone.",
      confirmLabel: "Discard",
      danger: true,
    });
    if (!ok) return;
    await gitAction("git_discard", rel);
  }
}

/// Show one entry's diff in the editor pane (staged rows diff the index
/// against HEAD, unstaged rows the worktree against the index).
async function showFileDiff(rel, staged) {
  try {
    const text = await invoke("git_file_diff", { path: rootPath, file: rel, staged, conn: activeConn() });
    // Live tab (#62): the editor re-fetches it off git://status and renders
    // per-hunk stage/unstage bars.
    await openDiffInEditor(`${baseOf(rel)} — ${!canIndex().stage ? "changes" : staged ? "staged" : "unstaged"}`, text, {
      live: true, root: rootPath, file: rel, staged, conn: activeConn(),
    });
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  } catch (e) {
    toast(e, "err");
  }
}

/// One row of the git view: basename + dimmed directory, hover actions
/// (stage / unstage / discard), status letter. Clicking shows the diff;
/// deleted entries render struck through, directories are untracked trees.
/// A conflicted row gets a "resolve first" hint instead of a stage button —
/// `git add` on it would mark it resolved with the markers still in the file.
function gitRow(rel, badge, staged, conflicted) {
  const isDir = rel.endsWith("/");
  const name = isDir ? rel.slice(0, -1) : rel;
  const item = el("div", "tree-item gitem" + (badge === "D" ? " gdel" : ""));
  item.dataset.path = `${rootPath}/${name}`;
  item.title = name;
  // Through the parsed-once template cache — no per-row innerHTML parse.
  const icon = el("span", "ficon");
  setIconMarkup(icon, isDir ? folderIcon(baseOf(name), false) : fileIcon(baseOf(name)));
  item.appendChild(icon);
  item.appendChild(el("span", "gname", baseOf(name)));
  const dir = name.includes("/") ? name.slice(0, name.lastIndexOf("/")) : "";
  if (dir) item.appendChild(el("span", "gpath", dir));
  const act = (label, title, cls, run) => {
    const b = el("button", "git-act" + cls, label);
    b.title = title;
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      run();
    });
    item.appendChild(b);
  };
  // jj has no index: no stage or unstage, and a conflict is resolved by
  // editing the file, not by staging it.
  const { stage } = canIndex();
  if (staged) {
    if (stage) act("−", "Unstage", "", () => gitAction("git_unstage", rel));
  } else if (conflicted) {
    const hint = el("span", "git-conflict-hint", "resolve first");
    hint.title = stage ? "Merge conflict — resolve before staging" : "Merge conflict — resolve it in the file";
    item.appendChild(hint);
  } else {
    if (stage) act("+", "Stage", "", () => gitAction("git_stage", rel));
    if (canWrite(gitAccess)) act("↺", "Discard changes", " danger", () => discardEntry(rel, badge));
  }
  item.appendChild(gstatBadge(badge));
  if (!isDir && badge !== "D") {
    item.addEventListener("click", () => showFileDiff(rel, staged));
  }
  return item;
}

/// Changed-files view, swapped in for the tree (#git-root vs #tree-root via
/// the sidebar's data-view): a "staged" section and a "changes" section, with
/// a partially staged file appearing in both.
function renderGitView() {
  updateCommitBox();
  if (rootPath && gitAccess === "jj") return renderJjView();
  gitRootEl.textContent = "";
  if (!rootPath) return;
  const card = accessCard(gitAccess, { remote: !!activeConn() });
  if (card) gitRootEl.appendChild(accessCardEl(card));
  const bySort = (a, b) => a.path.localeCompare(b.path);
  // The bottom bar's filter narrows the changed files too (desktop; the
  // phone's filter is the tree's alone).
  const q = mobile ? "" : filterQuery;
  const shown = (e) => !q || !!filterMatch(q, e.path);
  // A conflicted entry lives under Changes only — nothing about it is staged
  // in any sense the commit button honors, whatever the index column says.
  // In jj nothing is staged: every changed path is one row under Changes,
  // whichever of git's columns it shows up in.
  const { stage, stash } = canIndex();
  const staged = stage ? gitEntries.filter((e) => e.index && !e.conflicted && shown(e)).sort(bySort) : [];
  const changes = (stage
    ? gitEntries.filter((e) => e.work && shown(e))
    : gitEntries.filter((e) => (e.work || e.index) && shown(e)).map((e) => (e.work ? e : { ...e, work: e.index }))
  ).sort(bySort);
  if (!staged.length && !changes.length) {
    gitRootEl.appendChild(el("div", "git-empty", q && gitEntries.length ? "no matching changes" : "no changes"));
  }
  // Desktop headers read as the mockup's: "Staged", "Changes" with
  // stage-all as its +; the phone keeps its counts.
  const section = (label, n) => {
    const h = el("div", "git-section", mobile ? `${label} · ${n}` : label);
    if (!mobile) h.appendChild(el("span", "sp"));
    return h;
  };
  if (staged.length) {
    gitRootEl.appendChild(section(mobile ? "staged" : "Staged", staged.length));
    for (const e of staged) gitRootEl.appendChild(gitRow(e.path, e.index, true));
  }
  if (changes.length) {
    const h = section(mobile ? "changes" : "Changes", changes.length);
    if (!mobile && stageAllBtn && stage) h.appendChild(stageAllBtn);
    gitRootEl.appendChild(h);
    for (const e of changes) gitRootEl.appendChild(gitRow(e.path, e.work, false, e.conflicted));
  }
  // The backend caps how many untracked files get per-file line counts, so
  // the churn totals under-report past it. Same quiet caption style as the
  // tree's own "Showing N of M".
  if (gitStatsMeta?.untracked_capped) {
    const note = el(
      "div",
      "tree-capped",
      `${gitStatsMeta.untracked_total} untracked — line counts capped`,
    );
    note.title = "Too many untracked files: +/− totals only cover the first batch";
    gitRootEl.appendChild(note);
  }
  if (stash) renderStashSection();
  renderHistorySection();
}

/// A jj workspace's view: the Changes panel, then History. The panel's
/// element stays in place across repaints, so a description being typed
/// keeps its field.
function renderJjView() {
  const panel = changesPanel();
  let hist = gitRootEl.querySelector(":scope > .jjc-history");
  if (!hist || panel.el.parentElement !== gitRootEl) {
    hist = el("div", "jjc-history");
    gitRootEl.replaceChildren(panel.el, hist);
  }
  panel.update(gitOp);
  const onHeader = hist.contains(document.activeElement);
  hist.textContent = "";
  renderHistorySection(hist);
  if (onHeader) hist.querySelector(".git-sec-toggle")?.focus({ preventScroll: true });
}

/// Why the view is read-only, and what to do about it (changesModel.js
/// accessCard).
function accessCardEl(card) {
  const box = el("div", "jjc-card");
  box.append(el("strong", null, card.title), el("p", null, card.body));
  if (card.command) {
    const cmd = el("button", "jjc-cmd", card.command);
    cmd.title = "Copy the command";
    cmd.addEventListener("click", async () => {
      await copyToClipboard(card.command);
      toast("Copied", "ok");
    });
    box.append(cmd);
  }
  if (card.action) {
    const go = el("button", "jjc-btn primary", card.action);
    go.addEventListener("click", async () => {
      go.disabled = true;
      const root = rootPath;
      await useJj(root);
      go.disabled = false;
      // Watch again: the repo has an operation log to follow now.
      if (watchedRoot !== root) return;
      const conn = watchedConn;
      ensureGitWatch(null);
      ensureGitWatch(root, conn);
    });
    box.append(go);
  }
  return box;
}

/// Show the commit box for the repo's access (CSS reads data-access: a jj
/// workspace's card describes the working copy, a read-only repo has none),
/// the index-bound buttons (stash) only where the repo has git's index, and
/// the filter bar's words for what it now acts on.
function paintIndexButtons() {
  sidebar.dataset.access = gitAccess;
  const stashBtn = document.getElementById("git-stash");
  if (stashBtn) stashBtn.hidden = !canIndex().stash;
  paintFilterPlaceholder();
  repaintTreeOptions();
}

// --- Stashes section (#63) --------------------------------------------------

let stashOpen = false;
let stashes = []; // git_stash_list entries for rootPath
let stashBody = null; // rendered container, rebuilt by renderGitView

/// Disclosure chevrons for the collapsible section headers: right when
/// collapsed, down when expanded. Inlined so `currentColor` tracks the header.
const CHEVRON_RIGHT_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24" class="git-chev"><path d="M0 0h24v24H0z" fill="none" /><path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="m9 6l6 6l-6 6" /></svg>`;
const CHEVRON_DOWN_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24" class="git-chev"><path d="M0 0h24v24H0z" fill="none" /><path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="m6 9l6 6l6-6" /></svg>`;

/// Collapsible section header, shared by Stashes, History and the jj panel's
/// Workspaces and Operations.
function sectionToggle(label, open, onToggle) {
  const h = el("div", "git-section git-sec-toggle");
  const chev = el("span", "git-chev-wrap");
  chev.innerHTML = open ? CHEVRON_DOWN_SVG : CHEVRON_RIGHT_SVG;
  h.appendChild(chev);
  h.appendChild(el("span", null, label));
  asButton(h);
  h.setAttribute("aria-expanded", open);
  h.addEventListener("click", onToggle);
  return h;
}

function renderStashSection() {
  const label = stashes.length ? `stashes · ${stashes.length}` : "stashes";
  gitRootEl.appendChild(sectionToggle(label, stashOpen, () => {
    stashOpen = !stashOpen;
    renderGitView();
    if (stashOpen && canIndex().stash) refreshStashes();
  }));
  if (!stashOpen) return void (stashBody = null);
  stashBody = el("div", "git-subsec");
  gitRootEl.appendChild(stashBody);
  renderStashesInto();
}

function renderStashesInto() {
  if (!stashBody) return;
  stashBody.textContent = "";
  if (!stashes.length) {
    stashBody.appendChild(el("div", "git-empty", "no stashes"));
    return;
  }
  for (const s of stashes) stashBody.appendChild(stashRow(s));
}

function stashRow(s) {
  const item = el("div", "tree-item gitem");
  item.appendChild(el("span", "ghash", `#${s.index}`));
  const msg = el("span", "gsub", s.message || "(no message)");
  msg.title = s.message || "";
  item.appendChild(msg);
  const act = (label, title, cls, run) => {
    const b = el("button", "git-act text" + cls, label);
    b.title = title;
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      run();
    });
    item.appendChild(b);
  };
  act("apply", "Apply this stash (keep it in the list)", "", () =>
    stashAction("git_stash_apply", { index: s.index, pop: false }, `Applied stash #${s.index}`));
  act("pop", "Apply this stash and drop it", "", () =>
    stashAction("git_stash_apply", { index: s.index, pop: true }, `Popped stash #${s.index}`));
  act("drop", "Delete this stash", " danger", async () => {
    const ok = await confirmDialog({
      title: `Drop stash #${s.index}?`,
      body: `“${s.message || "(no message)"}” is deleted for good — there's no trash for stashes.`,
      confirmLabel: "Drop",
      danger: true,
    });
    if (ok) stashAction("git_stash_drop", { index: s.index }, `Dropped stash #${s.index}`);
  });
  item.appendChild(el("span", "gdate", relDate(s.date)));
  return item;
}

async function stashAction(cmd, args, okMsg) {
  try {
    await invoke(cmd, { path: rootPath, conn: activeConn(), ...args });
    if (okMsg) toast(okMsg, "ok");
  } catch (e) {
    toast(e, "err"); // verbatim — conflicts and such must be legible
  }
  pokeGit();
  refreshStashes();
}

async function refreshStashes() {
  if (!rootPath) return;
  const root = rootPath;
  let list;
  try {
    list = await invoke("git_stash_list", { path: root, conn: activeConn() });
  } catch {
    return; // not a repo — the section just stays empty
  }
  if (root !== rootPath) return;
  const changed = JSON.stringify(list) !== JSON.stringify(stashes);
  stashes = list;
  if (changed && sidebar.dataset.view === "git") renderGitView();
}

/// Message + include-untracked prompt for the stash toolbar button. Same
/// modal chrome as confirmDialog; resolves {message, includeUntracked} or
/// null on cancel/Escape/backdrop.
function stashPushDialog() {
  return new Promise((resolve) => {
    const overlay = el("div", "modal-overlay confirm-overlay");
    const panel = el("div", "modal confirm-modal");
    panel.appendChild(el("h2", "modal-title", "Stash changes"));
    const field = document.createElement("input");
    field.type = "text";
    field.className = "stash-msg";
    field.placeholder = "Message (optional)";
    field.spellcheck = false;
    panel.appendChild(field);
    const lab = el("label", "stash-untracked");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    lab.appendChild(cb);
    lab.appendChild(el("span", null, "Include untracked files"));
    panel.appendChild(lab);
    const actions = el("div", "modal-actions");
    const cancel = el("button", "modal-btn", "Cancel");
    const ok = el("button", "modal-btn primary", "Stash");
    actions.append(cancel, ok);
    panel.appendChild(actions);
    overlay.appendChild(panel);

    let done = false;
    let release = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey, true);
      release?.();
      overlay.remove();
      resolve(v);
    };
    const answer = () => ({ message: field.value.trim(), includeUntracked: cb.checked });
    const onKey = (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        finish(null);
      } else if (e.key === "Enter") {
        e.preventDefault();
        finish(answer());
      }
    };
    cancel.addEventListener("click", () => finish(null));
    ok.addEventListener("click", () => finish(answer()));
    document.addEventListener("keydown", onKey, true);
    overlay.addEventListener("mousedown", (e) => {
      if (e.target === overlay) finish(null);
    });
    document.body.appendChild(overlay);
    release = asDialog(overlay, panel);
    field.focus();
  });
}

// --- History section (#59/#71) -----------------------------------------------

const HIST_PAGE = 30;
let histOpen = false;
let histCommits = []; // loaded pages, newest first
let histDone = false; // git_log returned a short page — nothing further back
let histLoading = false;
let histBody = null; // rendered container, rebuilt by renderGitView

function renderHistorySection(host = gitRootEl) {
  host.appendChild(sectionToggle("history", histOpen, () => {
    histOpen = !histOpen;
    renderGitView();
    if (histOpen && !histCommits.length) refreshHistory();
  }));
  if (!histOpen) return void (histBody = null);
  histBody = el("div", "git-subsec");
  host.appendChild(histBody);
  renderHistoryInto();
}

function renderHistoryInto() {
  if (!histBody) return;
  histBody.textContent = "";
  if (!histCommits.length) {
    histBody.appendChild(el("div", "git-empty", histLoading ? "loading…" : "no commits"));
    return;
  }
  // A jj workspace's filter covers the whole view, the loaded history too.
  const q = gitAccess === "jj" ? filterQuery : "";
  const rows = q ? histCommits.filter((c) => c.shortHash.startsWith(q) || filterMatch(q, c.subject)) : histCommits;
  if (!rows.length) histBody.appendChild(el("div", "git-empty", "No matching commits"));
  for (const c of rows) histBody.appendChild(commitRow(c));
  if (!histDone) {
    const more = el("div", "tree-item gitem git-more", "Load more…");
    more.addEventListener("click", loadMoreHistory);
    histBody.appendChild(more);
  }
}

/// One history row: mono muted short hash, subject, ref pills, relative date.
/// Click opens the commit's diff tab; right-click offers revert/reset (#71).
function commitRow(c) {
  const item = el("div", "tree-item gitem ghist");
  item.appendChild(el("span", "ghash", c.shortHash));
  const sub = el("span", "gsub", c.subject);
  sub.title = `${c.subject}\n${c.author} · ${relDate(c.date)}`;
  item.appendChild(sub);
  // jj has no HEAD to be on: git's is only wherever @- is.
  const pills = refPills(c.refs).filter((p) => p.kind !== "head" || gitAccess !== "jj");
  for (const p of pills) item.appendChild(el("span", `gpill ${p.kind}`, p.label));
  item.appendChild(el("span", "gdate", relDate(c.date)));
  item.addEventListener("click", () => openCommitDiff(c.hash));
  item.addEventListener("contextmenu", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    // jj has no soft/mixed reset: Undo (its last operation) stands in.
    const items = {
      revert: { label: "Revert this commit…", run: () => revertCommit(c) },
      reset: { label: "Reset to here…", run: () => resetToCommit(c) },
      undo: { label: "Undo last operation", run: () => changesPanel().undo() },
    };
    const writes = historyActions(gitAccess).map((id) => items[id]);
    showMenu(ev.clientX, ev.clientY, [
      ...(writes.length ? [...writes, "-"] : []),
      { label: "Copy hash", run: () => copyToClipboard(c.hash) },
    ]);
  });
  return item;
}

/// (Re)fetch page 1. Later pages already loaded survive only when the head
/// commit didn't move (nothing rewrote history under them).
async function refreshHistory() {
  if (!rootPath || !histOpen) return;
  const root = rootPath;
  histLoading = true;
  let log;
  try {
    log = await invoke("git_log", { path: root, limit: HIST_PAGE, skip: 0, conn: activeConn() });
  } catch (e) {
    histLoading = false;
    if (root === rootPath && histBody) {
      histBody.textContent = "";
      histBody.appendChild(el("div", "git-empty", String(e)));
    }
    return;
  }
  histLoading = false;
  if (root !== rootPath) return;
  if (histCommits.length > HIST_PAGE && log.length && histCommits[0].hash === log[0].hash) {
    histCommits.splice(0, HIST_PAGE, ...log);
  } else {
    histCommits = log;
    histDone = log.length < HIST_PAGE;
  }
  renderHistoryInto();
}

async function loadMoreHistory() {
  if (!rootPath || histLoading) return;
  const root = rootPath;
  histLoading = true;
  try {
    const log = await invoke("git_log", {
      path: root, limit: HIST_PAGE, skip: histCommits.length, conn: activeConn(),
    });
    if (root !== rootPath) return;
    histCommits = histCommits.concat(log);
    if (log.length < HIST_PAGE) histDone = true;
  } catch (e) {
    toast(e, "err");
  } finally {
    histLoading = false;
  }
  renderHistoryInto();
}

/// Open one commit in a read-only diff tab: message body above the diff.
/// With `file`, only that file's hunks (per-file history).
async function openCommitDiff(hash, file) {
  try {
    const res = await invoke("git_show", { path: rootPath, hash, file, conn: activeConn() });
    await openDiffInEditor(commitTitle(res.meta, file), res.diff, { body: res.body });
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  } catch (e) {
    toast(e, "err");
  }
}

/// Per-file history (#59): quick-pick of the commits touching one file, from
/// the FILES-view context menu. Each entry opens that commit's diff scoped to
/// the file.
async function showFileHistoryMenu(x, y, path) {
  const rel = relOf(path);
  if (!rel || !rootPath) return;
  let log;
  try {
    log = await invoke("git_log", { path: rootPath, limit: 30, file: rel, conn: activeConn() });
  } catch (e) {
    return toast(e, "err");
  }
  if (!log.length) return toast("No commits touch this file", "info");
  showMenu(x, y, log.map((c) => ({
    label: `${c.shortHash}  ${c.subject} — ${relDate(c.date)}`,
    run: () => openCommitDiff(c.hash, rel),
  })));
}

// --- Commit ops (#71) --------------------------------------------------------

async function revertCommit(c) {
  const ok = await confirmDialog({
    title: `Revert “${c.shortHash} ${c.subject}”?`,
    body: gitVcs === "jj"
      ? "Adds a change just below your working copy that undoes this one. Conflicts are kept in it, not blocking."
      : "Creates a new commit that undoes this one. Conflicts surface as C entries.",
    confirmLabel: "Revert",
  });
  if (!ok) return;
  try {
    await invoke("git_revert", { path: rootPath, hash: c.hash, conn: activeConn() });
    toast(`Reverted ${c.shortHash}`, "ok");
  } catch (e) {
    toast(e, "err"); // verbatim
  }
  pokeGit();
  refreshHistory();
}

async function resetToCommit(c) {
  const mode = await choiceDialog({
    title: `Reset to ${c.shortHash}?`,
    body: `“${c.subject}” becomes HEAD. Soft keeps later changes staged; Mixed leaves them unstaged in the worktree.`,
    choices: [
      { id: "soft", label: "Soft" },
      { id: "mixed", label: "Mixed" },
    ],
  });
  if (!mode) return;
  try {
    await invoke("git_reset", { path: rootPath, hash: c.hash, mode, conn: activeConn() });
    toast(`Reset (${mode}) to ${c.shortHash}`, "ok");
  } catch (e) {
    toast(e, "err"); // verbatim
  }
  pokeGit();
  refreshHistory();
}

// --- Commit box -----------------------------------------------------------
// Message, commit, pull and push at the top of the git view.

const commitMsgEl = document.getElementById("git-commit-msg");
const commitBtn = document.getElementById("git-commit-btn");
const commitPushBtn = document.getElementById("git-push-btn");
const commitErrEl = document.getElementById("git-commit-err");
const commitToastEl = document.getElementById("git-toast");
const commitAmendEl = document.getElementById("git-amend");

function updateCommitBox() {
  // Amending needs no staged entries — a message-only amend is legitimate.
  const amend = !!commitAmendEl?.checked;
  // Icon-only: the verb lives in the accessible name and the tooltip.
  const verb = amend ? "Amend" : "Commit";
  commitBtn.setAttribute("aria-label", verb);
  commitBtn.title = `${verb} (⌘↵)`;
  commitBtn.disabled = !commitEnabled({
    message: commitMsgEl.value, amend, entries: gitEntries,
  });
  paintGitCount();
}

/// The dirty-file count on the Changes tab: every changed path once, staged
/// or not. Hidden when clean.
function paintGitCount() {
  const badge = document.getElementById("git-count");
  if (!badge) return;
  const n = new Set(gitEntries.map((e) => e.path)).size;
  badge.textContent = n ? String(n) : "";
  badge.hidden = !n;
}

function commitError(e) {
  commitErrEl.hidden = false;
  commitErrEl.textContent = String(e);
}

/// Success/error toast under the commit row. Successes clear themselves;
/// errors stay up longer (and any new operation replaces the toast).
let toastTimer = null;
function commitToast(msg, ok, link) {
  commitToastEl.hidden = false;
  commitToastEl.textContent = msg;
  if (link) {
    const a = document.createElement("a");
    a.href = link.url;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    a.textContent = link.text;
    commitToastEl.append(" — ", a);
  }
  commitToastEl.classList.toggle("ok", ok);
  commitToastEl.classList.toggle("err", !ok);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { commitToastEl.hidden = true; }, link ? 12000 : ok ? 2500 : 8000);
}

/// Swap a button's content for the clockwise spinner while `fn` runs. The
/// spinner stays up at least 500ms so fast git calls still read as activity.
const SPIN_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 24 24" class="git-spin"><path d="M0 0h24v24H0z" fill="none" /><path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20 11A8.1 8.1 0 0 0 4.5 9M4 5v4h4m-4 4a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4" /></svg>`;
async function withSpinner(btn, fn) {
  const prev = btn.innerHTML;
  btn.innerHTML = SPIN_SVG;
  btn.classList.add("busy");
  const t0 = Date.now();
  try {
    await fn();
  } finally {
    const left = 500 - (Date.now() - t0);
    if (left > 0) await new Promise((r) => setTimeout(r, left));
    btn.innerHTML = prev;
    btn.classList.remove("busy");
  }
}

function initCommitBox() {
  // Amend (#71): checking with an empty box prefills the last commit's
  // subject, so a message-tweak amend starts from what's there.
  commitAmendEl?.addEventListener("change", async () => {
    if (commitAmendEl.checked && !commitMsgEl.value.trim() && rootPath) {
      try {
        const log = await invoke("git_log", { path: rootPath, limit: 1, conn: activeConn() });
        if (commitAmendEl.checked && !commitMsgEl.value.trim() && log?.[0]) {
          commitMsgEl.value = log[0].subject;
        }
      } catch {
        // empty repo — nothing to prefill
      }
    }
    updateCommitBox();
  });

  commitMsgEl.addEventListener("input", updateCommitBox);
  commitMsgEl.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey) && !commitBtn.disabled) {
      ev.preventDefault();
      commitBtn.click();
    }
  });
  commitBtn.addEventListener("click", async () => {
    commitErrEl.hidden = true;
    commitToastEl.hidden = true;
    commitBtn.disabled = true;
    await withSpinner(commitBtn, async () => {
      // Pinned now: the guard can take a while (a fetch, a modal), and the
      // commit must land in the repo it was asked for, whatever the user
      // switches to meanwhile.
      const path = rootPath;
      const conn = activeConn();
      const amend = !!commitAmendEl?.checked;
      // The commit guard (pullGuard.js): behind the upstream, a modal offers
      // the merge first. Not for an amend — it rewrites a commit already on
      // this base rather than adding one.
      if (!amend && settings().gitPullGuard) {
        const verdict = await guardCommit({ path, conn, invoke, fetchedAt: lastFetchedAt, fetchRepo });
        pokeGit(); // the fetch or merge moved refs; repaint ↓ either way
        if (verdict !== "commit") return;
      }
      try {
        const out = await invoke("git_commit", {
          path,
          message: commitMsgEl.value.trim(),
          amend,
          paths: null,
          conn,
        });
        commitMsgEl.value = "";
        if (commitAmendEl) commitAmendEl.checked = false;
        commitToast(out.split("\n")[0] || "Committed", true);
      } catch (e) {
        // Verbatim — this is also where the backend's "HEAD is already
        // pushed; amend would rewrite published history" guard surfaces.
        commitToast(String(e), false);
      }
    });
    pokeGit(); // a successful commit's event repaints the sections
    // Re-enable directly: a failed commit changes nothing, so no event comes.
    updateCommitBox();
  });
  commitPushBtn.addEventListener("click", () =>
    withSpinner(commitPushBtn, async () => {
      commitToastEl.hidden = true;
      try {
        let res;
        try {
          res = await invoke("git_push", { path: rootPath, conn: activeConn() });
        } catch (e) {
          // jj, with no bookmark on @-: name one, made on @- and pushed.
          if (!needsBookmark(e)) throw e;
          const bookmark = await askPushBookmark();
          if (!bookmark) return;
          res = await invoke("git_push", { path: rootPath, bookmark, conn: activeConn() });
        }
        if (res?.fallback) {
          commitToast(
            `branch protected — pushed to ${res.branch}`,
            true,
            res.prUrl ? { url: res.prUrl, text: "open PR" } : null,
          );
        } else {
          commitToast("Pushed to origin", true);
        }
      } catch (e) {
        commitToast(String(e), false);
      }
      pokeGit(); // ahead/behind moved; let the snapshot event repaint it
    }));
}

/// The name for a bookmark a jj push makes on @-, or null if cancelled.
/// The field checks what it can (pushNameProblem); the backend also refuses
/// the integration branch, and says so.
function askPushBookmark() {
  return promptDialog({
    title: "Push to a new bookmark",
    body: "The parent change (@-) has no bookmark. Name one to create there and push.",
    placeholder: "feature/name",
    confirmLabel: "Create & push",
    validate: (v) => pushNameProblem(v),
  }).then((v) => (v == null ? null : v.trim() || null));
}

/// Copy for a delete confirmation. On a remote anchor fs_trash degrades to an
/// `rm -rf` over exec — there's no Finder Trash on the host — so the dialog
/// has to say so rather than promise a recoverable delete.
function trashPrompt(what, name) {
  const remote = !!activeConn();
  return {
    title: remote
      ? `Delete ${what} “${name}” on the remote server?`
      : `Move ${what} “${name}” to the Trash?`,
    body: remote
      ? "There's no Trash on a remote server — this deletes it outright."
      : "You can put it back from the Trash.",
    confirmLabel: remote ? "Delete" : "Move to Trash",
    danger: true,
  };
}

const parentOf = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
const baseOf = (p) => p.slice(p.lastIndexOf("/") + 1);
/// Root-relative form of an absolute path under the root, else null.
const relOf = (p) => (rootPath && p.startsWith(rootPath + "/") ? p.slice(rootPath.length + 1) : null);

// --- Persisted view state ---------------------------------------------------
// Expanded directories (root-relative, per anchor root), the per-root sort
// mode, and the global hide-gitignored toggle all live in uistate so the tree
// reopens the way it was left — across anchor switches and app restarts.

const rootKey = () => `${activeConn() ? connKey(activeConn()) : "local"}|${rootPath}`;

let expanded = new Set(); // rel paths expanded under the current root
let sortMode = "name"; // "name" | "mtime" | "type" (fs_list sort param)
let hideIgnored = !!getUiState().treeHideIgnored;

function saveExpanded() {
  if (!rootPath) return;
  const all = { ...(getUiState().treeExpanded ?? {}) };
  all[rootKey()] = [...expanded].slice(0, 400);
  saveUiState({ treeExpanded: all });
}

/// Track one directory's open/closed state. Skipped while the filter is
/// live — its auto-expansions are transient and must not overwrite the real
/// state (which is snapshotted and restored when the filter clears).
function rememberExpand(path, open) {
  if (!rootPath || filterActive()) return;
  const rel = relOf(path);
  if (!rel) return;
  if (open) expanded.add(rel);
  else expanded.delete(rel);
  saveExpanded();
}

/// Re-expand the persisted set after a re-root, level by level (a child's
/// opener only exists once its parent has listed). A dir whose parent listed
/// but which no longer exists is pruned; one under a still-collapsed parent
/// is kept dormant, the way a live session keeps collapsed subtree state.
async function restoreExpanded() {
  if (!expanded.size || !rootPath) return;
  const startedFor = rootPath;
  const openedOk = new Set([""]);
  const byDepth = new Map();
  for (const rel of expanded) {
    const d = rel.split("/").length;
    if (!byDepth.has(d)) byDepth.set(d, []);
    byDepth.get(d).push(rel);
  }
  for (const d of [...byDepth.keys()].sort((a, b) => a - b)) {
    await Promise.all(byDepth.get(d).map(async (rel) => {
      if (rootPath !== startedFor) return;
      const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
      if (!openedOk.has(parent)) return; // dormant under a closed ancestor
      const opener = dirOpeners.get(`${rootPath}/${rel}`);
      if (opener) {
        await opener();
        openedOk.add(rel);
      } else {
        expanded.delete(rel);
      }
    }));
    if (rootPath !== startedFor) return;
  }
  saveExpanded();
}

// --- Selection --------------------------------------------------------------
// Multi-select over tree rows: plain click replaces, ⌘-click toggles,
// ⇧-click ranges over the visible order. The model is pure
// (treeSelection.js); this paints .selected classes from it.

let sel = makeSelection();

function paintSelection() {
  for (const r of rootEl.querySelectorAll(".tree-item.selected")) {
    if (!sel.set.has(r.dataset.path)) {
      r.classList.remove("selected");
      r.removeAttribute("aria-selected");
    }
  }
  for (const p of sel.set) {
    const r = rowIndex.get(p);
    if (r) {
      r.classList.add("selected");
      r.setAttribute("aria-selected", "true");
    }
  }
}

function selApply(next) {
  sel = next;
  paintSelection();
}

/// The paths an operation should act on: the multi-selection when the
/// gesture's row is part of it (or there is no row), else just that row.
function selectionOr(row) {
  const p = row?.dataset.path;
  if (sel.set.size && (!p || sel.set.has(p))) return [...sel.set];
  return p ? [p] : [];
}

// --- Clipboard (⌘C/⌘X/⌘V/⌘D) ------------------------------------------------
// An app-internal file clipboard, deliberately not the OS pasteboard. Cut
// rows carry .tree-item.cut until pasted; cut+paste moves (fs_rename, so the
// no-clobber guard and SSH support come for free), copy+paste and duplicate
// go through fs_copy_in with keepBoth on a name collision.

let clip = null; // { mode: "copy" | "cut", paths: [abs...] }

function clearCutMarks() {
  for (const r of rootEl.querySelectorAll(".tree-item.cut")) r.classList.remove("cut");
}

function setClip(mode, row) {
  const paths = topLevelOnly(selectionOr(row));
  if (!paths.length) return;
  clip = { mode, paths };
  clearCutMarks();
  if (mode === "cut") for (const p of paths) rowIndex.get(p)?.classList.add("cut");
}

async function pasteInto(row) {
  if (!clip?.paths.length || !rootPath) return;
  if (clip.mode === "copy" && activeConn()) {
    return toast("Copy/paste isn't available on a remote project yet", "err");
  }
  const target = row ?? rowIndex.get(sel.anchor ?? "");
  const destDir = !target
    ? rootPath
    : target.classList.contains("dir")
      ? target.dataset.path
      : parentOf(target.dataset.path);
  const affected = new Set([destDir]);
  for (const src of clip.paths) {
    if (destDir === src || destDir.startsWith(src + "/")) continue; // into itself
    try {
      if (clip.mode === "cut") {
        if (parentOf(src) === destDir) continue; // no-op move
        const args = { from: src, to: `${destDir}/${baseOf(src)}`, conn: activeConn() };
        try {
          await invoke("fs_rename", args);
        } catch (e) {
          if (!String(e).startsWith("exists:")) throw e;
          await invoke("fs_rename", { ...args, keepBoth: true });
        }
        affected.add(parentOf(src));
      } else {
        const args = { src, destDir, conn: activeConn() };
        try {
          await invoke("fs_copy_in", args);
        } catch (e) {
          if (!String(e).startsWith("exists:")) throw e;
          await invoke("fs_copy_in", { ...args, keepBoth: true });
        }
      }
    } catch (e) {
      toast(`Could not paste "${baseOf(src)}": ${e}`, "err");
    }
  }
  if (clip.mode === "cut") {
    clip = null;
    clearCutMarks();
  }
  await Promise.all([...affected].filter((d) => dirContainers.has(d)).map(reloadDir));
  pokeGit();
}

async function duplicateSel(row) {
  if (activeConn()) return toast("Duplicate isn't available on a remote project yet", "err");
  const paths = topLevelOnly(selectionOr(row));
  if (!paths.length) return;
  const parents = new Set();
  for (const p of paths) {
    try {
      await invoke("fs_copy_in", { src: p, destDir: parentOf(p), conn: activeConn(), keepBoth: true });
      parents.add(parentOf(p));
    } catch (e) {
      toast(`Could not duplicate "${baseOf(p)}": ${e}`, "err");
    }
  }
  await Promise.all([...parents].filter((d) => dirContainers.has(d)).map(reloadDir));
  pokeGit();
}

/// Trash the selection (or the one row) behind a single confirm that names
/// the count. Trashes run in parallel; each parent reloads once.
async function deleteSelection(row) {
  const paths = topLevelOnly(selectionOr(row));
  if (!paths.length) return;
  let ok;
  if (paths.length === 1) {
    const item = rowIndex.get(paths[0]);
    ok = await confirmDialog(
      trashPrompt(item?.classList.contains("dir") ? "folder" : "file", baseOf(paths[0])),
    );
  } else {
    const remote = !!activeConn();
    ok = await confirmDialog({
      title: remote
        ? `Delete ${paths.length} items on the remote server?`
        : `Move ${paths.length} items to the Trash?`,
      body: remote
        ? "There's no Trash on a remote server — this deletes them outright."
        : "You can put them back from the Trash.",
      confirmLabel: remote ? "Delete" : "Move to Trash",
      danger: true,
    });
  }
  if (!ok) return;
  const parents = new Set(paths.map(parentOf));
  await Promise.all(paths.map((p) =>
    invoke("fs_trash", { path: p, conn: activeConn() })
      .catch((e) => toast(`Could not delete: ${e}`, "err"))));
  selApply(makeSelection());
  await Promise.all([...parents].filter((d) => dirContainers.has(d)).map(reloadDir));
  pokeGit();
}

// --- Inline name entry ---------------------------------------------------
// One row containing an icon and a text field, used for both "new entry" and
// "rename". `commit` receives the typed name and may throw; its message is
// shown under the field and the field stays open so the name can be fixed.

function inlineEdit({ container, before, icon, initial, selectBase, commit, onDone }) {
  const row = el("div", "tree-item");
  markRow(row, levelOf(container), false);
  row.appendChild(el("span", "tchev")); // the chevron's slot, as a file row has
  row.appendChild(iconSpan(icon));
  const field = document.createElement("input");
  field.className = "tree-edit";
  field.value = initial ?? "";
  field.spellcheck = false;
  row.appendChild(field);
  const err = document.createElement("div");
  err.className = "tree-error";
  err.hidden = true;

  container.insertBefore(row, before ?? null);
  container.insertBefore(err, row.nextSibling);
  invalidateRows();
  field.focus();
  if (initial) {
    // Preselect the stem so a rename edits the name, not the extension.
    const dot = selectBase ? initial.lastIndexOf(".") : -1;
    field.setSelectionRange(0, dot > 0 ? dot : initial.length);
  }

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    row.remove();
    err.remove();
    invalidateRows();
    onDone?.();
  };

  const submit = async () => {
    const name = field.value.trim();
    if (!name) return close();
    field.disabled = true;
    try {
      await commit(name);
      close();
    } catch (e) {
      field.disabled = false;
      err.hidden = false;
      // Conflict errors carry a machine-readable prefix (dnd.js branches on
      // it); the human doesn't need to see it.
      err.textContent = String(e).replace(/^exists:\s*/, "");
      field.focus();
      field.select();
    }
  };

  field.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Enter") { ev.preventDefault(); submit(); }
    else if (ev.key === "Escape") { ev.preventDefault(); close(); }
  });
  // Clicking away commits typed work instead of silently discarding it; only
  // Esc (and an untouched or emptied field) cancels. The disabled/closed
  // guards keep Enter's own submit — which disables the field and may remove
  // the row, both of which fire blur — from committing a second time.
  field.addEventListener("blur", () => {
    if (closed || field.disabled) return;
    const name = field.value.trim();
    if (!name || name === (initial ?? "")) return close();
    submit();
  });
}

// --- Listing + reconcile ---------------------------------------------------

/// One tokened fs_list. Returns null when the response must be dropped: the
/// backend said {stale:true} (a newer tokened call for the same path overtook
/// it), a newer call was issued here since, or the root changed underneath.
async function listDir(path) {
  const gate = listGate.issue(path);
  const res = await invoke("fs_list", {
    path,
    conn: activeConn(),
    includeIgnored: !hideIgnored,
    sort: sortMode,
    token: gate.token,
  });
  if (res?.stale || !gate.current()) return null;
  return res;
}

function showSkeleton(container) {
  if (container.querySelector(":scope > .tree-skel")) return;
  for (let i = 0; i < 3; i++) container.appendChild(el("div", "tree-skel"));
}

function clearSkeleton(container) {
  for (const n of container.querySelectorAll(":scope > .tree-skel")) n.remove();
}

/// A failed listing renders as a styled, non-interactive row (no data-path,
/// so clicks/keys/drops ignore it) with a Retry button the delegated click
/// handler picks up.
function showError(container, path, e) {
  clearSkeleton(container);
  for (const n of container.querySelectorAll(":scope > .tree-err")) n.remove();
  const row = el("div", "tree-item tree-err");
  row.dataset.dir = path;
  row.title = String(e);
  row.appendChild(el("span", "tree-err-msg", String(e)));
  const retry = el("button", "tree-retry", "Retry");
  retry.title = "Try listing this folder again";
  row.appendChild(retry);
  container.appendChild(row);
  invalidateRows();
}

/// List one directory and reconcile the result into its container. The
/// skeleton only shows for a first listing — a reconcile of existing rows
/// must not flash.
async function loadDir(container, path) {
  if (!container.querySelector(":scope > .tree-item[data-name]")) showSkeleton(container);
  let res;
  try {
    res = await listDir(path);
  } catch (e) {
    clearSkeleton(container);
    if (!container.querySelector(":scope > .tree-item[data-name]")) showError(container, path, e);
    return;
  }
  if (!res) return clearSkeleton(container); // stale — a newer call repaints
  reconcileChildren(container, path, res);
}

/// Tear down one row (and its subtree, for a dir): DOM, registries, the
/// persisted expansion entries beneath it.
function removeRowGroup(rec) {
  const p = rec.item.dataset.path;
  rowIndex.delete(p);
  if (rec.kids) {
    for (const key of [...dirContainers.keys()]) {
      if (key === p || key.startsWith(p + "/")) {
        dirContainers.delete(key);
        dirOpeners.delete(key);
      }
    }
    for (const r of rec.kids.querySelectorAll(".tree-item[data-path]")) {
      rowIndex.delete(r.dataset.path);
    }
    const rel = relOf(p);
    if (rel) {
      for (const e of [...expanded]) {
        if (e === rel || e.startsWith(rel + "/")) expanded.delete(e);
      }
      saveExpanded();
    }
    rec.kids.remove();
  }
  rec.item.remove();
}

/// Patch the mutable per-entry bits onto an existing row: the ignored dim,
/// the symlink glyph, the size/mtime tooltip. `_meta` keeps the last-applied
/// entry so the next diff compares against what's actually rendered.
function applyEntryMeta(item, entry) {
  item._meta = entry;
  item.classList.toggle("ignored", !!entry.ignored);
  item.title = entry.isDir
    ? entry.name
    : fileTooltip(entry.name, entry.size ?? null, entry.mtime ?? null, Date.now() / 1000);
  const glyph = item.querySelector(":scope > .slink");
  if (entry.symlink && !glyph) {
    const g = el("span", "slink", "↗");
    g.title = "Symbolic link";
    item.appendChild(g);
  } else if (!entry.symlink && glyph) {
    glyph.remove();
  }
}

const TREE_CHEV_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6l-6 6" /></svg>`;

/// Build one row (and, for a dir, its lazy children container + opener).
function buildRowGroup(dirPath, entry, level) {
  const p = `${dirPath}/${entry.name}`;
  const item = el("div", "tree-item" + (entry.isDir ? " dir" : ""));
  item.dataset.path = p;
  item.dataset.name = entry.name;
  markRow(item, level, entry.isDir);
  // The disclosure chevron (the mockup's .chev; turns with aria-expanded in
  // index.html). A file gets the empty slot, so names line up across rows.
  const chev = el("span", "tchev");
  chev.setAttribute("aria-hidden", "true");
  if (entry.isDir) chev.innerHTML = TREE_CHEV_SVG;
  item.appendChild(chev);
  const icon = el("span", "ficon");
  const node = iconNode(entry.isDir ? folderIcon(entry.name, false) : fileIcon(entry.name));
  if (node) icon.appendChild(node);
  item.appendChild(icon);
  // Wrapped rather than a bare text node: an anonymous flex item can't be
  // shrunk below its own width, so a long name would shove the git badges off
  // the clipped right edge instead of ellipsising itself.
  item.appendChild(el("span", "fname", entry.name));
  rowIndex.set(p, item);
  let kids = null;
  if (entry.isDir) {
    kids = el("div", "tree-children");
    kids.setAttribute("role", "group");
    kids.style.display = "none";
    dirContainers.set(p, kids);
    // List once, and hand the same promise to every later caller — expanding
    // and creating-inside can both ask for the listing concurrently.
    const load = () => (kids.loading ??= loadDir(kids, p));
    const setOpen = (open) => {
      kids.style.display = open ? "" : "none";
      item.setAttribute("aria-expanded", open);
      setIconMarkup(icon, folderIcon(entry.name, open));
      rememberExpand(p, open);
      invalidateRows();
      return open ? load() : Promise.resolve();
    };
    item._setOpen = setOpen; // the delegated click/keys toggle through this
    dirOpeners.set(p, () => setOpen(true));
  }
  return { item, kids };
}

/// Keyed reconcile of one directory listing into its container: remove rows
/// for vanished entries, create rows for new ones, move survivors into the
/// listed order with their (possibly expanded) subtrees riding along, patch
/// metadata in place. The whole point vs. the old rebuild: expansion state
/// below this directory survives untouched.
function reconcileChildren(container, path, res) {
  // Fingerprint for syncOpenDirs' cheap fast path. capped/total ride along —
  // total moving past the cap changes the caption, which is worth a repaint.
  container.fp = JSON.stringify([res.entries, res.capped, res.total]);
  clearSkeleton(container);
  for (const n of container.querySelectorAll(":scope > .tree-err, :scope > .tree-capped")) n.remove();
  const level = levelOf(container);

  const isKeyed = (n) => n?.classList?.contains("tree-item") && n.dataset?.name;
  const existing = new Map();
  for (let n = container.firstElementChild; n; n = n.nextElementSibling) {
    if (!isKeyed(n)) continue;
    const next = n.nextElementSibling;
    existing.set(n.dataset.name, {
      item: n,
      kids: next?.classList?.contains("tree-children") ? next : null,
    });
  }

  const oldRows = [...existing.values()].map(
    (r) => r.item._meta ?? { name: r.item.dataset.name, isDir: r.item.classList.contains("dir") },
  );
  const d = diffEntries(oldRows, res.entries);
  for (const name of d.removed) {
    const rec = existing.get(name);
    if (rec) removeRowGroup(rec);
  }

  // Cursor walk: bring the DOM to the listed order with minimal moves. An
  // open inline-edit row (no data-name) just gets skipped over in place.
  let cursor = container.firstChild;
  for (const entry of res.entries) {
    while (cursor && cursor.nodeType === 1 && !isKeyed(cursor)
           && !cursor.classList.contains("tree-children")) {
      cursor = cursor.nextSibling;
    }
    let rec = d.removedSet.has(entry.name) ? null : existing.get(entry.name);
    if (!rec) {
      rec = buildRowGroup(path, entry, level);
      container.insertBefore(rec.item, cursor);
      if (rec.kids) container.insertBefore(rec.kids, cursor);
    } else if (rec.item === cursor) {
      cursor = (rec.kids ?? rec.item).nextSibling;
    } else {
      container.insertBefore(rec.item, cursor);
      if (rec.kids) container.insertBefore(rec.kids, cursor);
    }
    applyEntryMeta(rec.item, entry);
    decorateItem(rec.item);
  }

  // The listing was truncated server-side: say so instead of silently showing
  // a prefix. Not a keyed row — this is a caption, and must catch no clicks,
  // keys or drops.
  if (res.capped) {
    container.appendChild(el("div", "tree-capped", `Showing ${res.entries.length} of ${res.total}`));
  }
  selApply(pruneSelection(sel, (p) => rowIndex.has(p)));
  invalidateRows();
  ensureTabStop();
  if (treeQuery) applyFilterToDom();
}

// --- Mutations -----------------------------------------------------------

/// Re-list one directory in place (keyed reconcile — open subdirectories
/// survive). Falls back to a full rebuild if we've lost track of its
/// container (e.g. it was never expanded). Exported for dnd.js, whose moves
/// and drops change directories this module renders.
export async function reloadDir(path) {
  const container = dirContainers.get(path);
  if (!container) return refreshTree();
  await (container.loading = loadDir(container, path));
}

// --- Remote freshness -----------------------------------------------------
// fs_watch is a no-op on a remote anchor — there's no inotify over SSH — so
// nothing tells us a file appeared. Instead each listed directory remembers
// what it rendered (fp); a sync re-lists every visible directory in parallel
// and reconciles only the ones whose listing actually differs. A quiet remote
// tree therefore costs one readdir per open folder and zero DOM work.

const REMOTE_SYNC_MS = 5000;
// A command finishing in the terminal is the moment a remote tree is most
// likely to be wrong, and it's the one we hear about instantly (OSC 133 D, via
// the shell-integration event terminals.js re-broadcasts). Debounced, because
// a script can finish a hundred commands in a second.
const SYNC_DEBOUNCE_MS = 400;

/// Directories that are listed and actually on screen. A collapsed folder's
/// container is display:none (so offsetParent is null) and its contents will be
/// re-listed when it's next expanded — polling it would be paying SSH latency
/// for something nobody can see.
const visibleListedDirs = () =>
  [...dirContainers]
    .filter(([, c]) => c.loading && c.offsetParent !== null)
    .map(([p]) => p);

/// Bring every visible directory up to date, in parallel, reconciling only
/// what moved. Skips anything mid-edit: an inline create/rename field lives
/// in the container we'd touch.
export async function syncOpenDirs() {
  if (!rootPath || !sidebarShown()) return;
  await Promise.all(visibleListedDirs().map(async (path) => {
    const container = dirContainers.get(path);
    if (!container || container.querySelector(".tree-edit")) return;
    try {
      const res = await listDir(path);
      // Same fingerprint reconcile records — an unchanged directory costs
      // zero DOM work.
      if (!res || JSON.stringify([res.entries, res.capped, res.total]) === container.fp) return;
      reconcileChildren(container, path, res);
    } catch {
      // a failed listing is not evidence of a change
    }
  }));
}

let syncTimer = null;
function scheduleSync() {
  if (syncTimer) return;
  syncTimer = setTimeout(() => {
    syncTimer = null;
    syncOpenDirs();
  }, SYNC_DEBOUNCE_MS);
}

/// Make sure a directory's children are visible and listed, so a newly created
/// entry inside a collapsed folder is actually seen.
async function expandDir(path) {
  await dirOpeners.get(path)?.();
}

/// "Untitled<ext>", or "Untitled 2<ext>" and up when the folder (as listed)
/// already has one.
function untitledName(container, ext) {
  const taken = new Set([...container.children].map((r) => r.dataset?.name?.toLowerCase()));
  for (let n = 1; ; n++) {
    const name = `Untitled${n > 1 ? ` ${n}` : ""}${ext}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}

/// An inline name row for a new entry in `dirPath`: `kind` "file", "dir",
/// "bpmn" (an empty .bpmn file, opened in the BPMN editor, which reads empty
/// as a blank diagram; bpmnDoc.js) or "drawing" (an .excalidraw file that
/// starts as the empty scene and opens in the drawing editor; newDrawing.js).
async function startCreate(dirPath, kind) {
  await expandDir(dirPath);
  const container = dirContainers.get(dirPath);
  if (!container) return;
  const isDir = kind === "dir";
  const ext = { drawing: ".excalidraw", bpmn: ".bpmn" }[kind];
  inlineEdit({
    container,
    // Append at the bottom of the target's entries, below existing children.
    before: null,
    // A diagram or drawing starts as "Untitled", stem selected to type over.
    initial: ext ? untitledName(container, ext) : undefined,
    selectBase: !!ext,
    icon: isDir ? folderIcon("", false) : fileIcon({ drawing: "x.excalidraw", bpmn: "x.bpmn" }[kind] ?? ""),
    commit: async (name) => {
      if (kind === "bpmn") {
        const path = `${dirPath}/${name.toLowerCase().endsWith(".bpmn") ? name : `${name}.bpmn`}`;
        await invoke("fs_create", { path, isDir: false, conn: activeConn() });
        await reloadDir(dirPath);
        return openFileInEditor(path);
      }
      if (kind !== "drawing") {
        await invoke("fs_create", { path: `${dirPath}/${name}`, isDir, conn: activeConn() });
        return reloadDir(dirPath);
      }
      let path;
      try {
        path = await createDrawing(dirPath, name, { invoke, conn: activeConn(), source: location.origin });
      } catch (e) {
        if (!e?.created) throw e; // the create's refusal: fix the name
        toast(e.message, "err");
        return reloadDir(dirPath);
      }
      await reloadDir(dirPath);
      openFileInEditor(path);
    },
  });
}

/// File ▸ New File / New Folder (⌘N / ⌥⌘N): an inline name row in the
/// selected folder — or beside the selected file, or at the root with nothing
/// selected — with the sidebar opened on the file tree to show it.
export function newTreeEntry(isDir) {
  // Files hidden (Settings ▸ Layout): there is no tree to put the row in.
  if (!rootPath || (!isMobileShell() && !visibleViews(settings()).includes("files"))) return;
  setFilesSidebar(true);
  document.getElementById("files-view")?.click();
  const row = rowIndex.get(sel.anchor ?? "");
  const path = row?.dataset.path;
  const dir = !path ? rootPath : row.classList.contains("dir") ? path : parentOf(path);
  startCreate(dir, isDir ? "dir" : "file");
}

function startRename(item) {
  const path = item.dataset.path;
  const dir = parentOf(path);
  const isDir = item.classList.contains("dir");
  item.hidden = true;
  invalidateRows();
  inlineEdit({
    container: item.parentElement,
    before: item,
    icon: isDir ? folderIcon(baseOf(path), false) : fileIcon(baseOf(path)),
    initial: baseOf(path),
    selectBase: !isDir,
    commit: async (name) => {
      if (name !== baseOf(path)) {
        await invoke("fs_rename", { from: path, to: `${dir}/${name}`, conn: activeConn() });
        await reloadDir(dir);
      }
    },
    onDone: () => {
      item.hidden = false;
      invalidateRows();
    },
  });
}

// --- Context menu --------------------------------------------------------

/// Path relative to the tree root, or the full path when it sits outside the
/// root (shouldn't happen, but a menu entry shouldn't produce nonsense).
function relativeToRoot(path) {
  if (path === rootPath) return baseOf(path);
  return relOf(path) ?? path;
}

const copyToClipboard = (text) => copyText(text);

function menuForItem(ev, item) {
  ev.preventDefault();
  ev.stopPropagation();
  const isDir = item.classList.contains("dir");
  const path = item.dataset.path;
  const dir = isDir ? path : parentOf(path);
  const many = sel.set.size > 1 && sel.set.has(path) ? sel.set.size : 0;
  const n = (label) => (many ? `${label} ${many} items` : label);
  // Handing a file to the OS only works on a local anchor, and on a directory
  // it would just be a worse "Show in Finder"/"Show in File Manager" — so the entry earns its slot
  // only for local files.
  const canOpenExternally = !isDir && !activeConn();
  // Revealing drives this machine's file manager: meaningless on a remote
  // anchor, and from a browser across the LAN the file manager would open on
  // the server's screen, not yours (platform.js backendIsHere).
  const canReveal = backendIsHere && !activeConn();
  showMenu(ev.clientX, ev.clientY, [
    { label: "New file", run: () => startCreate(dir, "file") },
    { label: "New folder", run: () => startCreate(dir, "dir") },
    { label: "New BPMN diagram", run: () => startCreate(dir, "bpmn") },
    { label: "New drawing", run: () => startCreate(dir, "drawing") },
    "-",
    { label: n("Cut"), run: () => setClip("cut", item) },
    { label: n("Copy"), run: () => setClip("copy", item) },
    ...(clip?.paths.length
      ? [{ label: "Paste", run: () => pasteInto(item) }]
      : []),
    { label: n("Duplicate"), run: () => duplicateSel(item) },
    "-",
    { label: "Copy path", run: () => copyToClipboard(path) },
    { label: "Copy relative path", run: () => copyToClipboard(relativeToRoot(path)) },
    "-",
    // Per-file history (#59): a quick-pick of the commits touching this file.
    ...(!isDir && relOf(path)
      ? [{ label: "History", run: () => showFileHistoryMenu(ev.clientX, ev.clientY, path) }]
      : []),
    { label: "Rename…", run: () => startRename(item) },
    ...(canReveal
      ? [{
          label: `Show in ${fileManagerName}`,
          run: () => invoke("fs_reveal", { path, conn: null })
            .catch((e) => toast(`Could not show in ${fileManagerName}: ${e}`, "err")),
        }]
      : []),
    ...(canOpenExternally
      ? [{
          label: "Open in default app",
          run: () => invoke("fs_open_default", { path, conn: activeConn() })
            .catch((e) => toast(`Could not open: ${e}`, "err")),
        }]
      : []),
    { label: n("Delete"), danger: true, run: () => deleteSelection(item) },
  ]);
}

// --- Keyboard navigation -------------------------------------------------
// The tree is a single composite widget, not a hundred tab stops: one row is
// in the tab order at a time (a roving tabindex) and the arrows move it. All
// of it hangs off one delegated listener on #tree-root, so rows stay
// listener-free and anything rendered later works without wiring.
//
// Bare typing scheme (shared contract with the filter): single printable
// characters are type-ahead — they jump to the next row starting with the
// buffer. The filter field opens only via "/" or its toolbar button, and Esc
// clears it. One gesture, one meaning.

/// Nesting depth of a container, for aria-level (the root is 1).
function levelOf(container) {
  let n = 1;
  for (let c = container; c && c !== rootEl; c = c.parentElement) {
    if (c.classList.contains("tree-children")) n++;
  }
  return n;
}

/// Every row a keyboard can land on carries the same attributes. Rows are
/// built in two places (buildRowGroup and the inline create/rename field), and
/// one that missed these would be an invisible hole in the tree.
function markRow(item, level, isDir) {
  item.setAttribute("role", "treeitem");
  item.setAttribute("aria-level", level);
  item.tabIndex = -1;
  if (isDir) item.setAttribute("aria-expanded", "false");
}

/// Re-seed the single tab stop. Needed after every render: the row that held
/// it may have just been replaced by a re-listing.
function ensureTabStop() {
  if (rootEl.querySelector('.tree-item[tabindex="0"]')) return;
  const first = rootEl.querySelector(".tree-item[data-path]");
  if (first) first.tabIndex = 0;
}

// The ordered visible rows, cached. Expansion state lives in inline styles
// and classes this module owns, so the walk never touches offsetParent (no
// layout flush) — and any tree mutation just drops the cache.
let rowsCache = null;
const invalidateRows = () => { rowsCache = null; };

function visibleRowsCached() {
  if (rowsCache) return rowsCache;
  const out = [];
  const walk = (container) => {
    for (let n = container.firstElementChild; n; n = n.nextElementSibling) {
      if (n.classList.contains("tree-children")) {
        if (n.style.display !== "none" && !n.classList.contains("filter-hide")) walk(n);
      } else if (
        n.classList.contains("tree-item") && n.dataset.path && !n.hidden
        && !n.classList.contains("filter-hide")
      ) {
        out.push(n);
      }
    }
  };
  walk(rootEl);
  return (rowsCache = out);
}

const isDirRow = (row) => row.classList.contains("dir");
const isOpen = (row) => row.getAttribute("aria-expanded") === "true";
const parentRow = (row) =>
  row.parentElement.classList.contains("tree-children") ? row.parentElement.previousElementSibling : null;

/// Move the tab stop (and the caret) to `row`.
function focusRow(row) {
  if (!row) return;
  for (const r of rootEl.querySelectorAll('.tree-item[tabindex="0"]')) r.tabIndex = -1;
  row.tabIndex = 0;
  row.focus();
  row.scrollIntoView({ block: "nearest" });
}

// Type-ahead buffer: letters typed within 700ms accumulate into a prefix.
let taBuf = "";
let taTimer = null;
function typeAheadJump(ch, rows, from) {
  clearTimeout(taTimer);
  taTimer = setTimeout(() => { taBuf = ""; }, 700);
  taBuf += ch;
  const idx = typeAheadIndex(rows.map((r) => r.dataset.name ?? ""), from, taBuf);
  if (idx >= 0) {
    focusRow(rows[idx]);
    selApply(selectOnly(sel, rows[idx].dataset.path));
  }
}

function onTreeKey(e) {
  const row = e.target.closest?.(".tree-item[data-path]");
  if (!row || e.altKey || e.ctrlKey) return;
  if (e.metaKey) {
    const take = () => { e.preventDefault(); e.stopPropagation(); };
    const k = e.key.toLowerCase();
    if (e.shiftKey) return; // ⌘⇧ chords belong to the global layer
    if (k === "c") { take(); setClip("copy", row); }
    else if (k === "x") { take(); setClip("cut", row); }
    else if (k === "v") { take(); pasteInto(row); }
    else if (k === "d") { take(); duplicateSel(row); }
    else if (e.key === "Backspace") { take(); deleteSelection(row); }
    return;
  }
  const rows = visibleRowsCached();
  const i = rows.indexOf(row);
  const go = (r) => {
    e.preventDefault();
    if (!r) return;
    focusRow(r);
    selApply(selectOnly(sel, r.dataset.path));
  };
  switch (e.key) {
    case "ArrowDown": return go(rows[i + 1]);
    case "ArrowUp": return go(rows[i - 1]);
    case "Home": return go(rows[0]);
    case "End": return go(rows[rows.length - 1]);
    case "ArrowRight":
      // Closed folder: open it. Open folder: step into it — its first child is
      // simply the next visible row.
      if (!isDirRow(row)) return;
      if (isOpen(row)) return go(rows[i + 1]);
      e.preventDefault();
      row._setOpen?.(true);
      return;
    case "ArrowLeft":
      // Symmetric: close an open folder, otherwise back out to the parent.
      e.preventDefault();
      if (isDirRow(row) && isOpen(row)) return void row._setOpen?.(false);
      return focusRow(parentRow(row));
    case "Enter":
      e.preventDefault();
      if (isDirRow(row)) row._setOpen?.(!isOpen(row));
      else openFileInEditor(row.dataset.path);
      return;
    case "F2":
      e.preventDefault();
      return startRename(row);
    case "Delete":
      e.preventDefault();
      return void deleteSelection(row);
    case "Escape":
      e.preventDefault();
      if (filterActive()) return closeTreeFilter(true);
      return selApply(makeSelection());
    case "/":
      e.preventDefault();
      return openTreeFilter();
    default:
      if (e.key.length === 1 && e.key !== " ") {
        e.preventDefault();
        typeAheadJump(e.key, rows, i);
      }
  }
}

// --- Filter ----------------------------------------------------------------
// A filter field over the tree (#46): opened with "/" (tree focused) or the
// toolbar funnel; Esc clears and closes. Loaded rows match by
// fuzzy/substring on the name (treeFilter.js); deep matches come from
// fs_search — it's SSH-aware and already bounded (20k-entry walk, 30 hits) —
// whose ancestor dirs are expanded lazily under a budget. Non-matches hide,
// matches highlight, and clearing restores the pre-filter expansion set.

const filterWrap = document.getElementById("tree-filter");
const filterInput = document.getElementById("tree-filter-input");
let filterQuery = "";
// The query the file tree is filtered by. It trails filterQuery while the
// sidebar is on Changes: there the field narrows the changed files only, and
// the hidden tree catches up (expanding, and listing over ssh) when it is
// next shown — never for a view nobody is looking at.
let treeQuery = "";
let filterSeq = 0; // drops out-of-order fs_search responses
let filterDebounce = null;
let preFilterExpanded = null; // expansion snapshot from before the filter
// Repaints the "⋯" toolbar button's active state. Registered by initTree
// (the button and its handler live down there); a no-op until then, which
// is what the anchor-load path below needs.
let repaintTreeOptions = () => {};
const setTreeOptionsPainter = (fn) => (repaintTreeOptions = fn);

// On the desktop the field is always there, so "active" means a filter is
// under way (a query, or the field taken focus); on the phone it means shown.
const filterActive = () =>
  !!filterWrap && (mobile ? !filterWrap.hidden : !!filterQuery || preFilterExpanded !== null);

function openTreeFilter() {
  if (!rootPath || !filterWrap) return;
  if (filterWrap.hidden) filterWrap.hidden = false;
  preFilterExpanded ??= new Set(expanded);
  filterInput.focus();
  filterInput.select();
}

/// The sidebar is on a jj workspace's Changes, whose filter, + and ⋯ are the
/// stack's.
const inJjView = () => sidebar.dataset.view === "git" && gitAccess === "jj";

/// The field names what it filters.
function paintFilterPlaceholder() {
  if (!filterInput) return;
  const jj = inJjView();
  const what = jj ? "Filter stack"
    : { git: "Filter changes", sessions: "Filter sessions" }[sidebar.dataset.view] ?? "Filter files";
  filterInput.placeholder = what;
  filterInput.setAttribute("aria-label", jj ? "Filter the stack, workspaces, operations and history" : what);
}

function closeTreeFilter(refocus) {
  filterSeq++;
  clearTimeout(filterDebounce);
  const hadQuery = !!filterQuery;
  filterQuery = "";
  treeQuery = "";
  repaintTreeOptions();
  if (filterWrap) {
    if (mobile) filterWrap.hidden = true;
    filterInput.value = "";
    if (!mobile && document.activeElement === filterInput && !refocus) filterInput.blur();
  }
  if (hadQuery && sidebar.dataset.view === "git") renderGitView();
  applyFilterToDom(); // no query = unhide everything, drop highlights
  if (preFilterExpanded) {
    const keep = preFilterExpanded;
    preFilterExpanded = null;
    // Collapse what the filter auto-expanded; everything the user had open
    // before stays open.
    for (const [p, kids] of dirContainers) {
      if (p === rootPath) continue;
      const rel = relOf(p);
      if (rel && kids.style.display !== "none" && !keep.has(rel)) {
        rowIndex.get(p)?._setOpen?.(false);
      }
    }
    expanded = new Set(keep);
    saveExpanded();
  }
  if (refocus) {
    const rows = visibleRowsCached();
    if (rows.length && sidebar.dataset.view !== "git") focusRow(rows[0]);
    else if (!mobile) filterInput?.blur();
  }
}

/// Hide/show rendered rows for the current query. A directory stays visible
/// while anything beneath it is; matches carry .filter-hit for the highlight.
function applyFilterToDom() {
  const q = treeQuery;
  const walk = (container) => {
    let any = false;
    for (let n = container.firstElementChild; n; n = n.nextElementSibling) {
      if (!n.classList.contains("tree-item") || !n.dataset.name) continue;
      const next = n.nextElementSibling;
      const kids = next?.classList?.contains("tree-children") ? next : null;
      const selfHit = !!q && !!filterMatch(q, n.dataset.name);
      let childHit = false;
      // With a query, only open subtrees matter; when clearing, recurse into
      // collapsed ones too — a dir closed mid-filter must not keep hidden rows.
      if (kids && (!q || kids.style.display !== "none")) childHit = walk(kids);
      const show = !q || selfHit || childHit;
      n.classList.toggle("filter-hide", !show);
      n.classList.toggle("filter-hit", selfHit);
      if (kids) kids.classList.toggle("filter-hide", !show);
      if (show) any = true;
    }
    return any;
  };
  walk(rootEl);
  invalidateRows();
}

/// The deep half: ask fs_search for matches anywhere under the root and
/// expand their ancestor directories (lazily listing as needed) so the
/// matches exist as rows for applyFilterToDom to reveal.
async function deepFilter() {
  if (!treeQuery || !rootPath) return;
  const seq = ++filterSeq;
  let rels;
  try {
    rels = await invoke("fs_search", { root: rootPath, query: treeQuery, conn: activeConn() });
  } catch {
    return; // shallow filtering already applied; deep misses are non-fatal
  }
  if (seq !== filterSeq || !filterActive() || !rootPath) return;
  let budget = 80; // ancestor expansions per query — plenty for ≤30 hits
  for (const rel of rels) {
    for (const dirRel of ancestorDirs(rel)) {
      if (budget <= 0) break;
      const opener = dirOpeners.get(`${rootPath}/${dirRel}`);
      if (!opener) break; // parent level not listed yet (shouldn't happen top-down)
      budget--;
      await opener();
      if (seq !== filterSeq) return;
    }
  }
  if (seq === filterSeq) applyFilterToDom();
}

/// Filter the file tree by the field's current query: the rendered rows at
/// once, then (after `delay` ms, so typing doesn't search per keystroke) the
/// deep half that lists the matches' folders.
function syncTreeFilter(delay) {
  treeQuery = filterQuery;
  applyFilterToDom();
  clearTimeout(filterDebounce);
  if (treeQuery) filterDebounce = setTimeout(deepFilter, delay);
}

/// Open or close the file sidebar. The ⌘B toggle and the "No project" switch
/// (main.js) both come through here, so the body flag, the toolbar button's
/// pressed state and the deferred tree refresh can never drift apart. Either
/// way ends a peek: opening pins it, closing drops it. Resolves once an
/// opened tree is up to date (ide.js reveals a file in it).
export function setFilesSidebar(on) {
  const toggle = document.getElementById("files-toggle");
  const peeking = document.body.dataset.peek !== undefined;
  delete document.body.dataset.peek;
  paintToggle(on);
  if ((document.body.dataset.files === "on") === on) return Promise.resolve(on && rootEl.loading);
  document.body.dataset.files = on ? "on" : "off";
  toggle?.classList.toggle("active", on);
  if (toggle) setPressed(toggle, on);
  // Catch up on what changed while hidden. A pinned peek was already brought
  // up to date when it slid in.
  const ready = on && !peeking ? freshenTree() : Promise.resolve(on && rootEl.loading);
  window.dispatchEvent(new Event("resize"));
  return ready;
}

/// What the tree missed while it was hidden — hidden trees don't relist.
/// `treeStale`: the anchor changed (the hidden branch of onAnchorChange threw
/// the tree away), so it needs rebuilding from scratch. `staleDirs`: listed
/// directories the fs watcher reported changed while hidden, to re-list in
/// place. Starts stale: nothing has been rendered yet.
let treeStale = true;
let staleDirs = new Set();

/// Bring a tree that is about to show up to date, as cheaply as it can be:
/// rebuild it only if it's stale, else re-list just the directories that
/// changed meanwhile (local) or sync the visible ones (remote, which gets no
/// fs events) — so a peek or a reopen keeps the selection, the clipboard,
/// the filter and the expansion, and costs nothing when nothing moved.
function freshenTree() {
  if (treeStale || rootPath !== (activePath() ?? null)) return refreshTree();
  const dirs = [...staleDirs];
  staleDirs = new Set();
  for (const dir of dirs) {
    const container = dirContainers.get(dir);
    if (container?.loading && !container.querySelector(".tree-edit")) reloadDir(dir);
  }
  if (activeConn()) return syncOpenDirs();
  return Promise.resolve();
}

/// Let the shell slide (index.html: html.sb-anim) for an open, close or peek
/// someone asked for — the launch's first layout and a "No project" switch
/// just land.
let animTimer = null;
function animateShell() {
  document.documentElement.classList.add("sb-anim");
  clearTimeout(animTimer);
  animTimer = setTimeout(() => document.documentElement.classList.remove("sb-anim", "sb-snap"), 450);
}

const isMobileShell = () => document.documentElement.classList.contains("mobile");

/// Whether the sidebar is on screen: open, or peeking over the content.
const sidebarShown = () =>
  document.body.dataset.files === "on" || document.body.dataset.peek !== undefined;

function paintToggle(on) {
  const toggle = document.getElementById("files-toggle");
  if (toggle) toggle.title = on ? "Hide sidebar (⌘B)" : "Show sidebar (⌘B)";
}

/// Peek (docs/mockups/sidebar): with the sidebar closed, the pointer at the
/// window's left edge (#sb-edge, below the top row) slides it back over the
/// content. Leaving it — anywhere but onto the toggle or a menu it opened —
/// slides it away again, as does Escape; clicking the toggle while it's out
/// pins it open. Never on the phone, where the sidebar is a pane of its own.
function initPeek() {
  const edge = document.getElementById("sb-edge");
  const lead = document.getElementById("sb-lead");
  if (!edge || document.documentElement.classList.contains("mobile")) return;
  const KEEP = "#sidebar, #sb-lead, #sb-edge, .tree-menu";
  const peeking = () => document.body.dataset.peek !== undefined;
  const unpeek = () => {
    if (!peeking()) return;
    animateShell();
    delete document.body.dataset.peek;
    document.removeEventListener("pointermove", watch);
    // A row's menu would be left floating over the content it slid off.
    if (document.querySelector("body > .tree-menu")) closeMenu();
  };
  // mouseleave alone misses a fast flick: the pointer can cross the edge
  // zone and land on the content before the sliding sidebar is ever under
  // it, and a menu that hangs past the sidebar's edge has no leave to hear.
  // So while peeking, any move clear of the sidebar's (final, untransformed)
  // width that isn't over the sidebar, the toggle or a menu ends the peek.
  const watch = (e) => {
    if (e.clientX <= sidebar.offsetWidth + 8) return;
    if (e.target?.closest?.(KEEP)) return;
    unpeek();
  };
  edge.addEventListener("mouseenter", () => {
    if (document.body.dataset.files === "on" || peeking()) return;
    animateShell();
    document.body.dataset.peek = "";
    document.addEventListener("pointermove", watch);
    // Closed, the tree stopped relisting; catch up on what it missed.
    freshenTree();
  });
  const leave = (e) => {
    if (e.relatedTarget?.closest?.(KEEP)) return;
    unpeek();
  };
  edge.addEventListener("mouseleave", leave);
  sidebar.addEventListener("mouseleave", leave);
  lead?.addEventListener("mouseleave", leave);
  // Escape drops a peek — closing a row's menu on the way, so a menu can't
  // hold it open — and stops there: the shell under the sidebar never sees
  // it. A modal is its own Escape; a field in the sidebar (the filter, a
  // rename, the commit message) keeps its own.
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key !== "Escape" || !peeking() || document.querySelector(".modal-overlay")) return;
      if (e.target?.closest?.("#sidebar input, #sidebar textarea")) return;
      e.preventDefault();
      e.stopPropagation();
      unpeek();
    },
    true,
  );
}

// --- States ----------------------------------------------------------------

/// No anchor: an affordance instead of a blank pane. The button runs the
/// same add-folder flow the workspace switcher offers.
function renderEmptyState() {
  const box = el("div", "tree-empty");
  box.appendChild(el("div", "tree-empty-msg", "No project open"));
  const btn = el("button", "tree-empty-btn", "Add a project…");
  btn.addEventListener("click", () => addFolder());
  box.appendChild(btn);
  rootEl.appendChild(box);
}

// --- Rendering -----------------------------------------------------------

/// Render the tree rooted at `path` (the active anchor). Null path = empty
/// state with an "Open a folder" affordance. Does NOT wait for the icon
/// fetch — rows paint as text immediately and icons hydrate when ready.
export async function setTreeRoot(path) {
  listGate.bump(); // late listings from the previous root must never render
  treeStale = false;
  staleDirs = new Set();
  rootPath = path ?? null;
  rootEl.textContent = "";
  dirContainers.clear();
  dirOpeners.clear();
  rowIndex.clear();
  sel = makeSelection();
  clip = null;
  preFilterExpanded = null;
  closeTreeFilter(false);
  invalidateRows();

  // Re-point the status service; a changed root clears the maps and the
  // watch's immediate snapshot event fills them back in.
  ensureGitWatch(rootPath, activeConn());
  if (!rootPath) {
    invoke("fs_unwatch").catch(() => {});
    renderEmptyState();
    return;
  }
  expanded = new Set(getUiState().treeExpanded?.[rootKey()] ?? []);
  sortMode = getUiState().treeSort?.[rootKey()] ?? "name"; // per-root, so it moves with the anchor
  repaintTreeOptions();
  dirContainers.set(rootPath, rootEl);
  // Remote fs_watch is a no-op (no inotify over SSH); the tree relies on the
  // sync polling and refresh actions instead.
  invoke("fs_watch", { path: rootPath, conn: activeConn() }).catch(() => {});
  await (rootEl.loading = loadDir(rootEl, rootPath));
  await restoreExpanded();
}

export function refreshTree() {
  return setTreeRoot(activePath());
}

/// The tree's current root (the active anchor's path), or null with no anchor.
/// dnd.js resolves drop targets against it.
export const treeRootPath = () => rootPath;

/// Reveal + highlight a path (used by the IDE openFile tool). Expands each
/// collapsed ancestor on the way down (via the same dirOpeners the click
/// handler uses, awaiting each listing), so a file in a folder that was never
/// opened still gets found. Scoped to #tree-root — the git view renders
/// same-looking .tree-item rows into a pane that may be display:none, and
/// "revealing" one of those would highlight nothing anyone can see. Returns
/// true once the row is on screen; only one row holds .highlight at a time.
export async function revealFile(path) {
  for (const i of rootEl.querySelectorAll(".tree-item.highlight")) i.classList.remove("highlight");
  if (!path || !rootPath || !path.startsWith(rootPath + "/")) return false;
  // Expand ancestors root-down: each opener resolves once its children are
  // listed, which is what registers the next level's opener.
  const segs = path.slice(rootPath.length + 1).split("/");
  let dir = rootPath;
  for (const seg of segs.slice(0, -1)) {
    dir = `${dir}/${seg}`;
    await dirOpeners.get(dir)?.();
  }
  const row = rowIndex.get(path);
  if (!row) return false;
  row.classList.add("highlight");
  row.scrollIntoView({ block: "center" });
  return true;
}

/// Reload every listed directory (sort or ignore-visibility changed — each
/// listing is stale at once). Parallel; reconcile keeps expansion.
function reloadListedDirs() {
  if (!rootPath) return Promise.resolve();
  return Promise.all(
    [...dirContainers.entries()]
      .filter(([, c]) => c.loading)
      .map(([p, c]) => (c.loading = loadDir(c, p))),
  );
}

function collapseAll() {
  for (const [p, kids] of dirContainers) {
    if (p === rootPath) continue;
    if (kids.style.display !== "none") rowIndex.get(p)?._setOpen?.(false);
  }
  expanded.clear();
  saveExpanded();
  invalidateRows();
}

export function initTree() {
  rootEl.setAttribute("role", "tree");
  rootEl.setAttribute("aria-label", "Files");
  rootEl.setAttribute("aria-multiselectable", "true");
  rootEl.addEventListener("keydown", onTreeKey);
  iconsReady.then(hydrateIcons);

  // One delegated listener set for every row, present and future — rows
  // carry data only, no per-row closures (#41).
  rootEl.addEventListener("click", (e) => {
    const retry = e.target.closest(".tree-retry");
    if (retry) {
      const errRow = retry.closest(".tree-err");
      const container = errRow?.parentElement;
      const dir = errRow?.dataset.dir;
      if (container && dir) {
        errRow.remove();
        container.loading = loadDir(container, dir);
      }
      return;
    }
    if (e.target.closest("input, button")) return;
    const row = e.target.closest(".tree-item[data-path]");
    if (!row) return;
    if (e.shiftKey) {
      e.preventDefault();
      selApply(selectRange(sel, visibleRowsCached().map((r) => r.dataset.path), row.dataset.path));
      return;
    }
    if (e.metaKey) {
      selApply(selectToggle(sel, row.dataset.path));
      return;
    }
    selApply(selectOnly(sel, row.dataset.path));
    if (row.classList.contains("dir")) {
      row._setOpen?.(row.nextElementSibling?.style.display === "none");
    } else {
      // Immediately — no dblclick-disambiguation delay (#44).
      openFileInEditor(row.dataset.path);
    }
  });
  rootEl.addEventListener("contextmenu", (ev) => {
    const row = ev.target.closest(".tree-item[data-path]");
    if (row) return menuForItem(ev, row);
    // Blank area (or the empty state) targets the root.
    if (!rootPath) return;
    ev.preventDefault();
    showMenu(ev.clientX, ev.clientY, [
      { label: "New file", run: () => startCreate(rootPath, "file") },
      { label: "New folder", run: () => startCreate(rootPath, "dir") },
      { label: "New BPMN diagram", run: () => startCreate(rootPath, "bpmn") },
      { label: "New drawing", run: () => startCreate(rootPath, "drawing") },
      "-",
      ...(clip?.paths.length ? [{ label: "Paste", run: () => pasteInto(null) }, "-"] : []),
      { label: "Copy path", run: () => copyToClipboard(rootPath) },
    ]);
  });

  const toggle = document.getElementById("files-toggle");
  toggle.addEventListener("click", () => {
    animateShell();
    // Pinned from a peek, the sidebar is already in place: its glass
    // (index.html body::before) lands under it at once rather than sliding.
    if (document.body.dataset.peek !== undefined) document.documentElement.classList.add("sb-snap");

    // A peek pins open; otherwise the toggle flips. Either way the pin
    // (Settings ▸ Appearance ▸ Layout) follows, so the next launch opens
    // the sidebar as it was left.
    const on = document.body.dataset.peek !== undefined || document.body.dataset.files !== "on";
    if (!isMobileShell()) setSettings({ sidebarPinned: on });
    setFilesSidebar(on);
  });
  // The pin changed in Settings (or another window): open or shut to match.
  onSettingsChange((changed) => {
    if (!("sidebarPinned" in changed) || isMobileShell()) return;
    if ((document.body.dataset.files === "on") === !!changed.sidebarPinned) return;
    animateShell();
    setFilesSidebar(!!changed.sidebarPinned);
  });
  paintToggle(document.body.dataset.files === "on");
  initPeek();

  // Three toolbar tabs swap the sidebar between the file tree, the
  // changed-files view and the agent sessions (data-view on #sidebar; CSS
  // shows one root and hides the others). The tabs stay visible whichever
  // view is active. The filter bar serves all three; Sessions keeps its own
  // query (agentSessionsUi.js), so the input swaps text on the way in and out.
  //
  // Settings ▸ Appearance ▸ Layout hides tabs (sidebarTabs.js): a hidden
  // tab's segment goes, the thumb spans the rest, and with one left the
  // switcher goes and the view moves up. A hidden view can't be opened — the
  // status bar's churn, a card's Show changes, ⌘N's inline row: setView
  // refuses it, so those do nothing. The phone keeps its own views.
  const filesView = document.getElementById("files-view");
  const gitToggle = document.getElementById("git-toggle");
  const sessionsView = document.getElementById("sessions-view");
  const tabsEl = document.getElementById("tree-tabs");
  const segs = { files: filesView, git: gitToggle, sessions: sessionsView };
  const shownViews = () => (isMobileShell() ? VIEWS : visibleViews(settings()));
  const paintThumb = () => {
    const views = shownViews();
    tabsEl?.style.setProperty("--seg-n", String(views.length));
    tabsEl?.style.setProperty("--seg-i", String(thumbIndex(sidebar.dataset.view, views)));
  };
  const setView = (view) => {
    if (!shownViews().includes(view)) return;
    const was = sidebar.dataset.view;
    sidebar.dataset.view = view;
    paintThumb();
    filesView.classList.toggle("active", view === "files");
    gitToggle.classList.toggle("active", view === "git");
    sessionsView?.classList.toggle("active", view === "sessions");
    setPressed(filesView, view === "files");
    setPressed(gitToggle, view === "git");
    if (sessionsView) setPressed(sessionsView, view === "sessions");
    if (filterInput && (was === "sessions") !== (view === "sessions")) {
      filterInput.value = view === "sessions" ? sessionsFilter() : filterQuery;
    }
    showSessionsView(view === "sessions");
    paintFilterPlaceholder();
    repaintTreeOptions();
    if (view === "files" && treeQuery !== filterQuery) syncTreeFilter(0);
    if (view === "git") {
      renderGitView(); // show current data now; the poke's event repaints if stale
      pokeGit();
      if (histOpen) refreshHistory();
      if (stashOpen && canIndex().stash) refreshStashes();
    }
  };
  filesView.addEventListener("click", () => setView("files"));
  sessionsView?.addEventListener("click", () => setView("sessions"));
  initSessionsView();
  gitToggle.addEventListener("click", () => {
    if (gitToggle.getAttribute("aria-disabled") !== "true") setView("git");
  });
  const paintTabs = () => {
    const views = shownViews();
    for (const v of VIEWS) if (segs[v]) segs[v].hidden = !views.includes(v);
    sidebar.dataset.tabs = showSwitcher(views) ? String(views.length) : "1";
    const next = activeView(sidebar.dataset.view, views);
    if (next !== sidebar.dataset.view) setView(next);
    else paintThumb();
  };
  paintTabs();
  onSettingsChange((changed) => {
    if (Object.values(TAB_KEYS).some((k) => k in changed)) paintTabs();
  });
  // Stage everything at once — `git add -- .` via the per-path stage command.
  stageAllBtn?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (rootPath && canIndex().stage) gitAction("git_stage", ".");
  });
  // Stash the working tree (#63): optional message + include-untracked.
  document.getElementById("git-stash")?.addEventListener("click", async () => {
    if (!rootPath || !canIndex().stash) return;
    const opts = await stashPushDialog();
    if (!opts) return;
    try {
      await invoke("git_stash_push", {
        path: rootPath,
        message: opts.message || null,
        includeUntracked: opts.includeUntracked,
        conn: activeConn(),
      });
      toast("Stashed", "ok");
    } catch (e) {
      toast(e, "err"); // verbatim ("No local changes to save", conflicts, …)
    }
    pokeGit();
    refreshStashes();
  });
  // Pull (ff-only), from the commit row beside Push. The toast lives in the
  // commit box; successes just refresh (the fs watcher repaints touched
  // directories).
  const doPull = (btn) => {
    if (!rootPath || btn.classList.contains("busy")) return;
    withSpinner(btn, async () => {
      commitToastEl.hidden = true;
      try {
        const out = await invoke("git_pull", { path: rootPath, conn: activeConn() });
        commitToast(out.split("\n")[0] || "Pulled", true);
      } catch (e) {
        setView("git");
        commitToast(String(e), false);
      }
    }).then(() => pokeGit());
  };
  const pullBtn = document.getElementById("git-pull-btn");
  pullBtn?.addEventListener("click", () => doPull(pullBtn));
  initCommitBox();
  // Snapshots for the watched root. The backend emits only on change (plus
  // once per watch), so applying unconditionally is cheap and DOM-safe.
  listen("git://status", (e) => {
    const { root, snapshot } = e.payload ?? {};
    if (root && root === watchedRoot) applySnapshot(snapshot);
  });

  // Filesystem watcher (fs_watch): reconcile just the touched directories, and
  // nudge the status service (worktree edits don't touch .git, so its own
  // git-dir watcher can't see them). Debounced — saves and git operations
  // arrive in bursts. Directories that were never listed have no loaded
  // container to go stale; they list fresh when expanded.
  let pendingDirs = new Set();
  let flushTimer = null;
  listen("fs://changed", (e) => {
    if (!rootPath || e.payload.root !== rootPath) return;
    for (const d of e.payload.dirs) pendingDirs.add(d);
    flushTimer ??= setTimeout(() => {
      flushTimer = null;
      const dirs = pendingDirs;
      pendingDirs = new Set();
      fsPoke.add([...dirs]);
      if (!rootPath) return;
      // Hidden, the tree doesn't relist; it re-lists these when it shows.
      if (!sidebarShown()) {
        for (const dir of dirs) staleDirs.add(dir);
        return;
      }
      for (const dir of dirs) {
        const container = dirContainers.get(dir);
        // Skip never-listed dirs, and any with an inline create/rename open —
        // re-rendering mid-typing would eat the field (its own commit reloads).
        if (!container?.loading || container.querySelector(".tree-edit")) continue;
        reloadDir(dir);
      }
    }, 250);
  });

  // Remote anchors get no fs://changed events at all (see the note above
  // syncOpenDirs), so they poll instead — and jump the queue whenever a command
  // finishes in the terminal, which is when a remote tree most often goes
  // wrong. Local anchors are already covered by the watcher and skip both.
  // The same moment is when a remote repo's git state most often moved, and
  // the status service can't watch a remote .git — so the poke rides along
  // (backend-debounced; a no-op when nothing is watched).
  window.addEventListener("shell-integration", (e) => {
    if (e.detail?.kind !== "D") return;
    if (watchedConn) pokeGit();
    if (activeConn()) scheduleSync();
  });
  setInterval(() => {
    if (!document.hidden && sidebarShown() && activeConn())
      syncOpenDirs();
  }, REMOTE_SYNC_MS);

  // Toolbar: creates at the tree root, plus the view tools.
  document.getElementById("tree-toolbar")?.addEventListener("click", (ev) => {
    const kind = ev.target.closest("[data-tree-new]")?.dataset.treeNew;
    if (kind && rootPath) startCreate(rootPath, kind);
  });
  // The bottom bar's New: the same creates, named. From Changes it goes back
  // to the files first, where the new row appears.
  const newBtn = document.getElementById("tree-new-btn");
  const createAtRoot = (kind) => {
    if (!rootPath) return;
    if (sidebar.dataset.view !== "files") setView("files");
    if (sidebar.dataset.view !== "files") return; // Files is hidden (Settings ▸ Layout)
    startCreate(rootPath, kind);
  };
  newBtn?.addEventListener("click", (ev) => {
    // In Sessions, + is a new agent: the ⌘⇧N dialog.
    if (sidebar.dataset.view === "sessions") return newSession();
    // In a jj workspace's Changes, a new change.
    if (inJjView()) return void (rootPath && changesPanel().newChange());
    showBarMenu(ev, newBtn, [
      { label: "New file", run: () => createAtRoot("file"), disabled: !rootPath },
      { label: "New folder", run: () => createAtRoot("dir"), disabled: !rootPath },
      { label: "New BPMN diagram", run: () => createAtRoot("bpmn"), disabled: !rootPath },
      { label: "New drawing", run: () => createAtRoot("drawing"), disabled: !rootPath },
    ]);
  });
  // The tree's own options, behind one "⋯". Four icons for four settings
  // people touch once a session left no room for the buttons the toolbar is
  // for; a menu also has room to *name* them, which four glyphs never did.
  const moreBtn = document.getElementById("tree-more-btn");
  // A tree that isn't showing everything has to say so with the menu shut —
  // otherwise a forgotten "hide gitignored" reads as a missing file.
  const newTitle = newBtn?.title;
  const paintMoreBtn = () => {
    const jj = inJjView();
    if (newBtn) {
      newBtn.title = jj ? "New change" : newTitle;
      newBtn.setAttribute("aria-label", newBtn.title);
      if (jj) newBtn.removeAttribute("aria-haspopup");
      else newBtn.setAttribute("aria-haspopup", "menu");
    }
    if (!moreBtn) return;
    const nonDefault = !jj && (hideIgnored || sortMode !== "name" || !!filterQuery);
    moreBtn.classList.toggle("active", nonDefault);
    moreBtn.title = jj ? "Stack actions…" : nonDefault ? "Tree options — filters active" : "Tree options…";
  };
  paintMoreBtn();
  setTreeOptionsPainter(paintMoreBtn);
  moreBtn?.addEventListener("click", (ev) => {
    if (sidebar.dataset.view === "sessions") return sessionsMoreMenu(ev, moreBtn);
    // In Changes the options are the git view's: stage everything, stash.
    if (sidebar.dataset.view === "git") {
      if (gitAccess === "jj") return void (rootPath && showBarMenu(ev, moreBtn, changesPanel().menu()));
      const { stage, stash } = canIndex();
      const items = [
        stage && { label: "Stage all changes", run: () => rootPath && gitAction("git_stage", "."), disabled: !rootPath },
        stash && { label: "Stash changes…", run: () => document.getElementById("git-stash")?.click(), disabled: !rootPath },
      ].filter(Boolean);
      if (items.length) return showBarMenu(ev, moreBtn, items);
      return;
    }
    showMenuBelow(ev, moreBtn, [
      { label: "Filter files…  /", run: () => openTreeFilter() },
      { label: "Collapse all", run: () => collapseAll() },
      "-",
      {
        label: hideIgnored ? "Show gitignored files" : "Hide gitignored files",
        run: () => {
          hideIgnored = !hideIgnored;
          saveUiState({ treeHideIgnored: hideIgnored });
          paintMoreBtn();
          reloadListedDirs();
        },
      },
      "-",
      ...[
        ["name", "Sort by name"],
        ["mtime", "Sort by modified"],
        ["type", "Sort by type"],
      ].map(([id, label]) => ({
        label,
        selected: sortMode === id,
        run: () => {
          sortMode = id;
          const all = { ...(getUiState().treeSort ?? {}) };
          all[rootKey()] = id;
          saveUiState({ treeSort: all });
          paintMoreBtn();
          reloadListedDirs();
        },
      })),
    ]);
  });

  // Filter field: live shallow match on input, debounced deep match, Esc (or
  // the ×) clears and restores the pre-filter expansion.
  // Typing straight into the always-there field starts a filter just as "/"
  // does: remember the expansion to restore when it clears.
  filterInput?.addEventListener("focus", () => {
    if (rootPath) preFilterExpanded ??= new Set(expanded);
  });
  // Left empty, it was never a filter: drop the snapshot, so folders opened
  // afterwards aren't collapsed by the next filter's clear.
  filterInput?.addEventListener("blur", () => {
    if (!mobile && !filterQuery) preFilterExpanded = null;
  });
  paintFilterPlaceholder();

  filterInput?.addEventListener("input", () => {
    if (sidebar.dataset.view === "sessions") return setSessionsFilter(filterInput.value);
    filterQuery = filterInput.value.trim();
    paintMoreBtn();
    // In Changes the same query narrows the changed files — and only them:
    // the tree catches up when it is shown again (setView).
    if (sidebar.dataset.view === "git") renderGitView();
    else syncTreeFilter(200);
  });
  filterInput?.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (sidebar.dataset.view === "sessions" && (ev.key === "Escape" || ev.key === "Enter")) {
      ev.preventDefault();
      if (ev.key === "Enter") return openFirstSession();
      filterInput.value = "";
      setSessionsFilter("");
      document.getElementById("sessions-root")?.focus();
      return;
    }
    if (ev.key === "Escape") {
      ev.preventDefault();
      closeTreeFilter(true);
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      if (sidebar.dataset.view === "git") return void gitRootEl.querySelector(".gitem[data-path], .jjc-file")?.click();
      const hit = rootEl.querySelector(".tree-item.filter-hit");
      if (hit) focusRow(hit);
    }
  });
  document.getElementById("tree-filter-x")?.addEventListener("click", () => {
    if (sidebar.dataset.view !== "sessions") return closeTreeFilter(true);
    filterInput.value = "";
    setSessionsFilter("");
  });

  // Re-root whenever the active anchor changes. Rebuild only while the sidebar
  // is open; otherwise drop the cache so the next open rebuilds fresh. The git
  // watch follows the anchor either way — the titlebar readout and the anchor
  // chips consume the same git://status stream even with the sidebar closed.
  onAnchorChange((anchor) => {
    if (sidebarShown()) {

      setTreeRoot(anchor?.path ?? null);
    } else {
      listGate.bump();
      treeStale = true; // freshenTree rebuilds it when it next shows
      rootPath = null;
      rootEl.textContent = "";
      dirContainers.clear();
      dirOpeners.clear();
      rowIndex.clear();
      sel = makeSelection();
      clip = null;
      invalidateRows();
      invoke("fs_unwatch").catch(() => {});
      ensureGitWatch(anchor?.path ?? null, anchor?.connection ?? null);
    }
  });
}
