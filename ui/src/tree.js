// File tree sidebar. Lazy-loads directories via the Rust fs_list command.
// Clicking a file opens it in the editor; double-clicking inserts an
// @-mention into the chat input. The IDE server can also ask us to reveal a
// file (openFile tool).
//
// The root is the active anchor (anchors.js), not the shell's cwd — the tree
// follows explicit anchor selection, never `cd`.
//
// Entries can be created, renamed and deleted in place: the toolbar creates at
// the root, right-click acts on one entry. Names are typed into an inline row
// rather than a modal, and deletes go to the Trash (see fs_trash) so a misclick
// is recoverable.
import { invoke, listen } from "./tauri.js";
import { activePath, activeConn, onAnchorChange } from "./anchors.js";
import { openInEditor, openDiffInEditor } from "./editor.js";
import { fileIcon, folderIcon, iconsReady } from "./icons.js";
import { showMenu } from "./menu.js";
import { el, mentionInComposer } from "./dom.js";
import { toast, confirmDialog } from "./toast.js";
import { setPressed } from "./a11y.js";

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
// the document. An <img src> would render but stay uncolored.
function iconSpan(markup) {
  const span = document.createElement("span");
  span.className = "ficon";
  span.innerHTML = markup;
  return span;
}

const sidebar = document.getElementById("sidebar");
const rootEl = document.getElementById("tree-root");
let rootPath = null;

// Directory path -> the element its entries are rendered into. Lets a single
// directory be reloaded after a change without rebuilding the whole tree (and
// losing every expanded folder).
const dirContainers = new Map();
// Directory path -> a function that expands it (and resolves once its children
// are listed). Lets a create-inside-a-collapsed-folder reuse the same lazy-load
// the click handler uses, instead of racing a second listing against it.
const dirOpeners = new Map();

// --- Git status ----------------------------------------------------------
// Repo-relative path -> status letter (M/A/D/R/U), plus every directory that
// contains a change. Feeds the tree's diff indicators and the git view; kept
// fresh by a modest poll while the sidebar is open (see initTree). Untracked
// directories arrive from porcelain with a trailing slash.

const gitRootEl = document.getElementById("git-root");
let gitFiles = new Map();
let gitDirs = new Set();
let gitEntries = []; // full porcelain entries incl. index/work split
let gitStats = new Map(); // rel -> {added, deleted}
let gitDirStats = new Map(); // dir rel -> rolled-up totals of everything beneath
let gitStatFp = "|"; // stat half of the fingerprint, kept across a failed stat call
let gitFingerprint = ""; // skip DOM work when status output is unchanged

/// Sum every file's churn onto each of its ancestor directories, so a collapsed
/// folder can say how much moved inside it without being expanded.
function rollUpDirStats() {
  gitDirStats = new Map();
  for (const [rel, st] of gitStats) {
    let i = rel.lastIndexOf("/");
    while (i > 0) {
      const dir = rel.slice(0, i);
      const acc = gitDirStats.get(dir) || { added: 0, deleted: 0 };
      acc.added += st.added;
      acc.deleted += st.deleted;
      gitDirStats.set(dir, acc);
      i = rel.lastIndexOf("/", i - 1);
    }
  }
}

async function refreshGitStatus() {
  await iconsReady; // icon data is fetched, not imported — don't paint rows blank
  if (!rootPath) {
    gitFiles = new Map();
    gitDirs = new Set();
    gitEntries = [];
    gitStats = new Map();
    gitDirStats = new Map();
    gitStatFp = "|";
    gitFingerprint = "";
    gitRootEl.textContent = "";
    updateCommitBox();
    return;
  }
  const conn = activeConn();
  // One round trip's worth of latency, not two. The stat call swallows its own
  // errors: it's decoration, and a numstat hiccup must never blank the status
  // letters the porcelain call did manage to fetch.
  const [entries, stat] = await Promise.all([
    invoke("git_changed_files", { path: rootPath, conn }).catch(() => []),
    invoke("git_diff_stat", { path: rootPath, conn }).catch(() => null),
  ]);
  // Line counts move without the porcelain output changing a byte (edit an
  // already-modified file and it's still just "M"), so the stat rows are part
  // of the fingerprint too — otherwise the numbers would freeze at their first
  // reading. A failed stat call reuses the last fingerprint half rather than a
  // sentinel, so it neither repaints nor thrashes.
  const statFp = stat ? "|" + JSON.stringify(stat.files) : gitStatFp;
  const fp = JSON.stringify(entries) + statFp;
  if (fp === gitFingerprint) return;
  gitFingerprint = fp;
  gitStatFp = statFp;
  if (stat) {
    gitStats = new Map(stat.files.map((f) => [f.path, { added: f.added, deleted: f.deleted }]));
    rollUpDirStats();
  }
  gitEntries = entries;
  gitFiles = new Map(entries.map((e) => [e.path, e.status]));
  gitDirs = new Set();
  for (const rel of gitFiles.keys()) {
    if (rel.endsWith("/")) gitDirs.add(rel.slice(0, -1));
    let i = rel.lastIndexOf("/", rel.length - 2);
    while (i > 0) {
      gitDirs.add(rel.slice(0, i));
      i = rel.lastIndexOf("/", i - 1);
    }
  }
  for (const item of rootEl.querySelectorAll(".tree-item")) decorateItem(item);
  if (sidebar.dataset.view === "git") renderGitView();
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
  for (const b of item.querySelectorAll(".gstat, .gdot, .gnum")) b.remove();
  if (item.classList.contains("dir")) {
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
/// force a status refresh so both sections repaint.
async function gitAction(cmd, file) {
  try {
    await invoke(cmd, { path: rootPath, file, conn: activeConn() });
  } catch (e) {
    toast(e, "err");
  }
  gitFingerprint = "";
  await refreshGitStatus();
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
    gitFingerprint = "";
    await refreshGitStatus();
  } else {
    const ok = await confirmDialog({
      title: `Discard changes to “${name}”?`,
      body: "The file goes back to its staged state. This can't be undone.",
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
    await openDiffInEditor(`${baseOf(rel)} — ${staged ? "staged" : "unstaged"}`, text);
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  } catch (e) {
    toast(e, "err");
  }
}

/// One row of the git view: basename + dimmed directory, hover actions
/// (stage / unstage / discard), status letter. Clicking shows the diff;
/// deleted entries render struck through, directories are untracked trees.
function gitRow(rel, badge, staged) {
  const isDir = rel.endsWith("/");
  const name = isDir ? rel.slice(0, -1) : rel;
  const item = el("div", "tree-item gitem" + (badge === "D" ? " gdel" : ""));
  item.dataset.path = `${rootPath}/${name}`;
  item.title = name;
  item.appendChild(iconSpan(isDir ? folderIcon(baseOf(name), false) : fileIcon(baseOf(name))));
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
  if (staged) {
    act("−", "Unstage", "", () => gitAction("git_unstage", rel));
  } else {
    act("+", "Stage", "", () => gitAction("git_stage", rel));
    act("↺", "Discard changes", " danger", () => discardEntry(rel, badge));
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
  gitRootEl.textContent = "";
  updateCommitBox();
  if (!rootPath) return;
  const bySort = (a, b) => a.path.localeCompare(b.path);
  const staged = gitEntries.filter((e) => e.index).sort(bySort);
  const changes = gitEntries.filter((e) => e.work).sort(bySort);
  if (!staged.length && !changes.length) {
    gitRootEl.appendChild(el("div", "git-empty", "no changes"));
    return;
  }
  if (staged.length) {
    gitRootEl.appendChild(el("div", "git-section", `staged · ${staged.length}`));
    for (const e of staged) gitRootEl.appendChild(gitRow(e.path, e.index, true));
  }
  if (changes.length) {
    gitRootEl.appendChild(el("div", "git-section", `changes · ${changes.length}`));
    for (const e of changes) gitRootEl.appendChild(gitRow(e.path, e.work, false));
  }
}

// --- Commit box -----------------------------------------------------------
// Message + commit button under the git view; ✨ asks a one-shot headless
// claude (git_commit_message) to draft the message from the staged diff.

const commitMsgEl = document.getElementById("git-commit-msg");
const commitBtn = document.getElementById("git-commit-btn");
const commitDraftBtn = document.getElementById("git-draft");
const commitPushBtn = document.getElementById("git-push-btn");
const commitErrEl = document.getElementById("git-commit-err");
const commitToastEl = document.getElementById("git-toast");

function updateCommitBox() {
  commitBtn.disabled = !gitEntries.some((e) => e.index) || !commitMsgEl.value.trim();
}

function commitError(e) {
  commitErrEl.hidden = false;
  commitErrEl.textContent = String(e);
}

/// Success/error toast above the message field. Successes clear themselves;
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

/// Drafting state. The ✨ swaps to a spinner that stays clickable (the .busy
/// class other git buttons use kills pointer events, which would take the
/// cancel with it), and the placeholder narrates the pre-token wait.
let drafting = false;
let draftIcon = "";
function startDrafting() {
  drafting = true;
  draftIcon = commitDraftBtn.innerHTML;
  commitDraftBtn.innerHTML = SPIN_SVG;
  commitDraftBtn.classList.add("drafting");
  commitDraftBtn.title = "Cancel draft";
  commitMsgEl.value = "";
  commitMsgEl.placeholder = "drafting…";
}
function stopDrafting() {
  drafting = false;
  if (draftIcon) commitDraftBtn.innerHTML = draftIcon;
  commitDraftBtn.classList.remove("drafting");
  commitDraftBtn.title = "Draft message with Claude";
  commitMsgEl.placeholder = "";
}

function initCommitBox() {
  // Token deltas from the headless draft. Appending keeps the caret at the end
  // so a long message scrolls itself into view as it's written.
  listen("git://draft", (e) => {
    if (!drafting) return;
    const { phase, delta } = e.payload ?? {};
    if (phase === "text" && delta) {
      commitMsgEl.value += delta;
      commitMsgEl.scrollTop = commitMsgEl.scrollHeight;
      updateCommitBox();
    } else if (phase === "thinking") {
      commitMsgEl.placeholder = "thinking…";
    } else if (phase === "timeout") {
      commitError("draft timed out");
    }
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
      try {
        const out = await invoke("git_commit", {
          path: rootPath,
          message: commitMsgEl.value.trim(),
          conn: activeConn(),
        });
        commitMsgEl.value = "";
        commitToast(out.split("\n")[0] || "Committed", true);
      } catch (e) {
        commitToast(String(e), false);
      }
    });
    gitFingerprint = "";
    await refreshGitStatus(); // repaints sections and re-enables via updateCommitBox
  });
  // The draft takes 5-25s, so the button streams instead of stalling: it turns
  // into a spinner you can click again to cancel, and the message lands in the
  // composer a token at a time (git://draft, below).
  commitDraftBtn.addEventListener("click", async () => {
    if (drafting) {
      invoke("git_commit_message_cancel").catch(() => {});
      return;
    }
    commitErrEl.hidden = true;
    startDrafting();
    try {
      // The stream already filled the box; take the return value as the
      // authoritative (trimmed) text rather than trusting the deltas.
      const msg = await invoke("git_commit_message", { path: rootPath, conn: activeConn() });
      commitMsgEl.value = msg;
    } catch (e) {
      if (String(e) !== "cancelled") commitError(e);
    }
    stopDrafting();
    updateCommitBox();
  });
  commitPushBtn.addEventListener("click", () =>
    withSpinner(commitPushBtn, async () => {
      commitToastEl.hidden = true;
      try {
        const res = await invoke("git_push", { path: rootPath, conn: activeConn() });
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
    }));
}

/// Copy for a delete confirmation. On a remote anchor fs_trash degrades to an
/// `rm -rf` over exec — there's no Finder Trash on the host — so the dialog
/// has to say so rather than promise a recoverable delete.
function trashPrompt(what, name) {
  const remote = !!activeConn();
  return {
    title: remote
      ? `Delete ${what} “${name}” on the remote host?`
      : `Move ${what} “${name}” to the Trash?`,
    body: remote
      ? "There's no Trash over SSH — this deletes it outright."
      : "You can put it back from the Trash.",
    confirmLabel: remote ? "Delete" : "Move to Trash",
    danger: true,
  };
}

const parentOf = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
const baseOf = (p) => p.slice(p.lastIndexOf("/") + 1);

// --- Inline name entry ---------------------------------------------------
// One row containing an icon and a text field, used for both "new entry" and
// "rename". `commit` receives the typed name and may throw; its message is
// shown under the field and the field stays open so the name can be fixed.

function inlineEdit({ container, before, icon, initial, selectBase, commit, onDone }) {
  const row = el("div", "tree-item");
  markRow(row, levelOf(container), false);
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
      err.textContent = String(e);
      field.focus();
      field.select();
    }
  };

  field.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Enter") { ev.preventDefault(); submit(); }
    else if (ev.key === "Escape") { ev.preventDefault(); close(); }
  });
  // Clicking away cancels — but not while the commit is in flight.
  field.addEventListener("blur", () => { if (!field.disabled) close(); });
}

// --- Mutations -----------------------------------------------------------

/// Re-list one directory in place. Falls back to a full rebuild if we've lost
/// track of its container (e.g. it was never expanded). Exported for dnd.js,
/// whose moves and drops change directories this module renders.
export async function reloadDir(path) {
  const container = dirContainers.get(path);
  if (!container) return refreshTree();
  // Drop the stale child registrations under this path before re-rendering.
  for (const key of [...dirContainers.keys()]) {
    if (key !== path && key.startsWith(path + "/")) {
      dirContainers.delete(key);
      dirOpeners.delete(key);
    }
  }
  container.textContent = "";
  container.loading = renderDir(container, path);
  await container.loading;
}

// --- Remote freshness -----------------------------------------------------
// fs_watch is a no-op on a remote anchor — there's no inotify over SSH — so
// nothing tells us a file appeared. Polling with reloadDir would be worse than
// stale: it re-renders unconditionally, which collapses every expanded folder
// underneath, so the tree would fold itself up every few seconds while you were
// reading it. Instead each listed directory remembers what it rendered (fp),
// a sync only re-lists, and only a directory whose listing actually differs is
// rebuilt. A quiet remote tree therefore costs one readdir per open folder and
// zero DOM work — the same bargain the git poll above already makes.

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

/// Re-list one directory and report whether it has changed. Skips anything
/// mid-edit: an inline create/rename field lives in the container we'd rebuild.
async function dirChanged(path) {
  const container = dirContainers.get(path);
  if (!container || container.querySelector(".tree-edit")) return null;
  try {
    const entries = await invoke("fs_list", { path, conn: activeConn() });
    return JSON.stringify(entries) === container.fp ? null : path;
  } catch {
    return null; // a failed listing is not evidence of a change
  }
}

/// Bring every visible directory up to date, rebuilding only what moved.
export async function syncOpenDirs() {
  if (!rootPath || document.body.dataset.files !== "on") return;
  const dirs = visibleListedDirs();
  const changed = (await Promise.all(dirs.map(dirChanged))).filter(Boolean);
  // Rebuilding a directory re-renders everything beneath it, so a descendant of
  // something already being rebuilt must not also be reloaded — its container
  // is about to be replaced, and reloading it would render into a detached node.
  const roots = changed.filter((p) => !changed.some((q) => q !== p && p.startsWith(q + "/")));
  for (const p of roots) await reloadDir(p);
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

async function startCreate(dirPath, isDir) {
  await expandDir(dirPath);
  const container = dirContainers.get(dirPath);
  if (!container) return;
  inlineEdit({
    container,
    // Append at the bottom of the target's entries, below existing children.
    before: null,
    icon: isDir ? folderIcon("", false) : fileIcon(""),
    commit: async (name) => {
      await invoke("fs_create", { path: `${dirPath}/${name}`, isDir, conn: activeConn() });
      await reloadDir(dirPath);
    },
  });
}

function startRename(item) {
  const path = item.dataset.path;
  const dir = parentOf(path);
  const isDir = item.classList.contains("dir");
  item.hidden = true;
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
    onDone: () => { item.hidden = false; },
  });
}

async function deleteEntry(item) {
  const path = item.dataset.path;
  const what = item.classList.contains("dir") ? "folder" : "file";
  if (!(await confirmDialog(trashPrompt(what, baseOf(path))))) return;
  try {
    await invoke("fs_trash", { path, conn: activeConn() });
    await reloadDir(parentOf(path));
  } catch (e) {
    toast(`Could not delete: ${e}`, "err");
  }
}

// --- Context menu --------------------------------------------------------

/// Path relative to the tree root, or the full path when it sits outside the
/// root (shouldn't happen, but a menu entry shouldn't produce nonsense).
function relativeToRoot(path) {
  if (path === rootPath) return baseOf(path);
  if (!rootPath || !path.startsWith(rootPath + "/")) return path;
  return path.slice(rootPath.length + 1);
}

const copyToClipboard = (text) => navigator.clipboard?.writeText(text).catch(() => {});

function menuForItem(ev, item) {
  ev.preventDefault();
  ev.stopPropagation();
  const isDir = item.classList.contains("dir");
  const path = item.dataset.path;
  const dir = isDir ? path : parentOf(path);
  // Handing a file to the OS only works on a local anchor, and on a directory
  // it would just be a worse "Show in Finder" — so the entry earns its slot
  // only for local files.
  const canOpenExternally = !isDir && !activeConn();
  showMenu(ev.clientX, ev.clientY, [
    { label: "New file", run: () => startCreate(dir, false) },
    { label: "New folder", run: () => startCreate(dir, true) },
    "-",
    { label: "Copy path", run: () => copyToClipboard(path) },
    { label: "Copy relative path", run: () => copyToClipboard(relativeToRoot(path)) },
    "-",
    { label: "Rename…", run: () => startRename(item) },
    { label: "Show in Finder", run: () => invoke("fs_reveal", { path: item.dataset.path, conn: activeConn() }).catch(() => {}) },
    ...(canOpenExternally
      ? [{
          label: "Open in default app",
          run: () => invoke("fs_open_default", { path, conn: activeConn() })
            .catch((e) => toast(`Could not open: ${e}`, "err")),
        }]
      : []),
    { label: "Delete", danger: true, run: () => deleteEntry(item) },
  ]);
}

// --- Keyboard navigation -------------------------------------------------
// The tree is a single composite widget, not a hundred tab stops: one row is
// in the tab order at a time (a roving tabindex) and the arrows move it. All
// of it hangs off one delegated listener on #tree-root, so rows stay
// listener-free and anything rendered later works without wiring.

/// Nesting depth of a container, for aria-level (the root is 1).
function levelOf(container) {
  let n = 1;
  for (let c = container; c && c !== rootEl; c = c.parentElement) {
    if (c.classList.contains("tree-children")) n++;
  }
  return n;
}

/// Every row a keyboard can land on carries the same attributes. Rows are
/// built in two places (renderDir and the inline create/rename field), and one
/// that missed these would be an invisible hole in the tree.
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

// Rows inside a collapsed folder (or the one hidden behind an open rename)
// have no offsetParent, which is exactly the "visible row" test the arrows
// want — no need to walk the open/closed state ourselves.
const visibleRows = () => [...rootEl.querySelectorAll(".tree-item[data-path]")].filter((r) => r.offsetParent);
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

function onTreeKey(e) {
  const row = e.target.closest?.(".tree-item[data-path]");
  if (!row || e.metaKey || e.altKey || e.ctrlKey) return;
  const rows = visibleRows();
  const i = rows.indexOf(row);
  const go = (r) => { e.preventDefault(); focusRow(r); };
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
      dirOpeners.get(row.dataset.path)?.();
      return;
    case "ArrowLeft":
      // Symmetric: close an open folder, otherwise back out to the parent.
      e.preventDefault();
      if (isDirRow(row) && isOpen(row)) return void row.click();
      return focusRow(parentRow(row));
    case "Enter":
      // Not row.click() on a file: that path is deliberately delayed 220ms to
      // let a dblclick cancel it, and there is no such thing from the keyboard.
      e.preventDefault();
      return isDirRow(row) ? void row.click() : openFileInEditor(row.dataset.path);
    case "F2":
      e.preventDefault();
      return startRename(row);
  }
}

// --- Rendering -----------------------------------------------------------

async function renderDir(container, path) {
  let entries;
  try {
    entries = await invoke("fs_list", { path, conn: activeConn() });
  } catch (e) {
    container.fp = null; // nothing was rendered; let the next sync try again
    container.appendChild(el("div", "tree-item", String(e)));
    return;
  }
  // What this container is currently showing, so syncOpenDirs can tell an
  // unchanged directory from a changed one without touching the DOM.
  container.fp = JSON.stringify(entries);
  const level = levelOf(container);
  for (const { name, isDir, ignored } of entries) {
    if (name === ".git" || name === "node_modules" || name === ".DS_Store") continue;
    const item = el("div", "tree-item" + (isDir ? " dir" : "") + (ignored ? " ignored" : ""));
    item.dataset.path = `${path}/${name}`;
    markRow(item, level, isDir);
    const icon = iconSpan(isDir ? folderIcon(name, false) : fileIcon(name));
    item.appendChild(icon);
    // Wrapped rather than a bare text node: an anonymous flex item can't be
    // shrunk below its own width, so a long name would shove the git badges off
    // the clipped right edge instead of ellipsising itself.
    item.appendChild(el("span", "fname", name));
    item.addEventListener("contextmenu", (ev) => menuForItem(ev, item));
    container.appendChild(item);
    decorateItem(item);

    if (isDir) {
      const children = document.createElement("div");
      children.className = "tree-children";
      children.setAttribute("role", "group");
      children.style.display = "none";
      container.appendChild(children);
      dirContainers.set(item.dataset.path, children);
      // List once, and hand the same promise to every later caller — expanding
      // and creating-inside can both ask for the listing concurrently.
      const load = () => (children.loading ??= renderDir(children, item.dataset.path));
      const setOpen = (open) => {
        children.style.display = open ? "" : "none";
        item.setAttribute("aria-expanded", open);
        icon.innerHTML = folderIcon(name, open);
        return open ? load() : Promise.resolve();
      };
      item.addEventListener("click", () => setOpen(children.style.display === "none"));
      dirOpeners.set(item.dataset.path, () => setOpen(true));
    } else {
      // Single click opens the file in the editor; double click inserts an
      // @-mention into the chat composer. Delay the single-click action so a
      // following dblclick can cancel it (otherwise dblclick would also open
      // the editor).
      let clickTimer = null;
      item.addEventListener("click", () => {
        if (clickTimer) return; // second click of a dblclick; ignore here
        clickTimer = setTimeout(() => {
          clickTimer = null;
          openFileInEditor(item.dataset.path);
        }, 220);
      });
      item.addEventListener("dblclick", () => {
        if (clickTimer) { clearTimeout(clickTimer); clickTimer = null; }
        mentionInComposer(rootPath && item.dataset.path.startsWith(rootPath + "/")
          ? item.dataset.path.slice(rootPath.length + 1)
          : item.dataset.path);
      });
    }
  }
  ensureTabStop();
}

/// Render the tree rooted at `path` (the active anchor). Null path = empty
/// state: the switcher's "+ Add folder" is the only thing shown.
export async function setTreeRoot(path) {
  await iconsReady; // icon data is fetched, not imported — don't paint rows blank
  rootPath = path ?? null;
  rootEl.textContent = "";
  dirContainers.clear();
  dirOpeners.clear();
  gitFingerprint = ""; // force a re-fetch against the (possibly new) root
  if (!rootPath) {
    invoke("fs_unwatch").catch(() => {});
    return refreshGitStatus();
  }
  dirContainers.set(rootPath, rootEl);
  // Remote fs_watch is a no-op (no inotify over SSH); the tree relies on the
  // manual renderDir below and refresh actions instead.
  invoke("fs_watch", { path: rootPath, conn: activeConn() }).catch(() => {});
  await refreshGitStatus();
  await (rootEl.loading = renderDir(rootEl, rootPath));
}

export function refreshTree() {
  return setTreeRoot(activePath());
}

/// The tree's current root (the active anchor's path), or null with no anchor.
/// dnd.js resolves drop targets against it.
export const treeRootPath = () => rootPath;

/// Reveal + highlight a path (used by the IDE openFile tool). Returns true
/// if the file is under the current root.
export function revealFile(path) {
  const el = [...sidebar.querySelectorAll(".tree-item")].find((i) => i.dataset.path === path);
  sidebar.querySelectorAll(".tree-item.highlight").forEach((i) => i.classList.remove("highlight"));
  if (el) {
    el.classList.add("highlight");
    el.scrollIntoView({ block: "center" });
    return true;
  }
  return false;
}

export function initTree() {
  rootEl.setAttribute("role", "tree");
  rootEl.setAttribute("aria-label", "Files");
  rootEl.addEventListener("keydown", onTreeKey);

  const toggle = document.getElementById("files-toggle");
  toggle.addEventListener("click", () => {
    const on = document.body.dataset.files === "on";
    document.body.dataset.files = on ? "off" : "on";
    toggle.classList.toggle("active", !on);
    setPressed(toggle, !on);
    if (!on) refreshTree();
    window.dispatchEvent(new Event("resize"));
  });

  // Two toolbar tabs swap the sidebar between the file tree and the
  // changed-files view (data-view on #sidebar; CSS shows one root and hides
  // the other). Both buttons stay visible whichever view is active.
  const filesView = document.getElementById("files-view");
  const gitToggle = document.getElementById("git-toggle");
  const setView = (view) => {
    sidebar.dataset.view = view;
    filesView.classList.toggle("active", view !== "git");
    gitToggle.classList.toggle("active", view === "git");
    setPressed(filesView, view !== "git");
    setPressed(gitToggle, view === "git");
    if (view === "git") {
      renderGitView(); // show current data now; the refresh repaints if stale
      gitFingerprint = "";
      refreshGitStatus();
    }
  };
  filesView.addEventListener("click", () => setView("files"));
  gitToggle.addEventListener("click", () => setView("git"));
  // Stage everything at once — `git add -- .` via the per-path stage command.
  document.getElementById("git-stage-all")?.addEventListener("click", () => {
    if (rootPath) gitAction("git_stage", ".");
  });
  // Pull (ff-only) from either view. The toast lives in the git commit box, so
  // a failure while the file tree is showing flips to the git view to surface
  // it; successes just refresh (the fs watcher repaints touched directories).
  const pullBtn = document.getElementById("git-pull");
  pullBtn?.addEventListener("click", () => {
    if (!rootPath || pullBtn.classList.contains("busy")) return;
    withSpinner(pullBtn, async () => {
      commitToastEl.hidden = true;
      try {
        const out = await invoke("git_pull", { path: rootPath, conn: activeConn() });
        commitToast(out.split("\n")[0] || "Pulled", true);
      } catch (e) {
        setView("git");
        commitToast(String(e), false);
      }
    }).then(() => {
      gitFingerprint = "";
      refreshGitStatus();
    });
  });
  initCommitBox();
  // Modest poll keeps indicators and the git view fresh while the sidebar is
  // open; the fingerprint check makes unchanged polls DOM-free.
  // Also skipped while the window is hidden — same reasoning as the titlebar's
  // poll, and the fs watcher below catches anything that lands meanwhile.
  setInterval(() => {
    if (!document.hidden && document.body.dataset.files === "on" && rootPath)
      refreshGitStatus();
  }, 4000);

  // Filesystem watcher (fs_watch): re-list just the touched directories, and
  // refresh git badges. Debounced — saves and git operations arrive in bursts.
  // Directories that were never listed have no loaded container to go stale;
  // they list fresh when expanded.
  let pendingDirs = new Set();
  let flushTimer = null;
  listen("fs://changed", (e) => {
    if (!rootPath || e.payload.root !== rootPath) return;
    for (const d of e.payload.dirs) pendingDirs.add(d);
    flushTimer ??= setTimeout(() => {
      flushTimer = null;
      const dirs = pendingDirs;
      pendingDirs = new Set();
      if (document.body.dataset.files !== "on" || !rootPath) return;
      for (const dir of dirs) {
        const container = dirContainers.get(dir);
        // Skip never-listed dirs, and any with an inline create/rename open —
        // re-rendering mid-typing would eat the field (its own commit reloads).
        if (!container?.loading || container.querySelector(".tree-edit")) continue;
        reloadDir(dir);
      }
      refreshGitStatus();
    }, 250);
  });

  // Remote anchors get no fs://changed events at all (see the note above
  // syncOpenDirs), so they poll instead — and jump the queue whenever a command
  // finishes in the terminal, which is when a remote tree most often goes
  // wrong. Local anchors are already covered by the watcher and skip both.
  window.addEventListener("shell-integration", (e) => {
    if (e.detail?.kind === "D" && activeConn()) scheduleSync();
  });
  setInterval(() => {
    if (!document.hidden && document.body.dataset.files === "on" && activeConn())
      syncOpenDirs();
  }, REMOTE_SYNC_MS);

  // Toolbar creates at the tree root.
  document.getElementById("tree-toolbar")?.addEventListener("click", (ev) => {
    const kind = ev.target.closest("[data-tree-new]")?.dataset.treeNew;
    if (kind && rootPath) startCreate(rootPath, kind === "dir");
  });
  // Right-clicking the blank area below the tree targets the root.
  rootEl.addEventListener("contextmenu", (ev) => {
    if (ev.target !== rootEl || !rootPath) return;
    ev.preventDefault();
    showMenu(ev.clientX, ev.clientY, [
      { label: "New file", run: () => startCreate(rootPath, false) },
      { label: "New folder", run: () => startCreate(rootPath, true) },
      "-",
      { label: "Copy path", run: () => copyToClipboard(rootPath) },
    ]);
  });

  // Re-root whenever the active anchor changes. Rebuild only while the sidebar
  // is open; otherwise drop the cache so the next open rebuilds fresh.
  onAnchorChange((anchor) => {
    if (document.body.dataset.files === "on") {
      setTreeRoot(anchor?.path ?? null);
    } else {
      rootPath = null;
      rootEl.textContent = "";
      dirContainers.clear();
      dirOpeners.clear();
      invoke("fs_unwatch").catch(() => {});
    }
  });
}
