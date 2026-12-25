// The project screen (design/iphone/project.html A; design/plans/
// iphone-redesign.md §3 "Project", PJ1): pushed from Projects, Now or
// Search. The large title is the project's name; under it the branch capsule
// (↑ / ↓ against its upstream) and the server with its health; then one
// segmented control, Sessions · Files · Changes (remembered per project on
// this device); and at the bottom, in the thumb zone on every segment, New
// shell (glass) and New agent (the one primary, Q11). The words, the order
// and the numbers are mobileProjectModel.js's; this module only draws them.
//
// Sessions: the agents first, in the session order (the terminal's tabs, as
// the session bar orders them), then the agents no tab here shows, then the
// shells. A row is one button whose label is the sentence VoiceOver reads; a
// tap opens the session (ctx.openSession), where you answer in the agent's
// own TUI. Nothing here approves, stops or deletes an agent.
//
// Seams for the slices that build on this screen:
//
//   registerSegment(id, { render(body, env) })
//       The Files (PJ2) and Changes (PJ3) segments. `env` is `{ route,
//       anchor, ctx, setSeg(id) }`; render fills `body` and may return a
//       cleanup. Until a segment is registered it shows a placeholder that
//       opens today's Files / Changes drawer. A slice registers from its own
//       module — ui/src/mobileProjectFiles.js, ui/src/mobileProjectChanges.js
//       (SEGMENT_MODULES below) — which this screen imports the first time
//       that segment shows, so neither slice edits this file. A module may
//       also just `export function renderSegment(body, env)`.
//
//   setBranchHandler(fn)
//       The branch capsule's tap, fn(button, { anchor, route, ctx }) (PJ4's
//       branch sheet). Until one is set it opens today's #branch-menu under
//       the capsule.
//
// The old panel (mobileUi.js `ctx.legacy.panel`) still draws a project's
// route that says so: `pane: "editor"` from Search (a file opened there) or
// `legacy: true` (the panel, with the drawer when a placeholder segment
// opened it, and a file opened from that), until PJ2 / PJ3 bring their own.
import { el, mkBtn } from "./dom.js";
import { listen } from "./tauri.js";
import { toast } from "./toast.js";
import { showMenu } from "./menu.js";
import { copyText } from "./clipboard.js";
import { anchorsSnapshot, activeAnchor, setActiveAnchor, gitReadout, connKey } from "./anchors.js";
import { remoteStatus, hostName } from "./remoteUi.js";
import { tabStates, tabSession, newTab } from "./terminals.js";
import { myInstallId } from "./shellPersist.js";
import { parseHolder } from "./hostLayout.js";
import { endSessions } from "./mobileEndSession.js";
import { watchStrips } from "./tabstrip.js";
import { tabLook } from "./panels.js";
import { mergeTabs, refOf } from "./mobileTabs.js";
import { tabNames, storeGet, storeSet, STORE_KEYS } from "./mobileStore.js";
import { replaceTop, goTo, current } from "./mobileNav.js";
import { sessionRef } from "./mobileRouter.js";
import { agentCards, onAgentCards, agentDemand } from "./agentStore.js";
import { cardsOfAnchor } from "./agentModel.js";
import { KIT_ICONS, ICONS } from "./mobileIcons.js";
import {
  resolveSeg, rememberSeg, headerModel, segmentsModel, sessionRows, rowLabel, bottomActions,
} from "./mobileProjectModel.js";

// How often the rows are read again while the screen is up: a tab's title
// animates, a command starts and ends.
const PAINT_MS = 1_200;

// --- what the screen reads, heard from import ------------------------------------

// The terminal's strip as last rendered (tabstrip.js watchStrips): the
// active project's tabs, in the strip's order.
let term = { strip: null, list: [], active: null };
const subs = new Set();
const poke = () => {
  for (const fn of subs) fn();
};
watchStrips((strip, list, active) => {
  if (strip.paneId !== "terminal-pane") return;
  term = { strip, list: list ?? [], active: active ?? null };
  poke();
});

// The last git status per repo root (git://status, the active root's watch,
// tree.js): the branch against its upstream, and the changes.
const snaps = new Map();
listen("git://status", (e) => {
  const { root, snapshot } = e.payload ?? {};
  if (!root) return;
  snaps.set(root, snapshot ?? null);
  poke();
});

// --- seams ------------------------------------------------------------------------

const segments = new Map();
/// Register the renderer for segment `id` ("files", "changes"):
/// `{ render(body, env) → cleanup? }`. The last registration wins.
export function registerSegment(id, spec) {
  if (typeof spec?.render !== "function") throw new TypeError(`registerSegment(${id}): render(body, env) is required`);
  segments.set(id, spec);
  poke();
}
/// The renderer registered for `id`, or null.
export const segmentFor = (id) => segments.get(id) ?? null;

/// Where each later segment's own module lives. Imported the first time its
/// segment shows; a module that isn't there yet leaves the placeholder.
export const SEGMENT_MODULES = {
  files: "./mobileProjectFiles.js",
  changes: "./mobileProjectChanges.js",
};
const loading = new Map();
function loadSegment(id) {
  if (segments.has(id) || !SEGMENT_MODULES[id]) return Promise.resolve(segments.get(id) ?? null);
  if (!loading.has(id)) {
    loading.set(id, import(SEGMENT_MODULES[id])
      .then((m) => {
        if (!segments.has(id) && typeof m?.renderSegment === "function") registerSegment(id, { render: m.renderSegment });
        return segments.get(id) ?? null;
      })
      .catch(() => null));
  }
  return loading.get(id);
}

let branchHandler = null;
/// The branch capsule's tap: fn(button, { anchor, route, ctx }). Null puts
/// today's branch menu back.
export function setBranchHandler(fn) {
  branchHandler = typeof fn === "function" ? fn : null;
}
const branchSheet = import("./mobileBranchSheet.js"); setBranchHandler((btn, env) => branchSheet.then((m) => m.openBranchSheet(btn, env))); // PJ4's branch sheet

// --- the model's inputs -------------------------------------------------------------

const baseName = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop() || p;
/// A tab's look, as the phone's strip reads it (mobileUi.js `look`): a shell
/// titled by Claude Code is Claude Code.
const look = (owner, it) =>
  tabLook(owner, owner === "term" && !it.agent && /^claude( code)?\b/i.test(it.title ?? "") ? { ...it, agent: "claude" } : it);

const anchorFor = (id) => anchorsSnapshot().anchors.find((a) => a.id === id) ?? null;

/// What a row's ✕ ends (mobileEndSession.js).
const target = (t) => ({ ...t, other: !!t.session && parseHolder(t.session)?.install !== myInstallId() });

/// The project's sessions: its tabs here (with the agent card each shows),
/// and its agent cards no tab here shows.
function rowsFor(a, branch) {
  const conn = a.connection ?? null;
  const key = conn ? connKey(conn) : "";
  // A card knows its project (agentStore.js `anchorId`); one that doesn't
  // is placed here the same way.
  const mine = cardsOfAnchor(agentCards(), a.id, anchorsSnapshot().anchors, connKey);
  // The strip lists the active project's tabs; another project's aren't here.
  const here = activeAnchor()?.id === a.id;
  const merged = here ? mergeTabs({ term, order: [], names: tabNames(), look }) : { tabs: [] };
  const states = tabStates();
  const byTid = new Map(term.list.map((it) => [it.id, it]));
  const taken = new Set();
  const tabs = merged.tabs.map((t) => {
    const it = byTid.get(t.id);
    // A pane's card names it by the pane's key (terminals.js persistentPanes).
    const card = it?.key != null ? mine.find((c) => c.tab?.termId === it.key) ?? null : null;
    if (card) taken.add(card);
    const state = states.get(t.id) ?? null;
    const end = target({ session: tabSession(t.id), tid: t.id, title: t.title, agent: t.agent ?? state?.agent ?? card?.agent ?? null, status: card?.status ?? null });
    return { ref: t.ref, title: t.title, agent: t.agent, state, card, end };
  });
  // A background agent has no shell to end: no ✕.
  const loose = mine.filter((c) => !taken.has(c) && !(here && c.tab?.live)).map((c) => (c.session && !c.background
    ? { ...c, end: target({ session: c.session, tid: null, title: c.agent || c.name || "agent", agent: c.agent ?? null, status: c.status ?? null }) }
    : c));
  return sessionRows({
    tabs, cards: loose, nowMs: Date.now(), branch,
    session: (ref) => (conn ? sessionRef(key, a.id, ref) : ref),
  });
}

/// The header's inputs: the branch (the live status, else the last
/// readout), ↑ / ↓, the changes, the server and its state.
function projectFacts(a) {
  const snap = snaps.get(a.path) ?? null;
  const branch = snap?.branch ?? gitReadout(a.id)?.branch ?? null;
  const paths = new Set((snap?.entries ?? []).map((e) => e.path));
  const conn = a.connection ?? null;
  return {
    name: baseName(a.path),
    branch,
    ahead: snap?.ahead ?? 0,
    behind: snap?.behind ?? 0,
    changes: paths.size,
    server: conn ? hostName(conn) : "",
    serverState: conn ? remoteStatus.get(conn) ?? null : null,
  };
}

// --- the view ----------------------------------------------------------------------

let drawn = 0; // how many times the screen was drawn: the last one is live
let liveCleanup = null;

/// The project's name, for Back's label and the inline title.
export function projectTitle(route) {
  const a = anchorFor(route?.id);
  return a ? baseName(a.path) : "Project";
}

/// ⋯ at the top right: the project's own few things. Drawn by the screen,
/// over the router's bar (whose ⋯ belongs to the old panel's tab in front).
function moreButton(a, ctx) {
  const more = glassBtn("ellipsis", "More", (e) => {
    const conn = a.connection ?? null;
    const { agents, shells } = rowsFor(a, null);
    const ends = [...agents, ...shells].map((r) => r.end).filter(Boolean);
    const closeAll = () => endSessions(ends, { conn, project: baseName(a.path) });
    const entries = [
      { label: "Copy path", run: async () => (await copyText(a.path)) && toast("Path copied", "ok") },
      ...(conn ? [{ label: `Server: ${hostName(conn)}`, run: () => ctx.setNav(goTo(ctx.nav, { view: "settingsServer", key: connKey(conn) })) }] : []),
      ...(ends.length ? ["-", { label: "Close all sessions", role: "destructive", danger: true, onSelect: closeAll, run: closeAll }] : []),
    ];
    try {
      ctx.menu(e.currentTarget, entries);
    } catch {
      const r = e.currentTarget.getBoundingClientRect();
      showMenu(Math.max(8, r.right - 240), r.bottom + 6, entries);
    }
  });
  more.classList.add("m-pj-more");
  return more;
}

/// The old panel draws the route: one marked `legacy` (the drawer and what
/// was opened from it), or a file opened from Search (`pane: "editor"`,
/// pushed from Search). A project reopened from Projects is this screen,
/// whatever pane the old panel was last on.
const isLegacy = (route) => !!route?.legacy || (route?.pane === "editor" && !!route?.from);

/// Draw the project at `route` into `screen` (mobileRouter.js registerView).
export function renderProject(screen, route, ctx) {
  const me = ++drawn;
  const a = anchorFor(route.id);
  if (!a) return undefined;
  if (isLegacy(route)) return legacyPanel(route, ctx, me);
  // Its terminals, tree and git follow the active project (main.js); this
  // can redraw the screen from inside this call, and that inner draw is the
  // screen then.
  if (activeAnchor()?.id !== a.id) setActiveAnchor(a.id);
  if (me !== drawn) return () => liveCleanup?.();

  const seg = resolveSeg(route.seg, (storeGet(STORE_KEYS.projectSeg) ?? {})[a.id]);
  storeSet(STORE_KEYS.projectSeg, rememberSeg(storeGet(STORE_KEYS.projectSeg), a.id, seg));
  document.body.dataset.mpj = seg;
  agentDemand("mobileProject", true);

  const root = el("div", "m-pj");
  const title = el("h1", "m-pj-title");
  const head = el("div", "m-pj-head");
  const branch = mkBtn("", "m-pj-branch m-slop", (e) => {
    e.stopPropagation();
    openBranch(branch, { anchor: a, route, ctx });
  });
  const server = el("span", "m-pj-server");
  head.append(branch, server);

  const segWrap = el("div", "m-pj-segs");
  const segBar = el("div", "m-pj-seg");
  segBar.setAttribute("role", "tablist");
  segBar.setAttribute("aria-label", "Sessions, Files, Changes");
  const segBtns = new Map();
  for (const s of segmentsModel({ seg })) {
    const b = mkBtn("", "m-slop", () => setSeg(s.id));
    b.dataset.seg = s.id;
    b.setAttribute("role", "tab");
    b.id = `m-pj-tab-${s.id}`;
    segBtns.set(s.id, b);
    segBar.append(b);
  }
  // A hardware keyboard's (and VoiceOver's) arrows move between segments.
  segBar.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const ids = [...segBtns.keys()];
    const next = ids[(ids.indexOf(seg) + step + ids.length) % ids.length];
    setSeg(next);
  });
  segWrap.append(segBar);

  const body = el("div", "m-pj-body");
  body.setAttribute("role", "tabpanel");
  body.setAttribute("aria-labelledby", `m-pj-tab-${seg}`);
  body.dataset.seg = seg;

  const actions = el("div", "m-pj-actions");
  for (const act of bottomActions()) {
    const b = mkBtn("", `m-pj-act ${act.primary ? "primary" : "m-glass"}`, () => (act.id === "agent" ? newAgent(ctx, a) : newShell(ctx, a)));
    b.dataset.act = act.id;
    const ic = el("span", "m-pj-ic");
    ic.innerHTML = KIT_ICONS[act.icon] ?? "";
    ic.setAttribute("aria-hidden", "true");
    b.append(ic, act.title);
    actions.append(b);
  }

  root.append(title, head, segWrap, body);
  // The floating controls ride above the scroll edges, so they go in the
  // frame (#m-app) beside the router's bar, not in the scrolling screen.
  const more = moreButton(a, ctx);
  const frame = document.getElementById("m-app") ?? screen;
  screen.append(root);
  frame.append(actions, more);

  function setSeg(id) {
    if (id === seg) return;
    storeSet(STORE_KEYS.projectSeg, rememberSeg(storeGet(STORE_KEYS.projectSeg), a.id, id));
    ctx.setNav(replaceTop(ctx.nav, { seg: id }));
  }

  // The Sessions rows, kept by ref so a repaint doesn't rebuild them.
  let lists = null;
  let segCleanup = null;
  if (seg === "sessions") {
    lists = { agents: section("Agents"), shells: section("Shells") };
    const none = el("p", "m-pj-none", "No sessions yet. Start a shell or an agent below.");
    body.append(lists.agents.el, lists.shells.el, none);
  } else {
    const fill = (spec) => {
      if (me !== drawn || body.dataset.filled) return;
      body.dataset.filled = "1";
      body.replaceChildren();
      if (spec) {
        try {
          const out = spec.render(body, { route: { ...route, seg }, anchor: a, ctx, setSeg });
          if (typeof out === "function") segCleanup = out;
        } catch (e) {
          console.error(e);
        }
      } else placeholder(body, seg, ctx);
    };
    const spec = segmentFor(seg);
    if (spec) fill(spec);
    else loadSegment(seg).then(fill);
  }

  let headSig = "";
  const paintHead = (h, segs) => {
    title.textContent = h.title;
    if (h.branch) {
      branch.hidden = false;
      const ic = el("span", "m-pj-bic");
      ic.innerHTML = KIT_ICONS.branch;
      const chev = el("span", "m-pj-chev");
      chev.innerHTML = KIT_ICONS["chevron-down"];
      const ab = h.branch.ab ? el("span", "m-pj-ab", h.branch.ab) : null;
      for (const x of [ic, chev, ab]) x?.setAttribute("aria-hidden", "true");
      branch.replaceChildren(...[ic, el("span", "m-pj-bname", h.branch.name), ab, chev].filter(Boolean));
      branch.setAttribute("aria-label", h.branch.label);
    } else {
      branch.hidden = true;
    }
    const dot = el("i", `m-glyph ${h.server.glyph}`);
    dot.setAttribute("aria-hidden", "true");
    server.replaceChildren(dot, el("span", "m-pj-sname", h.server.name),
      ...(h.server.word ? [el("span", `m-state ${h.server.tone} m-pj-sword`, h.server.word)] : []));
    server.setAttribute("role", "img");
    server.setAttribute("aria-label", h.server.label);
    server.hidden = !h.server.name;
    for (const s of segs) {
      const b = segBtns.get(s.id);
      const kids = [el("span", "m-pj-segt", s.title)];
      if (s.badge) {
        const n = el(s.badge.kind === "waiting" ? "b" : "span", s.badge.kind === "waiting" ? "m-pj-badge" : "m-pj-n", String(s.badge.n));
        n.setAttribute("aria-hidden", "true");
        kids.push(n);
      }
      b.replaceChildren(...kids);
      b.setAttribute("aria-selected", String(s.selected));
      b.setAttribute("aria-label", s.label);
      b.tabIndex = s.selected ? 0 : -1;
    }
  };

  const paint = () => {
    if (me !== drawn) return;
    const f = projectFacts(a);
    const h = headerModel(f);
    const rows = rowsFor(a, f.branch);
    const segs = segmentsModel({ seg, waiting: rows.waiting, changes: f.changes });
    // Only what changed is redrawn: VoiceOver's cursor stays where it is.
    const sig = JSON.stringify([h, segs]);
    if (sig !== headSig) {
      headSig = sig;
      paintHead(h, segs);
    }
    if (lists) {
      lists.agents.paint(rows.agents, ctx, a);
      lists.shells.paint(rows.shells, ctx, a);
      body.classList.toggle("empty", !rows.agents.length && !rows.shells.length);
    }
  };

  subs.add(paint);
  const offCards = onAgentCards(() => paint());
  const offRemote = remoteStatus.subscribe?.(() => paint());
  const onGit = () => paint();
  window.addEventListener("anchors-git", onGit);
  const timer = setInterval(paint, PAINT_MS);
  paint();

  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    actions.remove();
    more.remove();
    subs.delete(paint);
    offCards?.();
    if (typeof offRemote === "function") offRemote();
    window.removeEventListener("anchors-git", onGit);
    clearInterval(timer);
    agentDemand("mobileProject", false);
    if (me === drawn) delete document.body.dataset.mpj;
    if (liveCleanup === cleanup) liveCleanup = null;
    try {
      segCleanup?.();
    } catch (e) {
      console.error(e);
    }
  };
  liveCleanup = cleanup;
  return cleanup;
}

/// A titled section of rows (Agents, Shells), hidden while it has none.
function section(name) {
  const s = el("section", "m-pj-sec");
  const h = el("h2", "m-pj-sh");
  const t = el("span", "", name);
  const n = el("span", "m-pj-count");
  h.append(t, n);
  const list = el("div", "m-pj-list");
  s.append(h, list);
  const have = new Map();
  return {
    el: s,
    paint(rows, ctx, a) {
      s.hidden = !rows.length;
      n.textContent = String(rows.length);
      const want = [];
      rows.forEach((r, i) => {
        const key = `${r.ref ?? `#${i}`}`;
        let b = have.get(key);
        if (!b) {
          b = rowItem(ctx, a);
          have.set(key, b);
        }
        b._row = r;
        paintRow(b.firstChild, r);
        b.lastChild.hidden = !r.end;
        b.lastChild.setAttribute("aria-label", `Close ${r.name}`);
        want.push(b);
      });
      const keep = new Set(want);
      for (const [k, b] of have) if (!keep.has(b)) {
        b.remove();
        have.delete(k);
      }
      want.forEach((b, i) => {
        if (list.children[i] !== b) list.insertBefore(b, list.children[i] ?? null);
      });
    },
  };
}

/// A row and its ✕ (Close session, after one question).
function rowItem(ctx, a) {
  const item = el("div", "m-pj-item");
  const end = mkBtn("", "m-pj-end", () => item._row?.end && endSessions([item._row.end], { conn: a.connection ?? null, project: baseName(a.path) }));
  end.innerHTML = KIT_ICONS.xmark;
  item.append(mkBtn("", "m-pj-row", () => open(ctx, item._row)), end);
  return item;
}

/// One row: the lead (the state's shape, or a shell's glyph), the body
/// (title; the word and the branch; the last line), the time.
function paintRow(b, r) {
  const sig = JSON.stringify([r.name, r.cwd, r.state?.kind, r.state?.word, r.line, r.branch, r.worktree, r.time, r.quote]);
  b.setAttribute("aria-label", rowLabel(r));
  b.dataset.kind = r.kind;
  b.dataset.state = r.state?.kind ?? "";
  if (b.dataset.sig === sig) return;
  b.dataset.sig = sig;
  const lead = el("span", "m-pj-lead");
  lead.setAttribute("aria-hidden", "true");
  if (r.kind === "agent") lead.append(el("i", `m-glyph lg ${r.state.glyph}`));
  else {
    const ic = el("span", "m-pj-ic");
    ic.innerHTML = KIT_ICONS.terminal;
    lead.append(ic);
  }
  const bodyEl = el("span", "m-pj-rb");
  bodyEl.setAttribute("aria-hidden", "true");
  const t = el("span", "m-pj-rt", r.name);
  if (r.kind === "shell" && r.cwd) t.append(" ", el("span", "m-pj-cwd", r.cwd));
  const meta = el("span", "m-pj-meta");
  if (r.kind === "agent") {
    meta.append(el("span", `m-state ${r.state.tone}`, r.state.word));
    if (r.branch) {
      meta.append(el("span", "m-pj-sep", "·"));
      const br = el("span", "m-pj-br");
      if (r.worktree) {
        const g = el("span", "m-pj-wt");
        g.innerHTML = KIT_ICONS.branch;
        br.append(g);
      }
      br.append(el("span", "m-pj-bn", r.branch));
      meta.append(br);
    }
  } else if (r.running) {
    const st = el("span", `m-state ${r.state.tone}`);
    st.append(el("i", `m-glyph ${r.state.glyph}`), r.state.word);
    meta.append(st);
  } else {
    meta.append(r.state.word);
  }
  const kids = [t, meta];
  if (r.line) kids.push(el("span", `m-pj-line${r.quote ? " quote" : ""}`, r.line));
  bodyEl.append(...kids);
  const parts = [lead, bodyEl];
  if (r.time) {
    const trail = el("span", "m-pj-trail");
    trail.setAttribute("aria-hidden", "true");
    trail.append(el("time", "", r.time));
    parts.push(trail);
  }
  b.classList.toggle("tall", !!r.line || r.kind === "agent");
  b.replaceChildren(...parts);
}

function open(ctx, r) {
  if (!r) return;
  ctx.openSession(r.ref);
}

// --- the actions ---------------------------------------------------------------------

/// The tab a new one brings to the front: the first in the strip that
/// wasn't there before, else the active one.
function waitForNewTab(before, ms = 4000) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const check = () => {
      const fresh = term.list.find((t) => !before.has(t.id));
      if (fresh) return resolve(fresh.id);
      if (performance.now() - t0 > ms) return resolve(null);
      setTimeout(check, 60);
    };
    check();
  });
}

/// Open the tab `tid`'s session (the session screen).
function openTab(ctx, a, tid) {
  if (tid == null || !a.connection) return;
  ctx.openSession(sessionRef(connKey(a.connection), a.id, refOf("term", tid)));
}

/// New shell: a new terminal tab in the project's directory on its server,
/// opened as its session.
async function newShell(ctx, a) {
  if (activeAnchor()?.id !== a.id) setActiveAnchor(a.id);
  const before = new Set(term.list.map((t) => t.id));
  const tab = await newTab(null);
  openTab(ctx, a, tab?.tid ?? (await waitForNewTab(before)));
}

/// New agent: the agent's own TUI in a new shell in the project's directory
/// (agentTab.js, ⌥⌘T's path: Claude Code by default), opened as its session.
async function newAgent(ctx, a) {
  if (activeAnchor()?.id !== a.id) setActiveAnchor(a.id);
  const before = new Set(term.list.map((t) => t.id));
  const started = import("./agentTab.js").then((m) => m.newAgentTab());
  const tid = await waitForNewTab(before);
  openTab(ctx, a, tid);
  await started;
}

// --- the branch capsule ----------------------------------------------------------------

function openBranch(btn, env) {
  if (branchHandler) return branchHandler(btn, env);
  // Today's branch menu (titlebar.js), placed under the capsule once open.
  document.getElementById("status-git")?.click();
  const t0 = performance.now();
  const place = () => {
    const m = document.getElementById("branch-menu");
    if (m?.classList.contains("open")) {
      const r = btn.getBoundingClientRect();
      const mr = m.getBoundingClientRect();
      m.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - mr.width - 8))}px`;
      m.style.top = `${r.bottom + 8}px`;
      return;
    }
    if (performance.now() - t0 < 1500) requestAnimationFrame(place);
  };
  requestAnimationFrame(place);
}

// --- Files and Changes until their slices land ------------------------------------------

const PLACEHOLDER = {
  files: { title: "Files", text: "Browse and open the project's files.", action: "Open Files", view: "files" },
  changes: { title: "Changes", text: "Stage, commit, pull and push.", action: "Open Changes", view: "git" },
};

/// A segment nothing has registered yet: a card that opens today's drawer.
function placeholder(body, seg, ctx) {
  const p = PLACEHOLDER[seg];
  if (!p) return;
  const card = el("div", "m-pj-ph");
  const go = mkBtn(p.action, "m-pj-phbtn", () => {
    drawerWanted = p.view;
    ctx.setNav(replaceTop(ctx.nav, { legacy: true }));
  });
  card.append(el("p", "", p.text), go);
  body.append(card);
}

// The drawer view a placeholder asked for, opened once by the next draw.
let drawerWanted = null;

/// The old panel for a route that asks for it (`legacy`, or a file in front),
/// with the drawer open when a placeholder asked; closing that drawer comes
/// back to this screen, opening a file from it stays in the panel.
function legacyPanel(route, ctx, me) {
  delete document.body.dataset.mpj;
  const want = drawerWanted;
  ctx.legacy.panel(route);
  // Bringing the project forward can draw again from inside the call: that
  // draw opens the drawer, and is the screen.
  if (me !== drawn) return undefined;
  drawerWanted = null;
  if (!want) return undefined;
  // The name capsule opens the drawer (mobileUi.js); then its view.
  document.getElementById("status-path")?.click();
  const isGit = document.getElementById("sidebar")?.dataset.view === "git";
  if (want === "git" && !isGit) document.getElementById("git-toggle")?.click();
  if (want === "files" && isGit) document.getElementById("files-view")?.click();
  let t = 0;
  const watch = new MutationObserver(() => {
    if (document.body.dataset.mdrawer) return;
    clearTimeout(t);
    // A file opened from the drawer closes it on its way to the editor (a
    // new draw, which ends this one): wait for that before deciding the
    // drawer was simply closed.
    t = setTimeout(() => {
      if (me !== drawn || document.body.dataset.mdrawer) return;
      if (current(ctx.nav)?.view === "project" && !isLegacyEditor(ctx)) ctx.setNav(replaceTop(ctx.nav, { legacy: undefined }));
    }, 350);
  });
  watch.observe(document.body, { attributes: true, attributeFilter: ["data-mdrawer"] });
  return () => {
    watch.disconnect();
    clearTimeout(t);
  };
}

/// Is the route on top the old panel's editor (a file came forward)?
function isLegacyEditor(ctx) {
  const top = current(ctx.nav);
  return top?.view === "project" && top.pane === "editor";
}

function glassBtn(icon, label, run) {
  const b = mkBtn("", "m-gc m-glass", (e) => {
    e.stopPropagation(); // the menus they open close on a click at the window
    run(e);
  });
  b.innerHTML = KIT_ICONS[icon] ?? ICONS[icon] ?? "";
  b.setAttribute("aria-label", label);
  return b;
}
