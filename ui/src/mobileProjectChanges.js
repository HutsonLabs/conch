// A project's Changes segment on the iPhone (design/iphone/project.html C;
// design/plans/iphone-redesign.md §3 "Project C", PJ3). The project screen
// (mobileProject.js) imports this the first time Changes shows and calls
// renderSegment(body, env) with env `{ route, anchor, ctx, setSeg }`.
//
// What's drawn and said is mobileChangesModel.js's; this module draws it
// and runs the git commands the drawer runs (tree.js, titlebar.js): the
// upstream line and the one branch button (Q12: Sync → git_pull, merging
// when there are local commits too as pullGuard.js does, then git_push;
// Push N → git_push), Staged then Unstaged, and per row:
//   - a tap opens the file's diff in today's editor (tree.js showFileDiff);
//   - a swipe to the left reveals the row's actions (Stage, or Unstage;
//     Discard); a full swipe runs the first (Q13, initSwipeToStage's
//     numbers);
//   - a long press offers the same actions as a menu;
//   - VoiceOver reaches the actions as the row's own buttons;
//   - Discard always asks first, on a sheet, and only then runs
//     git_discard (or, untracked, fs_trash, which on a server deletes).
// After each command the status service is poked; the git://status
// snapshot it sends repaints the lists (and the segment's count).
// Nothing here approves, stops or deletes an agent.
import { el, mkBtn } from "./dom.js";
import { invoke, listen } from "./tauri.js";
import { toast } from "./toast.js";
import { hostName } from "./remoteUi.js";
import { snapAccess, needsBookmark } from "./gitSnapshot.js";
import { accessCard } from "./changesModel.js";
import { kitIcon } from "./mobileIcons.js";
import { menu as sheetMenu, sheet as sheetOpen } from "./mobileSheet.js";
import {
  ACTION_W, SWIPE, upstreamModel, branchAction, changeGroups, rowLabel, rowActions, swipeMove, swipeEnd, discardCopy,
} from "./mobileChangesModel.js";

const LONG_PRESS_MS = 500;

// The last snapshot per repo root (git://status), heard from import.
const snaps = new Map();
const subs = new Set();
listen("git://status", (e) => {
  const { root, snapshot } = e.payload ?? {};
  if (!root) return;
  snaps.set(root, snapshot ?? null);
  for (const fn of subs) fn(root);
});

const icon = (name, cls = "m-ch-ic") => {
  const s = el("span", cls);
  s.innerHTML = kitIcon(name);
  s.setAttribute("aria-hidden", "true");
  return s;
};

/// A unified diff as lines: the hunk heads, what was added and removed
/// (a sign and a tint, never the tint alone), and the context; wrapped.
function diffView(text, r) {
  const box = el("div", "m-ch-diff");
  const lines = text.split("\n");
  let body = false;
  for (const line of lines) {
    if (!body) {
      if (!line.startsWith("@@")) continue;
      body = true;
    }
    if (line === "") continue;
    const kind = line.startsWith("@@") ? "hunk" : line[0] === "+" ? "add" : line[0] === "-" ? "del" : line[0] === "\\" ? "note" : "ctx";
    box.append(el("div", `m-ch-dl ${kind}`, line));
  }
  if (!box.children.length) {
    box.append(el("p", "m-ch-dnone", r.untracked ? "An untracked file: git has nothing to compare it with." : "No differences to show."));
  }
  return box;
}

/// Draw the Changes segment into `body` (mobileProject.js registerSegment).
export function renderSegment(body, env) {
  const { anchor: a, ctx } = env;
  const root = a.path;
  const conn = a.connection ?? null;
  const server = conn ? hostName(conn) : "";
  let snap = snaps.get(root) ?? null;
  let alive = true;

  const wrap = el("div", "m-ch");
  const up = el("section", "m-ch-up");
  const groups = el("div", "m-ch-groups");
  const none = el("p", "m-ch-none");
  // A plain git repo, or a jj one whose host has no jj, is only read.
  const why = el("p", "m-ch-none");
  why.hidden = true;
  wrap.append(up, why, groups, none);
  body.append(wrap);

  const poke = () => invoke("git_status_poke", { root, conn }).catch(() => {});
  const vcs = () => (snap?.vcs === "jj" ? "jj" : "git");
  const access = () => snapAccess(snap);

  // --- the branch against its upstream, and the one button ----------------------------
  let upSig = "";
  let busy = false;
  const paintUp = () => {
    const u = upstreamModel(snap);
    const act = branchAction(snap);
    const sig = JSON.stringify([u, act, busy]);
    if (sig === upSig) return;
    upSig = sig;
    up.hidden = !u;
    if (!u) return up.replaceChildren();
    const list = el("div", "m-ch-uplist");
    const row = el("div", "m-ch-uprow");
    row.setAttribute("role", "img");
    row.setAttribute("aria-label", u.label);
    const lead = el("span", "m-ch-uplead");
    lead.append(icon("branch", "m-ch-tile"));
    const b = el("span", "m-ch-upbody");
    const meta = el("span", "m-ch-upmeta", u.meta);
    if (u.upstream) meta.append(" ", el("span", "m-ch-upname", u.upstream));
    b.append(el("span", "m-ch-upt", u.branch), meta);
    const trail = el("span", "m-ch-ab");
    for (const c of u.counts) trail.append(el("span", "", c.text));
    for (const x of [lead, b, trail]) x.setAttribute("aria-hidden", "true");
    row.append(lead, b, trail);
    list.append(row);
    if (act) {
      const sync = el("div", "m-ch-sync");
      const btn = mkBtn("", "m-ch-branch", () => runBranch(act));
      btn.dataset.kind = act.kind;
      btn.setAttribute("aria-label", act.label);
      btn.append(icon(act.icon), el("span", "", act.title));
      btn.disabled = busy;
      if (busy) btn.setAttribute("aria-busy", "true");
      const note = el("small", "m-ch-note", act.note);
      note.setAttribute("aria-hidden", "true");
      sync.append(btn, note);
      list.append(sync);
    }
    up.replaceChildren(list);
  };

  async function runBranch(act) {
    if (busy) return;
    busy = true;
    paintUp();
    try {
      for (const step of act.steps) {
        if (step.cmd === "git_pull") {
          const out = await invoke("git_pull", { path: root, ...(step.merge ? { merge: true } : {}), conn });
          if (act.steps.length === 1) toast(String(out ?? "").split("\n")[0] || "Pulled", "ok");
        } else {
          const res = await invoke("git_push", { path: root, conn });
          toast(res?.fallback ? `Branch protected — pushed to ${res.branch}` : "Pushed to origin", "ok");
        }
      }
    } catch (e) {
      // Verbatim (rejected push, a merge conflict, auth), as the drawer does.
      // A jj change with no bookmark is named on the Mac's push for now.
      toast(needsBookmark(e) ? "This work has no branch yet. Name one from the Changes drawer." : e, "err");
    } finally {
      busy = false;
      if (alive) paintUp();
      poke();
    }
  }

  // --- Staged, Unstaged ----------------------------------------------------------------
  const sections = new Map(); // group id -> { el, head, count, bulk, list, rows: Map }
  const section = (g) => {
    let s = sections.get(g.id);
    if (s) return s;
    const secEl = el("section", "m-ch-sec");
    secEl.dataset.group = g.id;
    const head = el("h2", "m-ch-sh");
    const title = el("span", "m-ch-st");
    const count = el("span", "m-ch-count");
    const bulk = mkBtn("", "m-ch-bulk m-slop", () => runBulk(s.group?.bulk));
    head.append(title, count, bulk);
    const list = el("div", "m-ch-list");
    list.setAttribute("role", "list");
    secEl.append(head, list);
    s = { el: secEl, title, count, bulk, list, rows: new Map(), group: g };
    sections.set(g.id, s);
    return s;
  };

  async function runBulk(bulk) {
    if (!bulk) return;
    try {
      await invoke(bulk.id === "stage-all" ? "git_stage" : "git_unstage", { path: root, file: ".", conn });
    } catch (e) {
      toast(e, "err");
    }
    poke();
  }

  const paintGroups = () => {
    const gs = changeGroups(snap);
    const want = new Set(gs.map((g) => g.id));
    for (const [id, s] of sections) if (!want.has(id)) {
      s.el.remove();
      sections.delete(id);
    }
    gs.forEach((g, i) => {
      const s = section(g);
      s.group = g;
      s.title.textContent = g.title;
      s.count.textContent = String(g.count);
      s.bulk.hidden = !g.bulk;
      if (g.bulk) s.bulk.textContent = g.bulk.label;
      paintRows(s, g.rows);
      if (groups.children[i] !== s.el) groups.insertBefore(s.el, groups.children[i] ?? null);
    });
    const empty = !gs.length;
    none.hidden = !empty;
    const card = accessCard(access(), { remote: true });
    why.hidden = !card;
    why.textContent = card ? [`${card.title}.`, card.body, card.command].filter(Boolean).join(" ") : "";
    none.textContent = !snap ? "Reading the changes…" : snap.error ? String(snap.error) : "No changes. The working tree matches the last commit.";
    wrap.classList.toggle("empty", empty);
  };

  const paintRows = (s, rows) => {
    const keep = new Set();
    rows.forEach((r, i) => {
      let node = s.rows.get(r.key);
      if (!node) {
        node = rowNode();
        s.rows.set(r.key, node);
      }
      node.update(r);
      keep.add(r.key);
      if (s.list.children[i] !== node.el) s.list.insertBefore(node.el, s.list.children[i] ?? null);
    });
    for (const [k, node] of s.rows) if (!keep.has(k)) {
      node.el.remove();
      s.rows.delete(k);
    }
  };

  // --- one row: the front (a button that opens the diff) over its actions ------------------
  let openRow = null; // the row resting open, if any
  const rowNode = () => {
    const item = el("div", "m-ch-row");
    item.setAttribute("role", "listitem");
    const acts = el("div", "m-ch-acts");
    const front = el("button", "m-ch-main");
    front.type = "button";
    item.append(acts, front);
    let r = null;
    let sig = "";
    let actSig = "";

    const setX = (x, animate) => {
      front.classList.toggle("m-ch-moving", !animate);
      front.style.transform = x ? `translateX(${x}px)` : "";
    };
    const close = () => {
      item.classList.remove("open");
      setX(0, true);
      if (openRow === node) openRow = null;
    };
    const reveal = () => {
      if (openRow && openRow !== node) openRow.close();
      openRow = node;
      item.classList.add("open");
      setX(-acts.children.length * ACTION_W, true);
    };

    // The swipe: pointer events, sideways only (touch-action: pan-y keeps
    // the vertical scroll the browser's).
    let g = null;
    let swallow = false;
    let press = 0;
    front.addEventListener("pointerdown", (e) => {
      if (e.button > 0) return;
      swallow = false; // a long press whose click never came (iOS) is over
      if (openRow && openRow !== node) openRow.close();
      g = { id: e.pointerId, x: e.clientX, y: e.clientY, base: item.classList.contains("open") ? -acts.children.length * ACTION_W : 0, on: false, dx: 0 };
      clearTimeout(press);
      press = setTimeout(() => {
        if (g && !g.on) {
          g = null;
          swallow = true;
          longPress();
        }
      }, LONG_PRESS_MS);
    });
    front.addEventListener("pointermove", (e) => {
      if (!g || e.pointerId !== g.id) return;
      const dx = e.clientX - g.x;
      const dy = e.clientY - g.y;
      if (!g.on) {
        const m = swipeMove({ dx, dy });
        if (m === "wait") return;
        clearTimeout(press);
        if (m === "cancel" || !acts.children.length) return (g = null);
        g.on = true;
        try {
          front.setPointerCapture(e.pointerId);
        } catch {}
      }
      e.preventDefault();
      g.dx = Math.max(-SWIPE.max, Math.min(0, g.base + dx));
      setX(g.dx, false);
    });
    const end = (e) => {
      clearTimeout(press);
      if (!g || e.pointerId !== g.id) return;
      const { on, dx } = g;
      g = null;
      if (!on) return;
      swallow = true;
      const where = e.type === "pointercancel" ? "reset" : swipeEnd(dx);
      if (where === "run") {
        close();
        const first = rowActions(r, { access: access() })[0];
        if (first) runAction(first, r, item);
      } else if (where === "reveal") reveal();
      else close();
    };
    front.addEventListener("pointerup", end);
    front.addEventListener("pointercancel", end);
    front.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (swallow) return;
      clearTimeout(press);
      g = null;
      longPress();
    });
    front.addEventListener("click", (e) => {
      if (swallow) {
        swallow = false;
        e.preventDefault();
        return;
      }
      // A tap on a row resting open closes it rather than opening the diff.
      if (item.classList.contains("open")) return close();
      if (openRow) openRow.close();
      openDiff(r);
    });

    const longPress = () => {
      const list = rowActions(r, { access: access() });
      if (!list.length) return;
      const entries = list.map((x) => ({
        label: x.title, icon: x.id === "stage" ? "plus" : x.id === "unstage" ? "remove" : "xmark-circle",
        ...(x.destructive ? { role: "destructive" } : {}),
        onSelect: () => runAction(x, r, item),
      }));
      openMenu(item, entries, { label: r.name });
    };

    const node = {
      el: item,
      close,
      update(next) {
        r = next;
        front.setAttribute("aria-label", rowLabel(r));
        item.dataset.path = r.path;
        item.dataset.staged = String(r.staged);
        const s = JSON.stringify([r.name, r.dir, r.status, r.plus, r.minus, r.note]);
        if (s !== sig) {
          sig = s;
          const lead = el("span", "m-ch-lead");
          const gs = el("span", `m-ch-gs ${r.status.tone}`, r.status.letter);
          lead.append(gs);
          const b = el("span", "m-ch-rb");
          const meta = el("span", "m-ch-meta");
          if (r.dir) meta.append(el("span", "m-ch-path", r.dir));
          if (r.plus || r.minus) {
            const d = el("span", "m-ch-delta");
            if (r.plus) d.append(el("span", "p", r.plus));
            if (r.plus && r.minus) d.append(" ");
            if (r.minus) d.append(el("span", "m", r.minus));
            meta.append(d);
          }
          if (r.note) meta.append(el("span", "m-ch-word", r.note));
          if (r.conflicted) meta.append(el("span", "m-ch-word conflict", "conflicted"));
          b.append(el("span", "m-ch-rt", r.name), meta);
          const trail = icon("chevron-right", "m-ch-trail");
          for (const x of [lead, b]) x.setAttribute("aria-hidden", "true");
          front.replaceChildren(lead, b, trail);
        }
        const list = rowActions(r, { access: access() });
        const as = JSON.stringify(list);
        if (as !== actSig) {
          actSig = as;
          acts.replaceChildren(...list.map((x) => {
            const btn = mkBtn("", `m-ch-act ${x.id}`, (e) => {
              e.stopPropagation();
              close();
              runAction(x, r, item);
            });
            btn.dataset.act = x.id;
            btn.setAttribute("aria-label", x.label);
            btn.append(icon(x.id === "stage" ? "plus" : x.id === "unstage" ? "remove" : "xmark-circle"), el("span", "", x.title));
            return btn;
          }));
          item.style.setProperty("--m-ch-acts", String(list.length));
        }
      },
    };
    return node;
  };

  async function runAction(x, r, item) {
    if (x.id === "discard") return askDiscard(r, item);
    item.setAttribute("aria-busy", "true");
    try {
      await invoke(x.cmd, { path: root, file: r.path, conn });
    } catch (e) {
      toast(e, "err");
    }
    item.removeAttribute("aria-busy");
    poke();
  }

  /// Discard asks first (Q13), on a sheet that says what it does; only its
  /// destructive button runs the command.
  function askDiscard(r, item) {
    const copy = discardCopy(r, { server, vcs: vcs() });
    let go = false;
    const h = openSheet({
      title: copy.title,
      detent: "medium",
      content: (b) => {
        const box = el("div", "m-ch-confirm");
        const yes = mkBtn(copy.confirm, "m-ch-yes", () => {
          go = true;
          h?.close();
        });
        const no = mkBtn("Cancel", "m-ch-no", () => h?.close());
        box.append(el("p", "m-ch-why", copy.body), yes, no);
        b.append(box);
      },
    });
    const done = h?.closed ?? Promise.resolve();
    done.then(async () => {
      if (!go) return;
      item.setAttribute("aria-busy", "true");
      try {
        if (r.untracked) await invoke("fs_trash", { path: `${root.replace(/\/+$/, "")}/${r.path.replace(/\/+$/, "")}`, conn });
        else await invoke("git_discard", { path: root, file: r.path, conn });
      } catch (e) {
        toast(e, "err");
      }
      item.removeAttribute("aria-busy");
      poke();
    });
  }

  const openSheet = (opts) => {
    try {
      return ctx.sheet ? ctx.sheet(opts) : sheetOpen(opts);
    } catch {
      return sheetOpen(opts);
    }
  };
  const openMenu = (anchorEl, entries, o) => {
    try {
      return ctx.menu ? ctx.menu(anchorEl, entries, o) : sheetMenu(anchorEl, entries, o);
    } catch {
      return sheetMenu(anchorEl, entries, o);
    }
  };

  /// A tap: the file's diff (the index against HEAD when staged, the
  /// worktree against the index otherwise), unified and wrapped, on a large
  /// sheet over this screen; closing it comes back here.
  async function openDiff(r) {
    if (!r || r.path.endsWith("/")) return;
    let text;
    try {
      text = await invoke("git_file_diff", { path: root, file: r.path, staged: r.staged, conn });
    } catch (e) {
      return toast(e, "err");
    }
    if (!alive) return;
    openSheet({
      title: r.name,
      subtitle: [r.dir, r.staged ? "staged" : "unstaged"].filter(Boolean).join(" · "),
      detent: "large",
      content: (b) => b.append(diffView(String(text ?? ""), r)),
    });
  }

  // --- paint ------------------------------------------------------------------------------
  const paint = () => {
    if (!alive) return;
    paintUp();
    paintGroups();
  };
  const onSnap = (r) => {
    if (r !== root) return;
    snap = snaps.get(root) ?? null;
    paint();
  };
  subs.add(onSnap);
  paint();
  // The snapshot may have come before this module did: the watch (tree.js
  // holds it on the active project) sends its last one again.
  if (!snap) {
    invoke("git_status_watch", { root, conn })
      .then((s) => {
        if (alive && !snaps.has(root) && s && typeof s === "object") {
          snaps.set(root, s);
          onSnap(root);
        }
      })
      .catch(() => {});
  }
  const outside = (e) => {
    if (openRow && !openRow.el.contains(e.target)) openRow.close();
  };
  document.addEventListener("pointerdown", outside, true);

  return () => {
    alive = false;
    subs.delete(onSnap);
    document.removeEventListener("pointerdown", outside, true);
  };
}
