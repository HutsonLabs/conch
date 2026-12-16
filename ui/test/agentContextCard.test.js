// Pins the agent context card (ui/src/agentContextCard.js): the model carries
// the spec's exact copy (title, CLAUDE.md / MCP empty states, footer), rows
// resolve to open/create actions on the anchor host's real files, skills wear
// their source tags, and the rendered popover matches the mockup's structure
// (docs/mockups/agentic-os/02-context.html). Rendering is exercised against a
// stub document — the renderer only needs createElement / className /
// textContent / appendChild / addEventListener, all of dom.js's surface.
import { test, expect } from "bun:test";
import {
  buildContextModel,
  actionableRows,
  moveSel,
  displayPath,
  homeFrom,
  performAction,
  renderAgentContextCard,
  applySel,
} from "../src/agentContextCard.js";

// A populated backend payload, shaped like agent_context's reply.
const CTX = {
  cwd: "/Users/hutson/code/term.hut",
  memory: {
    dir: "/Users/hutson/.claude/projects/-Users-hutson-code-term-hut/memory",
    file: "/Users/hutson/.claude/projects/-Users-hutson-code-term-hut/memory/MEMORY.md",
    entries: 1,
    first: "term.hut daemon topology",
  },
  claudeMd: {
    files: [{ path: "/Users/hutson/.claude/CLAUDE.md", scope: "user", lines: 34 }],
    repoPath: "/Users/hutson/code/term.hut/CLAUDE.md",
  },
  skills: [
    {
      name: "release",
      description: "cut a term.hut release — bump, build, tag, push",
      source: "project",
      path: "/Users/hutson/code/term.hut/.claude/skills/release/SKILL.md",
    },
    {
      name: "dataviz",
      description: "chart form, palette, mark specs",
      source: "user",
      path: "/Users/hutson/.claude/skills/dataviz/SKILL.md",
    },
  ],
  hooks: [
    {
      event: "PreToolUse",
      matcher: "impeccable",
      file: "/Users/hutson/code/term.hut/.claude/settings.json",
    },
  ],
  mcpServers: [],
};

const OPTS = { cwdLabel: "~/code/term.hut", branch: "main" };

function section(model, name) {
  return model.sections.find((s) => s.name === name);
}

// --- model: header, sections, copy ------------------------------------------

test("header carries the exact title and the cwd · branch subtitle", () => {
  const m = buildContextModel(CTX, OPTS);
  expect(m.title).toBe("What this agent knows");
  expect(m.subtitle).toBe("~/code/term.hut · main");
  // No branch (bare dir, unborn HEAD): the cwd stands alone, no dangling dot.
  expect(buildContextModel(CTX, { cwdLabel: "~/x" }).subtitle).toBe("~/x");
});

test("sections come in the mockup's order with its names", () => {
  const m = buildContextModel(CTX, OPTS);
  expect(m.sections.map((s) => s.name)).toEqual([
    "memory",
    "claude.md",
    "skills",
    "hooks",
    "mcp servers",
  ]);
});

test("footer copy is exact", () => {
  expect(buildContextModel(CTX, OPTS).footer).toBe(
    "Every row is a file on this host — local project, local file; remote project, " +
      "remote file. Nothing here is a copy.",
  );
});

test("memory row: count + first-entry hook, opening the real MEMORY.md, dir noted", () => {
  const rows = section(buildContextModel(CTX, OPTS), "memory").rows;
  expect(rows[0].f).toBe("MEMORY.md");
  expect(rows[0].d).toBe("1 entry — term.hut daemon topology");
  expect(rows[0].action).toEqual({ type: "open", path: CTX.memory.file });
  expect(rows[1].note).toBe(CTX.memory.dir);
  // Plural + hookless shapes.
  const many = buildContextModel(
    { ...CTX, memory: { ...CTX.memory, entries: 3, first: null } },
    OPTS,
  );
  expect(section(many, "memory").rows[0].d).toBe("3 entries");
});

test("memory absent: an empty row, no action, the dir still noted", () => {
  const m = buildContextModel(
    { ...CTX, memory: { dir: CTX.memory.dir, file: null, entries: 0, first: null } },
    OPTS,
  );
  const rows = section(m, "memory").rows;
  expect(rows[0].empty).toBe("no memory for this project yet");
  expect(rows[0].action).toBeUndefined();
  expect(rows[1].note).toBe(CTX.memory.dir);
});

test("claude.md rows show scope + line count and open the chain's files", () => {
  const rows = section(buildContextModel(CTX, OPTS), "claude.md").rows;
  expect(rows[0].f).toBe("~/.claude/CLAUDE.md");
  expect(rows[0].d).toBe("user — 34 lines");
  expect(rows[0].action).toEqual({ type: "open", path: "/Users/hutson/.claude/CLAUDE.md" });
});

test("claude.md empty state: exact copy, and ↵ creates at the anchor", () => {
  const rows = section(buildContextModel(CTX, OPTS), "claude.md").rows;
  const empty = rows[1];
  expect(empty.empty).toBe("no CLAUDE.md in this repo — ↵ creates one at the project root");
  expect(empty.action).toEqual({
    type: "create",
    path: "/Users/hutson/code/term.hut/CLAUDE.md",
  });
  // With a repo CLAUDE.md present the empty state disappears.
  const withRepo = buildContextModel(
    {
      ...CTX,
      claudeMd: {
        files: [...CTX.claudeMd.files, { path: CTX.claudeMd.repoPath, scope: "project", lines: 1 }],
        repoPath: CTX.claudeMd.repoPath,
      },
    },
    OPTS,
  );
  const rows2 = section(withRepo, "claude.md").rows;
  expect(rows2.length).toBe(2);
  expect(rows2[1].d).toBe("project — 1 line");
  expect(rows2.some((r) => r.empty)).toBe(false);
});

test("skills rows carry source tags and still open their SKILL.md", () => {
  const rows = section(buildContextModel(CTX, OPTS), "skills").rows;
  expect(rows.map((r) => [r.f, r.tag])).toEqual([
    ["release", "project"],
    ["dataviz", "user"],
  ]);
  expect(rows[0].action).toEqual({
    type: "open",
    path: "/Users/hutson/code/term.hut/.claude/skills/release/SKILL.md",
  });
});

test("hook rows read matcher — defining file, and open that settings file", () => {
  const rows = section(buildContextModel(CTX, OPTS), "hooks").rows;
  expect(rows[0].f).toBe("PreToolUse");
  expect(rows[0].d).toBe("impeccable — .claude/settings.json");
  expect(rows[0].action).toEqual({
    type: "open",
    path: "/Users/hutson/code/term.hut/.claude/settings.json",
  });
  // A matcherless hook (Stop) shows just the file.
  const m = buildContextModel(
    { ...CTX, hooks: [{ event: "Stop", matcher: "", file: "/Users/hutson/.claude/settings.json" }] },
    OPTS,
  );
  expect(section(m, "hooks").rows[0].d).toBe("~/.claude/settings.json");
});

test("mcp servers empty state is exact; populated rows open the defining file", () => {
  const empty = section(buildContextModel(CTX, OPTS), "mcp servers").rows;
  expect(empty).toEqual([{ empty: "none configured for this project" }]);
  const m = buildContextModel(
    { ...CTX, mcpServers: [{ name: "atlassian", file: `${CTX.cwd}/.mcp.json`, source: "project" }] },
    OPTS,
  );
  const rows = section(m, "mcp servers").rows;
  expect(rows[0].f).toBe("atlassian");
  expect(rows[0].d).toBe(".mcp.json");
  expect(rows[0].action).toEqual({ type: "open", path: `${CTX.cwd}/.mcp.json` });
});

// --- displayPath / homeFrom --------------------------------------------------

test("displayPath: repo-relative first, then ~-collapse against the anchor host's home", () => {
  const o = { cwd: "/srv/repo", home: "/remote/home/dev" };
  expect(displayPath("/srv/repo/.claude/settings.json", o)).toBe(".claude/settings.json");
  expect(displayPath("/remote/home/dev/.claude/CLAUDE.md", o)).toBe("~/.claude/CLAUDE.md");
  expect(displayPath("/etc/hosts", o)).toBe("/etc/hosts");
  expect(displayPath("", o)).toBe("");
});

test("homeFrom recovers the anchor host's home from the memory dir", () => {
  expect(homeFrom(CTX)).toBe("/Users/hutson");
  // An ssh anchor's payload yields the REMOTE home — local ~ never leaks in.
  expect(
    homeFrom({ memory: { dir: "/home/dev/.claude/projects/-srv-repo/memory" } }),
  ).toBe("/home/dev");
  expect(homeFrom({})).toBe(null);
});

// --- selection / actions -----------------------------------------------------

test("actionableRows walks sections in order, skipping notes and plain empties", () => {
  const rows = actionableRows(buildContextModel(CTX, OPTS));
  // memory open, user CLAUDE.md open, repo CLAUDE.md create, 2 skills, 1 hook
  // — the mcp empty state has no action.
  expect(rows.length).toBe(6);
  expect(rows.map((r) => r.action.type)).toEqual([
    "open",
    "open",
    "create",
    "open",
    "open",
    "open",
  ]);
});

test("moveSel clamps at both ends instead of wrapping", () => {
  expect(moveSel(0, -1, 5)).toBe(0);
  expect(moveSel(4, 1, 5)).toBe(4);
  expect(moveSel(2, 1, 5)).toBe(3);
  expect(moveSel(0, 1, 0)).toBe(-1);
});

test("performAction: open opens the real file in the editor pane", async () => {
  const calls = [];
  await performAction(
    { type: "open", path: "/srv/repo/CLAUDE.md" },
    {
      invoke: async (...a) => calls.push(["invoke", ...a]),
      openInEditor: async (p) => calls.push(["open", p]),
      conn: { host: "h" },
      showPanel: (p) => calls.push(["panel", p]),
    },
  );
  // No fs call for a plain open — the editor's own read routes the conn.
  expect(calls).toEqual([
    ["open", "/srv/repo/CLAUDE.md"],
    ["panel", "editor"],
  ]);
});

test("performAction: create writes the file on the anchor host, then opens it", async () => {
  const calls = [];
  const conn = { host: "box" };
  await performAction(
    { type: "create", path: "/srv/repo/CLAUDE.md" },
    {
      invoke: async (cmd, args) => calls.push([cmd, args]),
      openInEditor: async (p) => calls.push(["open", p]),
      conn,
      showPanel: (p) => calls.push(["panel", p]),
    },
  );
  expect(calls).toEqual([
    ["fs_create", { path: "/srv/repo/CLAUDE.md", isDir: false, conn }],
    ["open", "/srv/repo/CLAUDE.md"],
    ["panel", "editor"],
  ]);
});

test("performAction: a local anchor sends conn null, never undefined", async () => {
  const calls = [];
  await performAction(
    { type: "create", path: "/w/CLAUDE.md" },
    {
      invoke: async (cmd, args) => calls.push([cmd, args]),
      openInEditor: async () => {},
      conn: null,
    },
  );
  expect(calls[0][1].conn).toBe(null);
});

// --- rendering ---------------------------------------------------------------

// The stub document: exactly the surface dom.js's el()/div() and the renderer
// touch. Installed once for this file; the tested module reads `document`
// lazily (at call time), so this is safe under bun.
function stubNode(tag) {
  return {
    tag,
    className: "",
    textContent: "",
    children: [],
    listeners: {},
    appendChild(c) {
      this.children.push(c);
      return c;
    },
    addEventListener(type, fn) {
      (this.listeners[type] ??= []).push(fn);
    },
  };
}
globalThis.document = { createElement: stubNode };

/// Depth-first flatten of a stub tree.
function flatten(node, out = []) {
  out.push(node);
  for (const c of node.children) flatten(c, out);
  return out;
}

test("render: head, section labels, rows, and footer match the mockup's classes", () => {
  const model = buildContextModel(CTX, OPTS);
  const { root, rowEls } = renderAgentContextCard(model, () => {});
  expect(root.className).toBe("pop agent-ctx");
  const all = flatten(root);
  expect(all.find((n) => n.className === "t")?.textContent).toBe("What this agent knows");
  expect(all.find((n) => n.className === "s")?.textContent).toBe("~/code/term.hut · main");
  expect(all.filter((n) => n.className === "pop-sect").map((n) => n.textContent)).toEqual([
    "memory",
    "claude.md",
    "skills",
    "hooks",
    "mcp servers",
  ]);
  expect(all.find((n) => n.className === "pop-foot")?.textContent).toBe(model.footer);
  // Source tags render as the mockup's tinted chips.
  expect(
    all.filter((n) => n.className.startsWith("src-tag")).map((n) => n.className),
  ).toEqual(["src-tag src-project", "src-tag src-user"]);
  // The memory dir renders as the mono note row.
  const note = all.find((n) => n.className === "pop-row note");
  expect(note.children[0].className).toBe("d mono");
  expect(note.children[0].textContent).toBe(CTX.memory.dir);
  expect(rowEls.length).toBe(actionableRows(model).length);
});

test("render: empty states wear .empty — dashed like the mockup's — and only actionable ones click", () => {
  const model = buildContextModel(CTX, OPTS);
  const fired = [];
  const { root } = renderAgentContextCard(model, (row) => fired.push(row.action));
  const empties = flatten(root).filter((n) => n.className.includes("pop-row empty"));
  expect(empties.map((n) => n.textContent)).toEqual([
    "no CLAUDE.md in this repo — ↵ creates one at the project root",
    "none configured for this project",
  ]);
  // The CLAUDE.md empty state clicks through to its create action…
  empties[0].listeners.click[0]();
  expect(fired).toEqual([{ type: "create", path: CTX.claudeMd.repoPath }]);
  // …the mcp one is inert.
  expect(empties[1].listeners.click).toBeUndefined();
});

test("render: clicking a file row fires its open action", () => {
  const fired = [];
  const { rowEls } = renderAgentContextCard(buildContextModel(CTX, OPTS), (row) =>
    fired.push(row.action),
  );
  rowEls[0].el.listeners.click[0]();
  expect(fired).toEqual([{ type: "open", path: CTX.memory.file }]);
});

test("applySel marks exactly the selected row, preserving the empty row's base class", () => {
  const { rowEls } = renderAgentContextCard(buildContextModel(CTX, OPTS), () => {});
  applySel(rowEls, 2); // the claude.md create row
  expect(rowEls[2].el.className).toBe("pop-row empty sel");
  expect(rowEls.filter((r) => r.el.className.endsWith(" sel")).length).toBe(1);
  applySel(rowEls, 0);
  expect(rowEls[2].el.className).toBe("pop-row empty");
  expect(rowEls[0].el.className).toBe("pop-row sel");
});
