// ⌘I in the terminal (termAskUi.js), end to end against harness.js's fake
// backend: the popover opens under the prompt, the prompt it sends carries
// the host's facts and the shell's last block, a destructive answer gets its
// warning and its Dry run, and Insert types the command into the shell's
// input line with no Enter after it. ⌘K is still the terminal's clear.
//
// claude_complete and host_facts are scripted; nothing runs the real CLI.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const GEN = 100;
const ANSWER =
  "<command>find logs -name '*.log.*' -mtime +14 | xargs -r rm --</command>\n" +
  "<explain>Removes rotated logs older than 14 days.</explain>\n" +
  "<dryrun>find logs -name '*.log.*' -mtime +14 | xargs -r ls -l --</dryrun>";

async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

async function boot() {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: "/Users/me/site", lastUsed: 1 }], activeAnchorId: "l1" }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", () => GEN);
    b.on("host_facts", () => ({ os: "Linux 6.8.0 x86_64", distro: "Ubuntu 24.04.1 LTS", shell: "/usr/bin/zsh" }));
    b.on("claude_complete", () => ANSWER);
  });
  ui.page.setDefaultTimeout(5000);
  expect(await until(() => ui.backend.callsOf("pty_spawn").length > 0)).toBe(true);
  const termId = ui.backend.callsOf("pty_spawn")[0].termId;
  const out = (s) => ui.backend.emit(`pty://output/${termId}`, { gen: GEN, bytes: [...Buffer.from(s)] });
  // A shell with OSC 133 marks: one finished `du` block, then a fresh prompt.
  const A = "\x1b]133;A\x07", B = "\x1b]133;B\x07", C = "\x1b]133;C\x07", D = (n) => `\x1b]133;D;${n}\x07`;
  await ui.page.waitForSelector("#terminal-pane .xterm");
  out(`${A}$ ${B}du -sh *\r\n${C}4.1G\tlogs\r\n19G\tdata\r\n${D(0)}${A}$ ${B}`);
  await ui.page.waitForTimeout(200);
  return { ...ui, termId };
}

describe.skipIf(!ready)("⌘I describe it, get the command", () => {
  test("ask, warn, dry run, insert without Enter", async () => {
    const ui = await boot();
    try {
      await ui.page.click("#terminal-pane .xterm");
      await ui.page.keyboard.press("Meta+i");
      await ui.page.waitForSelector(".term-ask .ta-input");
      expect(await ui.page.evaluate(() => document.activeElement?.className)).toBe("ta-input");
      // The chip names the host's facts once they're in.
      expect(await until(() => ui.page.evaluate(() => document.querySelector(".ta-chip")?.textContent === "Ubuntu · zsh · ~/site"))).toBe(true);

      await ui.page.keyboard.type("delete rotated logs older than 14 days");
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForSelector(".term-ask .ta-cmd");
      expect(await until(() => ui.page.evaluate(() => !document.querySelector(".ta-out").hidden))).toBe(true);

      const [call] = ui.backend.callsOf("claude_complete");
      expect(call.prompt).toContain("Host: this machine");
      expect(call.prompt).toContain("OS: Ubuntu 24.04.1 LTS (Linux 6.8.0 x86_64)");
      expect(call.prompt).toContain("Shell: zsh (/usr/bin/zsh)");
      expect(call.prompt).toContain("Working directory: /Users/me/site");
      // Read back from the xterm buffer, so the tab is a run of spaces.
      expect(call.prompt).toMatch(/\$ du -sh \* \(exit 0\)\n4\.1G\s+logs\n19G\s+data/);
      expect(call.prompt.trimEnd().endsWith("Request: delete rotated logs older than 14 days")).toBe(true);
      expect(ui.backend.callsOf("host_facts")[0].conn).toBeNull();

      const view = () => ui.page.evaluate(() => ({
        cmd: document.querySelector(".ta-cmd").textContent,
        explain: document.querySelector(".ta-explain").textContent,
        risk: document.querySelector(".ta-risk").hidden ? "" : document.querySelector(".ta-risk").textContent,
        rect: document.querySelector(".term-ask").getBoundingClientRect().toJSON(),
      }));
      let v = await view();
      expect(v.cmd).toBe("find logs -name '*.log.*' -mtime +14 | xargs -r rm --");
      expect(v.explain).toBe("Removes rotated logs older than 14 days.");
      expect(v.risk).toContain("deletes files");
      expect(v.rect.width).toBeGreaterThan(200);

      // ⌥↩ swaps in the dry run; Insert would type that one.
      await ui.page.keyboard.press("Alt+Enter");
      v = await view();
      expect(v.cmd).toBe("find logs -name '*.log.*' -mtime +14 | xargs -r ls -l --");
      expect(v.risk).toBe("");
      await ui.page.keyboard.press("Alt+Enter"); // and back
      expect((await view()).cmd).toContain("xargs -r rm --");

      // ↩ on the empty field: Insert. Typed, not run — no \r anywhere.
      const before = ui.backend.callsOf("pty_write").length;
      await ui.page.keyboard.press("Enter");
      expect(await until(() => ui.backend.callsOf("pty_write").length > before)).toBe(true);
      const typed = ui.backend.callsOf("pty_write").slice(before).map((c) => c.data).join("");
      expect(typed).toBe("find logs -name '*.log.*' -mtime +14 | xargs -r rm --");
      expect(typed).not.toContain("\r");
      expect(await ui.page.evaluate(() => !!document.querySelector(".term-ask"))).toBe(false);
      expect(await ui.page.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea"))).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a long output is read only to its tail, and says how much came before", async () => {
    const ui = await boot();
    try {
      // 200 lines, one of them wrapped over three rows — still one line.
      const A = "\x1b]133;A\x07", B = "\x1b]133;B\x07", C = "\x1b]133;C\x07", D = "\x1b]133;D;1\x07";
      const rows = Array.from({ length: 200 }, (_, n) => (n === 190 ? "w".repeat(200) : `line ${n}`));
      ui.backend.emit(`pty://output/${ui.termId}`, { gen: GEN,
        bytes: [...Buffer.from(`${A}$ ${B}make\r\n${C}${rows.join("\r\n")}\r\n${D}${A}$ ${B}`)] });
      await ui.page.waitForTimeout(200);
      await ui.page.click("#terminal-pane .xterm");
      await ui.page.keyboard.press("Meta+i");
      await ui.page.waitForSelector(".term-ask .ta-input");
      await ui.page.keyboard.type("why did it fail");
      await ui.page.keyboard.press("Enter");
      expect(await until(() => ui.backend.callsOf("claude_complete").length === 1)).toBe(true);
      const prompt = ui.backend.callsOf("claude_complete")[0].prompt;
      expect(prompt).toContain(`$ make (exit 1)\n… (185 earlier lines)\nline 185\n`);
      expect(prompt).toContain(`\n${"w".repeat(200)}\n`);
      expect(prompt).toContain("\nline 199\n");
      expect(prompt).not.toContain("line 184");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Refine re-asks with the conversation; Esc closes; ⌘K still clears", async () => {
    const ui = await boot();
    try {
      await ui.page.click("#terminal-pane .xterm");
      await ui.page.keyboard.press("Meta+i");
      await ui.page.waitForSelector(".term-ask .ta-input");
      await ui.page.keyboard.type("delete old logs");
      await ui.page.keyboard.press("Enter");
      expect(await until(() => ui.page.evaluate(() => !document.querySelector(".ta-out").hidden))).toBe(true);
      await ui.page.keyboard.type("only under logs/archive");
      await ui.page.keyboard.press("Enter");
      expect(await until(() => ui.backend.callsOf("claude_complete").length === 2)).toBe(true);
      const second = ui.backend.callsOf("claude_complete")[1].prompt;
      expect(second).toContain("Request: delete old logs\nYou answered: <command>find logs");
      expect(second).toContain("Follow-up (answer with the revised command): only under logs/archive");

      await ui.page.keyboard.press("Escape");
      expect(await ui.page.evaluate(() => !!document.querySelector(".term-ask"))).toBe(false);
      expect(await ui.page.evaluate(() => document.activeElement?.classList.contains("xterm-helper-textarea"))).toBe(true);
      expect(ui.backend.callsOf("pty_write").map((c) => c.data).join("")).not.toContain("find");

      // ⌘K is still the clear: the scrollback's du block goes.
      const screen = () => ui.page.evaluate(async () => {
        const buf = (await import("/src/terminals.js")).activeTerm().buffer.active;
        let text = "";
        for (let i = 0; i < buf.length; i++) text += buf.getLine(i).translateToString(true) + "\n";
        return text;
      });
      expect(await screen()).toContain("4.1G");
      await ui.page.keyboard.press("Meta+k");
      expect(await ui.page.evaluate(() => !!document.querySelector(".term-ask"))).toBe(false);
      expect(await until(async () => !(await screen()).includes("4.1G"))).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
