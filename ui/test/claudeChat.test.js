// The chat view's pure half (ui/src/claudeChatModel.js): what the conch-chat
// mod reports merged into rows, and what a send, a question and a completion
// come to. The mod's own rows.ts packs the reports here, so the two agree.
import { describe, expect, test } from "bun:test";
import { boxHash as modHash, Conversation, pack, rowsFor } from "../../claude-mods/plugins/conch-chat/hooks/rows.ts";
import { module } from "./support/scan.js";
import {
  answerJson, asPaste, boxHash, cleanPrompt, complete, completing, inTerminal, matchCommands, mergeLive, mergeReport, newChat, rowsOf, stateLine,
  unpack, waitOf, WHY,
} from "../src/claudeChatModel.js";

/// The mod's report for a view that has `since`, from `floor` on.
const report = (c, since, floor = 0, extra = {}) =>
  ({ open: true, epoch: c.epoch, base: since, first: floor, total: c.rows.length, ...rowsFor(c, { since, floor, page: extra.page }, extra.room ?? 30_000), ...extra });
const talk = (n) => {
  const c = new Conversation();
  c.reset(7);
  for (let i = 0; i < n; i++) c.push(i % 2 ? "claude" : "user", [{ k: "text", text: `row ${i}\n\tand more ${"x".repeat(300)}` }]);
  return c;
};

describe("rows", () => {
  test("a long chat arrives over several reports, each acknowledged, and nothing is lost", () => {
    const c = talk(60), s = newChat();
    let sends = 0;
    do {
      mergeReport(s, report(c, s.rev, 20, { room: 4000 }));
      sends++;
    } while (s.rev < c.rev && sends < 40);
    expect(sends).toBeGreaterThan(2);
    expect(rowsOf(s).map((r) => r.n)).toEqual(Array.from({ length: 40 }, (_, i) => i + 20));
    expect(rowsOf(s)[0].parts[0].text).toBe(c.rows[20].parts[0].text);
    // Earlier ones, when asked for.
    mergeReport(s, report(c, s.rev, 20, { page: { from: 0, to: 20 } }));
    expect(s.low).toBe(0);
    expect(rowsOf(s)).toHaveLength(60);
  });
  test("a report cut for another view leaves this one asking for what it lacks", () => {
    const c = talk(10), s = newChat();
    mergeReport(s, report(c, 5));
    expect(s.rev).toBe(0);
    mergeReport(s, report(c, 0));
    expect(s.rev).toBe(c.rev);
  });
  test("a changed row replaces itself; a new conversation starts over; a closed report changes nothing", () => {
    const c = talk(3), s = newChat();
    mergeReport(s, report(c, 0));
    c.rows[1].parts[0].text = "changed";
    c.rows[1].rev = ++c.rev;
    expect(mergeReport(s, report(c, s.rev))).toBe(true);
    expect(s.rows.get(1).parts[0].text).toBe("changed");
    expect(mergeReport(s, report(c, s.rev))).toBe(false);
    expect(mergeReport(s, { open: false })).toBe(false);
    c.reset(8);
    c.push("user", [{ k: "text", text: "fresh" }]);
    mergeReport(s, report(c, 0));
    expect(rowsOf(s).map((r) => r.parts[0].text)).toEqual(["fresh"]);
  });
  test("a pane's program can send anything", () => {
    const s = newChat();
    for (const r of [null, {}, { open: true }, { open: true, epoch: 1, rows: "x" }, { open: true, epoch: 1, rows: [null, { n: -1 }, { n: 1.5 }, { n: 0, parts: [null, { k: "tool", d: "x" }] }], live: 3, whole: 4, commands: [1, ["a"]] }])
      expect(() => mergeReport(s, r)).not.toThrow();
    expect(rowsOf(s)).toHaveLength(1);
    expect(s.commands).toEqual([{ name: "a", description: "" }]);
  });
  test("streaming text is put together by where each piece starts", () => {
    const l = (from, t, id = "a") => ({ id, k: "text", from, t: pack(t), tool: "" });
    let v = mergeLive(null, l(0, "one two "));
    v = mergeLive(v, l(4, "two\nthree "));
    expect(v.text).toBe("one two\nthree ");
    expect(mergeLive(v, l(900, "later")).text).toBe("…later");
    expect(mergeLive(v, l(0, "new", "b")).text).toBe("new");
    expect(mergeLive(v, null)).toBeNull();
    expect(unpack(pack("a\r\n\tb"))).toBe("a\n\tb");
  });
});

describe("a prompt", () => {
  test("is one paste that can't end itself, and hashes as the mod's does", () => {
    expect(cleanPrompt("a\x1b[201~\rrm -rf\r\n\tb \x07\n\n")).toBe("a[201~\nrm -rf\n\tb");
    expect(asPaste("a\nb")).toBe("\x1b[200~a\nb\x1b[201~");
    for (const t of ["", "hello  world", "a\tb\n\nc 😀", "/context"]) expect(boxHash(t)).toBe(modHash(t));
    expect(boxHash("a\tb  \n")).toBe(boxHash("a    b"));
    expect(boxHash("ab")).not.toBe(boxHash("ba"));
  });
  test("every reason has words, and says where to go", () => {
    for (const why of ["dialog", "draft", "shell", "elsewhere", "gone"]) {
      expect(WHY[why]).toBeTruthy();
      expect(inTerminal(why)).toBe(true);
    }
    expect(inTerminal("question")).toBe(false);
  });
  test("completes a command at the start and a file anywhere, and leaves @pane: to its mod", () => {
    expect(completing("/com", 4)).toEqual({ kind: "command", query: "com", from: 0, to: 4 });
    expect(completing("see /com", 8)).toBeNull();
    const c = completing("look at @ui/sr now", 14);
    expect(c).toEqual({ kind: "file", query: "ui/sr", from: 8, to: 14 });
    expect(complete("look at @ui/sr now", c, "ui/src/a.js")).toEqual({ text: "look at @ui/src/a.js now", caret: 21 });
    expect(completing("me@example.com", 14)).toBeNull();
    expect(completing("@pane:x", 7)).toBeNull();
    const list = [{ name: "recompact" }, { name: "compact" }, { name: "model" }];
    expect(matchCommands(list, "comp").map((x) => x.name)).toEqual(["compact", "recompact"]);
  });
});

describe("what waits on the person", () => {
  const ask = { id: "1", tool: "Bash" };
  test("a question here, a permission only by this session's own ask, all else in the terminal", () => {
    expect(waitOf({ state: "busy" })).toBeNull();
    expect(waitOf({ state: "busy", ask: { id: "q" } }).kind).toBe("ask");
    const p = { state: "waiting", waitingFor: "permission prompt" };
    expect(waitOf(p, ask)).toEqual({ kind: "permission", ask });
    expect(waitOf(p, null, { notch: false }).text).toContain("With the notch");
    expect(waitOf(p, null, { notch: true })).toEqual({ kind: "terminal", text: "Claude Code asks for a permission in the terminal." });
    // An ask the notch still holds after the session moved on isn't offered.
    expect(waitOf({ state: "busy" }, ask)).toBeNull();
    expect(waitOf({ state: "waiting", waitingFor: "dialog open" }, ask).kind).toBe("terminal");
  });
  test("a question is answered whole or not at all", () => {
    const qs = [{}, {}];
    expect(answerJson(qs, [{ set: new Set([1]) }, { set: new Set() }])).toBeNull();
    expect(answerJson(qs, [{ set: new Set([1, 0]) }, { own: " my\nown " }])).toBe('[[0,1],"my own"]');
  });
  test("the state in words", () => {
    expect(stateLine({ state: "busy", turnAt: 1000 }, 66_000)).toBe("Working · 1m 05s");
    expect(stateLine({ state: "busy", ask: {} }, 0)).toBe("Waiting on you");
    expect(stateLine({ state: "idle" }, 0)).toBe("Ready");
  });
});

test("nothing a pane said becomes markup", () => {
  const { code } = module("claudeChat.js");
  expect(code).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|document\.write/);
});
