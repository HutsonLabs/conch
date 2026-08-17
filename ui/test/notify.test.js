// Pins the unattended-agents surface (ui/src/unattended.js, wired by
// ui/src/notify.js) to the 04-unattended mockup: the notification rows —
// badge, bold headline, detail line, mono provenance line, the `attach →`
// dispatch — the popover footer's exact copy, and the announce://event
// handler's own-agent filter + notify dispatch.
//
// unattended.js is standalone on purpose (agentCard.js precedent): only
// dom.js is imported, so bun needs just a small document/window stub. The
// stubs are restored in afterAll — a half-shaped global left behind poisons
// later test files whose module graphs (vendored CodeMirror, menu.js) branch
// on a global's mere existence.
import { test, expect, afterAll } from "bun:test";

// ---- DOM stub ---------------------------------------------------------------

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.childNodes = [];
    this.className = "";
    this._text = "";
    this.attrs = {};
    this._listeners = {};
  }
  set textContent(t) {
    this._text = String(t);
    this.childNodes = [];
  }
  get textContent() {
    return (
      this._text +
      this.childNodes.map((c) => (typeof c === "string" ? c : c.textContent)).join("")
    );
  }
  appendChild(c) {
    this.childNodes.push(c);
    return c;
  }
  append(...xs) {
    for (const x of xs) this.childNodes.push(x);
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
  }
  addEventListener(type, fn) {
    (this._listeners[type] ??= []).push(fn);
  }
  click() {
    for (const fn of this._listeners.click ?? []) fn({ stopPropagation() {} });
  }
  /// First descendant wearing `cls` (depth-first).
  find(cls) {
    for (const c of this.childNodes) {
      if (typeof c === "string") continue;
      if (c.className.split(/\s+/).includes(cls)) return c;
      const hit = c.find(cls);
      if (hit) return hit;
    }
    return null;
  }
}

const saved = new Map(
  ["document", "window", "CustomEvent"].map((k) => [k, [k in globalThis, globalThis[k]]])
);
afterAll(() => {
  for (const [k, [had, v]] of saved) {
    if (had) globalThis[k] = v;
    else delete globalThis[k];
  }
});

const dispatched = [];
globalThis.document = { createElement: (t) => new FakeElement(t) };
globalThis.window = {
  dispatchEvent(ev) {
    dispatched.push(ev);
    return true;
  },
};
globalThis.CustomEvent ??= class CustomEvent {
  constructor(type, opts) {
    this.type = type;
    this.detail = opts?.detail;
  }
};

const {
  sourceLabel,
  fmtDur,
  fmtCost,
  fmtClock,
  unattendedHeadline,
  unattendedDetail,
  provenanceLine,
  unattendedBadge,
  renderUnattendedRow,
  renderUnattendedFooter,
  isOwnAgent,
  handleAnnounce,
} = await import("../src/unattended.js");

// ---- fixtures ---------------------------------------------------------------

// 6:12 am local, whatever the machine's timezone — both sides of the clock
// assertion go through the same local Date, so the test is TZ-proof.
const SIX_TWELVE = Math.floor(new Date(2026, 7, 16, 6, 12).getTime() / 1000);

const FINISHED = {
  kind: "finished",
  agentId: "ag_nightly1",
  label: "nightly triage",
  cwd: "/Users/x/work/term.hut",
  startedBy: "cron",
  startedAt: SIX_TWELVE - 1320,
  finishedAt: SIX_TWELVE,
  summary: "3 findings, diff in the inbox",
  isError: false,
  filesRead: 41,
  durationSecs: 1320,
  costUsd: 1.84,
  numTurns: 12,
};

const NOW = SIX_TWELVE + 300;
const APPEARED = {
  kind: "appeared",
  agentId: "ag_fixtures1",
  label: "fixtures",
  cwd: "/Users/x/work/qflow",
  startedBy: "user",
  startedAt: NOW - 120,
};

// ---- formatting -------------------------------------------------------------

test("provenance vocabulary: cron names itself, a person is this shell", () => {
  expect(sourceLabel("cron")).toBe("started by cron");
  expect(sourceLabel("user")).toBe("this shell");
  expect(sourceLabel(undefined)).toBe("this shell");
});

test("durations write like the mockup", () => {
  expect(fmtDur(38)).toBe("38s");
  expect(fmtDur(1320)).toBe("22m");
  expect(fmtDur(4320)).toBe("1h 12m");
  expect(fmtDur(7200)).toBe("2h");
  expect(fmtDur(null)).toBe("");
});

test("cost is two decimals, absent when unknown", () => {
  expect(fmtCost(1.84)).toBe("$1.84");
  expect(fmtCost(0.5)).toBe("$0.50");
  expect(fmtCost(null)).toBe("");
});

test("clock is no-leading-zero lowercase am/pm", () => {
  expect(fmtClock(SIX_TWELVE)).toBe("6:12 am");
  const evening = Math.floor(new Date(2026, 7, 16, 18, 5).getTime() / 1000);
  expect(fmtClock(evening)).toBe("6:05 pm");
  const noonish = Math.floor(new Date(2026, 7, 16, 12, 0).getTime() / 1000);
  expect(fmtClock(noonish)).toBe("12:00 pm");
});

test("headlines: finished / is working, exactly the mockup's", () => {
  expect(unattendedHeadline(FINISHED)).toBe("nightly triage finished");
  expect(unattendedHeadline(APPEARED)).toBe("fixtures is working");
  expect(unattendedHeadline({ kind: "appeared", agentId: "ag_x" })).toBe("ag_x is working");
});

test("finished detail is summary · files read", () => {
  expect(unattendedDetail(FINISHED)).toBe("3 findings, diff in the inbox · 41 files read");
  expect(unattendedDetail({ ...FINISHED, filesRead: 0 })).toBe("3 findings, diff in the inbox");
  expect(unattendedDetail({ ...FINISHED, summary: "" })).toBe("41 files read");
});

test("appeared detail is the tildified cwd", () => {
  expect(unattendedDetail(APPEARED)).toBe("~/work/qflow");
});

test("finished provenance line is the mockup's, verbatim", () => {
  expect(provenanceLine(FINISHED)).toBe("6:12 am · started by cron · 22m · $1.84");
});

test("finished provenance drops the parts the event doesn't carry", () => {
  expect(provenanceLine({ ...FINISHED, durationSecs: null, costUsd: null })).toBe(
    "6:12 am · started by cron"
  );
});

test("appeared provenance line is spawned-ago · source", () => {
  expect(provenanceLine(APPEARED, NOW)).toBe("spawned 2m ago · this shell");
  expect(provenanceLine({ ...APPEARED, startedBy: "cron" }, NOW)).toBe(
    "spawned 2m ago · started by cron"
  );
});

// ---- row rendering ----------------------------------------------------------

test("a finished row: done badge, bold headline, detail, mono provenance, attach", () => {
  const row = renderUnattendedRow(FINISHED, { now: NOW });
  expect(row.className).toBe("bell-item unattended");
  expect(row.find("abadge").className).toContain("abadge-done");
  expect(row.find("nhead").textContent).toBe("nightly triage finished");
  expect(row.find("ndetail").textContent).toBe("3 findings, diff in the inbox · 41 files read");
  expect(row.find("nprov").textContent).toBe("6:12 am · started by cron · 22m · $1.84");
  const go = row.find("ngo");
  expect(go.tagName).toBe("BUTTON");
  expect(go.textContent).toBe("attach →");
});

test("a working row wears the working badge and the shell provenance", () => {
  const row = renderUnattendedRow(APPEARED, { now: NOW });
  expect(row.find("abadge").className).toContain("abadge-working");
  expect(row.find("nhead").textContent).toBe("fixtures is working");
  expect(row.find("nprov").textContent).toBe("spawned 2m ago · this shell");
});

test("an errored finish wears the error badge", () => {
  const row = renderUnattendedRow({ ...FINISHED, isError: true });
  expect(row.find("abadge").className).toContain("abadge-error");
  expect(unattendedBadge({ kind: "appeared" })).toBe("abadge-working");
});

test("attach → fires the callback and the window event with the agent id", () => {
  const got = [];
  dispatched.length = 0;
  const row = renderUnattendedRow(FINISHED, { onAttach: (e) => got.push(e) });
  row.find("ngo").click();
  expect(got).toEqual([FINISHED]);
  expect(dispatched.length).toBe(1);
  expect(dispatched[0].type).toBe("unattended-attach");
  expect(dispatched[0].detail).toEqual({ agentId: "ag_nightly1", cwd: "/Users/x/work/term.hut" });
});

// ---- footer -----------------------------------------------------------------

test("the popover footer copy is exact", () => {
  const foot = renderUnattendedFooter();
  expect(foot.className).toBe("bell-foot");
  expect(foot.textContent).toBe(
    "Unattended agents run acceptEdits so no permission prompt stalls them " +
      "overnight. One that stalls anyway shows as waiting on you in ⌘⇧A."
  );
});

test("acceptEdits is a chip and waiting on you is accented", () => {
  const foot = renderUnattendedFooter();
  expect(foot.find("chip").textContent).toBe("acceptEdits");
  expect(foot.find("accent").textContent).toBe("waiting on you");
});

// ---- the announce handler ---------------------------------------------------

test("a foreign agent's event notifies with the rich row", () => {
  const calls = [];
  const ok = handleAnnounce(FINISHED, {
    isOwn: () => false,
    notify: (title, body, onClick, row) => calls.push({ title, body, onClick, row }),
  });
  expect(ok).toBe(true);
  expect(calls.length).toBe(1);
  expect(calls[0].title).toBe("nightly triage finished");
  expect(calls[0].body).toBe("3 findings, diff in the inbox · 41 files read");
  // The bell entry's row builder renders the mockup row, and its click —
  // like the row's own attach — dispatches the attach event.
  const row = calls[0].row();
  expect(row.find("nprov").textContent).toBe("6:12 am · started by cron · 22m · $1.84");
  dispatched.length = 0;
  calls[0].onClick();
  expect(dispatched[0].type).toBe("unattended-attach");
  expect(dispatched[0].detail.agentId).toBe("ag_nightly1");
});

test("this GUI's own agents never double-announce", () => {
  const convList = [{ agentId: "ag_mine1" }, { agentId: null }];
  expect(isOwnAgent("ag_mine1", convList)).toBe(true);
  expect(isOwnAgent("ag_other1", convList)).toBe(false);
  const calls = [];
  const ok = handleAnnounce(
    { ...FINISHED, agentId: "ag_mine1" },
    { isOwn: (id) => isOwnAgent(id, convList), notify: (...a) => calls.push(a) }
  );
  expect(ok).toBe(false);
  expect(calls.length).toBe(0);
});

test("malformed or unknown events are ignored", () => {
  const calls = [];
  const deps = { isOwn: () => false, notify: (...a) => calls.push(a) };
  expect(handleAnnounce(null, deps)).toBe(false);
  expect(handleAnnounce({ kind: "elvis" }, deps)).toBe(false);
  expect(calls.length).toBe(0);
});
