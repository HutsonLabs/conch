// The earlier versions of a commit, in an editor tab: the versions on the
// left, newest first, and what changed between the chosen one and now on the
// right. "Restore this version" puts its files back, as one step of Undo.
//
// Opened from a commit's menu in the panel. hut_core::versions reads and
// writes; the words are commitVersionsModel.js's.
import { invoke } from "./tauri.js";
import { div, el } from "./dom.js";
import { toast, confirmDialog } from "./toast.js";
import { openViewTab, findViewTab } from "./editor.js";
import { relDate } from "./gitFormat.js";
import { createUnitsView } from "./unitsView.js";
import { ensureStyles, REVIEWED_EVENT } from "./commitReview.js";
import { commitMoved, commitTitle, plainError } from "./commitReviewModel.js";
import { noDifference, restoreCopy, versionSeconds, versionText } from "./commitVersionsModel.js";

const PAGE = 30;

const open = new Map(); // tab key -> view

export async function openCommitVersions({ root, conn, change, description = "" }) {
  const key = `commit-versions:${conn ? JSON.stringify(conn) : ""}:${root}:${change}`;
  if (findViewTab(key)) {
    await openViewTab({ key });
    return open.get(key)?.refresh();
  }
  ensureStyles();
  const v = createVersions({ root, conn, change, description });
  open.set(key, v);
  await openViewTab({
    key,
    title: `Versions: ${commitTitle(description)}`,
    tooltip: `Earlier versions of “${commitTitle(description)}”`,
    el: v.el,
    onShow: () => v.shown(),
    onClose: () => {
      open.delete(key);
      v.destroy();
    },
  });
  await v.refresh();
}

function createVersions({ root, conn, change, description }) {
  let data = null; // jj_versions' last answer
  let limit = PAGE;
  let picked = null; // the chosen version's commit id
  let cmp = null; // jj_compare's answer for it
  let seq = 0;
  let destroyed = false;

  const page = div("mb rv cr");
  const bar = div("mb-bar rv-bar");
  const where = el("span", "rv-where");
  const why = el("span", "rv-live cv-why");
  const restoreBtn = el("button", "mb-btn", "Restore this version");
  restoreBtn.type = "button";
  restoreBtn.disabled = true;
  restoreBtn.addEventListener("click", restore);
  bar.append(el("span", "rv-title", commitTitle(description)), where, why, restoreBtn);
  const body = div("rv-body");
  const side = div("rv-list");
  side.setAttribute("role", "region");
  side.setAttribute("aria-label", "Versions, newest first");
  const host = div("mb-host rv-host");
  const empty = div("rv-empty", "Reading the versions…");
  host.append(empty);
  body.append(side, host);
  const foot = div("mb-foot");
  foot.append(el("span", "mb-hints", "j k hunks · ]f next file · ↩ open"));
  page.append(bar, body, foot);

  const view = createUnitsView({
    parent: host,
    root,
    label: "What changed since this version",
    key: (f, unit, index) => `${picked}|${cmp?.to}|${index}`,
  });

  const say = (text) => {
    empty.textContent = text;
    empty.hidden = !text;
  };

  function paint() {
    const focus = side.contains(document.activeElement) ? document.activeElement.dataset.focus : null;
    side.textContent = "";
    data.versions.forEach((v, i) => {
      const b = el("button", "cr-row-main cv-row");
      b.type = "button";
      b.dataset.focus = v.commit;
      b.setAttribute("aria-current", String(v.commit === picked));
      b.append(el("span", "cr-row-body", i ? versionText(v) : "Now"));
      const secs = versionSeconds(v);
      b.append(el("span", "cr-row-by", [i ? null : versionText(v), secs && relDate(secs), i ? commitTitle(v.title) : null].filter(Boolean).join(" · ")));
      b.title = v.time ? new Date(v.time).toLocaleString() : "";
      b.addEventListener("click", () => pick(v.commit));
      side.append(b);
    });
    if (data.more) {
      const more = el("button", "cr-row-main cv-row cv-more", "Show more");
      more.type = "button";
      more.dataset.focus = "more";
      more.addEventListener("click", () => {
        limit += PAGE;
        refresh();
      });
      side.append(more);
    }
    if (focus) side.querySelector(`[data-focus="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
  }

  const at = () => data?.versions.find((v) => v.commit === picked);
  const ago = (v) => {
    const secs = versionSeconds(v);
    return secs ? relDate(secs) : "in this version";
  };

  /// Show what changed between version `commit` and now.
  async function pick(commit) {
    const mine = ++seq;
    picked = commit;
    paint();
    const now = data.versions[0].commit === commit;
    restoreBtn.disabled = true;
    why.textContent = "";
    where.textContent = now ? "As it is now" : `What changed since ${ago(at())}`;
    if (now) {
      cmp = null;
      view.set([]);
      say(data.versions.length > 1 ? "Pick a version to see what changed since." : "This commit has no earlier versions.");
      return;
    }
    try {
      const next = await invoke("jj_compare", { path: root, change, from: commit, to: data.versions[0].commit, restore: true, conn });
      if (destroyed || mine !== seq) return;
      cmp = next;
    } catch (e) {
      if (!destroyed && mine === seq) {
        view.set([]);
        say(plainError(e));
      }
      return;
    }
    view.set(cmp.files.map((file) => ({ file, units: file.units.map((_, i) => i) })));
    say(cmp.files.length ? "" : noDifference(cmp));
    restoreBtn.disabled = !cmp.restore?.ok;
    why.textContent = cmp.restore?.ok ? "" : cmp.restore?.why ?? "";
    restoreBtn.title = why.textContent;
  }

  async function restore() {
    const version = picked;
    const commit = data.versions[0].commit;
    if (!(await confirmDialog(restoreCopy(ago(at()), cmp.restore.disk)))) return;
    restoreBtn.disabled = true;
    try {
      await invoke("jj_change", { path: root, action: { op: "restoreVersion", change, commit, version }, conn });
      toast("Restored. Undo takes it back.", "ok");
      picked = null;
    } catch (e) {
      toast(plainError(e), "err");
      if (!commitMoved(e)) {
        restoreBtn.disabled = false;
        return;
      }
    }
    window.dispatchEvent(new CustomEvent(REVIEWED_EVENT));
    if (!destroyed) await refresh();
  }

  async function refresh() {
    const mine = ++seq;
    try {
      const next = await invoke("jj_versions", { path: root, change, limit, conn });
      if (destroyed || mine !== seq) return;
      const moved = data?.versions[0]?.commit !== next.versions[0]?.commit;
      data = next;
      if (moved || !at()) await pick(at() ? picked : data.versions[0].commit);
      else paint();
    } catch (e) {
      if (!destroyed && mine === seq) say(plainError(e));
    }
  }

  return {
    el: page,
    refresh,
    shown() {
      view.shown();
      if (data) refresh();
    },
    destroy() {
      destroyed = true;
      view.destroy();
    },
  };
}
