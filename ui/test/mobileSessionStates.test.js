// The session screen's states, pure (design/iphone/states.html B, C, F;
// design/plans/iphone-redesign.md §3 "Session", SES4): which state a session
// is in from its server's entry and its agent card, and the words each says.
import { test, expect, describe } from "bun:test";
import {
  phaseOf, stagesModel, droppedModel, endedModel, lostAgo, createStageLog, blocksInput, KBD_BLOCKED,
} from "../src/mobileSessionStates.js";

const BOX = "dev@box.tail3c1e.ts.net:0";

describe("phaseOf: which state the session is in", () => {
  test("connecting: the stages (states B), whatever stage it's on", () => {
    expect(phaseOf({ server: { state: "connecting", status: null } })).toBe("stages");
    expect(phaseOf({ server: { state: "connecting", status: "handshaking" } })).toBe("stages");
  });
  test("reconnecting walking the connect stages: the stages again (Step x of 3)", () => {
    expect(phaseOf({ server: { state: "reconnecting", status: "authenticating" } })).toBe("stages");
  });
  test("reconnecting with no stage yet, or disconnected: dropped (states C)", () => {
    expect(phaseOf({ server: { state: "reconnecting", status: null } })).toBe("dropped");
    expect(phaseOf({ server: { state: "disconnected", error: { detail: "timed out" } } })).toBe("dropped");
  });
  test("a connect that walked the stages and failed stays on the stages, failed (Retry in Cancel's place)", () => {
    expect(phaseOf({ server: { state: "disconnected", error: { detail: "x" } }, seen: [{ id: "connecting", at: 0 }] })).toBe("stages");
  });
  test("connected (or a server never heard of): live, or ended when the agent exited (states F)", () => {
    expect(phaseOf({ server: { state: "connected" } })).toBe("live");
    expect(phaseOf({ server: null })).toBe("live");
    expect(phaseOf({ server: { state: "connected" }, card: { status: "working" } })).toBe("live");
    expect(phaseOf({ server: { state: "connected" }, card: { status: "error", ended: true } })).toBe("ended");
    expect(phaseOf({ server: null, card: { status: "ended" } })).toBe("ended");
  });
  test("the server's state comes first: an ended agent on a dropped server reads dropped", () => {
    expect(phaseOf({ server: { state: "disconnected" }, card: { ended: true } })).toBe("dropped");
  });
  test("input waits in every state but live", () => {
    expect(["live", "stages", "dropped", "ended"].map(blocksInput)).toEqual([false, true, true, true]);
    expect(KBD_BLOCKED).toBe("Show keyboard, unavailable until reconnected");
  });
});

describe("the stage log: what a connect reported, and when", () => {
  test("a connect's statuses in order, with the time each first came", () => {
    const log = createStageLog();
    log.note(BOX, { state: "connecting", status: null }, 1000);
    log.note(BOX, { state: "connecting", status: "connecting" }, 1000);
    log.note(BOX, { state: "connecting", status: "authenticating" }, 1300);
    log.note(BOX, { state: "connecting", status: "authenticating" }, 1400);
    log.note(BOX, { state: "connecting", status: "probing" }, 1600);
    expect(log.get(BOX)).toEqual([
      { id: "connecting", at: 1000 },
      { id: "authenticating", at: 1300 },
      { id: "probing", at: 1600 },
    ]);
  });
  test("a failed walk is kept (its stages show where it stopped) until the next one starts", () => {
    const log = createStageLog();
    log.note(BOX, { state: "connecting", status: "connecting" }, 1);
    log.note(BOX, { state: "disconnected" }, 2);
    expect(log.get(BOX)).toEqual([{ id: "connecting", at: 1 }]);
    log.note(BOX, { state: "connecting", status: null }, 3);
    expect(log.get(BOX)).toEqual([]);
  });
  test("a new walk starts over: connected, then reconnecting", () => {
    const log = createStageLog();
    log.note(BOX, { state: "connecting", status: "handshaking" }, 1);
    log.note(BOX, { state: "connected" }, 2);
    expect(log.get(BOX)).toEqual([]);
    log.note(BOX, { state: "reconnecting", status: null }, 3);
    log.note(BOX, { state: "reconnecting", status: "connecting" }, 4);
    expect(log.get(BOX)).toEqual([{ id: "connecting", at: 4 }]);
  });
  test("when the link went: the first moment it wasn't connected after it was", () => {
    const log = createStageLog();
    log.note(BOX, { state: "connected" }, 10);
    expect(log.lostAt(BOX)).toBe(null);
    log.note(BOX, { state: "reconnecting" }, 20);
    log.note(BOX, { state: "disconnected" }, 30);
    expect(log.lostAt(BOX)).toBe(20);
    log.note(BOX, { state: "connected" }, 40);
    expect(log.lostAt(BOX)).toBe(null);
  });
});

describe("stagesModel (states B)", () => {
  const seen = [
    { id: "connecting", at: 0 },
    { id: "authenticating", at: 200 },
    { id: "probing", at: 600 },
    { id: "starting_proxy", at: 800 },
    { id: "handshaking", at: 900 },
  ];
  const m = stagesModel({ server: { state: "connecting", status: "handshaking" }, seen, name: "claude", serverName: "box", host: "box.tail3c1e.ts.net" });

  test("always three: SSH, start conch-server, attach; step 2 of 3", () => {
    expect(m.heading).toBe("Opening claude on box");
    expect(m.sub).toBe("Step 2 of 3 · usually a couple of seconds");
    expect(m.step).toEqual({ step: 2, of: 3 });
    expect(m.rows.map((r) => [r.id, r.text, r.state, r.glyph])).toEqual([
      ["ssh", "Signed in over SSH", "done", "done"],
      ["start", "Starting conch-server", "active", "working"],
      ["attach", "Attach to the session", "pending", "pending"],
    ]);
  });
  test("the small type: the host and the key, Already installed and the sub-step, what attach does", () => {
    expect(m.rows.map((r) => r.detail)).toEqual([
      "box.tail3c1e.ts.net · this phone's key",
      "Already installed · handshaking",
      "Restore the scrollback, then go live",
    ]);
  });
  test("a done stage's time, in seconds with one decimal", () => {
    expect(m.rows.map((r) => r.time)).toEqual(["0.6 s", null, null]);
  });
  test("VoiceOver: each row as one sentence, shape in words", () => {
    expect(m.rows.map((r) => r.label)).toEqual([
      "Signed in over SSH, done in 0.6 s",
      "Starting conch-server, in progress",
      "Attach to the session, not started",
    ]);
    expect(m.action).toEqual({ id: "cancel", label: "Cancel" });
  });
  test("no report yet: SSH is under way, step 1 of 3", () => {
    const s = stagesModel({ server: { state: "connecting", status: null }, seen: [], name: "claude", serverName: "box", host: "box" });
    expect(s.sub).toBe("Step 1 of 3 · usually a couple of seconds");
    expect(s.rows[0]).toMatchObject({ text: "Connecting over SSH", state: "active", glyph: "working", detail: "box · connecting" });
  });
  test("a reconnect says so", () => {
    const s = stagesModel({ server: { state: "reconnecting", status: "connecting" }, seen: [{ id: "connecting", at: 0 }], name: "zsh", serverName: "studio", host: "studio" });
    expect(s.heading).toBe("Reconnecting zsh on studio");
  });
  test("a failed stage: a triangle, the cause in words, Retry in Cancel's place", () => {
    const s = stagesModel({
      server: { state: "disconnected", status: null, error: { stage: "auth", status: "authenticating", detail: "Permission denied (publickey)" } },
      seen: [{ id: "connecting", at: 0 }, { id: "authenticating", at: 100 }],
      name: "claude", serverName: "box", host: "box",
    });
    expect(s.failed).toBe(true);
    expect(s.heading).toBe("Couldn't open claude on box");
    expect(s.sub).toBe("Step 1 of 3 · stopped");
    expect(s.rows[0]).toMatchObject({ state: "failed", glyph: "error", detail: "Permission denied (publickey)" });
    expect(s.rows[0].label).toBe("Connecting over SSH, failed: Permission denied (publickey)");
    expect(s.action).toEqual({ id: "retry", label: "Retry" });
  });
});

describe("droppedModel (states C)", () => {
  test("reconnecting: what's happening and what's safe, Retry now", () => {
    const d = droppedModel({ server: { state: "reconnecting" }, serverName: "studio", agent: "claude", lostAt: 1000, now: 13_000 });
    expect(d.title).toBe("Reconnecting to studio…");
    expect(d.body).toBe("Lost 12 s ago. Your scrollback is kept, and claude keeps working on studio.");
    expect(d.glyph).toBe("working");
    expect(d.action).toEqual({ id: "retry", label: "Retry now" });
  });
  test("a shell keeps running", () => {
    const d = droppedModel({ server: { state: "reconnecting" }, serverName: "studio", agent: null, lostAt: 0, now: 0 });
    expect(d.body).toBe("Lost just now. Your scrollback is kept, and the shell keeps running on studio.");
  });
  test("disconnected: it gave up — the cause, Reconnect, a triangle", () => {
    const d = droppedModel({
      server: { state: "disconnected", error: { detail: "pi.tail3c1e.ts.net:22 timed out after 10 s" } },
      serverName: "pi", agent: "claude", lostAt: 0, now: 180_000,
    });
    expect(d.title).toBe("Can't reach pi");
    expect(d.body).toBe("Lost 3 min ago: pi.tail3c1e.ts.net:22 timed out after 10 s. Your scrollback is kept.");
    expect(d.glyph).toBe("error");
    expect(d.tone).toBe("error");
    expect(d.action).toEqual({ id: "reconnect", label: "Reconnect" });
  });
  test("with no time on record, no time is claimed", () => {
    const d = droppedModel({ server: { state: "disconnected" }, serverName: "pi", agent: null, lostAt: null, now: 5 });
    expect(d.body).toBe("Your scrollback is kept.");
  });
  test("lostAgo: seconds, minutes, hours", () => {
    expect([0, 900, 12_000, 59_000, 60_000, 3_599_000, 7_200_000].map(lostAgo)).toEqual(
      ["just now", "just now", "12 s ago", "59 s ago", "1 min ago", "59 min ago", "2 h ago"],
    );
  });
});

describe("endedModel (states F)", () => {
  const at = new Date(2026, 11, 18, 9, 27).getTime();
  test("Ended with its time, read-only, New claude session and Review", () => {
    const e = endedModel({ card: { id: "box|hut_x", agent: "claude", status: "error", ended: true, endedAt: at }, name: "claude", project: "conch-server" });
    expect(e.state).toMatchObject({ kind: "ended", word: "Ended · 9:27", glyph: "done", tone: "done" });
    expect(e.titleLabel).toBe("claude in conch-server, ended at 9:27");
    expect(e.why).toBe("claude exited. This scrollback is read-only.");
    expect(e.primary).toBe("New claude session");
    expect(e.review).toEqual({ target: "box|hut_x", label: "Review what it changed" });
  });
  test("no end time on record: just Ended", () => {
    const e = endedModel({ card: { id: "c", agent: "claude", ended: true, endedAt: null }, name: "claude", project: "conch-server" });
    expect(e.state.word).toBe("Ended");
    expect(e.titleLabel).toBe("claude in conch-server, ended");
  });
  test("another agent: its own name for what exited; New agent starts Claude Code (agentTab.js); never a stop or delete", () => {
    const e = endedModel({ card: { id: "c", agent: "codex", ended: true }, name: "codex", project: "vtparse" });
    expect(e.why).toBe("codex exited. This scrollback is read-only.");
    expect(e.primary).toBe("New claude session");
    expect(JSON.stringify(e)).not.toMatch(/\b(stop|delete|approve|kill)\b/i);
  });
});
