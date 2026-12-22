// The design site's conch-chat (claude-mods/plugins/conch-chat): a made-up
// session that answers the chat view (ui/src/claudeChat.js) as the mod does,
// through the mod's own rows. One conversation to look at, a question while
// one is asked for ("ask me"), and a prompt typed into the pane gets a
// streamed answer. In memory, no randomness.
import { Conversation, isPasted, pack, rowsFor } from "../../claude-mods/plugins/conch-chat/hooks/rows.ts";
import type { Part } from "../../claude-mods/plugins/conch-chat/hooks/rows.ts";

const said = (text: string): Part => ({ k: "text", text });
const tool = (name: string, line: string, out: string, diff: string[] = [], st: "ok" | "err" = "ok"): Part =>
  ({ k: "tool", id: `${name}${line}`, name, line, st, out, diff, cutDiff: 0 });

const ANSWER = "The offset was **one row short**: `rowAt()` rounded down before the scroll position was added.\n\n" +
  "| Before | After |\n|---|---|\n| row 41 | row 42 |\n\nI can add a test for the last row too.";

export class DemoChat {
  private c = new Conversation();
  private viewers = new Map<string, { epoch: number; rev: number }>();
  private box = "";
  private state = "idle";
  private turnAt = 0;
  private live: { id: string; k: string; from: number; t: string[]; tool: string } | null = null;
  private ask: Record<string, unknown> | null = null;
  private once: Record<string, unknown> = {};
  private turn = 0;

  constructor(private changed: (report: Record<string, unknown>) => void, private delay: (ms: number) => Promise<unknown>) {
    this.c.reset(1);
    for (let i = 1; i <= 24; i++) {
      this.c.push("user", [said(`Earlier question ${i}`)]);
      this.c.push("claude", [said(`Earlier answer ${i}.`)]);
    }
    this.c.push("user", [said("the minimap jumps a row when I click near the bottom, look at @ui/src/minimap.js")]);
    this.c.push("claude", [{ k: "think", text: "The click handler maps y to a row. Near the bottom the scroll offset matters." }]);
    this.c.push("claude", [tool("Read", "ui/src/minimap.js", "  88  function rowAt(y) {\n  89    return Math.floor(y / ROW) + top;\n  90  }")]);
    this.c.push("claude", [tool("Edit", "ui/src/minimap.js", "Updated ui/src/minimap.js", ["-  return Math.floor(y / ROW) + top;", "+  return Math.floor(y / ROW + top);"])]);
    this.c.push("claude", [tool("Bash", "bun test ui/test/minimap.test.js", "31 pass\n0 fail")]);
    this.c.push("claude", [said(ANSWER)]);
  }

  report(): Record<string, unknown> {
    const base = { v: 1, session: "7d2f0c1e-demo", cwd: "/Users/hutson/code/conch", state: this.state, waitingFor: null };
    if (!this.viewers.size) return { ...base, open: false };
    const all = [...this.viewers.values()];
    const since = Math.min(...all.map((v) => (v.epoch === this.c.epoch ? v.rev : 0)));
    const first = Math.max(0, this.c.rows.length - 40);
    const page = this.once.page as { from: number; to: number } | undefined;
    const { page: _, ...once } = this.once;
    return {
      ...base, open: true, epoch: this.c.epoch, base: since, first, total: this.c.rows.length, hasEarlier: false, live: this.live, ask: this.ask,
      model: "claude-opus-5-6", mode: "", shell: false, turnAt: this.turnAt, reply: null, whole: null, commands: null, ...once,
      ...rowsFor(this.c, { since, floor: first, ...(page ? { page } : {}) }, 30_000),
    };
  }

  private tell(once: Record<string, unknown> = {}) {
    this.once = once;
    this.changed(this.report());
  }

  act(action: string, target: string): boolean {
    const [a = "", ...rest] = target.split(":");
    if (action === "watch") {
      this.viewers.set(a, { epoch: Number(rest[0]), rev: Number(rest[1]) });
      this.tell();
    } else if (action === "leave") {
      this.viewers.delete(a);
      this.tell();
    } else if (action === "page") this.tell({ page: { from: Math.max(0, Number(a) - 30), to: Number(a) } });
    else if (action === "whole") {
      const p = this.c.rows[Number(a)]?.parts[Number(rest[0])];
      if (p) this.tell({ whole: { n: Number(a), p: Number(rest[0]), t: pack(p.k === "tool" ? p.out : p.text) } });
    } else if (action === "commands") {
      this.tell({ commands: [["compact", "Shorten the conversation"], ["context", "Show what fills the context"], ["model", "Pick a model"], ["review", "Review a change"]] });
    } else if (action === "ready") this.tell({ reply: this.box ? { nonce: a, ok: false, why: "draft" } : { nonce: a, ok: true } });
    else if (action === "check") this.tell({ reply: isPasted(this.box, rest.join(":")) ? { nonce: a, ok: true } : { nonce: a, ok: false, why: "elsewhere" } });
    else if (action === "answer") {
      this.ask = null;
      this.c.push("claude", [tool("AskUserQuestion", "Which test runner?", `Answered: ${rest.join(":")}`)]);
      this.state = "idle";
      this.tell();
    } else if (action === "stop") {
      this.turn++;
      this.state = "idle";
      this.live = null;
      this.c.push("note", [{ k: "note", text: "Stopped." }]);
      this.tell();
    } else return action === "pass";
    return true;
  }

  /// Bytes typed into the pane, while a chat is open: a paste goes in the
  /// box, Enter sends it. False for anything else, which is the terminal's.
  typed(data: string): boolean {
    if (!this.viewers.size) return false;
    const paste = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(data);
    if (paste) {
      this.box += paste[1];
      return true;
    }
    if (data !== "\r" || !this.box) return false;
    const text = this.box;
    this.box = "";
    void this.answer(text);
    return true;
  }

  private async answer(text: string) {
    const mine = ++this.turn;
    this.c.push("user", [said(text)]);
    this.state = "busy";
    this.turnAt = Date.now();
    this.tell();
    if (/ask me/i.test(text)) {
      this.ask = { id: "toolu_demo", qs: [{ q: ["Which test runner?"], h: "Runner", multi: false, opts: [{ l: "bun", d: "What the repo uses" }, { l: "node", d: "The built-in one" }] }] };
      return this.tell();
    }
    const words = ANSWER.split(/(?<=\s)/);
    for (let i = 4; i <= words.length + 3; i += 4) {
      await this.delay(120);
      if (mine !== this.turn) return;
      this.live = { id: `t${mine}`, k: "text", from: 0, t: pack(words.slice(0, i).join("")), tool: "" };
      this.tell();
    }
    this.live = null;
    this.c.push("claude", [said(ANSWER)]);
    this.state = "idle";
    this.tell();
  }
}


