// The Changes panel in a jj workspace: the stack `trunk()..@` with `@` on
// top, the repo's other workspaces, and the operation log. The rules are
// changesModel.js's (pure, bun-tested); hut_core::changes reads and edits.
//
// tree.js owns the git view and the status watch; it makes one panel, keeps
// its element in #git-root while the open project is a jj workspace, and
// calls update() with each snapshot. The panel reads jj_changes again only
// when the snapshot's op token (`jjOp`) moved: `@`'s files come from the
// snapshot itself, so an edited file repaints without a jj process.
//
// A description being typed or a file being dragged holds repaints back, so
// an agent working in the same repo can't take the field away.
import { invoke } from "./tauri.js";
import { el } from "./dom.js";
import { showMenu, showMenuBelow } from "./menu.js";
import { toast, confirmDialog, choiceDialog } from "./toast.js";
import { asDialog } from "./a11y.js";
import { relDate } from "./gitFormat.js";
import { landWorkspace } from "./autoLandUi.js";
import { connKey } from "./anchors.js";
import { filterMatch } from "./treeFilter.js";
import {
  abandonCopy, changeBadges, changeCan, changeTitle, filterStack, firstLine, laneView, menuLabel, opSeconds, opText,
  shortId, squashMessage, targetsFor, undoTakesEdits, withLiveFiles,
} from "./changesModel.js";

/// How far the pointer moves before a press on a file is a drag.
const DRAG_PX = 5;
const OPS_SHOWN = 8;

/// `ctx`: `root()`, `conn()`, `entries()` (the live status), `poke()`,
/// `showLive(path)` (a working-copy file's diff), `openDiff(title, text)`,
/// `filter()` (the view's filter), `discard(path, status)`, `copy(text)`, `icon(name, isDir)`.
export function createChangesPanel(ctx) {
  const host = el("div", "jjc");
  let data = null; // jj_changes' last answer, for `key`
  let key = null; // the project it was read for
  let op; // the op token it was read at
  let error = null;
  let seq = 0;
  let busy = false;
  let held = false; // a repaint waits for the field or the drag to end
  let editing = null; // the change whose description is a field, besides @
  let dragging = false;
  let opsOpen = false;
  let lanesOpen = true;
  const expanded = new Set(); // change ids showing their files

  const projectKey = () => `${ctx.conn() ? connKey(ctx.conn()) : ""}|${ctx.root()}`;
  const stack = () => withLiveFiles(data?.stack, ctx.entries());

  // --- reading -------------------------------------------------------------------------

  /// Repaint for the current project, reading its stack again if an
  /// operation ran since (`opToken` moved, or the server sends none).
  function update(opToken) {
    const k = projectKey();
    if (k !== key) {
      key = k;
      data = null;
      error = null;
      op = undefined;
      editing = null;
      held = false;
      expanded.clear();
    }
    paint();
    if (!data || opToken == null || opToken !== op) load(opToken);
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

  /// Run one edit of the stack. Resolves with jj's line, or null when it
  /// failed (jj's own words are toasted) or another is still running.
  async function act(action, { quiet = false } = {}) {
    if (busy) return null;
    const path = ctx.root();
    const conn = ctx.conn();
    busy = true;
    host.classList.add("busy");
    try {
      const said = await run(path, conn, action);
      if (said != null && !quiet) toast(said, "ok");
      return said;
    } catch (e) {
      toast(e, "err");
      return null;
    } finally {
      busy = false;
      host.classList.remove("busy");
      ctx.poke();
      if (key === projectKey()) load(undefined);
    }
  }

  async function run(path, conn, action) {
    try {
      return await invoke("jj_change", { path, action, conn });
    } catch (e) {
      if (action.op !== "undo" || !undoTakesEdits(e)) throw e;
    }
    const ok = await confirmDialog({
      title: "Undo your last file edits?",
      body: "The last operation is jj recording edits to your files. Undoing it takes them off the disk; Redo brings them back.",
      confirmLabel: "Undo edits",
      danger: true,
    });
    return ok ? invoke("jj_change", { path, action: { op: "undo", edits: true }, conn }) : null;
  }

  const undo = () => act({ op: "undo" });
  const redo = () => act({ op: "redo" });

  async function squashInto(from, into) {
    const both = squashMessage(from, into);
    let message = null;
    if (both) {
      const pick = await choiceDialog({
        title: `Squash into “${changeTitle(into).text}”`,
        body: "Both changes have a description.",
        choices: [
          { id: "keep", label: "Keep the destination's" },
          { id: "both", label: "Combine both" },
        ],
      });
      if (!pick) return;
      if (pick === "both") message = both;
    }
    return act({ op: "squash", change: from.change, into: into.change, message });
  }

  async function abandon(c) {
    if (await confirmDialog(abandonCopy(c))) act({ op: "abandon", change: c.change });
  }

  const move = (from, into, files) => act({ op: "move", change: from.change, into: into.change, files });

  async function splitDialog(c) {
    const r = await pickFiles({
      title: "Split change", body: "The chosen files go into a change of their own, below the rest.",
      files: c.files, message: "Describe the new change", confirmLabel: "Split", leaveOne: true,
    });
    if (r) act({ op: "split", change: c.change, files: r.files, message: r.message });
  }

  async function moveDialog(c, into) {
    const r = await pickFiles({ title: `Move files to “${changeTitle(into).text}”`, files: c.files, confirmLabel: "Move" });
    if (r) move(c, into, r.files);
  }

  // --- menus ---------------------------------------------------------------------------

  /// A second menu at the first one's place: the change to act on.
  function pickTarget(x, y, from, run) {
    // After the click that chose the first menu's row has finished closing it.
    setTimeout(() => showMenu(x, y, targetsFor(stack(), from.change).map((c) => ({ label: menuLabel(c), run: () => run(c) }))));
  }

  function changeMenu(ev, row, i) {
    ev.preventDefault();
    ev.stopPropagation();
    const all = stack();
    // The whole change, whatever the filter shows of it.
    const c = all.find((x) => x.change === row.change) ?? row;
    const can = changeCan(all, i);
    const r = ev.currentTarget.getBoundingClientRect();
    const x = ev.clientX || r.left;
    const y = ev.clientY || r.bottom;
    showMenu(x, y, [
      { label: "Edit description", disabled: !can.describe, run: () => edit(c) },
      "-",
      { label: "Squash into parent", disabled: !can.squash, run: () => squashInto(c, all[i + 1]) },
      { label: "Squash into…", disabled: !can.squashInto, run: () => pickTarget(x, y, c, (to) => squashInto(c, to)) },
      { label: "Move files to…", disabled: !can.move, run: () => pickTarget(x, y, c, (to) => moveDialog(c, to)) },
      { label: "Absorb into the changes below", disabled: !can.absorb, run: () => act({ op: "absorb", change: c.change }) },
      { label: "Split by files…", disabled: !can.split, run: () => splitDialog(c) },
      "-",
      { label: "Move up", disabled: !can.up, run: () => act({ op: "reorder", change: c.change, dir: "up" }) },
      { label: "Move down", disabled: !can.down, run: () => act({ op: "reorder", change: c.change, dir: "down" }) },
      "-",
      { label: "Show diff", disabled: c.empty, run: () => showDiff(c) },
      { label: "Copy change ID", run: () => ctx.copy(c.change) },
      "-",
      { label: "Abandon…", danger: true, disabled: !can.abandon, run: () => abandon(c) },
    ]);
  }

  function fileMenu(ev, c, f) {
    const to = targetsFor(stack(), c.change);
    ev.preventDefault();
    ev.stopPropagation();
    showMenu(ev.clientX, ev.clientY, [
      { label: "Show diff", run: () => showFile(c, f) },
      ...(c.immutable || c.divergent || !to.length ? [] : ["-", ...to.map((t) => ({ label: `Move to ${menuLabel(t)}`, run: () => move(c, t, [f.path]) }))]),
      ...(c.current && !f.conflicted ? ["-", { label: "Discard changes…", danger: true, run: () => ctx.discard(f.path, f.status) }] : []),
    ]);
  }

  // --- diffs ---------------------------------------------------------------------------

  async function showDiff(c, file) {
    try {
      const text = await invoke("jj_change_diff", { path: ctx.root(), change: c.change, file: file ?? null, conn: ctx.conn() });
      const name = file ? ` · ${file.slice(file.lastIndexOf("/") + 1)}` : "";
      await ctx.openDiff(`${shortId(c.change)} ${changeTitle(c).text}${name}`, text);
    } catch (e) {
      toast(e, "err");
    }
  }

  const showFile = (c, f) => (c.current ? ctx.showLive(f.path) : showDiff(c, f.path));

  // --- painting ------------------------------------------------------------------------

  const typing = () => host.contains(document.activeElement) && document.activeElement.matches("textarea");

  function paint() {
    if (typing() || dragging) {
      held = true;
      return;
    }
    held = false;
    const focus = focusedAt();
    const scroll = host.parentElement?.scrollTop ?? 0;
    host.textContent = "";
    if (!data) {
      host.append(el("div", "git-empty", error ?? "Reading the stack…"));
      return;
    }
    const all = stack();
    host.append(toolbar(all));
    if (error) host.append(el("div", "jjc-err", error));
    const list = el("div", "jjc-stack");
    list.setAttribute("role", "list");
    const q = ctx.filter();
    const rows = filterStack(all, q, filterMatch);
    for (const { c, i } of rows) list.append(changeRow(c, i, all, !!q));
    if (!rows.length) list.append(el("div", "git-empty", "No matching changes"));
    host.append(list, baseRow(all));
    if (data.workspaces?.length) lanes(data.workspaces);
    ops(data.ops ?? []);
    if (host.parentElement) host.parentElement.scrollTop = scroll;
    if (focus) host.querySelector(`[data-focus="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
  }

  /// Every control names itself, so a repaint hands the keyboard back.
  const focusedAt = () => (host.contains(document.activeElement) ? document.activeElement.dataset.focus : null);
  const release = () => {
    if (held) paint();
  };

  function button(cls, label, name, run, title) {
    const b = el("button", cls, label);
    b.type = "button";
    b.dataset.focus = name;
    if (title) b.title = title;
    b.addEventListener("click", run);
    return b;
  }

  function toolbar(all) {
    const bar = el("div", "jjc-bar");
    const at = all.findIndex((c) => c.current);
    const absorb = button("jjc-btn", "Absorb", "absorb", () => act({ op: "absorb", change: all[at].change }),
      "Move each edit in the working copy into the change that last touched those lines");
    absorb.disabled = at < 0 || !changeCan(all, at).absorb;
    bar.append(
      button("jjc-btn primary", "New change", "new", () => act({ op: "new" }, { quiet: true }), "Finish this change and start an empty one on top"),
      absorb,
      el("span", "sp"),
      button("jjc-btn", "Undo", "undo", undo, "Undo the last jj operation"),
      button("jjc-btn", "Redo", "redo", redo, "Redo what Undo took back"),
    );
    return bar;
  }

  function changeRow(c, i, all, filtered) {
    const row = el("div", `jjc-change${c.current ? " current" : ""}${c.conflict ? " conflict" : ""}`);
    row.setAttribute("role", "listitem");
    row.dataset.change = c.change;
    const open = c.current || filtered || expanded.has(c.change);
    const head = el("div", "jjc-head");
    const n = c.files.length + (c.moreFiles ?? 0);
    const id = el("span", "jjc-id", c.change.slice(0, 4));
    id.title = c.change;
    if (c.current) {
      head.append(id, el("span", "jjc-tag", "Working copy"), el("span", "sp"));
    } else {
      const title = changeTitle(c);
      const toggle = button("jjc-title", null, `t:${c.change}`, () => {
        if (!expanded.delete(c.change)) expanded.add(c.change);
        paint();
      }, c.description || shortId(c.change));
      toggle.setAttribute("aria-expanded", String(open));
      toggle.append(id, el("span", `jjc-text${title.missing ? " missing" : ""}`, title.text));
      head.append(toggle);
    }
    for (const b of changeBadges(c)) {
      const badge = el("span", `jjc-badge ${b.kind}`, b.text);
      badge.title = b.title;
      head.append(badge);
    }
    if (n && !open) head.append(el("span", "jjc-n", String(n)));
    const more = button("jjc-more", "⋯", `m:${c.change}`, (ev) => changeMenu(ev, c, i), "Change actions");
    more.setAttribute("aria-label", `Actions for ${changeTitle(c).text}`);
    head.append(more);
    head.addEventListener("contextmenu", (ev) => changeMenu(ev, c, i));
    row.append(head);
    if ((c.current && changeCan(all, i).describe) || editing === c.change) row.append(field(c));
    if (open) {
      const files = el("div", "jjc-files");
      if (!n) files.append(el("div", "git-empty", c.current ? "No edits yet. Files you change show up here." : "No file changes"));
      for (const f of c.files) files.append(fileRow(c, f));
      if (c.moreFiles) files.append(el("div", "git-empty", `${c.moreFiles} more files`));
      row.append(files);
    }
    return row;
  }

  /// The description, as a field: ⌘↵ or leaving it saves, Esc puts it back.
  function field(c) {
    const t = document.createElement("textarea");
    t.className = "jjc-desc";
    t.value = c.description;
    t.placeholder = "Describe this change";
    t.spellcheck = false;
    t.dataset.focus = `d:${c.change}`;
    t.setAttribute("aria-label", `Description of ${shortId(c.change)}`);
    const fit = () => { t.rows = Math.min(8, Math.max(c.current ? 2 : 1, t.value.split("\n").length)); };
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
    const t = host.querySelector(`[data-focus="${CSS.escape(`d:${c.change}`)}"]`);
    t?.focus();
    t?.setSelectionRange(t.value.length, t.value.length);
  }

  function fileRow(c, f) {
    const isDir = f.path.endsWith("/");
    const path = isDir ? f.path.slice(0, -1) : f.path;
    const cut = path.lastIndexOf("/");
    const row = button(`tree-item gitem jjc-file${f.status === "D" ? " gdel" : ""}`, null, `f:${c.change}:${f.path}`, () => {
      if (!isDir) showFile(c, f);
    }, path);
    row.append(ctx.icon(path.slice(cut + 1), isDir), el("span", "gname", path.slice(cut + 1)));
    if (cut > 0) row.append(el("span", "gpath", path.slice(0, cut)));
    const st = f.conflicted ? "C" : f.status;
    row.append(el("span", `gstat ${st.toLowerCase()}`, st));
    row.addEventListener("contextmenu", (ev) => fileMenu(ev, c, f));
    if (!c.immutable && !c.divergent) row.addEventListener("pointerdown", (ev) => startDrag(ev, row, c, f));
    return row;
  }

  /// Drag a file onto another change to move it there. Pointer events, not
  /// HTML drag and drop: the desktop shell keeps that one for files dropped
  /// from other apps. A touch scrolls; its long press opens the menu.
  function startDrag(down, row, c, f) {
    if (down.button !== 0 || down.pointerType === "touch") return;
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

  function baseRow(all) {
    const only = all.length === 1 && all[0].current && all[0].empty && !firstLine(all[0].description);
    const text = data.truncated ? `Showing the newest ${all.length} changes above ${data.base}`
      : only ? `Nothing above ${data.base} yet` : data.base;
    return el("div", "jjc-base", text);
  }

  function section(label, open, name, onToggle) {
    const h = button("git-section jjc-sec", null, name, onToggle);
    h.setAttribute("aria-expanded", String(open));
    h.append(el("span", "jjc-chev"), el("span", null, label));
    return h;
  }

  function lanes(list) {
    host.append(section("Workspaces", lanesOpen, "lanes", () => {
      lanesOpen = !lanesOpen;
      paint();
    }));
    if (!lanesOpen) return;
    for (const l of list) {
      const v = laneView(l);
      const row = el("div", `jjc-lane${v.quiet ? " quiet" : ""}`);
      const words = el("div", "jjc-lane-words");
      const name = el("span", "jjc-lane-name", l.name);
      name.title = l.root;
      words.append(name, el("span", "jjc-lane-sub", l.subject && !v.quiet ? `${v.text} · ${l.subject}` : v.text));
      row.append(words);
      if (v.conflict) row.append(el("span", "jjc-badge conflict", "conflict"));
      if (v.land) {
        const land = button("jjc-btn", "Land", `l:${l.name}`, async () => {
          land.disabled = true;
          await landWorkspace(l.root, ctx.conn());
          ctx.poke();
          if (key === projectKey()) load(undefined);
        }, `Land ${l.name} on ${v.target}`);
        land.setAttribute("aria-label", `Land ${l.name} on ${v.target}`);
        row.append(land);
      }
      host.append(row);
    }
  }

  function ops(list) {
    host.append(section("Operations", opsOpen, "ops", () => {
      opsOpen = !opsOpen;
      paint();
    }));
    if (!opsOpen) return;
    list.slice(0, opsOpen === "all" ? undefined : OPS_SHOWN).forEach((o, i) => {
      const row = el("div", `jjc-op${o.snapshot ? " quiet" : ""}`);
      const text = el("span", "jjc-op-text", opText(o));
      text.title = o.description;
      row.append(text);
      if (o.workspace && o.workspace !== data.workspace) row.append(el("span", "jjc-op-ws", o.workspace));
      row.append(el("span", "gdate", relDate(opSeconds(o))));
      if (i === 0) row.append(button("jjc-btn", "Undo", "op-undo", undo, "Undo this operation"));
      host.append(row);
    });
    if (opsOpen !== "all" && list.length > OPS_SHOWN) {
      host.append(button("jjc-btn jjc-all", `Show ${list.length - OPS_SHOWN} more`, "ops-all", () => {
        opsOpen = "all";
        paint();
      }));
    }
  }

  return {
    el: host,
    update,
    undo,
    /// The rows of the view's ⋯ menu.
    menu(ev, btn) {
      showMenuBelow(ev, btn, [
        { label: "New change", run: () => act({ op: "new" }, { quiet: true }) },
        { label: "Undo last operation", run: undo },
        { label: "Redo", run: redo },
      ]);
    },
  };
}

/// Choose some of a change's files, and maybe describe them. Resolves
/// `{files, message}` or null. `leaveOne`: not all of them.
function pickFiles({ title, body, files, message, confirmLabel, leaveOne = false }) {
  return new Promise((resolve) => {
    const overlay = el("div", "modal-overlay confirm-overlay");
    const panel = el("div", "modal confirm-modal");
    panel.append(el("h2", "modal-title", title));
    if (body) panel.append(el("p", "confirm-body", body));
    let text = null;
    if (message) {
      text = document.createElement("input");
      text.type = "text";
      text.className = "prompt-input";
      text.placeholder = message;
      text.setAttribute("aria-label", message);
      panel.append(text);
    }
    const list = el("div", "jjc-pick");
    const boxes = files.map((f) => {
      const lab = el("label", "jjc-pick-row");
      const cb = document.createElement("input");
      cb.type = "checkbox";
      lab.append(cb, el("span", null, f.path));
      list.append(lab);
      return cb;
    });
    panel.append(list);
    const actions = el("div", "modal-actions");
    const cancel = el("button", "modal-btn", "Cancel");
    const ok = el("button", "modal-btn primary", confirmLabel);
    actions.append(cancel, ok);
    panel.append(actions);
    overlay.append(panel);
    const chosen = () => files.filter((_, i) => boxes[i].checked).map((f) => f.path);
    const check = () => {
      const n = chosen().length;
      ok.disabled = !n || (leaveOne && n === files.length);
      ok.title = leaveOne && n === files.length ? "Leave at least one file behind" : "";
    };
    let release = null;
    const finish = (v) => {
      document.removeEventListener("keydown", onKey, true);
      release?.();
      overlay.remove();
      resolve(v);
    };
    const answer = () => ({ files: chosen(), message: text?.value.trim() ?? "" });
    const onKey = (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        finish(null);
      } else if (e.key === "Enter" && e.target !== cancel) {
        e.preventDefault();
        if (!ok.disabled) finish(answer());
      }
    };
    list.addEventListener("change", check);
    cancel.addEventListener("click", () => finish(null));
    ok.addEventListener("click", () => finish(answer()));
    overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) finish(null); });
    document.addEventListener("keydown", onKey, true);
    document.body.append(overlay);
    release = asDialog(overlay, panel);
    check();
    (text ?? boxes[0])?.focus();
  });
}
