// "Fix conflict": a commit's conflicts in an editor tab, each with both
// sides and the original. Take a side, both, or the original, or edit the
// result; a file saves as one step of Undo, and the commits above follow.
//
// Opened from a conflicted commit's or file's menu in the panel.
// hut_core::conflicts reads and writes; the rules are
// commitConflictsModel.js's. What is chosen but not saved is kept while the
// tab is open, and through a reload as long as the conflict is the same.
import { invoke, listen } from "./tauri.js";
import { div, el } from "./dom.js";
import { toast } from "./toast.js";
import { announce, setPressed } from "./a11y.js";
import { openViewTab, findViewTab, updateViewTab } from "./editor.js";
import { openFileAt } from "./unitsView.js";
import { ensureStyles, REVIEWED_EVENT } from "./commitReview.js";
import { commitTitle, plainError } from "./commitReviewModel.js";
import {
  choices, conflictKey, edited, leftCount, leftText, openHint, saveState, shownText, sideChoices,
} from "./commitConflictsModel.js";

const open = new Map(); // tab key -> view

export async function openCommitConflicts({ root, conn, change, description = "", file = null }) {
  const key = `commit-conflicts:${conn ? JSON.stringify(conn) : ""}:${root}:${change}`;
  if (findViewTab(key)) {
    await openViewTab({ key });
    return open.get(key)?.refresh(file);
  }
  ensureStyles();
  const v = createConflicts({ root, conn, change });
  open.set(key, v);
  const tab = await openViewTab({
    key,
    title: `Conflicts: ${commitTitle(description)}`,
    tooltip: `Conflicts in “${commitTitle(description)}”`,
    el: v.el,
    onShow: () => v.shown(),
    onClose: () => {
      open.delete(key);
      v.destroy();
    },
  });
  v.attach(tab);
  await v.refresh(file);
}

function createConflicts({ root, conn, change }) {
  let tab = null;
  let data = null; // jj_conflicts' last answer
  let op = null; // the status snapshot's token it was read at
  const drafts = new Map(); // conflictKey -> draft
  let saving = false;
  let seq = 0;
  let destroyed = false;

  const page = div("mb rv cr cc");
  const bar = div("mb-bar rv-bar");
  const title = el("span", "rv-title", "Conflicts");
  const where = el("span", "rv-where");
  where.setAttribute("role", "status");
  const tool = (label, run) => {
    const b = el("button", "mb-btn", label);
    b.type = "button";
    b.addEventListener("click", run);
    return b;
  };
  const prev = tool("Previous", () => go(-1));
  const next = tool("Next", () => go(1));
  bar.append(title, where, prev, next);
  const list = div("cc-list");
  page.append(bar, list);

  const draftOf = (path, c) => drafts.get(conflictKey(path, c)) ?? null;

  // --- drawing ---

  function paint() {
    const at = list.scrollTop;
    list.textContent = "";
    for (const f of data.files) list.append(fileBlock(f));
    if (!data.files.length) list.append(div("rv-empty", "This commit has no conflicts."));
    list.scrollTop = at;
    count();
  }

  function count() {
    const n = leftCount(data.files, draftOf);
    where.textContent = data.files.length ? leftText(n) : "";
    prev.disabled = next.disabled = !stops().length;
    title.textContent = commitTitle(data.description);
    if (tab) updateViewTab(tab, { title: `Conflicts: ${commitTitle(data.description)}`, statusText: where.textContent, statusClass: "" });
  }

  function fileBlock(f) {
    const wrap = el("section", "cc-file");
    wrap.dataset.path = f.path;
    wrap.setAttribute("aria-label", f.path);
    const head = div("cc-head");
    head.append(el("span", "cc-name", f.path));
    const openIt = tool("Open file", () => openFileAt(root, { path: f.path, status: "M" }, null));
    if (f.kind !== "text") {
      wrap.append(head, div("cc-why", [f.why, f.kind === "open" ? openHint(data.current) : ""].filter(Boolean).join(". ").replace("..", ".")));
      const row = div("cc-choices");
      if (f.kind === "sides") {
        for (const c of sideChoices(f)) row.append(tool(c.label, () => save(f, { side: c.side })));
      }
      row.append(openIt);
      row.tabIndex = -1;
      row.classList.add("cc-stop");
      wrap.append(row);
      return wrap;
    }
    const saveBtn = tool("Save", () => save(f, { conflicts: f.conflicts.map((c) => draftOf(f.path, c)) }));
    const paintSave = () => {
      const s = saveState(f.conflicts.map((c) => draftOf(f.path, c)));
      saveBtn.textContent = s.label;
      saveBtn.disabled = s.disabled;
      saveBtn.setAttribute("aria-label", `${s.label}: ${f.path}`);
    };
    head.append(openIt, saveBtn);
    wrap.append(head);
    f.conflicts.forEach((c, i) => wrap.append(card(f, c, i, paintSave)));
    paintSave();
    return wrap;
  }

  function lines(cls, label, text) {
    const p = div(`cc-side ${cls}`);
    p.append(div("cc-label", label));
    const pre = el("pre", null, text);
    if (!text) pre.append(el("span", "cc-none", "No lines"));
    p.append(pre);
    return p;
  }

  function card(f, c, i, changed) {
    const wrap = div("cc-card cc-stop");
    wrap.tabIndex = -1;
    wrap.setAttribute("role", "group");
    wrap.setAttribute("aria-label", `Conflict ${i + 1} of ${f.conflicts.length} in ${f.path}`);
    const head = div("cc-card-head");
    const state = el("span", "cc-state");
    head.append(el("span", null, `Conflict ${i + 1} of ${f.conflicts.length}`), state);
    const sides = div("cc-sides");
    sides.append(lines("a", f.labels[0], c.sides[0]), lines("b", f.labels[1], c.sides[1]));
    const original = document.createElement("details");
    original.append(el("summary", null, "The original"), el("pre", null, c.original || "No lines"));
    const row = div("cc-choices");
    const result = document.createElement("textarea");
    result.className = "cc-result";
    result.spellcheck = false;
    result.setAttribute("aria-label", `Result of conflict ${i + 1} in ${f.path}`);
    result.placeholder = "Choose above, or write the lines yourself";
    const buttons = choices(f.labels).map((ch) => {
      const b = tool(ch.label, () => {
        put({ take: ch.take });
        announce(`${ch.label}. ${where.textContent}`);
      });
      b.dataset.take = ch.take.join();
      return b;
    });
    const reset = tool("Reset", () => put(null));
    row.append(...buttons, reset);
    const paintCard = (typing) => {
      const d = draftOf(f.path, c);
      const text = shownText(c, d);
      if (!typing) result.value = text;
      result.rows = Math.min(20, Math.max(2, text.split("\n").length));
      for (const b of buttons) setPressed(b, d?.take?.join() === b.dataset.take);
      reset.disabled = !d;
      state.textContent = d ? "Settled" : "";
      wrap.classList.toggle("settled", !!d);
    };
    const put = (draft, typing = false) => {
      const key = conflictKey(f.path, c);
      if (draft) drafts.set(key, draft);
      else drafts.delete(key);
      paintCard(typing);
      changed();
      count();
    };
    result.addEventListener("input", () => put(edited(c, draftOf(f.path, c), result.value), true));
    wrap.append(head);
    if (c.before) wrap.append(el("pre", "cc-near", c.before));
    wrap.append(sides, original, row, result);
    if (c.after) wrap.append(el("pre", "cc-near", c.after));
    paintCard(false);
    return wrap;
  }

  // --- moving ---

  const stops = () => [...list.querySelectorAll(".cc-stop")];

  function go(dir) {
    const all = stops();
    if (!all.length) return;
    const on = all.findIndex((s) => s.contains(document.activeElement));
    const top = list.getBoundingClientRect().top;
    // Without one in hand, from what is at the top of the view.
    const from = on >= 0 ? on : all.findIndex((s) => s.getBoundingClientRect().bottom > top) - (dir > 0 ? 1 : 0);
    const to = all[(from + dir + all.length) % all.length];
    to.scrollIntoView({ block: "center" });
    to.focus({ preventScroll: true });
  }

  // --- reading and writing ---

  async function refresh(file = null) {
    const mine = ++seq;
    try {
      const got = await invoke("jj_conflicts", { path: root, change, conn });
      if (destroyed || mine !== seq) return;
      const same = data?.commit === got.commit;
      data = got;
      // A repaint would take the field being typed in away for nothing.
      if (!same) paint();
      if (file) list.querySelector(`[data-path="${CSS.escape(file)}"]`)?.scrollIntoView({ block: "start" });
    } catch (e) {
      if (destroyed || mine !== seq) return;
      if (data) return toast(plainError(e), "err");
      list.textContent = "";
      list.append(div("rv-empty", plainError(e)));
      prev.disabled = next.disabled = true;
    }
  }

  async function save(f, how) {
    if (saving) return;
    saving = true;
    page.classList.add("busy");
    try {
      const said = await invoke("jj_change", {
        path: root, action: { op: "resolve", change, commit: data.commit, path: f.path, how }, conn,
      });
      for (const c of f.conflicts) if (draftOf(f.path, c)) drafts.delete(conflictKey(f.path, c));
      toast(`${said}. Undo takes it back.`, "ok");
      window.dispatchEvent(new CustomEvent(REVIEWED_EVENT));
    } catch (e) {
      toast(plainError(e), "err");
    } finally {
      saving = false;
      page.classList.remove("busy");
    }
    if (!destroyed) await refresh();
  }

  const off = listen("git://status", ({ payload }) => {
    if (destroyed || payload?.root !== root || !payload.snapshot) return;
    const nextOp = payload.snapshot.jjOp ?? null;
    if (nextOp === op) return;
    op = nextOp;
    if (data && !saving && page.offsetParent !== null) refresh();
  });

  return {
    el: page,
    attach(t) { tab = t; },
    shown() {
      if (data) refresh();
    },
    refresh,
    destroy() {
      destroyed = true;
      Promise.resolve(off).then((f) => f?.());
    },
  };
}
