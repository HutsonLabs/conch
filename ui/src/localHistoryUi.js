// The file timeline (⌘⌥Y, improvement #6): every version of the file in front
// that its host's local history kept (hut_core::history: each save, each
// change on disk, each agent turn that touched it), grouped by day. Pick a
// version and it is compared with the buffer; Space (or ⇧-click) pins a
// second version to compare against instead. Restore puts the whole picked
// version back, a hunk's button only that hunk.
//
// A restore is an edit to the live buffer — one undoable change, saved at
// once — announced by a `history_record` so the host records that save as
// a restore (and records nothing if the save never lands), so the timeline
// shows it as one and it can itself be undone from here. Remote
// files ask their own host, through the same commands (remote is not a
// lesser mode). The pure half is localHistory.js.
import { invoke } from "./tauri.js";
import { div, el } from "./dom.js";
import { asDialog } from "./a11y.js";
import { renderHunkDiff } from "./diff.js";
import { parseUnifiedDiff } from "./gitHunks.js";
import { toast } from "./toast.js";
import { historyTarget } from "./editor.js";
import { hostName } from "./remoteUi.js";
import {
  unifiedDiff, revertHunk, groupByDay, entryTitle, entryMeta, badge, clock, firstPick, megabytes, restoreLanded,
} from "./localHistory.js";

let closeTimeline = null; // non-null exactly while the timeline is up

/// ⌘⌥Y: open the timeline for the editor's file, or close it.
export function toggleFileHistory() {
  if (closeTimeline) closeTimeline();
  else openFileHistory();
}

export async function openFileHistory() {
  if (closeTimeline) return;
  const target = historyTarget();
  if (!target) {
    toast("Open a text file in the editor to see its history", "info");
    return;
  }
  const name = target.path.slice(target.path.lastIndexOf("/") + 1);
  const where = target.conn ? hostName(target.conn) : "this Mac";

  const overlay = div("modal-overlay");
  const panel = div("modal lh-modal");
  panel.tabIndex = -1;
  const head = div("lh-head");
  head.append(el("h2", "modal-title", `History — ${name}`), el("span", "lh-where", where));
  const list = div("lh-list");
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "Versions");
  const cmpHead = div("lh-cmp-head");
  const body = div("lh-diff");
  const right = div("lh-right");
  right.append(cmpHead, body);
  const foot = div("lh-foot");
  const usage = el("span", "lh-usage", "");
  foot.append(usage, el("span", "lh-keys", "↑↓ pick · Space compare against · ↩ restore · Esc close"));
  panel.append(head, list, right, foot);
  overlay.appendChild(panel);

  // --- state ---
  let entries = [];
  let sel = -1; // index into entries; -1 = the buffer ("Current")
  let pin = -1; // the compare side; -1 = the buffer
  let seq = 0; // drops a stale compare when the pick moves on mid-read
  const texts = new Map(); // hash -> text, for this sitting
  const blob = async (hash) => {
    if (!texts.has(hash)) texts.set(hash, await invoke("history_read", { hash, conn: target.conn }));
    return texts.get(hash);
  };

  async function load() {
    let r;
    try {
      r = await invoke("history_list", { path: target.path, conn: target.conn });
    } catch (e) {
      entries = [];
      usage.textContent = `history unavailable: ${e}`;
      return;
    }
    entries = r?.entries ?? [];
    // Where the store is: the host's answer (an install not moved yet still
    // has ~/.term-hut), home shown as ~.
    const dir = (r?.dir || "~/.conch/history").replace(/^\/(?:Users|home)\/[^/]+(?=\/)/, "~").replace(/\/?$/, "/");
    const store = target.conn ? `${dir} on ${where}` : dir;
    usage.textContent = `retention ${r?.days ?? 30} days · ${megabytes(r?.bytes)} of ${megabytes(r?.cap)} · ${store}`;
  }

  function paintList() {
    list.textContent = "";
    const row = (i, title, meta, kind) => {
      const r = div(`lh-ev ${kind}`);
      r.setAttribute("role", "option");
      r.setAttribute("aria-selected", String(i === sel));
      if (i === sel) r.classList.add("on");
      if (i === pin && i >= 0) r.classList.add("pinned");
      r.append(el("i", "lh-dot"), el("span", "lh-title", title), el("small", "lh-meta", meta));
      r.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        if (ev.shiftKey) togglePin(i);
        else pick(i);
      });
      return r;
    };
    list.appendChild(row(-1, "current", "the buffer, as it is now", "cur"));
    if (!entries.length) {
      list.appendChild(div("lh-empty",
        "No versions yet. Every save, change on disk and agent edit is kept from now on."));
      return;
    }
    let i = 0;
    for (const g of groupByDay(entries)) {
      list.appendChild(div("lh-day", g.label));
      for (const e of g.entries) {
        list.appendChild(row(i, entryTitle(e, entries), entryMeta(e), e.origin));
        i++;
      }
    }
    list.querySelector(".lh-ev.on")?.scrollIntoView({ block: "nearest" });
  }

  async function paintCompare() {
    const mine = ++seq;
    const from = entries[sel] ?? null;
    const to = entries[pin] ?? null;
    cmpHead.textContent = "";
    cmpHead.append(
      el("span", "", "Compare "), el("span", "lh-badge from", badge(from)),
      el("span", "", " → "), el("span", "lh-badge to", badge(to)),
      el("span", "lh-sp"),
    );
    if (!from) {
      body.textContent = "";
      body.appendChild(div("lh-note", "Pick a version to compare it with the file as it is now."));
      return;
    }
    const restore = el("button", "modal-btn primary", `Restore ${clock(from.ts)} version`);
    restore.addEventListener("click", () => restoreWhole());
    cmpHead.appendChild(restore);
    let a, b;
    try {
      a = await blob(from.hash);
      b = to ? await blob(to.hash) : target.text();
    } catch (e) {
      if (mine !== seq) return;
      body.textContent = "";
      body.appendChild(div("lh-note err", `Couldn't read that version: ${e}`));
      return;
    }
    if (mine !== seq) return;
    if (b == null) {
      body.textContent = "";
      body.appendChild(div("lh-note", "The file is no longer in front in the editor."));
      return;
    }
    renderHunkDiff(body, unifiedDiff(a, b, { name }), {
      actions: [{
        label: "Restore hunk",
        title: `Put this part of the ${clock(from.ts)} version back into the file`,
        run: (patch) => restoreHunk(patch),
      }],
    });
  }

  const paint = () => {
    paintList();
    paintCompare();
  };

  function pick(i) {
    sel = Math.max(-1, Math.min(entries.length - 1, i));
    paint();
  }

  function togglePin(i) {
    pin = i < 0 || pin === i ? -1 : i;
    paint();
  }

  /// Write `text` into the buffer as a restore of `from`: announced first
  /// (`history_record` records nothing itself — the host records the save
  /// that follows as the restore, and only if that save lands), then
  /// applied and saved, then the list re-read and checked for it.
  async function restore(text, from, what) {
    let announced = null;
    try {
      announced = await invoke("history_record", { path: target.path, contents: text, from: from.ts, conn: target.conn });
    } catch (e) {
      console.warn("history_record failed", e); // the restore itself still goes ahead
    }
    if (!(await target.apply(text))) {
      toast("The file is no longer in front in the editor — nothing was restored", "err");
      return;
    }
    const keep = entries[sel];
    await load();
    if (restoreLanded(entries, announced, from.ts)) {
      toast(`Restored ${what} — ⌘Z in the editor, or this timeline, undoes it`, "info");
    } else {
      toast(`Restored ${what} into the buffer, but it isn't saved yet — ⌘Z undoes it`, "info");
    }
    sel = keep ? entries.findIndex((e) => e.ts === keep.ts && e.hash === keep.hash) : -1;
    pin = -1;
    paint();
  }

  async function restoreWhole() {
    const from = entries[sel];
    if (!from) return;
    let text;
    try {
      text = await blob(from.hash);
    } catch (e) {
      toast(`Couldn't read that version: ${e}`, "err");
      return;
    }
    await restore(text, from, `the ${clock(from.ts)} version`);
  }

  async function restoreHunk(patch) {
    const from = entries[sel];
    const hunk = parseUnifiedDiff(patch)[0]?.hunks[0];
    const cur = target.text();
    const next = from && hunk && cur != null ? revertHunk(cur, hunk) : null;
    if (next == null) {
      toast("That hunk no longer matches the file — compare against current to restore it", "err");
      return;
    }
    await restore(next, from, `a hunk of the ${clock(from.ts)} version`);
  }

  const onKey = (e) => {
    const chord = e.metaKey && e.altKey && e.code === "KeyY";
    if (e.key === "Escape" || chord) {
      e.preventDefault();
      e.stopPropagation();
      closeTimeline();
      return;
    }
    if (e.target.closest?.("button") && (e.key === "Enter" || e.key === " ")) return; // the button's own
    const take = () => {
      e.preventDefault();
      e.stopPropagation();
    };
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      take();
      pick(sel + (e.key === "ArrowDown" ? 1 : -1));
    } else if (e.key === "Home" || e.key === "End") {
      take();
      pick(e.key === "Home" ? -1 : entries.length - 1);
    } else if (e.key === " ") {
      take();
      togglePin(sel);
    } else if (e.key === "Enter" && !e.metaKey && !e.ctrlKey) {
      take();
      restoreWhole();
    }
  };

  let release = null;
  closeTimeline = () => {
    document.removeEventListener("keydown", onKey, true);
    release?.();
    overlay.remove();
    closeTimeline = null;
  };
  overlay.addEventListener("mousedown", (e) => { if (e.target === overlay) closeTimeline(); });
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(overlay);
  release = asDialog(overlay, panel);
  panel.focus();

  await load();
  if (!closeTimeline) return; // closed while the list was read
  // Start on the newest version that differs from the buffer: comparing
  // the buffer with itself says nothing.
  let newestIsCurrent = false;
  if (entries.length) {
    try {
      newestIsCurrent = (await blob(entries[0].hash)) === target.text();
    } catch {
      /* unreadable: start on it anyway, the compare says why */
    }
  }
  sel = firstPick(entries, newestIsCurrent);
  paint();
}
