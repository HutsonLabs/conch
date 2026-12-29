// Two versions of one commit at once: it was rewritten in two places, and
// both are current. This tab shows who wrote each and when, and what differs,
// and keeps one.
//
// Opened from such a commit's menu in the panel. hut_core::versions reads and
// writes, and refuses to drop a version something else stands on.
import { invoke } from "./tauri.js";
import { div, el } from "./dom.js";
import { toast, confirmDialog } from "./toast.js";
import { openViewTab, findViewTab } from "./editor.js";
import { relDate } from "./gitFormat.js";
import { createUnitsView } from "./unitsView.js";
import { ensureStyles, REVIEWED_EVENT } from "./commitReview.js";
import { commitMoved, commitTitle, plainError } from "./commitReviewModel.js";
import { versionSeconds } from "./commitVersionsModel.js";
import { keepCopy, keepPlan } from "./commitConflictsModel.js";

const open = new Map(); // tab key -> view

export async function openCommitTwins({ root, conn, change, description = "" }) {
  const key = `commit-twins:${conn ? JSON.stringify(conn) : ""}:${root}:${change}`;
  if (findViewTab(key)) {
    await openViewTab({ key });
    return open.get(key)?.refresh();
  }
  ensureStyles();
  const v = createTwins({ root, conn, change });
  open.set(key, v);
  await openViewTab({
    key,
    title: `Two versions: ${commitTitle(description)}`,
    tooltip: `The versions of “${commitTitle(description)}”`,
    el: v.el,
    onShow: () => v.shown(),
    onClose: () => {
      open.delete(key);
      v.destroy();
    },
  });
  await v.refresh();
}

function createTwins({ root, conn, change }) {
  let data = null; // jj_twins' last answer
  let other = 1; // the version compared with the first
  let cmp = null;
  let seq = 0;
  let destroyed = false;

  const page = div("mb rv cr");
  const bar = div("mb-bar rv-bar");
  const title = el("span", "rv-title", "Two versions of a commit");
  bar.append(title, el("span", "rv-where", "It was changed in two places. Keep the one you want."));
  const cards = div("ct-cards");
  const between = div("cr-problem ct-between");
  between.hidden = true;
  const host = div("mb-host rv-host");
  const empty = div("rv-empty", "Reading the versions…");
  host.append(empty);
  page.append(bar, cards, between, host);
  const view = createUnitsView({ parent: host, root, label: "What differs between the versions", key: (f, u, i) => `${cmp?.to}|${other}|${i}` });

  const say = (text) => {
    empty.textContent = text;
    empty.hidden = !text;
  };

  function paint() {
    cards.textContent = "";
    data.versions.forEach((v, i) => {
      const c = div("ct-card");
      c.setAttribute("role", "group");
      c.setAttribute("aria-label", `Version ${i + 1}`);
      const secs = versionSeconds(v);
      c.append(
        el("strong", null, `Version ${i + 1}`),
        div("ct-title", commitTitle(v.description)),
        div("cr-row-by", [v.author, secs && relDate(secs), v.here ? "in this checkout" : "elsewhere in the repo"].filter(Boolean).join(" · ")),
      );
      if (data.versions.length < 2) return cards.append(c);
      const plan = keepPlan(data.versions, v.commit);
      const row = div("cc-choices");
      const keep = el("button", "mb-btn", "Keep this one");
      keep.type = "button";
      keep.disabled = !!plan.why;
      keep.addEventListener("click", () => keepIt(v, plan.drop));
      row.append(keep);
      if (data.versions.length > 2 && i > 0) {
        const show = el("button", "mb-btn", "Compare with version 1");
        show.type = "button";
        show.disabled = i === other;
        show.addEventListener("click", () => {
          other = i;
          paint();
          compare();
        });
        row.append(show);
      }
      c.append(row);
      if (plan.why) c.append(div("cr-row-by", plan.why));
      cards.append(c);
    });
  }

  async function compare() {
    const [a, b] = [data.versions[0], data.versions[other]];
    const mine = ++seq;
    if (!b) {
      view.set([]);
      between.hidden = true;
      return say("This commit has one version.");
    }
    try {
      const got = await invoke("jj_compare", { path: root, change, from: a.commit, to: b.commit, restore: false, conn });
      if (destroyed || mine !== seq) return;
      cmp = got;
    } catch (e) {
      if (!destroyed && mine === seq) {
        view.set([]);
        say(plainError(e));
      }
      return;
    }
    view.set(cmp.files.map((file) => ({ file, units: file.units.map((_, i) => i) })));
    between.hidden = !cmp.files.length;
    between.textContent = `Red lines are only in version 1, green ones only in version ${other + 1}.${cmp.message ? " The messages differ too." : ""}`;
    say(cmp.files.length ? "" : cmp.message ? "Only the commit messages differ." : "Both have the same edits.");
  }

  async function keepIt(v, drop) {
    if (!(await confirmDialog(keepCopy(v, drop.length)))) return;
    try {
      await invoke("jj_change", { path: root, action: { op: "keepVersion", change, keep: v.commit, drop }, conn });
      toast("Kept this version. Undo brings the other back.", "ok");
    } catch (e) {
      toast(plainError(e), "err");
      if (!commitMoved(e)) return;
    }
    window.dispatchEvent(new CustomEvent(REVIEWED_EVENT));
    if (!destroyed) await refresh();
  }

  async function refresh() {
    const mine = ++seq;
    try {
      const got = await invoke("jj_twins", { path: root, change, conn });
      if (destroyed || mine !== seq) return;
      data = got;
      other = Math.min(Math.max(other, 1), Math.max(1, data.versions.length - 1));
      title.textContent = commitTitle(data.versions[0]?.description);
      paint();
      await compare();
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
