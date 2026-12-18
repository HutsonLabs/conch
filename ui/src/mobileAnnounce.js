// The iPhone's spoken updates (design/iphone/accessibility.html H, note 5;
// design/plans/iphone-redesign.md, A11Y2): news that arrives without a tap is
// said once, politely, without moving VoiceOver's focus.
//
//   an agent starts waiting        "term.hut is waiting on you"
//   ...finishes, or stops          "vtparse finished", "homelab stopped with an error"
//   a server's link drops          "Reconnecting to studio"
//   ...and comes back              "Connected to studio again"
//
// On the phone these replace the desktop's agentAnnounce.js (main.js skips
// it there), which names the pane, not the project. The rest already speak
// where they happen, in their own live regions: the
// connect stages and the dropped banner on a session (mobileSessionStates.js,
// so a drop isn't said again while one shows), a key moved in Customize keys
// (mobileKeyEditor.js), a connection that gave up ("Lost connection to …",
// a11y.js announce from remoteUi.js).
//
// The top half is pure (ui/test/mobileAnnounce.test.js): the phrases, what is
// news, and the queue. The bottom installs it on the phone at import (the
// region, the agent cards, the servers' states); mobileLcv.js imports this.

/// How long news waits before it's said (ms): a screen that speaks for itself
/// has drawn by then, and a pass's news is one sentence.
export const ANNOUNCE_DELAY_MS = 250;
/// The gap between two announcements (ms), so the second doesn't cut the
/// first off.
export const ANNOUNCE_GAP_MS = 1500;
/// The same sentence again within this long is not said again (ms).
export const DEDUPE_MS = 10_000;

const list = (names) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/// "term.hut is waiting on you"; several projects in one sentence.
export function waitingPhrase(projects) {
  const names = [...new Set(projects.filter(Boolean))];
  if (!names.length) return "";
  return `${list(names)} ${names.length === 1 ? "is" : "are"} waiting on you`;
}

/// A connected server's link dropped and is being retried.
export const droppedPhrase = (server) => `Reconnecting to ${server}`;

/// A server that dropped is connected again.
export const backPhrase = (server) => `Connected to ${server} again`;

/// Agents that finished, or stopped on an error (the desktop's words,
/// agentAnnounce.js, with the project's name).
export function finishedPhrase(projects) {
  const names = [...new Set(projects.filter(Boolean))];
  return names.length ? `${list(names)} finished` : "";
}
export function stoppedPhrase(projects) {
  const names = [...new Set(projects.filter(Boolean))];
  return names.length ? `${list(names)} stopped with an error` : "";
}

/// Watches the agent cards: `pass(cards, nameOf)` answers `{ waiting, done,
/// error }`, the projects whose agents moved there since the last pass, each
/// once, in the cards' order. The first pass is what was already so, and
/// isn't news; nor is a host's first pass (a server that just connected
/// brings its agents as they were). A new agent on a host already read that
/// arrives waiting is; one that turns up finished is a listing, not news.
export function createAgentWatch() {
  let last = null; // card id -> status
  let hosts = new Set();
  return {
    pass(cards, nameOf = () => "") {
      const next = new Map();
      const seen = new Set();
      const news = { waiting: [], done: [], error: [] };
      for (const c of cards ?? []) {
        if (!c?.id) continue;
        const host = c.host ?? "";
        next.set(c.id, c.status);
        seen.add(host);
        if (!last || !(c.status in news)) continue;
        const known = last.has(c.id);
        const was = last.get(c.id);
        const fresh = known ? was !== c.status : c.status === "waiting" && hosts.has(host);
        if (fresh) news[c.status].push(nameOf(c) || c.project || c.agent || "An agent");
      }
      last = next;
      hosts = seen;
      for (const k of Object.keys(news)) news[k] = [...new Set(news[k])];
      return news;
    },
  };
}

/// Watches the servers' link states (remoteStatus.js): `change(key, state)`
/// answers "dropped" when a connected link starts reconnecting, "back" when a
/// link that dropped is connected again, else null. A boot's first connect,
/// and a server that was down from the start, aren't news.
export function createServerWatch() {
  const last = new Map();
  const dropped = new Set();
  return {
    change(key, state) {
      const prev = last.get(key);
      last.set(key, state);
      if (prev === state) return null;
      if (state === "reconnecting" && prev === "connected") {
        dropped.add(key);
        return "dropped";
      }
      if (state === "connected" && dropped.delete(key)) return "back";
      return null;
    },
  };
}

/// The queue: `say(text, { politeness, skip })` says `text` once — a
/// sentence said or waiting in the last DEDUPE_MS is dropped — after
/// ANNOUNCE_DELAY_MS, one at a time ANNOUNCE_GAP_MS apart, an assertive one
/// ahead of the polite ones. `skip()`, asked at its turn, drops it unsaid
/// (another region on screen says it). `speak(text, politeness)` does the
/// saying; `now` and `setTimer` are the clock.
export function createAnnouncer({ speak, now = Date.now, setTimer = (fn, ms) => setTimeout(fn, ms) }) {
  const queue = [];
  const said = new Map(); // text -> when
  let busy = false;
  let lastAt = -Infinity;

  const recent = (text) => {
    const at = said.get(text);
    return at != null && now() - at < DEDUPE_MS;
  };
  const next = () => {
    busy = false;
    while (queue.length) {
      const item = queue.shift();
      if (item.skip?.() || recent(item.text)) continue;
      said.set(item.text, now());
      lastAt = now();
      speak(item.text, item.politeness);
      busy = true;
      setTimer(next, ANNOUNCE_GAP_MS);
      return;
    }
  };

  return {
    say(text, { politeness = "polite", skip = null } = {}) {
      const t = String(text ?? "").trim();
      if (!t || recent(t) || queue.some((q) => q.text === t)) return;
      const item = { text: t, politeness: politeness === "assertive" ? "assertive" : "polite", skip };
      if (item.politeness === "assertive") queue.splice(queue.findIndex((q) => q.politeness !== "assertive") >>> 0, 0, item);
      else queue.push(item);
      if (busy) return;
      busy = true;
      setTimer(next, Math.max(ANNOUNCE_DELAY_MS, lastAt + ANNOUNCE_GAP_MS - now()));
    },
  };
}

// ---- The phone (DOM) ----

let announcer = null;

/// Say `text` on the phone (once, politely unless `politeness` says
/// "assertive"). Nothing before the announcer is installed.
export function announce(text, opts) {
  announcer?.say(text, opts);
}

/// The two visually hidden regions, made on first use.
function region(politeness) {
  const id = `m-announce-${politeness}`;
  let r = document.getElementById(id);
  if (r) return r;
  r = document.createElement("div");
  r.id = id;
  r.className = "m-announce";
  r.setAttribute("role", politeness === "assertive" ? "alert" : "status");
  r.setAttribute("aria-live", politeness);
  r.setAttribute("aria-atomic", "true");
  document.body.appendChild(r);
  return r;
}

function speakInto(text, politeness) {
  const r = region(politeness);
  // The same text again is a no-op to a screen reader: clear, then set.
  r.textContent = "";
  requestAnimationFrame(() => (r.textContent = text));
}

const baseName = (p) => String(p ?? "").replace(/\/+$/, "").split("/").pop() || "";

async function install() {
  announcer = createAnnouncer({ speak: speakInto });
  const [{ onAgentCards }, { anchorsSnapshot }, { remoteStatus, hostName, connFromKey }] = await Promise.all([
    import("./agentStore.js"), import("./anchors.js"), import("./remoteUi.js"),
  ]);
  const agents = createAgentWatch();
  onAgentCards((cards) => {
    const anchors = new Map(anchorsSnapshot().anchors.map((a) => [a.id, a]));
    const nameOf = (c) => {
      const a = c.anchorId ? anchors.get(c.anchorId) : null;
      return a ? baseName(a.path) : c.project || baseName(c.cwd) || c.name || "";
    };
    const news = agents.pass(cards, nameOf);
    announce(waitingPhrase(news.waiting));
    announce(finishedPhrase(news.done));
    announce(stoppedPhrase(news.error));
  });
  const servers = createServerWatch();
  // A session that shows its own connect stages or dropped banner says so there.
  const sessionSays = () => !!document.querySelector(".m-sst-stages, .m-sst-banner");
  remoteStatus.subscribe((key, entry) => {
    const news = servers.change(key, entry?.state ?? null);
    if (!news) return;
    const name = hostName(connFromKey(key)) || key;
    announce(news === "dropped" ? droppedPhrase(name) : backPhrase(name), { skip: sessionSays });
  });
}

if (globalThis.document?.documentElement?.classList?.contains("mobile")) install();
