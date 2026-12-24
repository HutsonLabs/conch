// The chat view (ui/src/claudeChat.js) over a tab's terminal, on harness.js's
// fake backend: the switch only where the conch-chat mod is on, the terminal
// left mounted at its size, a prompt typed in as a paste and an Enter only
// once the mod saw it land, a refusal that keeps the text, a question, a
// permission, and the way back. The mod is the design site's DemoChat, which
// packs its reports with the mod's own code.
import { test, expect, describe } from "bun:test";
import { DemoChat } from "../../design/app/chat.ts";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;

const JOB = "2d474550";
async function boot({ on = true, job = null } = {}) {
  let pid = 0, backend = null, term = null, over = {}, chatOn = on, shows = null;
  const typed = [];
  const reports = [{ id: "conch-status-bridge", state: "idle", turns: 0 }];
  const emit = () => term && backend.emit(`pty://mods/${term}`, { gen: 1, now: Date.now(), job: shows, mods: [...reports, { id: "conch-chat", ...chat.report(), ...over }] });
  const chat = new DemoChat(() => emit(), (ms) => new Promise((r) => setTimeout(r, ms / 4)));
  const mods = () => ({
    claude: { installed: true, version: "2.1.355" }, dir: "", bundled: true, reload: false, error: null,
    mods: ["conch-status-bridge", "conch-chat"].map((name) => ({ name, title: name, description: "", defaultEnabled: true, enabled: name !== "conch-chat" || chatOn, installed: true })),
  });
  const ui = await openUi(pw, (b) => {
    backend = b;
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: "/Users/me/site", lastUsed: 1 }], activeAnchorId: "l1", servers: [] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("fs_search", ({ query }) => ["ui/src/minimap.js", "ui/src/main.js"].filter((p) => p.includes(query)));
    b.on("pty_spawn", ({ termId }) => {
      term = termId;
      return ++pid;
    });
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
    b.on("claude_mods_list", mods);
    b.on("pty_write", ({ data }) => {
      typed.push(data);
      chat.typed(data);
      return null;
    });
    b.on("claude_mod_action", ({ mod, action, target }) => (mod === "conch-chat" ? chat.act(action, target ?? "") : true));
  });
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForSelector(".term-tab .xterm");
  // No slide of the card sidebar: the terminal's size is read where it ends up.
  await ui.page.addStyleTag({ content: "#panes, #mods-sidebar { transition: none !important; }" });
  // Claude Code takes marked pastes.
  await ui.page.waitForTimeout(300);
  backend.emit(`pty://output/${term}`, { gen: 1, seq: 0, bytes: [...new TextEncoder().encode("\x1b[?2004h")] });
  // A tab of `claude agents` with a session open: its id on the screen
  // (claudeJob.js), then that session's reports.
  const show = async (id) => {
    backend.emit(`pty://output/${term}`, { gen: 1, bytes: [...new TextEncoder().encode(`\x1b[2J\x1b[H\r\n  conch:${id} working`)] });
    const now = () => ui.page.evaluate(async (t) => (await import("/src/claudeModsModel.js")).paneViewOf(t)?.job, term);
    for (let i = 0; i < 50 && (await now()) !== id; i++) await ui.page.waitForTimeout(50);
    shows = id;
  };
  if (job) await show(job);
  emit();
  return {
    ...ui, typed, chat, emit, show, term: () => term,
    over(o) {
      over = o;
      emit();
    },
    turnOff() {
      chatOn = false;
      return ui.page.evaluate((state) => window.dispatchEvent(new CustomEvent("claude-mods-state", { detail: { conn: null, state } })), mods());
    },
  };
}
const sizeOf = (page) => page.evaluate(() => {
  const r = document.querySelector(".term-tab .xterm").getBoundingClientRect();
  return [r.width, r.height];
});
const openIt = async (ui) => {
  await ui.page.click('#tb-chat-cap [data-view="chat"]');
  await ui.page.waitForSelector(".cchat-row.user >> text=the minimap jumps a row");
};

describe.skipIf(!ready)("the chat view", () => {
  test("is offered only while the mod is on, opens over a terminal left as it was, and goes back", async () => {
    const off = await boot({ on: false });
    try {
      await off.page.waitForSelector("#tb-claude-cap:not([hidden])");
      expect(await off.page.isVisible("#tb-chat-cap")).toBe(false);
    } finally {
      await off.close();
    }
    const ui = await boot();
    try {
      await ui.page.waitForSelector("#tb-chat-cap:not([hidden])");
      // The terminal is what opens.
      expect(await ui.page.$(".cchat")).toBeNull();
      await ui.page.waitForSelector("#mods-sidebar:not([hidden])");
      await ui.page.waitForTimeout(200);
      const size = await sizeOf(ui.page);
      await openIt(ui);
      expect(await sizeOf(ui.page)).toEqual(size);
      expect(await ui.page.evaluate(() => document.activeElement.className)).toContain("cchat-input");
      expect(ui.backend.callsOf("claude_mods_shown").at(-1).mods).toContain("conch-chat");
      // Markdown, a diff, a folded thought, and the call's line.
      expect(await ui.page.textContent(".cchat-row.claude:last-of-type strong")).toBe("one row short");
      expect(await ui.page.locator(".cchat table").count()).toBe(1);
      expect(await ui.page.textContent(".cchat .mods-diff .add")).toContain("Math.floor(y / ROW + top)");
      expect(await ui.page.locator(".cchat-think-body").count()).toBe(0);
      await ui.page.click(".cchat-think summary");
      expect(await ui.page.textContent(".cchat-think-body")).toContain("scroll offset");
      // Earlier rows come when the top is reached, what was read staying put.
      expect(await ui.page.locator("text=/^Earlier question 1$/").count()).toBe(0);
      await ui.page.evaluate(() => (document.querySelector(".cchat-log").scrollTop = 0));
      await ui.page.waitForSelector(".cchat-row >> text=/^Earlier question 1$/", { state: "attached" });
      await ui.page.click('#tb-chat-cap [data-view="terminal"]');
      expect(await ui.page.$(".cchat")).toBeNull();
      expect(await ui.page.evaluate(() => !!document.activeElement.closest(".xterm"))).toBe(true);
      expect(await sizeOf(ui.page)).toEqual(size);
      await ui.page.waitForTimeout(100);
      expect(ui.backend.callsOf("claude_mods_shown").at(-1).mods).not.toContain("conch-chat");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a prompt goes in as one paste, then Enter, and the answer streams in", async () => {
    const ui = await boot();
    try {
      await openIt(ui);
      ui.typed.length = 0;
      await ui.page.keyboard.type("look at @mini");
      await ui.page.waitForSelector(".cchat-hit >> text=ui/src/minimap.js");
      await ui.page.keyboard.press("Tab");
      await ui.page.keyboard.press("Shift+Enter");
      await ui.page.keyboard.type("and fix it");
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForSelector(".cchat-live .msg");
      expect(ui.typed).toEqual(["\x1b[200~look at @ui/src/minimap.js \nand fix it\x1b[201~", "\r"]);
      expect(await ui.page.inputValue(".cchat-input")).toBe("");
      expect(await ui.page.isVisible(".cchat-stop")).toBe(true);
      await ui.page.waitForSelector(".cchat-status >> text=Ready");
      expect(await ui.page.locator(".cchat-row.user >> text=and fix it").count()).toBe(1);
      expect(await ui.page.locator(".cchat-row.claude strong").count()).toBe(2);
      // A command: listed though the list comes after the typing, and sent by
      // one Enter once it (or a file) is typed whole.
      ui.typed.length = 0;
      await ui.page.keyboard.type("/con");
      await ui.page.waitForSelector(".cchat-hit >> text=/context");
      await ui.page.keyboard.type("text");
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForFunction(() => !document.querySelector(".cchat-input").value);
      expect(ui.typed).toEqual(["\x1b[200~/context\x1b[201~", "\r"]);
      await ui.page.waitForSelector(".cchat-status >> text=Ready");
      ui.typed.length = 0;
      await ui.page.keyboard.type("@ui/src/main.js");
      await ui.page.waitForSelector(".cchat-hit >> text=ui/src/main.js");
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForFunction(() => !document.querySelector(".cchat-input").value);
      expect(ui.typed).toEqual(["\x1b[200~@ui/src/main.js\x1b[201~", "\r"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("with a draft in the terminal, or a paste that lands elsewhere, there is no Enter and the text stays", async () => {
    const ui = await boot();
    try {
      await openIt(ui);
      ui.typed.length = 0;
      ui.chat.box = "half a dra";
      await ui.page.keyboard.type("hello");
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForSelector(".cchat-note >> text=unsent draft");
      expect(ui.typed).toEqual([]);
      expect(await ui.page.inputValue(".cchat-input")).toBe("hello");
      ui.chat.box = "";
      ui.chat.typed = () => false;
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForSelector(".cchat-note >> text=nothing was sent");
      expect(ui.typed).toEqual(["\x1b[200~hello\x1b[201~"]);
      await ui.page.click(".cchat-note >> text=Show the terminal");
      expect(await ui.page.$(".cchat")).toBeNull();
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a question is answered here; a permission and a dialog are the terminal's", async () => {
    const ui = await boot();
    try {
      await openIt(ui);
      await ui.page.keyboard.type("ask me");
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForSelector(".cchat-ask legend >> text=Which test runner?");
      expect(await ui.page.isDisabled(".cchat-ask button[type=submit]")).toBe(true);
      await ui.page.check(".cchat-opt >> nth=1 >> input");
      await ui.page.click(".cchat-ask button[type=submit]");
      await ui.page.waitForSelector(".cchat-ask", { state: "detached" });
      expect(ui.backend.callsOf("claude_mod_action").filter((a) => a.action === "answer").map((a) => a.target)).toEqual(["toolu_demo:[[1]]"]);
      ui.over({ state: "waiting", waitingFor: "permission prompt" });
      await ui.page.waitForSelector(".cchat-wait >> text=asks for a permission in the terminal");
      ui.over({ state: "waiting", waitingFor: "dialog open" });
      await ui.page.waitForSelector(".cchat-wait >> text=dialog open in the terminal");
      ui.over({});
      await ui.page.waitForSelector(".cchat-wait:empty", { state: "attached" });
      // Switched off: the terminal has the pane again.
      await ui.turnOff();
      await ui.page.waitForSelector(".cchat", { state: "detached" });
      expect(await ui.page.isVisible("#tb-chat-cap")).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("what the pane's program sends is text, never markup", async () => {
    const ui = await boot();
    try {
      ui.chat.c.push("claude", [{ k: "text", text: '<img src=x onerror="window.pwned=1"> [x](javascript:alert(1))' }]);
      ui.chat.c.push("claude", [{ k: "tool", id: "x", name: "<b>Bash</b>", line: "<script>1</script>", st: "ok", out: "<i>o</i>", diff: ["+<u>d</u>"], cutDiff: 0 }]);
      await openIt(ui);
      expect(await ui.page.locator(".cchat :is(img, script, i, u), .cchat a[href^=javascript]").count()).toBe(0);
      expect(await ui.page.evaluate(() => window.pwned)).toBeUndefined();
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a background session has its chat too; one that leaves the pane mid-send gets no Enter, and its draft goes to no other", async () => {
    const ui = await boot({ job: JOB });
    try {
      await ui.page.waitForSelector("#tb-chat-cap:not([hidden])");
      await openIt(ui);
      ui.typed.length = 0;
      await ui.page.keyboard.type("go on");
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForSelector(".cchat-status >> text=Ready");
      expect(ui.typed).toEqual(["\x1b[200~go on\x1b[201~", "\r"]);
      // The pane turns to another session once the paste is in: the old mod
      // still says the text is there, and nothing more is typed.
      await ui.page.waitForFunction(() => !document.querySelector(".cchat-input").readOnly);
      ui.typed.length = 0;
      const typed = ui.chat.typed.bind(ui.chat);
      let moved = null;
      ui.chat.typed = (data) => {
        moved ??= ui.show("76a0ccf7").then(ui.emit);
        return typed(data);
      };
      // Its word on the paste comes only after the pane has moved.
      const act = ui.chat.act.bind(ui.chat);
      ui.chat.act = async (action, target) => {
        if (action === "check") await moved;
        return act(action, target);
      };
      await ui.page.keyboard.type("for the first one");
      await ui.page.keyboard.press("Enter");
      while (!moved) await ui.page.waitForTimeout(20);
      await moved;
      await ui.page.waitForSelector(".cchat-input");
      await ui.page.waitForTimeout(500);
      expect(ui.typed).toEqual(["\x1b[200~for the first one\x1b[201~"]);
      expect(await ui.page.inputValue(".cchat-input")).toBe("");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
