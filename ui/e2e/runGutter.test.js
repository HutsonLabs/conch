// The run / test gutter (#9) end to end on harness.js's fake backend: a bun
// test file opens with a ▶ per describe / test; the ▶ types the right command
// into the anchor's shell (never the agent's split), the shell's OSC 133
// block comes back as pty bytes, and the gutter turns into ✓ / ✗ with the
// describe's tally and the failure's words on the line that failed. Then the
// same from the JUnit file alone (the rows gone, as under tmux), ⌃⇧R
// reruns only what failed, "Ask agent to fix" types into the agent's TUI
// without a ↩, and a busy shell is never typed into — a new tab is.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const ROOT = "/Users/me/site";
const F = `${ROOT}/ui/test/splitTree.test.js`;
const SRC = [
  'import { describe, test, expect } from "bun:test";',
  "describe('splitTree', () => {",
  "  test('splits a leaf into a row', () => {",
  "    expect(split(leaf('a'), 'row').dir).toBe('row');",
  "  });",
  "  test('closes a pane and collapses its parent', () => {",
  "    expect(close(row(), 'a')).toBe(leaf('b'));",
  "  });",
  "  test('resizes the ratio within bounds', () => {",
  "    const n = resize(row(0.8), 0.1);",
  "    expect(n.ratio).toBe(0.85);",
  "  });",
  "});",
  "",
].join("\n");

const enc = (s) => [...new TextEncoder().encode(s)];
const OSC = (s) => `\x1b]133;${s}\x07`;
const block = (cmd, lines, exit) =>
  `${OSC("A")}$ ${OSC("B")}${cmd}\r\n${OSC("C")}${lines.map((l) => `${l}\r\n`).join("")}${OSC(`D;${exit}`)}`;
const prompt = `${OSC("A")}$ ${OSC("B")}`;
const cwd = (p) => `\x1b]7;file://mac${p}\x07`;

// What bun prints for the describe, as xterm keeps it (ANSI gone).
const BUN_OUT = [
  "bun test v1.4.2 (43848b5a7)",
  "",
  "ui/test/splitTree.test.js:",
  "✓ splitTree > splits a leaf into a row [0.11ms]",
  "✓ splitTree > closes a pane and collapses its parent [0.05ms]",
  "error: expect(received).toBe(expected)",
  "",
  "Expected: 0.85",
  "Received: 0.9",
  "",
  `      at <anonymous> (${F}:11:20)`,
  "✗ splitTree > resizes the ratio within bounds [0.30ms]",
  "",
  " 2 pass",
  " 1 fail",
  "Ran 3 tests across 1 file. [12.00ms]",
];

const JUNIT = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="3" failures="1">
  <testsuite name="ui/test/splitTree.test.js" file="ui/test/splitTree.test.js" tests="3" failures="1">
    <testsuite name="splitTree" file="ui/test/splitTree.test.js" line="2" tests="3" failures="1">
      <testcase name="splits a leaf into a row" classname="splitTree" time="0.0001" file="ui/test/splitTree.test.js" line="3" />
      <testcase name="closes a pane and collapses its parent" classname="splitTree" time="0.0001" file="ui/test/splitTree.test.js" line="6" />
      <testcase name="resizes the ratio within bounds" classname="splitTree" time="0.0003" file="ui/test/splitTree.test.js" line="9">
        <failure type="AssertionError" message="expect(received).toBe(expected)&#10;&#10;Expected: 0.85&#10;Received: 0.9&#10;">AssertionError: expect(received).toBe(expected)&#10;&#10;Expected: 0.85&#10;Received: 0.9&#10;&#10;      at ui/test/splitTree.test.js:11:20&#10;</failure>
      </testcase>
    </testsuite>
  </testsuite>
</testsuites>`;

// Every mark but the gutter's hidden width spacer.
const MARK = '.cm-run-gutter .cm-gutterElement:not([style*="visibility"]) .cm-run-mark';
const markAt = (n) => `${MARK} >> nth=${n}`;

const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
};

async function boot({ report = null, extra = [], open = F, marks = 4 } = {}) {
  const files = new Map([[F, SRC], [`${ROOT}/bunfig.toml`, "[test]\n"], [`${ROOT}/package.json`, "{}"], ...extra]);
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, anchors: [{ id: "l1", path: ROOT, lastUsed: 1 }], activeAnchorId: "l1", servers: [] }));
    b.on("host_facts", () => ({ os: "Darwin", distro: "", shell: "/bin/zsh" }));
    b.on("pty_spawn", () => 1);
    // A directory listing off the file map: every path's parent dirs too.
    b.on("fs_list", ({ path }) => {
      const pre = path === "/" ? "/" : `${path}/`;
      const seen = new Map();
      for (const p of files.keys()) {
        if (!p.startsWith(pre)) continue;
        const rest = p.slice(pre.length);
        const name = rest.split("/")[0];
        seen.set(name, { name, path: pre + name, isDir: rest.includes("/") });
      }
      return { entries: [...seen.values()], capped: false, total: seen.size };
    });
    b.on("fs_read_text", ({ path }) => {
      if (path.startsWith("/tmp/term-hut-run-")) {
        if (report == null) throw `No such file or directory: ${path}`;
        return report;
      }
      const text = files.get(path);
      if (text === undefined) throw `No such file or directory: ${path}`;
      return text;
    });
  });
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
  ui.ids = () => ui.backend.callsOf("pty_spawn").map((a) => a.termId);
  ui.out = (id, s) => ui.backend.emit(`pty://output/${id}`, { gen: 1, bytes: enc(s) });
  ui.writes = () => ui.backend.callsOf("pty_write");
  // The shell has drawn its prompt in the project root.
  ui.out(ui.ids()[0], cwd(ROOT) + prompt);
  await ui.page.evaluate(async (p) => {
    await (await import("/src/editor.js")).openInEditor(p);
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  }, open);
  await ui.page.waitForFunction(([sel, n]) => document.querySelectorAll(sel).length === n, [MARK, marks]);
  ui.marks = () => ui.page.evaluate((sel) => [...document.querySelectorAll(sel)].map((e) => e.textContent), MARK);
  ui.notes = () => ui.page.evaluate(() => [...document.querySelectorAll(".cm-run-note")].map((n) => n.textContent));
  /// The command the gutter typed into `termId` since write `from`.
  ui.typed = async (termId, from) => {
    let w = [];
    await until(() => {
      w = ui.writes().slice(from).filter((x) => x.termId === termId);
      return w.some((x) => x.data === "\r");
    });
    return w.map((x) => x.data).join("").replace(/\r$/, "");
  };
  ui.files = files;
  return ui;
}


describe.skipIf(!ready)("run / test gutter", () => {
  test("▶ on the describe → the command in the shell → ✓ ✓ ✗, the tally, the failure on its line", async () => {
    const ui = await boot();
    try {
      expect(await ui.marks()).toEqual(["▶", "▶", "▶", "▶"]);
      const [shell] = ui.ids();
      const from = ui.writes().length;
      await ui.page.click(markAt(0));
      const cmd = await ui.typed(shell, from);
      expect(cmd).toMatch(/^bun test \.\/ui\/test\/splitTree\.test\.js -t '\^splitTree ' --reporter=junit --reporter-outfile=\/tmp\/term-hut-run-[a-z0-9]+\.xml$/);
      // While it runs, every target pulses.
      expect(await until(async () => (await ui.marks()).every((m) => m === "●"))).toBe(true);
      // The caret stayed in the editor.
      expect(await ui.page.evaluate(() => !!document.activeElement.closest("#editor-pane"))).toBe(true);

      // The shell runs it: a block, exit 1. No reporter file (bun died
      // before writing it, say): the rows are read instead.
      ui.out(shell, block(cmd, BUN_OUT, 1) + prompt);
      expect(await until(async () => (await ui.marks()).join(" ") === "✗ ✓ ✓ ✗ ●")).toBe(true);
      const notes = await ui.notes();
      expect(notes[0]).toMatch(/^2 passed · 1 failed · \d/);
      expect(notes[1]).toMatch(/^Expected 0\.85 · Received 0\.9 — run \d\d:\d\d$/);
      // The note sits on line 11, the expect that failed; its ● too.
      expect(await ui.page.evaluate(() => {
        const n = document.querySelector(".cm-run-note-fail");
        return n.closest(".cm-line").textContent.startsWith("    expect(n.ratio).toBe(0.85);");
      })).toBe(true);
      // The run is an ordinary #2 block in the shell, with its chip.
      await ui.page.evaluate(() => window.dispatchEvent(new CustomEvent("show-panel", { detail: "terminal" })));
      await ui.page.waitForSelector(".blk-chip.err");

      // ⌃⇧R from the editor: only the failed test, by its full name.
      await ui.page.evaluate(() => window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" })));
      await ui.page.click("#editor-host .cm-content");
      const from2 = ui.writes().length;
      await ui.page.keyboard.press("Control+Shift+KeyR");
      const cmd2 = await ui.typed(shell, from2);
      expect(cmd2).toMatch(/^bun test \.\/ui\/test\/splitTree\.test\.js -t '\^splitTree resizes the ratio within bounds\$' --reporter=junit /);
      ui.out(shell, block(cmd2, ["✓ splitTree > resizes the ratio within bounds [0.2ms]", " 1 pass"], 0) + prompt);
      // Only that test changed; the describe's tally is the file's last word on it.
      expect(await until(async () => (await ui.marks()).join(" ") === "✗ ✓ ✓ ✓")).toBe(true);
      expect((await ui.notes()).some((n) => n.startsWith("Expected"))).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the JUnit file alone (the rows gone, as under tmux) still gives per-test results", async () => {
    const ui = await boot({ report: JUNIT });
    try {
      const [shell] = ui.ids();
      const from = ui.writes().length;
      // ⌃R with the caret in the failing test's body runs that test.
      await ui.page.click("#editor-host .cm-content");
      await ui.page.evaluate(async () => {
        const v = (await import("/src/editor.js")).activeEditorView();
        v.dispatch({ selection: { anchor: v.state.doc.line(10).from + 4 } });
      });
      await ui.page.keyboard.press("Control+KeyR");
      const cmd = await ui.typed(shell, from);
      expect(cmd).toMatch(/-t '\^splitTree resizes the ratio within bounds\$'/);
      const rep = /--reporter-outfile=(\S+)/.exec(cmd)[1];
      // An empty block: nothing on the rows to parse.
      ui.out(shell, block(cmd, [], 1) + prompt);
      expect(await until(async () => (await ui.marks()).join(" ") === "▶ ▶ ▶ ✗ ●")).toBe(true);
      expect((await ui.notes())[0]).toMatch(/^Expected 0\.85 · Received 0\.9 — run /);
      // It was read from the run's own file, on the file's host.
      expect(ui.backend.callsOf("fs_read_text").some((a) => a.path === rep && a.conn === null)).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the menu, Ask agent to fix into the agent's split (no ↩), and a busy shell is never typed into", async () => {
    const ui = await boot();
    try {
      // A second split, running Claude Code (its title, and it brackets pastes).
      await ui.page.evaluate(() => window.dispatchEvent(new CustomEvent("show-panel", { detail: "terminal" })));
      await ui.page.click(".term-shell");
      await ui.page.keyboard.press("Meta+d");
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 2);
      const [shell, agent] = ui.ids();
      ui.out(agent, "\x1b]0;✳ Claude Code\x07\x1b[?2004h");
      await ui.page.evaluate(() => window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" })));

      // A run with the agent's split focused still goes to the shell.
      const from = ui.writes().length;
      await ui.page.click(markAt(3));
      const cmd = await ui.typed(shell, from);
      expect(ui.writes().slice(from).every((w) => w.termId === shell)).toBe(true);
      ui.out(shell, block(cmd, BUN_OUT.filter((l) => !l.startsWith("✓")), 1) + prompt);
      expect(await until(async () => (await ui.marks()).join(" ") === "▶ ▶ ▶ ✗ ●")).toBe(true);

      // Right-click: the actions, then what runs it and how.
      await ui.page.click(markAt(3), { button: "right" });
      await ui.page.waitForSelector(".tree-menu");
      const rows = await ui.page.evaluate(() => [...document.querySelectorAll(".tree-menu button")].map((b) => [b.textContent, b.disabled]));
      expect(rows).toEqual([
        ["Run 'resizes the ratio within bounds' (⌃R)", false],
        ["Rerun failed only (⌃⇧R)", false],
        ["Ask agent to fix", false],
        ["Copy command", false],
        ["bun test · detected from bunfig.toml", true],
        ["runs as: bun test ./ui/test/splitTree.test.js -t '^splitTree resizes the ratio within bounds$'", true],
      ]);
      const from2 = ui.writes().length;
      await ui.page.click(".tree-menu button >> text=Ask agent to fix");
      expect(await until(() => ui.writes().slice(from2).length > 0)).toBe(true);
      await new Promise((r) => setTimeout(r, 300));
      const sent = ui.writes().slice(from2);
      expect(sent.map((w) => w.termId)).toEqual([agent]);
      expect(sent[0].data.startsWith("\x1b[200~The test `splitTree > resizes the ratio within bounds` fails (ui/test/splitTree.test.js:11). Please fix it.")).toBe(true);
      expect(sent[0].data).toContain("Expected: 0.85\rReceived: 0.9");
      expect(sent[0].data.endsWith("\x1b[201~")).toBe(true); // pasted, not submitted

      // The shell is busy now (C, no D): ⌃R opens a new tab rather than type into it.
      ui.out(shell, `${OSC("A")}$ ${OSC("B")}sleep 100\r\n${OSC("C")}`);
      await ui.page.evaluate(() => window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" })));
      await ui.page.click("#editor-host .cm-content");
      const from3 = ui.writes().length;
      await ui.page.keyboard.press("Control+KeyR");
      expect(await until(() => ui.ids().length === 3)).toBe(true);
      const fresh = ui.ids()[2];
      ui.out(fresh, cwd(ROOT) + prompt);
      const cmd3 = await ui.typed(fresh, from3);
      expect(cmd3).toMatch(/^bun test /);
      expect(ui.writes().slice(from3).some((w) => w.termId === shell || w.termId === agent)).toBe(false);
      // Said in the bell (the popup may be rationed behind an earlier info).
      expect(await until(() => ui.page.evaluate(async () =>
        (await import("/src/toast.js")).notifyLog().entries.some((e) => e.message.startsWith("Every shell here was busy — running in a new tab"))))).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("two quick ⌃R presses type the command once", async () => {
    const ui = await boot();
    try {
      const [shell] = ui.ids();
      await ui.page.click("#editor-host .cm-content");
      await ui.page.evaluate(async () => {
        const v = (await import("/src/editor.js")).activeEditorView();
        v.dispatch({ selection: { anchor: v.state.doc.line(10).from + 4 } });
      });
      const from = ui.writes().length;
      // The second lands while the first is still detecting the runner.
      await ui.page.keyboard.press("Control+KeyR");
      await ui.page.keyboard.press("Control+KeyR");
      const cmd = await ui.typed(shell, from);
      expect(cmd).toMatch(/^bun test /);
      await new Promise((r) => setTimeout(r, 500));
      expect(ui.writes().slice(from).filter((w) => w.termId === shell && w.data === "\r")).toHaveLength(1);
      expect(await until(() => ui.page.evaluate(() =>
        [...document.querySelectorAll(".toast")].some((t) => t.textContent.startsWith("Already running"))))).toBe(true);
      // The run still comes back, and the claim is gone after it: ⌃R runs again.
      ui.out(shell, block(cmd, ["✓ splitTree > resizes the ratio within bounds [0.2ms]", " 1 pass"], 0) + prompt);
      expect(await until(async () => (await ui.marks()).join(" ") === "▶ ▶ ▶ ✓")).toBe(true);
      const from2 = ui.writes().length;
      await ui.page.keyboard.press("Control+KeyR");
      expect(await ui.typed(shell, from2)).toMatch(/^bun test .* -t '\^splitTree resizes the ratio within bounds\$'/);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("cargo (no reporter file): a zsh RPROMPT on the command row still brings the result back", async () => {
    const LIB = `${ROOT}/crate/src/lib.rs`;
    const RS = [
      "pub fn add(a: i32, b: i32) -> i32 { a + b }",
      "",
      "#[cfg(test)]",
      "mod tests {",
      "    #[test]",
      "    fn adds() {",
      "        assert_eq!(super::add(1, 2), 3);",
      "    }",
      "}",
      "",
    ].join("\n");
    const ui = await boot({
      extra: [[LIB, RS], [`${ROOT}/crate/Cargo.toml`, '[package]\nname = "x"\nversion = "0.1.0"\n']],
      open: LIB, marks: 2,
    });
    try {
      const [shell] = ui.ids();
      const from = ui.writes().length;
      await ui.page.click(markAt(1));
      const cmd = await ui.typed(shell, from);
      expect(cmd).toBe("cd /Users/me/site/crate && cargo test tests::adds -- --exact");
      expect(await until(async () => (await ui.marks()).includes("●"))).toBe(true);
      // The row as zsh leaves it: the command, then the RPROMPT at the right edge.
      ui.out(shell, block(`${cmd}          10:42`, [
        "running 1 test",
        "test tests::adds ... ok",
        "",
        "test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
      ], 0) + prompt);
      expect(await until(async () => (await ui.marks()).join(" ") === "▶ ✓")).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
