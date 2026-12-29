// The branch sheet on the iPhone (design/iphone/project.html D;
// design/plans/iphone-redesign.md §3 "Project D", PJ4): the project
// header's branch capsule opens it (mobileProject.js setBranchHandler, which
// imports this on the first tap) at the medium detent, so the project stays
// in view above it; drag up for large.
//
// What's listed and said is mobileBranchModel.js's; this module draws it on
// F6's sheet and runs the desktop branch menu's commands (titlebar.js
// buildBranchMenu), with its data (git_branches) and its rules:
//   - a row switches to its branch (git_checkout; a remote one makes a local
//     tracking branch), closes the sheet and says so; the current one just
//     closes it. A worktree the app follows as a project opens that project;
//     one it doesn't opens the session of the agent working there
//     (ctx.openSession), or is greyed with the reason — never a git_checkout
//     git refuses for a branch another worktree holds.
//   - git refusing for local changes offers Stash & switch (git_stash_push,
//     untracked included, then the switch again), as the desktop's dialog
//     does; under jj, which has no stash, the refusal is just shown.
//   - + is New branch (New bookmark under jj): a second sheet with the name,
//     checked as you type (validateBranchName), then git_branch_create with
//     checkout, under the same dirty-tree rule.
// After each command the status service is poked; its next git://status
// repaints the header's capsule. Failures land as toasts. The keyboard
// opens only when you tap a field. Nothing here approves, stops or deletes
// an agent.
import { el, mkBtn } from "./dom.js";
import { canWrite, snapAccess } from "./gitSnapshot.js";
import { invoke, listen } from "./tauri.js";
import { toast } from "./toast.js";
import { anchorsSnapshot, gitReadout, connKey } from "./anchors.js";
import { agentCards } from "./agentStore.js";
import { anchorOfCard } from "./agentModel.js";
import { replaceTop } from "./mobileNav.js";
import { kitIcon } from "./mobileIcons.js";
import { sheet as sheetOpen } from "./mobileSheet.js";
import {
  sheetModel, validateBranchName, dirtyRefusal, switchedToast, createdToast, newBranchTitle,
} from "./mobileBranchModel.js";

// The last status snapshot per repo root (git://status), heard from import:
// the current branch's ↑ ↓ when git_branches doesn't know them.
const snaps = new Map();
listen("git://status", (e) => {
  const { root, snapshot } = e.payload ?? {};
  if (root) snaps.set(root, snapshot ?? null);
});

const icon = (name, cls = "m-br-ic") => {
  const s = el("span", cls);
  s.innerHTML = kitIcon(name);
  s.setAttribute("aria-hidden", "true");
  return s;
};

/// Open the branch sheet for the project in `env` (`{ anchor, route, ctx }`)
/// from the capsule `button`.
export function openBranchSheet(button, env) {
  const { anchor: a, ctx } = env ?? {};
  if (!a) return null;
  const path = a.path;
  const conn = a.connection ?? null;
  const snap = () => snaps.get(path) ?? null;
  const vcs = () => (snap()?.vcs === "jj" ? "jj" : "git");
  const writable = () => canWrite(snapAccess(snap())); // else the list is only read
  let branches = null; // git_branches' answer, once it's in
  let query = "";
  let busy = null;

  const openSheet = (opts) => {
    try {
      return ctx?.sheet ? ctx.sheet(opts) : sheetOpen(opts);
    } catch {
      return sheetOpen(opts);
    }
  };
  const poke = () => invoke("git_status_poke", { root: path, conn }).catch(() => {});

  /// What the model reads, now.
  const facts = () => {
    const s = snap();
    const anchors = anchorsSnapshot().anchors ?? [];
    return {
      root: path,
      branch: s?.branch ?? gitReadout(a.id)?.branch ?? null,
      ahead: s?.ahead ?? 0,
      behind: s?.behind ?? 0,
      branches: branches ?? { local: [], remote: [] },
      children: anchors.filter((x) => x.parentId === a.id).map((x) => ({ id: x.id, path: x.path, branch: gitReadout(x.id)?.branch ?? null })),
      cards: (agentCards() ?? []).filter((c) => c.where?.path && anchorOfCard(c, anchors, connKey)?.id === a.id),
      query,
    };
  };

  // --- the sheet ------------------------------------------------------------------------
  const wrap = el("div", "m-br");
  const field = el("label", "m-br-field");
  const filter = el("input", "m-br-filter");
  filter.type = "search";
  filter.placeholder = "Filter branches";
  filter.setAttribute("aria-label", "Filter branches");
  for (const [k, v] of [["autocapitalize", "off"], ["autocorrect", "off"], ["spellcheck", "false"], ["enterkeyhint", "go"]]) filter.setAttribute(k, v);
  field.append(icon("search"), filter);
  const lists = el("div", "m-br-lists");
  wrap.append(field, lists);

  const h = openSheet({
    title: "Branch",
    label: "Branches and worktrees",
    detent: "medium",
    detents: ["medium", "large"],
    toolbar: "close",
    action: writable() ? { icon: "plus", label: newBranchTitle(vcs()), onSelect: () => newBranch() } : undefined,
    content: (body) => body.append(wrap),
  });
  h.el.classList.add("m-br-sheet");

  filter.addEventListener("input", () => {
    query = filter.value;
    paint();
  });
  filter.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    // The top match, as the desktop's Enter: type, Return, done.
    e.preventDefault();
    lists.querySelector(".m-br-row:not([aria-current]):not([aria-disabled])")?.click();
  });

  let sig = "";
  function paint() {
    if (!h.open) return;
    // jj or git may be learned after the sheet opened (the status event).
    h.el.querySelector(".m-sheet-btn.action")?.setAttribute("aria-label", newBranchTitle(vcs()));
    const m = sheetModel(facts());
    const s = JSON.stringify([m, busy, branches == null]);
    if (s === sig) return;
    sig = s;
    const kids = [];
    const group = (id, title, rows) => {
      if (!rows.length) return;
      const head = el("h3", "m-br-group", title);
      head.id = `m-br-g-${id}`;
      const list = el("div", "m-br-list");
      list.setAttribute("role", "group");
      list.setAttribute("aria-labelledby", head.id);
      list.dataset.group = id;
      for (const r of rows) list.append(rowEl(r));
      kids.push(head, list);
    };
    group("worktrees", "Worktrees", m.worktrees);
    group("branches", "Branches", m.branches);
    group("remotes", "Remote branches", m.remotes);
    if (m.more) kids.push(el("p", "m-br-note", `${m.more} more remote branches — type to filter`));
    if (m.empty && branches != null) kids.push(el("p", "m-br-note", m.empty));
    if (branches == null) kids.push(el("p", "m-br-note", "Reading branches…"));
    lists.replaceChildren(...kids);
  }

  function rowEl(r) {
    const b = mkBtn("", `m-br-row${r.current ? " cur" : ""}`, () => pick(r));
    b.dataset.name = r.name;
    b.dataset.kind = r.kind;
    b.setAttribute("aria-label", r.label);
    if (r.current) b.setAttribute("aria-current", "true");
    if (r.disabled) b.setAttribute("aria-disabled", "true");
    if (busy === r.name) b.setAttribute("aria-busy", "true");
    const lead = el("span", "m-br-lead");
    lead.append(icon("branch"));
    const body = el("span", "m-br-body");
    const meta = el("span", "m-br-meta");
    const parts = [];
    if (r.state) {
      const st = el("span", `m-state ${r.state.tone}`);
      st.append(el("i", `m-glyph ${r.state.glyph}`), r.state.word);
      parts.push(st);
    }
    for (const t of r.meta) parts.push(el("span", "m-br-mt", t));
    parts.forEach((p, i) => {
      if (i) meta.append(el("span", "m-br-sep", "·"));
      meta.append(p);
    });
    body.append(el("span", "m-br-title", r.name), meta);
    const kids = [lead, body];
    if (r.current) kids.push(icon("check", "m-br-check"));
    for (const k of kids) k.setAttribute("aria-hidden", "true");
    b.replaceChildren(...kids);
    return b;
  }

  // --- the commands -----------------------------------------------------------------------

  /// Run a switch (or a create); a refusal for local changes offers the
  /// stash first, as the desktop does. Resolves true when it switched.
  async function attempt(name, run, okText) {
    try {
      await run();
      toast(okText, "ok");
      return true;
    } catch (err) {
      const msg = String(err);
      if (dirtyRefusal(msg, vcs())) return stashAndRetry(name, msg, run);
      toast(msg, "err");
      return false;
    } finally {
      poke();
    }
  }

  /// Stash & switch, behind its own sheet that says why.
  function stashAndRetry(name, msg, retry) {
    let go = false;
    const ask = openSheet({
      title: `Can't switch to ${name}`,
      detent: "medium",
      content: (b) => {
        const box = el("div", "m-br-confirm");
        const yes = mkBtn("Stash & switch", "m-br-yes", () => {
          go = true;
          ask.close();
        });
        const no = mkBtn("Cancel", "m-br-no", () => ask.close());
        box.append(el("p", "m-br-why", msg.trim()), yes, no);
        b.append(box);
      },
    });
    return ask.closed.then(async () => {
      if (!go) return false;
      try {
        await invoke("git_stash_push", { path, message: `auto-stash before switching to ${name}`, includeUntracked: true, conn });
        await retry();
        toast(`Stashed changes and switched to ${name}`, "ok");
        return true;
      } catch (e) {
        toast(e, "err");
        return false;
      } finally {
        poke();
      }
    });
  }

  async function pick(r) {
    if (busy) return;
    if (r.current) return h.close();
    // Not followed, nothing to open there: git would refuse; the row says why.
    if (r.disabled) return;
    // A worktree the app follows is a project of its own: open it.
    if (r.anchorId) {
      h.close();
      return ctx.setNav(replaceTop(ctx.nav, { id: r.anchorId, seg: undefined }));
    }
    // One it doesn't follow, with an agent at work in it: that agent's session.
    if (r.kind === "worktree" && r.open) {
      h.close();
      return ctx.openSession(r.open);
    }
    if (r.kind === "worktree" || !writable()) return;
    busy = r.name;
    paint();
    const ok = await attempt(r.name, () => invoke("git_checkout", { path, branch: r.name, conn }), switchedToast(r.name, vcs()));
    busy = null;
    if (ok) h.close();
    else paint();
  }

  /// New branch, pushed over the list: the name, checked as you type.
  function newBranch() {
    const have = (branches?.local ?? []).map((b) => b.name);
    const from = facts().branch;
    const form = el("div", "m-br-new");
    const box = el("label", "m-br-field");
    const input = el("input", "m-br-name");
    input.type = "text";
    input.placeholder = "Branch name";
    input.setAttribute("aria-label", vcs() === "jj" ? "Bookmark name" : "Branch name");
    for (const [k, v] of [["autocapitalize", "off"], ["autocorrect", "off"], ["spellcheck", "false"], ["enterkeyhint", "done"]]) input.setAttribute(k, v);
    box.append(icon("branch"), input);
    const err = el("p", "m-br-err");
    err.id = "m-br-err";
    err.setAttribute("aria-live", "polite");
    input.setAttribute("aria-describedby", err.id);
    const hint = el("p", "m-br-hint", vcs() === "jj"
      ? "A bookmark on the working change."
      : `Starts from ${from ?? "HEAD"} and switches to it. Your changes come along.`);
    form.append(box, err, hint);
    let shown = false;
    const check = () => {
      const why = validateBranchName(input.value, have);
      err.textContent = shown || input.value ? why ?? "" : "";
      input.setAttribute("aria-invalid", String(!!why && (shown || !!input.value)));
      return why;
    };
    input.addEventListener("input", () => {
      nb.setDirty(!!input.value.trim());
      check();
    });
    const create = async () => {
      shown = true;
      if (check()) return false;
      const name = input.value.trim();
      const ok = await attempt(name, () => invoke("git_branch_create", { path, name, checkout: true, conn }), createdToast(name, vcs()));
      if (ok) h.close();
      return ok ? undefined : false;
    };
    input.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      nb.el.querySelector(".m-sheet-btn.done")?.click();
    });
    const nb = openSheet({
      title: newBranchTitle(vcs()),
      subtitle: from && vcs() !== "jj" ? `from ${from}` : null,
      detent: "medium",
      toolbar: "done-cancel",
      doneLabel: "Create",
      onDone: create,
      content: (b) => b.append(form),
    });
    nb.el.classList.add("m-br-sheet");
  }

  // --- the data ----------------------------------------------------------------------------
  paint();
  invoke("git_branches", { path, conn })
    .catch(() => null) // not a repo / git unavailable: the empty state
    .then((br) => {
      branches = br && typeof br === "object" ? { local: br.local ?? [], remote: br.remote ?? [] } : { local: [], remote: [] };
      paint();
    });
  const off = listen("git://status", (e) => {
    if (e.payload?.root === path) setTimeout(paint, 0);
  });
  h.closed.then(() => {
    Promise.resolve(off).then((fn) => typeof fn === "function" && fn()).catch(() => {});
  });
  return h;
}
