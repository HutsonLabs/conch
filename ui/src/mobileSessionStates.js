// The session screen's states (design/iphone/states.html B, C, F;
// design/plans/iphone-redesign.md §3 "Session", SES4): a session whose
// server is connecting, whose link dropped, or whose agent has ended says so
// in plain words over the terminal, and offers the one next step.
//
//   stages   (B) the server is connecting, or reconnecting through the
//            connect stages: connectStages.js foldStages' three (SSH, start
//            hut-server, attach), "Step 2 of 3", each stage as shape + word
//            + time, in a polite live region; Cancel goes back (Retry once a
//            stage failed). A first connect has no terminal yet: a still
//            skeleton stands in its place.
//   dropped  (C) the link went (reconnecting, or gave up): a glass banner
//            under the title says what's happening and what's safe, with
//            Retry now (Reconnect once it gave up); the terminal dims but
//            stays (scroll, select, copy), and typing waits — the keyboard
//            button is dimmed and says why.
//   ended    (F) the agent exited: the transcript stays, full strength and
//            read-only; the title reads "Ended · 9:27" (or "Ended" with no
//            time on record); New claude session (a new agent in the same
//            project, as Project's New agent starts one) and Review (what it
//            changed, ctx.openReview with its card's id).
//
// The pure part (phaseOf, the stage log, the three models: ui/test/
// mobileSessionStates.test.js) comes first; the DOM part draws it into the
// session screen's layer (mobileSession.js attachSession) and is loaded by
// mobileViewSession.js. Its rules are ui/mobile/session-states.css.
//
// Nothing here answers, stops or removes an agent: Retry and Reconnect
// reconnect the link (serverUi.js reconnectServer), New session starts one,
// Review opens the review.
import { stageRows, foldStages, foldStep, FOLDS } from "./connectStages.js";
import { stateOf } from "./mobileStates.js";

// --- the model (pure) ------------------------------------------------------------

/// The screen's state: `live`, `stages`, `dropped` or `ended`. `server` is
/// the session's remote status entry (remoteStatus.js), `card` its agent
/// card (agentStore.js), `seen` the stage log's walk for the server.
export function phaseOf({ server = null, card = null, seen = [] } = {}) {
  const st = server?.state ?? null;
  if (st === "connecting") return "stages";
  if (st === "reconnecting") return server.status ? "stages" : "dropped";
  // A connect that walked the stages and failed stays on them, failed.
  if (st === "disconnected") return seen?.length ? "stages" : "dropped";
  if (card && stateOf(card).kind === "ended") return "ended";
  return "live";
}

/// Does typing wait in this state? Everywhere but live: nothing you type is
/// lost into a dead socket, or a pane nothing listens to.
export const blocksInput = (phase) => phase !== "live";

/// What VoiceOver says for the dimmed keyboard button.
export const KBD_BLOCKED = "Show keyboard, unavailable until reconnected";

const WALKING = new Set(["connecting", "reconnecting"]);

/// The connect statuses each server reported, in order, with when each came
/// (`[{ id, at }]`), and when its link last went. Fed every remote status
/// entry (`note(key, entry, now)`). A walk starts over when a connect or
/// reconnect begins; a failed one is kept (its stages show where it
/// stopped); connected clears it.
export function createStageLog() {
  const walks = new Map(); // key -> [{ id, at }]
  const states = new Map(); // key -> the last state noted
  const lost = new Map(); // key -> when it stopped being connected
  return {
    note(key, entry, now = Date.now()) {
      if (!key || !entry) return;
      const prev = states.get(key) ?? null;
      const st = entry.state ?? null;
      states.set(key, st);
      if (st === "connected") {
        walks.delete(key);
        lost.delete(key);
        return;
      }
      if (prev === "connected" && st) lost.set(key, now);
      if (!WALKING.has(st)) return;
      if (!WALKING.has(prev)) walks.set(key, []);
      const walk = walks.get(key) ?? [];
      walks.set(key, walk);
      if (entry.status && !walk.some((s) => s.id === entry.status)) walk.push({ id: entry.status, at: now });
    },
    get: (key) => walks.get(key) ?? [],
    lostAt: (key) => lost.get(key) ?? null,
  };
}

/// "12 s ago", "3 min ago", "2 h ago", "just now" (under a second).
export function lostAgo(ms) {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 1) return "just now";
  if (s < 60) return `${s} s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  return `${Math.floor(m / 60)} h ago`;
}

const GLYPH = { done: "done", active: "working", pending: "pending", failed: "error" };
const SAYS = { active: "in progress", pending: "not started" };

/// A reconnect's folds as statuses: SSH, then the start with the install's.
const [SSH, INSTALL, START] = FOLDS;
const FOLD_OF = { ssh: SSH.of, start: [...INSTALL.of, ...START.of] };

const secs = (ms) => `${(Math.max(0, ms) / 1000).toFixed(1)} s`;

/// States B: `{ heading, sub, step, rows, failed, action }`, each row
/// `{ id, text, state, glyph, detail, time, label }` (`text` drawn, `label`
/// VoiceOver's sentence). `seen` is the
/// stage log's walk (`[{ id, at }]`), `name` the session's ("claude"),
/// `serverName` the server's, `host` its address (SSH's small type).
export function stagesModel({ server = null, seen = [], name = "", serverName = "", host = "" } = {}) {
  const ids = seen.map((s) => s.id);
  const failedOn = server?.state === "disconnected" ? server.error ?? { stage: "connect" } : null;
  // Nothing reported yet: the connect has begun, so SSH is under way.
  const walk = ids.length || failedOn ? ids : ["connecting"];
  const folds = foldStages(stageRows(walk, { error: failedOn }), { then: "attach" });
  const step = foldStep(folds);
  const failed = folds.some((f) => f.state === "failed");
  const firstAt = (id) => {
    const of = FOLD_OF[id] ?? [];
    const at = seen.filter((s) => of.includes(s.id)).map((s) => s.at);
    return at.length ? Math.min(...at) : null;
  };
  const rows = folds.map((f, i) => {
    let detail = f.detail;
    if (f.id === "ssh") detail = [host || null, f.state === "done" ? "this phone's key" : f.detail].filter(Boolean).join(" · ") || null;
    if (f.id === "attach" && f.state !== "done") detail = "Restore the scrollback, then go live";
    if (f.state === "failed") detail = failedOn?.detail || detail;
    let time = null;
    if (f.state === "done") {
      const from = firstAt(f.id);
      const next = folds[i + 1] ? firstAt(folds[i + 1].id) : null;
      if (from != null && next != null) time = secs(next - from);
    }
    const says = f.state === "done" ? (time ? `done in ${time}` : "done")
      : f.state === "failed" ? `failed${failedOn?.detail ? `: ${failedOn.detail}` : ""}`
      : SAYS[f.state];
    return { id: f.id, text: f.label, state: f.state, glyph: GLYPH[f.state] ?? "pending", detail, time, label: `${f.label}, ${says}` };
  });
  const reconnect = server?.state === "reconnecting";
  const heading = failed ? `Couldn't open ${name} on ${serverName}`
    : `${reconnect ? "Reconnecting" : "Opening"} ${name} on ${serverName}`;
  const sub = `Step ${step.step} of ${step.of} · ${failed ? "stopped" : "usually a couple of seconds"}`;
  return {
    heading, sub, step, failed,
    rows,
    action: failed ? { id: "retry", label: "Retry" } : { id: "cancel", label: "Cancel" },
  };
}

/// States C: the banner, `{ title, body, glyph, tone, action }`. `agent` is
/// the session's agent ("claude"), null for a shell; `lostAt` when the link
/// went (the stage log's), null when not on record.
export function droppedModel({ server = null, serverName = "", agent = null, lostAt = null, now = Date.now() } = {}) {
  const gaveUp = server?.state === "disconnected";
  const when = typeof lostAt === "number" ? `Lost ${lostAgo(now - lostAt)}` : null;
  if (gaveUp) {
    const cause = server?.error?.detail ?? null;
    const first = when ? `${when}${cause ? `: ${cause}` : ""}. ` : cause ? `${cause}. ` : "";
    return {
      title: `Can't reach ${serverName}`,
      body: `${first}Your scrollback is kept.`,
      glyph: "error", tone: "error",
      action: { id: "reconnect", label: "Reconnect" },
    };
  }
  const safe = agent ? `${agent} keeps working on ${serverName}` : `the shell keeps running on ${serverName}`;
  return {
    title: `Reconnecting to ${serverName}…`,
    body: `${when ? `${when}. ` : ""}Your scrollback is kept, and ${safe}.`,
    glyph: "working", tone: "working",
    action: { id: "retry", label: "Retry now" },
  };
}

/// States F: `{ state, titleLabel, why, primary, review }`. `card` is the
/// ended agent's card, `name` the session's, `project` its project's name.
export function endedModel({ card = null, name = "", project = "" } = {}) {
  const state = stateOf({ ...(card ?? {}), status: "ended" });
  const agent = card?.agent || name || "The agent";
  return {
    state,
    titleLabel: [`${name} in ${project}`, state.label].join(", "),
    why: `${agent} exited. This scrollback is read-only.`,
    // New agent starts Claude Code (agentTab.js newAgentTab).
    primary: "New claude session",
    review: card?.id ? { target: card.id, label: "Review what it changed" } : null,
  };
}

// --- the view (DOM) --------------------------------------------------------------
//
// Loaded only in a page (bun pins the model above without a DOM): the
// modules it draws with come in by a top-level await, so the hook is in
// place before mobileViewSession.js (which imports this) finishes loading.

// (A test's stand-in `document` isn't a page: a real one has HTMLElement.)
if (typeof document !== "undefined" && typeof HTMLElement !== "undefined" && typeof getComputedStyle === "function") {
  const [ses, dom, rui, sui, store, terms, router, tabs, icons, anchors, strips] = await Promise.all([
    import("./mobileSession.js"), import("./dom.js"), import("./remoteUi.js"), import("./serverUi.js"),
    import("./agentStore.js"), import("./terminals.js"), import("./mobileRouter.js"), import("./mobileTabs.js"),
    import("./mobileIcons.js"), import("./anchors.js"), import("./tabstrip.js"),
  ]);
  wire({ ses, dom, rui, sui, store, terms, router, tabs, icons, anchors, strips });
}

function wire({ ses, dom, rui, sui, store, terms, router, tabs, icons, anchors, strips }) {
  const { el, mkBtn } = dom;
  const { remoteStatus, hostName, connFromKey, connectProgress } = rui;
  const log = createStageLog();
  // Every server's walk, heard from load (the screen may open mid-connect).
  remoteStatus.subscribe((key, entry) => log.note(key, entry));

  // The terminal strip as last rendered: New session waits for its new tab.
  let termList = [];
  strips.watchStrips((strip, list) => {
    if (strip.paneId === "terminal-pane") termList = list ?? [];
  });

  // While a state blocks typing, the terminal never takes the caret, and the
  // keyboard button does nothing (it says why).
  let blocked = false;
  document.addEventListener("focusin", (e) => {
    if (blocked && e.target?.matches?.("#terminal-pane .xterm-helper-textarea")) e.target.blur();
  }, true);
  document.addEventListener("click", (e) => {
    if (!blocked || !e.target?.closest?.(".m-ses-kbd")) return;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);

  // The world's "Lost connection to …" toast would cover the session's
  // bottom controls; on the session screen the banner says it instead.
  const markToasts = () => {
    for (const t of document.querySelectorAll("#toasts .toast:not([data-msst-lost])")) {
      if (/^Lost connection to /.test(t.querySelector(".toast-text")?.textContent ?? "")) t.dataset.msstLost = "";
    }
  };
  // Watched where toasts live only (not the terminal's busy DOM).
  const toastsSeen = new MutationObserver(markToasts);
  const watchToasts = () => {
    const box = document.getElementById("toasts");
    if (!box) return false;
    toastsSeen.observe(box, { childList: true, subtree: true, characterData: true });
    markToasts();
    return true;
  };
  if (!watchToasts()) {
    const wait = new MutationObserver(() => watchToasts() && wait.disconnect());
    wait.observe(document.body, { childList: true });
  }

  const glyph = (name, lg = true) => {
    const g = el("i", `m-glyph ${lg ? "lg " : ""}${name}`);
    g.setAttribute("aria-hidden", "true");
    return g;
  };
  const icon = (name) => {
    const s = el("span", "m-sst-ic");
    s.setAttribute("aria-hidden", "true");
    s.innerHTML = icons.kitIcon(name);
    return s;
  };

  ses.attachSession(({ layer, route, session, ctx }) => {
    const s = router.sessionOf(route.ref);
    if (!s) return;
    const key = s.conn;
    const conn = connFromKey(key);
    const root = el("div", "m-sst");
    layer.append(root);
    const titleEl = document.querySelector(".m-ses .m-ses-title");
    const kbd = document.querySelector(".m-ses .m-ses-kbd");
    let word = null; // the ended title's own state, drawn in the capsule
    let titleLabel = null;
    const titleWatch = titleEl && new MutationObserver(() => {
      if (titleLabel && titleEl.getAttribute("aria-label") !== titleLabel) titleEl.setAttribute("aria-label", titleLabel);
    });
    titleWatch?.observe(titleEl, { attributes: true, attributeFilter: ["aria-label"] });

    /// This session's agent card: the pane in front, or the holder the
    /// route was opened by.
    const cardNow = () => {
      const pane = terms.activeTermId();
      const target = router.tabTarget(s.tab);
      // The pane's card by the holder it shows (a card read before the tab
      // opened has no tab of its own yet).
      let held = null;
      if (pane != null) for (const [id, p] of terms.persistentPanes()) if (p.termId === pane) held = id;
      return store.agentCards().find((c) => (pane != null && (c.tab?.termId === pane || c.id === held))
        || (target?.kind === "holder" && c.session === target.id && c.hostKey === key)) ?? null;
    };

    const act = (id, card) => {
      if (id === "cancel") return ctx.pop();
      if (id === "retry" || id === "reconnect") return sui.reconnectServer(conn);
      if (id === "review" && card?.id) return ctx.openReview(card.id);
      if (id === "new") return newSession();
    };
    /// A new agent in the same project, opened as its session (Project's New agent).
    const newSession = async () => {
      if (anchors.activeAnchor()?.id !== s.project) anchors.setActiveAnchor(s.project);
      const before = new Set(termList.map((t) => t.id));
      const started = import("./agentTab.js").then((m) => m.newAgentTab());
      const t0 = performance.now();
      let tid = null;
      while (tid == null && performance.now() - t0 < 4000) {
        tid = termList.find((t) => !before.has(t.id))?.id ?? null;
        if (tid == null) await new Promise((r) => setTimeout(r, 60));
      }
      if (tid != null) ctx.openSession(router.sessionRef(key, s.project, tabs.refOf("term", tid)));
      await started;
    };

    let last = "";
    const paint = () => {
      const server = remoteStatus.get(key);
      let seen = log.get(key);
      // Statuses heard before this module was: the app's own record, untimed.
      if (!seen.length && server && server.state !== "connected") seen = (connectProgress(conn).seen ?? []).map((id) => ({ id, at: null }));
      const card = cardNow();
      const phase = phaseOf({ server, card, seen });
      const cur = session()?.current ?? null;
      // An agent goes by its name ("claude"), a shell by its title.
      const name = card?.agent || cur?.agent || cur?.title || "the session";
      const project = session()?.project ?? "";
      const serverName = hostName(conn);
      let m = null;
      if (phase === "stages") m = stagesModel({ server, seen, name, serverName, host: conn?.host ?? "" });
      else if (phase === "dropped") m = droppedModel({ server, serverName, agent: cur?.agent ?? card?.agent ?? null, lostAt: log.lostAt(key) });
      else if (phase === "ended") m = endedModel({ card, name, project });
      const skeleton = phase === "stages" && server?.state === "connecting";
      const sig = JSON.stringify([phase, m, skeleton, card?.id ?? null]);
      blocked = blocksInput(phase);
      if (sig === last) return;
      last = sig;

      if (phase === "live") delete document.body.dataset.msst;
      else document.body.dataset.msst = phase;
      root.dataset.phase = phase;
      if (kbd) {
        kbd.setAttribute("aria-label", blocked ? KBD_BLOCKED : "Show keyboard");
        if (blocked) kbd.setAttribute("aria-disabled", "true");
        else kbd.removeAttribute("aria-disabled");
      }
      if (blocked && document.activeElement?.matches?.("#terminal-pane .xterm-helper-textarea")) document.activeElement.blur();

      // The ended title: "Ended · 9:27" in place of the session's own word.
      word?.remove();
      word = null;
      titleLabel = null;
      if (phase === "ended" && titleEl) {
        word = el("span", `m-state m-sst-word ${m.state.tone}`);
        word.append(glyph(m.state.glyph, false), m.state.word);
        titleEl.append(word);
        titleLabel = m.titleLabel;
        titleEl.setAttribute("aria-label", titleLabel);
      }

      // A view is built when its state begins and updated in place after,
      // so its live region keeps announcing changes (not a new region each
      // second).
      const run = (id) => act(id, cardNow());
      if (phase !== drawnPhase) {
        drawnPhase = phase;
        view = phase === "stages" ? stagesView(run) : phase === "dropped" ? droppedView(run) : phase === "ended" ? endedView(run) : null;
        root.replaceChildren(...(view ? [view.el] : []));
      }
      view?.update(m, { skeleton });
    };
    let drawnPhase = "live";
    let view = null;

    const off = remoteStatus.subscribe((k) => k === key && paint());
    const offCards = store.onAgentCards(() => paint());
    const timer = setInterval(paint, 1000);
    paint();
    return () => {
      off?.();
      offCards?.();
      clearInterval(timer);
      titleWatch?.disconnect();
      word?.remove();
      root.remove();
      blocked = false;
      delete document.body.dataset.msst;
      if (kbd) {
        kbd.setAttribute("aria-label", "Show keyboard");
        kbd.removeAttribute("aria-disabled");
      }
    };
  });

  /// A button whose label and action follow the model.
  function actBtn(cls, act) {
    const b = mkBtn("", cls, () => act(b.dataset.act));
    return b;
  }

  function stagesView(act) {
    const wrap = el("div", "m-sst-wrap");
    const sk = el("div", "m-sst-skel");
    sk.setAttribute("aria-hidden", "true");
    for (const w of [72, 48, 86, 60, 34]) {
      const i = el("i");
      i.style.width = `${w}%`;
      sk.append(i);
    }
    const card = el("section", "m-sst-stages");
    card.setAttribute("role", "status");
    card.setAttribute("aria-live", "polite");
    const h = el("h2");
    const sub = el("p", "m-sst-sub");
    const list = el("ol", "m-sst-list");
    card.append(h, sub, list);
    const bar = el("div", "m-sst-cancel");
    const b = actBtn("m-sst-btn", act);
    bar.append(b);
    wrap.append(sk, card, bar);
    return {
      el: wrap,
      update(m, { skeleton }) {
        sk.hidden = !skeleton;
        h.textContent = m.heading;
        sub.textContent = m.sub;
        list.replaceChildren(...m.rows.map((r) => {
          const li = el("li", `m-sst-row ${r.state}`);
          li.dataset.state = r.state;
          li.dataset.stage = r.id;
          li.setAttribute("aria-label", r.label);
          const lead = el("span", "m-sst-lead");
          lead.append(glyph(r.glyph));
          const text = el("span", "m-sst-text");
          text.append(el("b", "", r.text));
          if (r.detail) text.append(el("small", "", r.detail));
          li.append(lead, text);
          if (r.time) li.append(el("span", "m-sst-t", r.time));
          return li;
        }));
        b.textContent = m.action.label;
        b.dataset.act = m.action.id;
        b.className = `m-sst-btn ${m.action.id === "retry" ? "primary" : "m-glass"}`;
      },
    };
  }

  function droppedView(act) {
    const ban = el("div", "m-sst-banner m-glass");
    ban.setAttribute("role", "status");
    const g = glyph("working");
    const body = el("span", "m-sst-body");
    const title = el("b");
    // The time ticks; only the title's change is news.
    const text = el("span");
    text.setAttribute("aria-live", "off");
    body.append(title, text);
    const b = actBtn("m-sst-btn tinted", act);
    ban.append(g, body, b);
    return {
      el: ban,
      update(m) {
        g.className = `m-glyph lg ${m.glyph} ${m.tone}`;
        if (title.textContent !== m.title) title.textContent = m.title;
        if (text.textContent !== m.body) text.textContent = m.body;
        b.textContent = m.action.label;
        b.dataset.act = m.action.id;
      },
    };
  }

  function endedView(act) {
    const bar = el("div", "m-sst-end m-glass");
    const why = el("div", "m-sst-why");
    const whyText = el("span");
    why.append(icon("lock"), whyText);
    const acts = el("div", "m-sst-acts");
    const nu = actBtn("m-sst-btn primary", act);
    nu.dataset.act = "new";
    const nuText = el("span");
    nu.append(icon("sparkle"), nuText);
    const rv = actBtn("m-sst-round", act);
    rv.dataset.act = "review";
    rv.append(icon("diff"));
    acts.append(nu, rv);
    bar.append(why, acts);
    return {
      el: bar,
      update(m) {
        whyText.textContent = m.why;
        nuText.textContent = m.primary;
        rv.hidden = !m.review;
        rv.setAttribute("aria-label", m.review?.label ?? "");
      },
    };
  }
}
