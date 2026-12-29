// The Source control panel: version control in git's words on a jj repo.
// The branch you're on and its next step with the remote on top; the edits to
// commit; the branches of the stack with their commits, down to main; and
// undo at the bottom. The rules are changesModel.js's (pure, bun-tested);
// hut_core::changes and hut_core::branches read and edit.
//
// tree.js owns the git view and the status watch; it makes one panel, keeps
// its elements in #git-root while the open project is a jj workspace, and
// calls update() with each snapshot. The panel reads jj_changes again only
// when the snapshot's op token (`jjOp`) moved: the edited files come from the
// snapshot itself, so an edited file repaints without a jj process.
//
// The commit message and the branch menu are elements of their own that no
// repaint replaces. A commit's message being reworded, or a file being
// dragged, holds repaints of the list back, so an agent working in the same
// repo can't take the field away.
import { invoke } from "./tauri.js";
import { el } from "./dom.js";
import { showMenu } from "./menu.js";
import { toast, confirmDialog, choiceDialog, promptDialog } from "./toast.js";
import { asButton } from "./a11y.js";
import { workspaceOf } from "./autoLand.js";
import { landWorkspace } from "./autoLandUi.js";
import { openCommitReview, REVIEWED_EVENT } from "./commitReview.js";
import { commitMoved, reviewBadge } from "./commitReviewModel.js";
import { openCommitConflicts } from "./commitConflicts.js";
import { openCommitTwins } from "./commitTwins.js";
import { openCommitVersions } from "./commitVersions.js";
import { goBackTo } from "./goBack.js";
import { pickParts } from "./pickParts.js";
import { connKey } from "./anchors.js";
import { filterMatch } from "./treeFilter.js";
import { needsBookmark, pushNameProblem } from "./gitSnapshot.js";
import {
  branchRows, branchSlug, changeBadge, changeCan, changeTitle, dropCopy, filterStack, overlaps, plural, pushRefused,
  shortId, squashMessage, switchTargets, syncStep, targetsFor, undoTakesEdits, withLiveFiles,
} from "./changesModel.js";

/// How far the pointer moves before a press on a file is a drag.
const DRAG_PX = 5;

const STEP = { pull: ["Pull", "Pulling…"], push: ["Push", "Pushing…"], fetch: ["Fetch", "Fetching…"] };

const noSlash = (p) => p.replace(/\/$/, "");

/// `ctx`: `root()`, `conn()`, `entries()` (the live status), `poke()`,
/// `showLive(path)` (a working-copy file's diff), `openDiff(title, text)`,
/// `openFile(path)`, `openFolder(path)` (as a project), `fetch()`, `filter()`
/// (the view's filter), `discard(path, status)`, `copy(text)`.
export function createChangesPanel(ctx) {
  const head = el("div", "jjc-top");
  const host = el("div", "jjc");
  const foot = el("div", "jjc-undo");
  const card = el("div", "jjc-now");
  const list = el("div", "jjc-list");
  let data = null; // jj_changes' last answer, for `key`
  let key = null; // the project it was read for
  let op; // the op token it was read at
  let error = null;
  let seq = 0;
  let busy = false;
  let held = false; // a repaint waits for the field or the drag to end
  let editing = null; // the commit whose message is a field in its row
  let dragging = false;
  let stepping = null; // the pull, push or fetch under way
  const expanded = new Set(); // change ids showing their files
  const left = new Set(); // paths not to commit
  const drafts = new Map(); // project key → the message typed there

  const projectKey = () => `${ctx.conn() ? connKey(ctx.conn()) : ""}|${ctx.root()}`;
  const stack = () => withLiveFiles(data?.stack, ctx.entries());
  const unnamed = () => workspaceOf(ctx.root())?.slug ?? data?.workspace ?? "this work";
  const branches = () => branchRows(data, stack(), unnamed());
  const live = () => stack().find((c) => c.current)?.files ?? [];
  const picked = () => live().filter((f) => !left.has(f.path));

  // --- reading -------------------------------------------------------------------------

  /// Repaint for the current project, reading its stack again if an
  /// operation ran since (`opToken` moved, or the server sends none).
  function update(opToken) {
    const k = projectKey();
    if (k !== key) {
      leave();
      key = k;
      msg.value = drafts.get(k) ?? "";
    }
    paint();
    if (!data || opToken == null || opToken !== op) load(opToken);
  }

  /// The project is going away: what was typed for it waits for its return.
  function leave() {
    if (key) drafts.set(key, msg.value);
    key = null;
    data = null;
    error = null;
    op = undefined;
    editing = null;
    held = false;
    expanded.clear();
    left.clear();
    msg.value = "";
    closeBranches();
  }

  async function load(opToken) {
    const k = key;
    const mine = ++seq;
    try {
      const next = await invoke("jj_changes", { path: ctx.root(), conn: ctx.conn() });
      if (mine !== seq || k !== key) return;
      data = next;
      op = opToken;
      error = null;
    } catch (e) {
      if (mine !== seq || k !== key) return;
      error = String(e);
    }
    paint();
  }

  // --- acting --------------------------------------------------------------------------

  /// Run one thing at a time. Resolves with what `fn` does, or null when it
  /// failed (its own words are toasted) or another is still running. `moved`:
  /// what to do when a commit it was drawn from changed meanwhile.
  async function doing(fn, { moved = null } = {}) {
    if (busy) return null;
    busy = true;
    for (const e of [head, host, foot]) e.classList.add("busy");
    try {
      return await fn(ctx.root(), ctx.conn());
    } catch (e) {
      toast(e, "err");
      if (moved && commitMoved(e)) setTimeout(moved);
      return null;
    } finally {
      busy = false;
      stepping = null;
      for (const e of [head, host, foot]) e.classList.remove("busy");
      ctx.poke();
      if (key === projectKey()) load(undefined);
      else paint();
    }
  }

  /// One edit of the stack (hut_core::changes::Action).
  const act = (action, { quiet = false, moved = null } = {}) => doing(async (path, conn) => {
    const said = await run(path, conn, action);
    if (said != null && !quiet) toast(said, "ok");
    return said;
  }, { moved });

  async function run(path, conn, action) {
    try {
      return await invoke("jj_change", { path, action, conn });
    } catch (e) {
      if (action.op !== "undo" || !undoTakesEdits(e)) throw e;
    }
    const ok = await confirmDialog({
      title: "Undo your file edits too?",
      body: "You've edited files since that step. Undoing it takes those edits off the disk, and nothing brings them back.",
      confirmLabel: "Undo both",
      danger: true,
    });
    return ok ? invoke("jj_change", { path, action: { op: "undo", edits: true }, conn }) : null;
  }

  const undo = () => act({ op: "undo" });

  /// The ticked files for an action: none means all of them.
  const ticked = () => {
    const p = picked();
    return p.length === live().length ? [] : p.map((f) => noSlash(f.path));
  };

  async function commit() {
    const message = msg.value.trim();
    if (!message || !picked().length) return;
    const k = key;
    if ((await act({ op: "commit", message, files: ticked() }, { quiet: true })) == null) return;
    drafts.delete(k);
    if (k !== key) return;
    msg.value = "";
    left.clear();
    paint();
  }

  /// Add the ticked files to a commit (`into`), or to the last one.
  async function amend(into) {
    if (!picked().length) return;
    if ((await act({ op: "amend", into: into?.change ?? null, files: ticked() })) != null) left.clear();
  }

  // --- the remote ----------------------------------------------------------------------

  function sync() {
    const step = syncStep(data, stack());
    if (step.on) remote(step.kind);
  }

  function remote(kind) {
    if (busy) return;
    stepping = kind;
    paintHead();
    doing(async (path, conn) => {
      if (kind === "fetch") return void (await ctx.fetch());
      if (kind === "pull") return void toast(await invoke("git_pull", { path, conn }), "ok");
      await push(path, conn);
    });
  }

  async function push(path, conn) {
    try {
      await invoke("git_push", { path, conn });
    } catch (e) {
      if (needsBookmark(e)) {
        const bookmark = await askName("Name this branch", "It needs a name on the remote.", "Push", unnamed());
        if (!bookmark) return;
        await invoke("git_push", { path, bookmark, conn });
      } else if (pushRefused(e)) {
        await ctx.fetch().catch(() => {});
        throw new Error("Someone else pushed to this branch first. Nothing was overwritten: pull, then push again.");
      } else throw e;
    }
    toast(`Pushed to ${data?.remote ?? "the remote"}`, "ok");
  }

  const askName = (title, body, confirmLabel, value = "") => promptDialog({
    title, body, value, confirmLabel, placeholder: "branch-name",
    validate: (v) => pushNameProblem(branchSlug(v), data?.under?.name),
  }).then((v) => branchSlug(v) || null);

  // --- the head: branch, and the next step ----------------------------------------------

  const where = button("jjc-branch", null, "branch", () => (pop.hidden ? openBranches() : closeBranches()), "Switch or create a branch");
  where.setAttribute("aria-haspopup", "dialog");
  const whereName = el("span");
  const whereHost = el("small");
  const nameLine = el("b");
  nameLine.append(whereName);
  where.append(nameLine, whereHost);
  const syncBtn = button("jjc-btn", "", "sync", sync);
  const pop = el("div", "jjc-pop");
  pop.hidden = true;
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", "Branches");
  head.append(where, syncBtn, pop);

  function paintHead() {
    const top = branches()[0];
    where.disabled = !data;
    whereName.textContent = top?.title ?? "";
    whereHost.textContent = !data ? "" : data.remote ?? "No remote";
    where.setAttribute("aria-expanded", String(!pop.hidden));
    const step = syncStep(data, stack());
    const kind = stepping ?? step.kind;
    syncBtn.textContent = stepping ? STEP[kind][1] : `${STEP[kind][0]}${step.n ? ` ${step.n}` : ""}`;
    syncBtn.classList.toggle("primary", kind !== "fetch");
    syncBtn.disabled = !data || !step.on || !!stepping;
    syncBtn.title = step.title;
  }

  function closeBranches(refocus = false) {
    if (pop.hidden) return;
    pop.hidden = true;
    pop.textContent = "";
    where.setAttribute("aria-expanded", "false");
    window.removeEventListener("pointerdown", outside, true);
    if (refocus) where.focus();
  }
  const outside = (ev) => {
    if (!pop.contains(ev.target) && !where.contains(ev.target)) closeBranches();
  };

  async function openBranches() {
    const top = branches()[0];
    const k = key;
    const input = document.createElement("input");
    input.type = "text";
    input.spellcheck = false;
    input.placeholder = top && !top.integration ? `New branch on top of ${top.title}` : `New branch from ${top?.title ?? "here"}`;
    input.setAttribute("aria-label", input.placeholder);
    const why = el("div", "jjc-why");
    why.setAttribute("aria-live", "polite");
    const rows = el("div", "jjc-pop-list");
    pop.replaceChildren(input, why, rows);
    pop.hidden = false;
    where.setAttribute("aria-expanded", "true");
    window.addEventListener("pointerdown", outside, true);
    input.focus();
    input.addEventListener("input", () => (why.textContent = ""));
    input.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter") return;
      ev.preventDefault();
      const name = branchSlug(input.value);
      const wrong = pushNameProblem(name, data?.under?.name);
      if (wrong) return void (why.textContent = wrong);
      closeBranches(true);
      git("git_branch_create", { name, checkout: true }, `On ${name}`);
    });
    let found = null;
    try {
      found = await invoke("git_branches", { path: ctx.root(), conn: ctx.conn() });
    } catch (e) {
      why.textContent = String(e);
    }
    if (pop.hidden || k !== key || !rows.isConnected) return;
    const { local, remote: away } = switchTargets(found, top?.name);
    const item = (label, note, title, go) => {
      const b = button("jjc-item", null, `b:${label}`, () => {
        closeBranches(true);
        go();
      }, title);
      b.append(el("span", "jjc-text", label));
      if (note) b.append(el("span", "jjc-hint", note));
      rows.append(b);
    };
    const to = (name) => () => git("git_checkout", { branch: name }, `On ${name.slice(name.startsWith("origin/") ? 7 : 0)}`);
    for (const n of local) item(n, "", `Switch to ${n}. Your edits stay here until you come back.`, to(n));
    const lanes = (data?.workspaces ?? []).filter((w) => w.root);
    if (lanes.length) rows.append(el("div", "jjc-label", "Checked out in another folder"));
    for (const w of lanes) item(w.name, "Open", w.root, () => ctx.openFolder(w.root));
    if (away.length) rows.append(el("div", "jjc-label", "Only on the remote"));
    for (const n of away) item(n, "", `Get ${n} and switch to it`, to(n));
  }

  pop.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    const items = [...pop.querySelectorAll("input, button")];
    const i = items.indexOf(document.activeElement);
    if (ev.key === "Escape") closeBranches(true);
    else if (ev.key === "ArrowDown") items[Math.min(items.length - 1, i + 1)]?.focus();
    else if (ev.key === "ArrowUp") items[Math.max(0, i - 1)]?.focus();
    else return;
    ev.preventDefault();
  });

  /// A branch command, with what to say when it worked.
  const git = (cmd, args, done) => doing(async (path, conn) => {
    await invoke(cmd, { path, conn, ...args });
    toast(done, "ok");
    return done;
  });

  // --- the card: edits to commit ---------------------------------------------------------

  const msg = document.createElement("textarea");
  msg.className = "jjc-msg";
  msg.placeholder = "Commit message";
  msg.setAttribute("aria-label", "Commit message");
  msg.rows = 2;
  const nowFiles = el("div", "jjc-files");
  const count = el("span", "jjc-count");
  const commitBtn = button("jjc-btn primary", "Commit", "commit", commit);
  const waysBtn = button("jjc-btn primary", "▾", "ways", (ev) => {
    const r = ev.currentTarget.getBoundingClientRect();
    ev.stopPropagation();
    const all = stack();
    const at = all.findIndex((c) => c.current);
    showMenu(r.left, r.bottom + 4, [
      { label: "Amend the last commit", disabled: all.length < 2, run: () => amend() },
      { label: "Review these edits", disabled: at < 0, run: () => review(all[at]) },
      { label: "Commit part of these edits…", disabled: at < 0 || !changeCan(all, at).split, run: () => commitPart(all[at]) },
      { label: "Move part of these edits to…", disabled: at < 0 || all.length < 2, run: () => pickTarget(r.left, r.bottom + 4, all[at], (to) => moveDialog(all[at], to)) },
      { label: "Sort edits into the commits they fix", disabled: at < 0 || !changeCan(all, at).absorb, run: () => act({ op: "absorb", change: all[at].change }) },
    ]);
  }, "More ways to commit");
  waysBtn.setAttribute("aria-label", "More ways to commit");
  waysBtn.setAttribute("aria-haspopup", "menu");
  const ways = el("div", "jjc-split");
  ways.append(commitBtn, waysBtn);
  const nowFoot = el("div", "jjc-now-foot");
  nowFoot.append(count, ways);
  card.append(msg, nowFiles, nowFoot);
  const clean = el("div", "jjc-none", "No edits. Files you change show up here.");
  const failed = el("div", "jjc-err");
  host.append(failed, card, clean, list);

  msg.addEventListener("input", paintCommit);
  msg.addEventListener("keydown", (ev) => {
    ev.stopPropagation();
    if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
      ev.preventDefault();
      commit();
    } else if (ev.key === "Escape") msg.blur();
  });

  function paintCommit() {
    const n = picked().length;
    const of = live().length;
    count.textContent = n === of ? plural(n, "file") : `${n} of ${plural(of, "file")}`;
    commitBtn.disabled = !n || !msg.value.trim();
    commitBtn.title = `Commit to ${branches()[0]?.title ?? "this branch"} (⌘↵)`;
    waysBtn.disabled = !n;
  }

  function paintCard() {
    const now = stack().find((c) => c.current);
    const files = now?.files ?? [];
    card.hidden = !files.length;
    clean.hidden = !!files.length || !data;
    for (const p of left) if (!files.some((f) => f.path === p)) left.delete(p);
    // A message given in a terminal, or by an agent, is the one to start from.
    if (!msg.value && document.activeElement !== msg && now?.description.trim()) msg.value = now.description.trim();
    const also = overlaps(data?.workspaces);
    nowFiles.textContent = "";
    for (const f of files) {
      nowFiles.append(fileRow(now, f, true));
      const by = also.get(noSlash(f.path));
      if (by) nowFiles.append(el("div", "jjc-also", `Also changed on ${by.join(", ")}`));
    }
    paintCommit();
  }

  // --- commits -------------------------------------------------------------------------

  async function squashInto(from, into) {
    const both = squashMessage(from, into);
    let message = null;
    if (both) {
      const pick = await choiceDialog({
        title: `Squash into “${changeTitle(into).text}”`,
        body: "Both commits have a message.",
        choices: [
          { id: "keep", label: "Keep that commit's" },
          { id: "both", label: "Combine both" },
        ],
      });
      if (!pick) return;
      if (pick === "both") message = both;
    }
    return act({ op: "squash", change: from.change, into: into.change, message });
  }

  async function drop(c) {
    if (await confirmDialog(dropCopy(c))) act({ op: "abandon", change: c.change });
  }

  const move = (from, into, files) => act({ op: "move", change: from.change, into: into.change, files: files.map(noSlash) });

  /// Ask for a part of `c` and act on it; asked again when the commit moved
  /// on in the meantime.
  async function part(c, words, action) {
    const r = await pickParts({ ...commitArgs(c), files: c.files, ...words });
    if (r) await act({ ...action, change: c.change, ...r }, { moved: () => part(c, words, action) });
  }

  const splitDialog = (c) => part(c, {
    title: "Split commit", body: "What you choose goes into a commit of its own, below the rest.",
    message: "Message for the new commit", confirmLabel: "Split",
  }, { op: "split" });

  const commitPart = (c) => part(c, {
    title: "Commit part of your edits", body: "What you choose is committed; the rest stays here.",
    message: "Commit message", confirmLabel: "Commit",
  }, { op: "split" });

  const moveDialog = (c, into) => part(c, {
    title: `Move part of this to “${changeTitle(into).text}”`, confirmLabel: "Move",
  }, { op: "move", into: into.change });

  /// A second menu at the first one's place: the commit to act on.
  function pickTarget(x, y, from, run) {
    const to = targetsFor(stack(), from.change).filter((t) => !t.current);
    // After the click that chose the first menu's row has finished closing it.
    setTimeout(() => showMenu(x, y, to.map((t) => ({ label: changeTitle(t).text, run: () => run(t) }))));
  }

  function commitMenu(ev, c, i, b) {
    ev.preventDefault();
    ev.stopPropagation();
    const all = stack();
    const can = changeCan(all, i);
    const at = b.rows.findIndex((r) => r.c.change === c.change);
    const below = b.rows[at + 1]?.c;
    const r = ev.currentTarget.getBoundingClientRect();
    const x = ev.clientX || r.left;
    const y = ev.clientY || r.bottom;
    showMenu(x, y, [
      ...(c.divergent ? [{ label: "Compare its two versions", run: () => openCommitTwins(commitArgs(c)) }] : []),
      ...(canFix(c) ? [{ label: "Fix conflict", run: () => openCommitConflicts(commitArgs(c)) }] : []),
      { label: "Review", disabled: !canReview(c), run: () => review(c) },
      { label: "Earlier versions", disabled: c.divergent, run: () => openCommitVersions(commitArgs(c)) },
      "-",
      { label: "Squash into the one below", disabled: !can.squash || !below, run: () => squashInto(c, below) },
      { label: "Split…", disabled: !can.split, run: () => splitDialog(c) },
      { label: "Move part of this to…", disabled: !can.move || !targetsFor(all, c.change).some((t) => !t.current), run: () => pickTarget(x, y, c, (to) => moveDialog(c, to)) },
      { label: "Move up", disabled: !can.up || at < 1, run: () => act({ op: "reorder", change: c.change, dir: "up" }) },
      { label: "Move down", disabled: !can.down || !below, run: () => act({ op: "reorder", change: c.change, dir: "down" }) },
      "-",
      { label: "Show diff", disabled: c.empty, run: () => showDiff(c) },
      { label: "Revert", run: () => git("git_revert", { hash: c.commit }, "Reverted") },
      { label: "Copy commit ID", run: () => ctx.copy(c.commit) },
      "-",
      { label: "Drop commit…", danger: true, disabled: !can.abandon, run: () => drop(c) },
    ]);
  }

  function branchMenu(ev, b, k, all) {
    ev.preventDefault();
    ev.stopPropagation();
    const base = data.under.name;
    const r = ev.currentTarget.getBoundingClientRect();
    // A workspace's work lands whole, with the repo's checks when kit has any.
    const lands = !!workspaceOf(ctx.root()) && all.length === 1;
    const bottom = !all[k + 1] || all[k + 1].integration;
    const ready = b.rows.length && bottom && !b.rows.some(({ c }) => c.conflict);
    showMenu(ev.clientX || r.left, ev.clientY || r.bottom, [
      { label: `Merge into ${base}`, disabled: !ready || (!lands && !b.name), run: () => merge(b, lands) },
      b.name
        ? { label: "Rename…", run: () => rename(b.name) }
        : { label: "Name this branch…", run: () => nameIt() },
      ...(b.name ? [
        { label: "Copy branch name", run: () => ctx.copy(b.name) },
        "-",
        { label: "Delete branch…", danger: true, run: () => remove(b) },
      ] : []),
    ]);
  }

  const merge = (b, lands) => (lands
    ? doing(async (path, conn) => { await landWorkspace(path, conn); })
    : act({ op: "merge", branch: b.name }));

  async function nameIt() {
    const name = await askName("Name this branch", null, "Name it", unnamed());
    if (name) git("git_branch_create", { name, checkout: true }, `On ${name}`);
  }

  async function rename(from) {
    const to = await askName(`Rename ${from}`, null, "Rename", from);
    if (to && to !== from) git("git_branch_rename", { from, to }, `Renamed ${from} to ${to}`);
  }

  async function remove(b) {
    const ok = await confirmDialog({
      title: `Delete branch “${b.name}”?`,
      body: `Only the name goes: ${b.rows.length ? `its ${plural(b.rows.length, "commit")} stay${b.rows.length === 1 ? "s" : ""} here` : "it has no commits"}${b.published ? ", and the branch on the remote stays too" : ""}. Undo brings it back.`,
      confirmLabel: "Delete",
      danger: true,
    });
    if (ok) git("git_branch_delete", { name: b.name, force: false }, `Deleted ${b.name}`);
  }

  const canFix = (c) => c.conflict && !c.divergent;
  const canReview = (c) => !c.divergent && (!c.empty || !!c.review);

  const canDiscard = (c, f) => c.current && !f.conflicted;

  function fileMenu(ev, c, f) {
    const to = targetsFor(stack(), c.change).filter((t) => !t.current);
    ev.preventDefault();
    ev.stopPropagation();
    showMenu(ev.clientX, ev.clientY, [
      ...(f.conflicted && canFix(c) ? [{ label: "Fix conflict", run: () => openCommitConflicts({ ...commitArgs(c), file: f.path }) }] : []),
      { label: "Show diff", run: () => showFile(c, f) },
      { label: "Open file", disabled: f.status === "D", run: () => ctx.openFile(f.path) },
      ...(c.immutable || c.divergent || !to.length ? [] : ["-", ...to.map((t) => ({ label: `Move to “${changeTitle(t).text}”`, run: () => move(c, t, [f.path]) }))]),
      ...(canDiscard(c, f) ? ["-", { label: "Discard changes…", danger: true, run: () => ctx.discard(f.path, f.status) }] : []),
    ]);
  }

  // --- diffs ---------------------------------------------------------------------------

  async function showDiff(c, file) {
    try {
      const text = await invoke("jj_change_diff", { path: ctx.root(), change: c.change, file: file ?? null, conn: ctx.conn() });
      const name = file ? ` · ${file.slice(file.lastIndexOf("/") + 1)}` : "";
      await ctx.openDiff(`${shortId(c.commit)} ${changeTitle(c).text}${name}`, text);
    } catch (e) {
      toast(e, "err");
    }
  }

  const commitArgs = (c) => ({ root: ctx.root(), conn: ctx.conn(), change: c.change, description: c.description });
  const review = (c) => openCommitReview(commitArgs(c));
  // The review and the other commit tabs say when they wrote something.
  window.addEventListener(REVIEWED_EVENT, () => { if (key === projectKey() && data) load(op); });

  const showFile = (c, f) => (c.current ? ctx.showLive(f.path) : showDiff(c, f.path));

  // --- painting ------------------------------------------------------------------------

  const typing = () => list.contains(document.activeElement) && document.activeElement.matches("textarea");

  function paint() {
    paintHead();
    if (dragging || typing()) {
      held = true;
      if (!dragging) paintCard();
      return;
    }
    held = false;
    const focus = host.contains(document.activeElement) ? document.activeElement.dataset.focus : null;
    const scroller = host.parentElement;
    const scroll = scroller?.scrollTop ?? 0;
    failed.textContent = error ?? (data ? "" : "Reading the repo…");
    failed.classList.toggle("quiet", !error);
    failed.hidden = !failed.textContent;
    paintCard();
    paintList();
    paintUndo();
    if (scroller) scroller.scrollTop = scroll;
    // Every control names itself, so a repaint hands the keyboard back.
    if (focus && document.activeElement?.dataset.focus !== focus) {
      host.querySelector(`[data-focus="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
    }
  }

  const release = () => {
    if (held) paint();
  };

  function button(cls, label, name, onClick, title) {
    const b = el("button", cls, label);
    b.type = "button";
    b.dataset.focus = name;
    if (title) b.title = title;
    b.addEventListener("click", onClick);
    return b;
  }

  function paintList() {
    list.textContent = "";
    if (!data) return;
    const q = ctx.filter();
    const all = branches();
    const kept = new Map(filterStack(stack(), q, filterMatch).map((r) => [r.c.change, r.c]));
    let shown = 0;
    all.forEach((b, k) => {
      const rows = b.rows.filter((r) => kept.has(r.c.change));
      if (q && !rows.length) return;
      shown += rows.length;
      // In the main checkout with nothing to push, main is the row below.
      if (!b.rows.length && b.integration) return;
      list.append(segment(b, rows, k, all, q ? kept : null));
    });
    if (q && !shown) list.append(el("div", "jjc-none", "No matching commits"));
    if (data.truncated) list.append(el("div", "jjc-none", `Showing the newest ${data.stack.length} commits`));
    if (!q) list.append(underRow(all));
  }

  function segment(b, rows, k, all, kept) {
    const seg = el("div", `jjc-seg${k ? " low" : ""}`);
    const h = el("div", "jjc-seg-head");
    const name = el("span", "jjc-text", b.title);
    name.title = b.title;
    h.append(name);
    if (b.incoming) h.append(hint(`↓${b.incoming}`, `${plural(b.incoming, "commit")} to pull`, " in"));
    const more = button("jjc-more", "⋯", `bm:${b.title}`, (ev) => branchMenu(ev, b, k, all), "Branch actions");
    more.setAttribute("aria-label", `Actions for ${b.title}`);
    more.setAttribute("aria-haspopup", "menu");
    if (!b.integration) {
      h.append(more);
      h.addEventListener("contextmenu", (ev) => branchMenu(ev, b, k, all));
    }
    seg.append(h);
    const commits = el("div");
    commits.setAttribute("role", "list");
    for (const { c, i } of rows) commits.append(commitRow(c, i, b, kept?.get(c.change)));
    if (!b.rows.length) commits.append(el("div", "jjc-none", "No commits yet"));
    seg.append(commits);
    return seg;
  }

  function hint(text, title, cls = "") {
    const s = el("span", `jjc-hint${cls}`, text);
    s.title = title;
    return s;
  }

  function commitRow(c, i, b, filtered) {
    const open = expanded.has(c.change) || !!filtered;
    const row = el("div", `jjc-change${c.conflict ? " conflict" : ""}${c.pushed ? " pushed" : ""}`);
    row.setAttribute("role", "listitem");
    row.dataset.change = c.change;
    const title = changeTitle(c);
    const line = button("jjc-title", null, `t:${c.change}`, () => {
      if (!expanded.delete(c.change)) expanded.add(c.change);
      paint();
    }, c.description || "No message");
    line.setAttribute("aria-expanded", String(open));
    line.append(el("span", `jjc-text${title.missing ? " missing" : ""}`, title.text));
    const badge = changeBadge(c);
    const read = reviewBadge(c.review);
    if (read) line.append(hint(read.text, `Review: ${read.title}`, ` read${read.done ? " done" : ""}`));
    if (badge) line.append(hint(badge.text, badge.title, ` ${badge.kind}`));
    line.addEventListener("contextmenu", (ev) => commitMenu(ev, c, i, b));
    row.append(line);
    if (open) row.append(opened(c, i, b, filtered ?? c));
    else if (editing === c.change) row.append(field(c));
    return row;
  }

  function opened(c, i, b, shown) {
    const box = el("div", "jjc-open");
    if (editing === c.change) box.append(field(c));
    const bad = c.conflicts ?? [];
    if (c.conflict) {
      box.append(el("div", "jjc-warn", `There is a conflict in ${bad.length ? bad.map((p) => p.split("/").pop()).join(", ") : "its files"}.`));
    }
    for (const f of shown.files) box.append(fileRow(c, f));
    if (!c.files.length) box.append(el("div", "jjc-none", "No file changes"));
    if (shown.moreFiles) box.append(el("div", "jjc-none", `${shown.moreFiles} more files`));
    const free = changeCan(stack(), i).describe;
    const acts = el("div", "jjc-acts");
    if (canFix(c)) acts.append(button("jjc-btn small primary", "Fix conflict", `c:${c.change}`, () => openCommitConflicts(commitArgs(c))));
    if (c.divergent) {
      box.append(el("div", "jjc-warn", "This commit was changed in two places, so it has two versions."));
      acts.append(button("jjc-btn small primary", "Compare them", `v:${c.change}`, () => openCommitTwins(commitArgs(c))));
    }
    if (bad.length) acts.append(button("jjc-btn small", "Open file", `o:${c.change}`, () => ctx.openFile(bad[0])));
    const add = button("jjc-btn small", "Add edits", `a:${c.change}`, () => amend(c), "Add the ticked files to this commit");
    add.disabled = !free || !picked().length;
    const word = button("jjc-btn small", "Reword", `w:${c.change}`, () => edit(c));
    word.disabled = !free;
    const more = button("jjc-btn small", "⋯", `m:${c.change}`, (ev) => commitMenu(ev, c, i, b), "More actions");
    more.setAttribute("aria-label", `More actions for ${changeTitle(c).text}`);
    more.setAttribute("aria-haspopup", "menu");
    if (canReview(c)) acts.append(button("jjc-btn small", "Review", `r:${c.change}`, () => review(c), "Mark what you've read and leave notes"));
    acts.append(add, word, more);
    box.append(acts);
    return box;
  }

  /// The message, as a field: ⌘↵ or leaving it saves, Esc puts it back.
  function field(c) {
    const t = document.createElement("textarea");
    t.className = "jjc-desc";
    t.value = c.description;
    t.placeholder = "Commit message";
    t.spellcheck = false;
    t.dataset.focus = `d:${c.change}`;
    t.setAttribute("aria-label", "Commit message");
    const fit = () => { t.rows = Math.min(8, Math.max(1, t.value.split("\n").length)); };
    fit();
    t.addEventListener("input", fit);
    // Pinned: the save may land after the user switched projects.
    const path = ctx.root();
    const conn = ctx.conn();
    let settled = false;
    const finish = async (save) => {
      if (settled) return;
      settled = true;
      const message = t.value.trim();
      if (editing === c.change) editing = null;
      if (save && message !== c.description.trim()) {
        // The row reads right until the stack comes back.
        const mine = data?.stack.find((x) => x.change === c.change);
        try {
          await invoke("jj_change", { path, action: { op: "describe", change: c.change, message }, conn });
          if (mine) mine.description = message;
        } catch (e) {
          toast(e, "err");
        }
        ctx.poke();
        if (key === projectKey()) load(undefined);
      }
      paint();
    };
    t.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
        ev.preventDefault();
        t.blur();
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        t.value = c.description;
        t.blur();
      }
    });
    t.addEventListener("blur", () => finish(true));
    return t;
  }

  function edit(c) {
    editing = c.change;
    paint();
    const t = list.querySelector(`[data-focus="${CSS.escape(`d:${c.change}`)}"]`);
    t?.focus();
    t?.setSelectionRange(t.value.length, t.value.length);
  }

  /// A file, with a tick to commit it when `tick`.
  function fileRow(c, f, tick = false) {
    const isDir = f.path.endsWith("/");
    const path = noSlash(f.path);
    const cut = path.lastIndexOf("/");
    const row = asButton(el("div", `tree-item gitem jjc-file${f.status === "D" ? " gdel" : ""}`));
    row.dataset.focus = `f:${c.change}:${f.path}`;
    row.title = path;
    row.addEventListener("click", () => {
      if (!isDir) showFile(c, f);
    });
    row.append(el("span", "gname", path.slice(cut + 1)), el("span", "gpath", cut > 0 ? path.slice(0, cut) : ""));
    if (canDiscard(c, f)) {
      const undoFile = button("git-act danger", "↺", `x:${f.path}`, (ev) => {
        ev.stopPropagation();
        ctx.discard(f.path, f.status);
      }, "Discard changes");
      undoFile.setAttribute("aria-label", `Discard changes to ${path}`);
      undoFile.addEventListener("keydown", (ev) => ev.stopPropagation()); // the row is a button too
      row.append(undoFile);
    }
    const st = f.conflicted ? "C" : f.status;
    row.append(el("span", `gstat ${st.toLowerCase()}`, st));
    row.addEventListener("contextmenu", (ev) => fileMenu(ev, c, f));
    if (!c.immutable && !c.divergent) row.addEventListener("pointerdown", (ev) => startDrag(ev, row, c, f));
    if (!tick) return row;
    const line = el("div", "jjc-tick");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = !left.has(f.path);
    box.dataset.focus = `k:${f.path}`;
    box.setAttribute("aria-label", `Include ${path}`);
    box.addEventListener("change", () => {
      if (box.checked) left.delete(f.path);
      else left.add(f.path);
      paint();
    });
    line.append(box, row);
    return line;
  }

  /// Drag a file onto a commit to move it there. Pointer events, not
  /// HTML drag and drop: the desktop shell keeps that one for files dropped
  /// from other apps. A touch scrolls; its long press opens the menu.
  function startDrag(down, row, c, f) {
    if (down.button !== 0 || down.pointerType === "touch" || down.target.closest(".git-act, input")) return;
    let ghost = null;
    let over = null;
    const ok = new Set(targetsFor(stack(), c.change).map((t) => t.change));
    const aim = (target) => {
      if (over === target) return;
      over?.classList.remove("drop");
      over = target;
      over?.classList.add("drop");
    };
    const onMove = (ev) => {
      if (!ghost) {
        if (Math.hypot(ev.clientX - down.clientX, ev.clientY - down.clientY) < DRAG_PX) return;
        dragging = true;
        ghost = el("div", "jjc-ghost", f.path.slice(f.path.lastIndexOf("/", f.path.length - 2) + 1));
        document.body.append(ghost);
        document.body.classList.add("jjc-dragging");
      }
      ghost.style.transform = `translate(${ev.clientX + 10}px, ${ev.clientY + 6}px)`;
      const hit = document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".jjc-change");
      aim(hit && ok.has(hit.dataset.change) ? hit : null);
    };
    const end = (ev) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("keydown", onKey, true);
      if (!ghost) return;
      ghost.remove();
      document.body.classList.remove("jjc-dragging");
      // The click that follows a drag isn't a click on the row.
      const eat = (e) => { e.stopPropagation(); e.preventDefault(); };
      window.addEventListener("click", eat, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", eat, true));
      const to = ev?.type === "pointerup" ? over?.dataset.change : null;
      aim(null);
      dragging = false;
      const target = to && stack().find((t) => t.change === to);
      if (target) move(c, target, [f.path]);
      release();
    };
    const onKey = (ev) => {
      if (ev.key !== "Escape" || !ghost) return;
      ev.preventDefault();
      ev.stopPropagation();
      end(null);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    window.addEventListener("keydown", onKey, true);
  }

  /// The branch everything sits on, when it isn't one of the stack's own.
  function underRow(all) {
    const { name, incoming } = data.under;
    const own = all.find((b) => b.name === name);
    if (own?.rows.length) return el("div", "jjc-end");
    const seg = el("div", "jjc-seg main");
    const h = el("div", "jjc-seg-head");
    h.append(el("span", "jjc-text", name));
    const n = incoming || own?.incoming || 0;
    if (n) {
      h.append(hint(`↓${n}`, `${plural(n, "new commit")} on ${name}`, " in"));
      if (syncStep(data, stack()).kind !== "pull") {
        h.append(button("jjc-btn small", "Pull", "pull-main", () => remote("pull"), `Put your commits on top of the newest ${name}`));
      }
    }
    seg.append(h);
    return seg;
  }

  // --- undo ------------------------------------------------------------------------------

  const undoText = button("jjc-undo-text", "", "steps", (ev) => {
    const steps = data?.undo ?? [];
    if (!steps.length) return;
    ev.stopPropagation();
    const r = undoText.getBoundingClientRect();
    showMenu(r.left, r.top - 8 - 28 * Math.min(steps.length, 8), steps.slice(0, 8).map((label, i) => (
      // An older server names no operations to go back to.
      i && data.undoOps?.[i] ? { label: `Go back to: ${label}`, run: () => goBack(data.undoOps[i]) } : { label: i ? label : `Now: ${label}`, disabled: true, run() {} })));
  }, "Show recent actions, and go back to one");
  const undoBtn = button("jjc-btn small", "Undo", "undo", undo, "Undo the last action");
  foot.append(undoText, undoBtn);

  async function goBack(op) {
    if (busy) return;
    await goBackTo({ root: ctx.root(), conn: ctx.conn(), op });
    ctx.poke();
    if (key === projectKey()) load(undefined);
  }

  function paintUndo() {
    const steps = data?.undo ?? [];
    undoText.textContent = steps[0] ?? "Nothing to undo";
    undoText.disabled = !steps.length;
    undoBtn.disabled = !steps.length;
  }

  return { head, el: host, foot, update, undo, leave };
}
