// Claude Code session logs (#28, #29): a .jsonl under ~/.claude/projects opens
// as a read-only transcript, the toggle shows the raw JSON (read-only too),
// "Search Claude Sessions" finds a turn and opens the transcript there, and
// the header's "Branch in new tab" starts `claude --resume <id> --fork-session`
// in a NEW terminal tab. The parsing, search and command line are pinned by
// ui/test/claudeLog.test.js and claudeBranch.test.js; this suite pins the
// wiring. The logs are ui/test/support/claude-log's hand-written fixtures.
//
// The backend is harness.js's fake. Needs ui/e2e's `bun install`
// (playwright-core) and a Chromium in Playwright's cache; without either the
// suite is skipped, not failed.
import { test, expect, describe } from "bun:test";
import { readFileSync } from "fs";
import { browserPath, openUi, playwright, workspaceReady } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/Users/ada/src/orbit";
const DIR = "/Users/ada/.claude/projects/-Users-ada-src-orbit";
const A = "5f0c8a2e-3b1d-4e6a-9c7f-2d8e1a4b6c90";
const B = "9a1e7b3c-6d2f-4a8b-b5c1-0e9f8d7c6b5a";
const fixture = (id) =>
  readFileSync(new URL(`../test/support/claude-log/-Users-ada-src-orbit/${id}.jsonl`, import.meta.url), "utf8");
const LOGS = { [`${DIR}/${A}.jsonl`]: fixture(A), [`${DIR}/${B}.jsonl`]: fixture(B) };

const until = async (fn, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
};

async function boot() {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ anchors: [{ id: "a1", name: "orbit", path: ROOT }], activeAnchorId: "a1", rev: 1 }));
    b.on("fs_list", ({ path }) => {
      if (path !== DIR) return { entries: [], capped: false, total: 0 };
      const entries = Object.keys(LOGS).map((p, i) => ({
        name: p.split("/").pop(), isDir: false, size: LOGS[p].length, mtime: 100 + i,
      }));
      return { entries, capped: false, total: entries.length };
    });
    b.on("resolve_local_dir", ({ path }) => (path === "~" ? "/Users/ada" : path));
    const read = (path) => {
      if (!(path in LOGS)) throw `not found: ${path}`;
      return LOGS[path];
    };
    b.on("fs_read_head", ({ path }) => ({ text: read(path), truncated: false, size: read(path).length }));
    b.on("fs_read_text", ({ path, withHash }) => (withHash ? { text: read(path), hash: "h" } : read(path)));
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
  });
  const { page } = ui;
  ui.open = (path) => page.evaluate(async (p) => {
    await (await import("/src/editor.js")).openInEditor(p);
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  }, path);
  ui.turns = () => page.$$eval("#preview-host .clog-turn", (els) => els.map((e) => e.className.replace("clog-turn ", "")));
  await workspaceReady(page, ROOT);
  return ui;
}

describe.skipIf(!ready)("Claude session logs", () => {
  test("a log opens as its transcript; the toggle shows the raw JSON, read-only", async () => {
    const ui = await boot();
    try {
      await ui.open(`${DIR}/${A}.jsonl`);
      expect(await until(async () => ((await ui.turns()).length === 5 ? true : null))).toBe(true);
      expect(await ui.turns()).toEqual(["clog-user", "clog-assistant", "clog-user", "clog-user", "clog-assistant"]);
      // One line per call — name, what it was about, how it came out — with
      // the tool results folded in rather than shown as turns.
      const tools = await ui.page.$$eval("#preview-host .clog-tool",
        (els) => els.map((e) => [...e.children].map((c) => c.textContent).join(" ")));
      expect(tools).toEqual(['Bash grep -rn "POLL" src/ … ✓', "Read /Users/ada/src/orbit/docs/missing.md ✗", "Edit /Users/ada/src/orbit/README.md"]);
      expect(await ui.page.textContent("#preview-host .clog-title")).toBe("orbit docs pass");
      const toggle = await ui.page.$("#editor-render");
      expect(await toggle.getAttribute("title")).toBe("Show the source");
      await toggle.click();
      const raw = await until(() => ui.page.evaluate(async () => {
        const v = (await import("/src/editor.js")).activeEditorView();
        return v && v.state.doc.length ? { readOnly: v.state.readOnly, text: v.state.doc.toString() } : null;
      }));
      expect(raw.readOnly).toBe(true);
      expect(raw.text).toBe(LOGS[`${DIR}/${A}.jsonl`]);
      expect(await toggle.getAttribute("title")).toBe("Show the transcript");
      expect(ui.backend.callsOf("fs_write_text")).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Search Claude Sessions finds the turn and opens the transcript there", async () => {
    const ui = await boot();
    try {
      await ui.page.evaluate(async () => (await import("/src/claudeLogSearch.js")).openClaudeLogSearch());
      await ui.page.waitForSelector(".clsearch .qopen-input");
      await until(() => ui.backend.callsOf("fs_read_head").length === 2);
      await ui.page.fill(".clsearch .qopen-input", "fake CLOCK");
      const rows = await until(async () => {
        const r = await ui.page.$$eval(".clsearch-row", (els) => els.map((e) => e.querySelector(".clsearch-snippet").textContent));
        return r.length ? r : null;
      });
      expect(rows).toEqual(["Use a fake clock, never sleep in tests.", "Switched to a fake clock; the suite no longer sleeps."]);
      expect(await ui.page.$$eval(".clsearch-row mark", (els) => els.map((e) => e.textContent))).toEqual(["fake", "clock", "fake", "clock"]);
      await ui.page.keyboard.press("Enter");
      const hit = await until(() => ui.page.$eval("#preview-host .clog-hit", (e) => e.dataset.n).catch(() => null));
      expect(hit).toBe("3");
      expect(await ui.page.$(".clsearch")).toBe(null);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Branch in new tab starts claude --resume --fork-session in a new tab, in the session's directory", async () => {
    const ui = await boot();
    try {
      // The terminal is up.
      await until(() => ui.backend.callsOf("pty_spawn").length >= 1);
      const before = ui.backend.callsOf("pty_spawn").length;
      await ui.open(`${DIR}/${A}.jsonl`);
      const btn = await until(() => ui.page.$('#editor-pane button[aria-label^="Start a new Claude session"]'));
      expect(await btn.textContent()).toBe("Branch in new tab");
      expect(await btn.isDisabled()).toBe(false);
      await btn.click();
      const cmd = `cd /Users/ada/src/orbit && claude --resume ${A} --fork-session\r`;
      const written = await until(() => {
        const w = ui.backend.callsOf("pty_write").find((x) => x.data === cmd);
        return w ?? null;
      });
      expect(written).not.toBe(null);
      // Into the shell the new tab just started — the only new one.
      const spawned = ui.backend.callsOf("pty_spawn").slice(before).map((a) => a.termId);
      expect(spawned).toEqual([written.termId]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
