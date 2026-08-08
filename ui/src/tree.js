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
import { activePath, activeConn, connKey, onAnchorChange } from "./anchors.js";
import { openInEditor, openDiffInEditor } from "./editor.js";
import { fileIcon, folderIcon, iconsReady } from "./icons.js";
import { showMenu } from "./menu.js";
import { el, mentionInComposer } from "./dom.js";
import { toast, confirmDialog } from "./toast.js";
import { setPressed } from "./a11y.js";
import { snapshotMaps, bannerFor } from "./gitSnapshot.js";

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
// Repo-relative path -> status letter (M/A/D/R/U/C), plus every directory that
// contains a change. Feeds the tree's diff indicators and the git view; kept
// fresh by the backend status service, which pushes a git://status snapshot
// for the watched root whenever anything changed (see ensureGitWatch below).
// Untracked directories arrive from porcelain with a trailing slash.

const gitRootEl = document.getElementById("git-root");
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
  clearGitState(); // the old repo's badges must not decorate the new tree
  if (watchedRoot) {
    // The watch replies with an immediate snapshot event, which repaints.
    invoke("git_status_watch", { root: watchedRoot, conn: watchedConn }).catch(() => {});
  }
}

/// Ask the service for an immediate (backend-debounced) tick. Every
/// post-action invalidation funnels through here — the repaint arrives as
/// the resulting git://status event, or not at all if nothing changed.
function pokeGit() {
  if (!watchedRoot) return;
  invoke("git_status_poke", { root: watchedRoot, conn: watchedConn }).catch(() => {});
}

function clearGitState() {
  gitFiles = new Map();
  gitDirs = new Set();
  gitEntries = [];
  gitStats = new Map();
  gitDirStats = new Map();
  gitStatsMeta = null;
  gitRootEl.textContent = "";
  setGitBanner(null, "");
  updateCommitBox();
}

/// Fold one git://status snapshot into the state maps and repaint. The only
/// writer of the git state since the polling refresh was removed.
async function applySnapshot(snap) {
  await iconsReady; // icon data is fetched, not imported — don't paint rows blank
  const banner = bannerFor(snap);
  setGitBanner(banner?.kind ?? null, banner?.text ?? "");
  // On failure keep the last-good entries/badges on screen rather than
  // blanking the view into a fake "no changes".
  if (snap?.error) return;
  const m = snapshotMaps(snap);
  gitEntries = m.entries;
  gitFiles = m.files;
  gitDirs = m.dirs;
  gitStats = m.stats;
  gitDirStats = m.dirStats;
  gitStatsMeta = snap?.stats ?? null;
  updateCommitBox();
  // The sidebar may be closed (rootPath null) or mid-switch — the maps are
  // still worth keeping fresh, but there's nothing to repaint.
  if (!rootPath || rootPath !== watchedRoot) return;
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
/// A conflicted row gets a "resolve first" hint instead of a stage button —
/// `git add` on it would mark it resolved with the markers still in the file.
function gitRow(rel, badge, staged, conflicted) {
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
  } else if (conflicted) {
    const hint = el("span", "git-conflict-hint", "resolve first");
    hint.title = "Merge conflict — resolve before staging";
    item.appendChild(hint);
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
  // A conflicted entry lives under Changes only — nothing about it is staged
  // in any sense the commit button honors, whatever the index column says.
  const staged = gitEntries.filter((e) => e.index && !e.conflicted).sort(bySort);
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
    pokeGit(); // a successful commit's event repaints the sections
    // Re-enable directly: a failed commit changes nothing, so no event comes.
    updateCommitBox();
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
      pokeGit(); // ahead/behind moved; let the snapshot event repaint it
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
// zero DOM work — the same bargain the status service's snapshot dedupe makes.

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
    // Fingerprint the whole {entries, capped, total} response, same as
    // renderDir — total moving past the cap is a change worth repainting.
    const res = await invoke("fs_list", { path, conn: activeConn() });
    return JSON.stringify(res) === container.fp ? null : path;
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
  let res;
  try {
    // {entries, capped, total} — .git/node_modules/.DS_Store are already
    // filtered server-side, before the 500-entry cap is applied.
    res = await invoke("fs_list", { path, conn: activeConn() });
  } catch (e) {
    container.fp = null; // nothing was rendered; let the next sync try again
    container.appendChild(el("div", "tree-item", String(e)));
    return;
  }
  // What this container is currently showing, so syncOpenDirs can tell an
  // unchanged directory from a changed one without touching the DOM.
  container.fp = JSON.stringify(res);
  const level = levelOf(container);
  for (const { name, isDir, ignored } of res.entries) {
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
  // The listing was truncated server-side: say so instead of silently showing
  // an alphabetical prefix. Not a .tree-item — this row is a caption, not a
  // file, and must catch no clicks, keys or drops.
  if (res.capped) {
    container.appendChild(el("div", "tree-capped", `Showing ${res.entries.length} of ${res.total}`));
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
  // Re-point the status service; a changed root clears the maps and the
  // watch's immediate snapshot event fills them back in.
  ensureGitWatch(rootPath, activeConn());
  if (!rootPath) {
    invoke("fs_unwatch").catch(() => {});
    return;
  }
  dirContainers.set(rootPath, rootEl);
  // Remote fs_watch is a no-op (no inotify over SSH); the tree relies on the
  // manual renderDir below and refresh actions instead.
  invoke("fs_watch", { path: rootPath, conn: activeConn() }).catch(() => {});
  await (rootEl.loading = renderDir(rootEl, rootPath));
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
  const row = [...rootEl.querySelectorAll(".tree-item[data-path]")].find(
    (i) => i.dataset.path === path,
  );
  if (!row) return false;
  row.classList.add("highlight");
  row.scrollIntoView({ block: "center" });
  return true;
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
      renderGitView(); // show current data now; the poke's event repaints if stale
      pokeGit();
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
    }).then(() => pokeGit());
  });
  initCommitBox();
  // Snapshots for the watched root. The backend emits only on change (plus
  // once per watch), so applying unconditionally is cheap and DOM-safe.
  listen("git://status", (e) => {
    const { root, snapshot } = e.payload ?? {};
    if (root && root === watchedRoot) applySnapshot(snapshot);
  });

  // Filesystem watcher (fs_watch): re-list just the touched directories, and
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
      pokeGit();
      if (document.body.dataset.files !== "on" || !rootPath) return;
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
  // is open; otherwise drop the cache so the next open rebuilds fresh. The git
  // watch follows the anchor either way — the titlebar readout and the anchor
  // chips consume the same git://status stream even with the sidebar closed.
  onAnchorChange((anchor) => {
    if (document.body.dataset.files === "on") {
      setTreeRoot(anchor?.path ?? null);
    } else {
      rootPath = null;
      rootEl.textContent = "";
      dirContainers.clear();
      dirOpeners.clear();
      invoke("fs_unwatch").catch(() => {});
      ensureGitWatch(anchor?.path ?? null, anchor?.connection ?? null);
    }
  });
}
