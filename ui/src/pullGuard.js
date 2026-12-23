// The commit guard (Settings ▸ Git ▸ Warn before committing behind): before
// the git view's Commit, a branch that is behind its upstream stops on a
// modal that says so, lists what's incoming, and offers to merge it first.
//
// Committing on an outdated base is legal — and then the push is rejected,
// and the merge has to happen anyway, later, with a commit of your own in
// the way. The guard puts that merge in front of the commit instead, where
// it's one click, and leaves the override one click away beside it. It is
// deliberately disruptive (a heavy blur over the whole window, no
// click-outside dismissal) because a quiet hint next to a commit button is
// what nobody reads.
//
// Only the app's own Commit is guarded: a commit made in a terminal or by an
// agent goes straight to git, and nothing here installs a hook into anyone's
// repo to catch it.
//
// "Merge & commit": behind only → `git_pull` (fast-forward); diverged (local
// commits too) → `git_pull { merge: true }`, a merge of the upstream that
// keeps the staged changes staged (hut_core::repo::merge_upstream). Either
// way a failure stays in the modal, git's words verbatim, and nothing is
// committed. A remote anchor runs the same commands on its own host through
// its conch-server session.
//
// All text lands via textContent (dom.js), so a commit subject can't smuggle
// markup into the page.
import { div, el, mkBtn } from "./dom.js";
import { asDialog } from "./a11y.js";

/// How many incoming commits the modal lists before "and N more".
export const LIST_MAX = 5;

/// How old the last fetch may be before the guard fetches again, and how long
/// that fetch may hold the commit up: a dead network must never stall it.
export const FRESH_MS = 2 * 60_000;
export const FETCH_WAIT_MS = 8_000;

/// git_branches → the current branch's standing against its upstream, or
/// null when there's nothing to guard: no current branch (detached HEAD), no
/// upstream (or a gone one: behind unknown), or not behind.
export function guardState(branches) {
  const cur = branches?.local?.find((b) => b.current);
  if (!cur?.upstream || !(cur.behind > 0)) return null;
  return { branch: cur.name, upstream: cur.upstream, ahead: cur.ahead ?? 0, behind: cur.behind };
}

const commits = (n) => `${n} commit${n === 1 ? "" : "s"}`;

/// The modal's words for a guardState.
export function guardCopy({ branch, upstream, ahead, behind }) {
  const diverged = ahead > 0;
  return {
    title: `${branch} is ${commits(behind)} behind ${upstream}`,
    why: "Committing now builds on an outdated base; you'd have to merge before you can push.",
    how: diverged
      ? `${branch} also has ${commits(ahead)} of its own, so this makes a merge commit; your staged changes stay staged.`
      : `Fast-forwards ${branch} to ${upstream}, then commits.`,
    primary: "Merge & commit",
    override: "Commit anyway",
  };
}

/// The incoming list: up to LIST_MAX rows and how many more there are.
export function incomingRows(log, behind) {
  const rows = (log ?? []).slice(0, LIST_MAX);
  return { rows, more: Math.max(0, (behind ?? rows.length) - rows.length) };
}

/// A promise that settles with `p` or with `fallback` after `ms`, whichever
/// comes first.
export function within(p, ms, fallback) {
  let t;
  return Promise.race([
    Promise.resolve(p).finally(() => clearTimeout(t)),
    new Promise((r) => { t = setTimeout(() => r(fallback), ms); }),
  ]);
}

/// Whether the commit about to happen in `path` should go ahead: "commit"
/// (nothing to guard, merged, or overridden) or "cancel". `fetchedAt` and
/// `fetchRepo` are autoFetchUi.js's; `now` the clock. A fetch older than
/// FRESH_MS is redone first, raced against FETCH_WAIT_MS; any failure to
/// read the branch's standing lets the commit through — the guard is a
/// warning, never a lock.
export async function guardCommit({ path, conn, invoke, fetchedAt, fetchRepo, now = Date.now, show = openPullGuard }) {
  const last = fetchedAt?.(path, conn);
  if (fetchRepo && (last == null || now() - last > FRESH_MS)) {
    await within(fetchRepo(path, conn), FETCH_WAIT_MS, false);
  }
  let state;
  try {
    state = guardState(await invoke("git_branches", { path, conn }));
  } catch {
    return "commit";
  }
  if (!state) return "commit";
  let log = [];
  try {
    log = await invoke("git_log", { path, limit: LIST_MAX, skip: 0, rev: "HEAD..@{u}", conn });
  } catch {
    // no list is fine; the count in the title still says it
  }
  return show(state, log, {
    merge: () => invoke("git_pull", { path, merge: state.ahead > 0, conn }),
  });
}

// Tabler "alert-triangle", the warning glyph (static markup, innerHTML).
const WARN_SVG =
  '<svg viewBox="0 0 24 24" width="1em" height="1em" aria-hidden="true" fill="none" stroke="currentColor" ' +
  'stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 9v4"/>' +
  '<path d="M10.363 3.591l-8.106 13.534a1.914 1.914 0 0 0 1.636 2.871h16.214a1.914 1.914 0 0 0 1.636 -2.87' +
  'l-8.106 -13.536a1.914 1.914 0 0 0 -3.274 0z"/><path d="M12 16h.01"/></svg>';

/// Show the guard. Resolves "commit" (merged, or overridden) or "cancel".
/// `merge()` runs the merge; while it does the buttons wait, and if it
/// throws its message shows in the modal, which stays up for another try,
/// the override or Cancel. Escape cancels; a click on the backdrop does not.
export function openPullGuard(state, log, { merge }) {
  return new Promise((resolve) => {
    const copy = guardCopy(state);
    const overlay = div("modal-overlay confirm-overlay guard-overlay");
    const panel = div("modal guard-modal");
    panel.tabIndex = -1;

    const head = div("guard-head");
    const icon = el("span", "guard-icon");
    icon.innerHTML = WARN_SVG;
    head.append(icon, el("h2", "modal-title guard-title", copy.title));
    panel.appendChild(head);
    panel.appendChild(el("p", "guard-why", copy.why));

    const { rows, more } = incomingRows(log, state.behind);
    if (rows.length) {
      const list = el("ul", "guard-commits");
      list.setAttribute("aria-label", `Incoming from ${state.upstream}`);
      for (const c of rows) {
        const li = el("li", "guard-commit");
        li.append(
          el("code", "guard-hash", c.shortHash ?? String(c.hash ?? "").slice(0, 7)),
          el("span", "guard-subject", c.subject ?? ""),
          el("span", "guard-author", c.author ?? ""),
        );
        li.title = c.subject ?? "";
        list.appendChild(li);
      }
      panel.appendChild(list);
      if (more) panel.appendChild(div("guard-more", `and ${commits(more)} more`));
    }
    panel.appendChild(el("p", "guard-how", copy.how));
    const errEl = el("pre", "guard-error");
    errEl.hidden = true;
    errEl.setAttribute("role", "alert");
    panel.appendChild(errEl);

    let done = false;
    let busy = false;
    let release = null;
    const finish = (verdict) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey, true);
      release?.();
      overlay.remove();
      resolve(verdict);
    };

    const cancelBtn = mkBtn("Cancel", "modal-btn", () => !busy && finish("cancel"));
    const anywayBtn = mkBtn(copy.override, "modal-btn", () => !busy && finish("commit"));
    const mergeBtn = mkBtn(copy.primary, "modal-btn primary", async () => {
      if (busy) return;
      busy = true;
      errEl.hidden = true;
      for (const b of [cancelBtn, anywayBtn, mergeBtn]) b.disabled = true;
      mergeBtn.textContent = state.ahead > 0 ? "Merging…" : "Pulling…";
      try {
        await merge();
        finish("commit");
      } catch (e) {
        errEl.textContent = String(e?.message ?? e);
        errEl.hidden = false;
        mergeBtn.textContent = copy.primary;
        for (const b of [cancelBtn, anywayBtn, mergeBtn]) b.disabled = false;
        busy = false;
        mergeBtn.focus();
      }
    });
    for (const b of [cancelBtn, anywayBtn, mergeBtn]) b.type = "button";
    const actions = div("modal-actions guard-actions");
    actions.append(cancelBtn, anywayBtn, mergeBtn);
    panel.appendChild(actions);
    overlay.appendChild(panel);

    // Capture phase, so the global key layer and the commit box's own ⌘↩
    // never see a key meant for the guard. Enter on a focused button is that
    // button (the browser's own activation); anywhere else it's the default.
    const onKey = (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        if (!busy) finish("cancel");
      } else if (e.key === "Enter" && !(e.target instanceof HTMLButtonElement && panel.contains(e.target))) {
        e.preventDefault();
        mergeBtn.click();
      }
    };
    document.addEventListener("keydown", onKey, true);

    document.body.appendChild(overlay);
    release = asDialog(overlay, panel);
    mergeBtn.focus();
  });
}
