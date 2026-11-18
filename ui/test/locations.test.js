// The titlebar's two menus as the owner asked for them (2026-09-26): "The
// server menu should show all the options. The project menu should only show
// projects based on the selected location." Pins ui/src/locations.js: which
// location is selected (No project included), what each menu lists, what
// choosing a location does, and the ops a switch persists (lastUsed,
// setLocation).
import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  locationKey,
  selectedLocation,
  serverMenuEntries,
  projectMenuModel,
  mostRecentProject,
  chooseLocation,
  activationOps,
  removal,
  projectPickerModel,
  siblingIds,
  stepOp,
  dropOp,
  applyMove,
} from "../src/locations.js";

const BOX = { host: "box", user: "dev", port: 22 };
const CI = { host: "ci", port: 2222 };
const BOX_KEY = "dev@box:22";
const CI_KEY = "@ci:2222";
const L = { localLabel: "This Mac" };

const local = (id, extra = {}) => ({ id, path: `/Users/me/${id}`, ...extra });
const onBox = (id, extra = {}) => ({ id, path: `/home/dev/${id}`, connection: BOX, ...extra });

/// A doc-shaped state: two local projects (one with a worktree), two on box,
/// none on ci.
function state(extra = {}) {
  return {
    anchors: [
      local("l1"),
      local("l1w", { path: "/Users/me/l1/.claude/worktrees/w", parentId: "l1" }),
      local("l2"),
      onBox("b1"),
      onBox("b1w", { path: "/home/dev/b1/.claude/worktrees/w", parentId: "b1" }),
      onBox("b2"),
    ],
    activeAnchorId: "l1",
    servers: [BOX, CI],
    ...extra,
  };
}

const labels = (entries) => entries.map((e) => (e === "-" ? "-" : e.kind === "location" ? `[${e.name}]` : e.label));

test("a location is keyed like the connection pool: local, or user@host:port", () => {
  expect(locationKey(null)).toBe("local");
  expect(locationKey(undefined)).toBe("local");
  expect(locationKey(BOX)).toBe(BOX_KEY);
  expect(locationKey(CI)).toBe(CI_KEY);
});

test("the selected location is the active project's", () => {
  expect(selectedLocation(state())).toBe("local");
  expect(selectedLocation(state({ activeAnchorId: "b1w" }))).toBe(BOX_KEY);
  // The active project wins over a stale stored location.
  expect(selectedLocation(state({ activeAnchorId: "b2", location: "local" }))).toBe(BOX_KEY);
});

test("in No project the stored location stays selected — a server included", () => {
  expect(selectedLocation(state({ activeAnchorId: null, location: BOX_KEY }))).toBe(BOX_KEY);
  // A saved server with no projects can be where you stand.
  expect(selectedLocation(state({ activeAnchorId: null, location: CI_KEY }))).toBe(CI_KEY);
  expect(selectedLocation(state({ activeAnchorId: null, location: "local" }))).toBe("local");
  // Never chosen, or a server since forgotten: this machine.
  expect(selectedLocation(state({ activeAnchorId: null }))).toBe("local");
  expect(selectedLocation(state({ activeAnchorId: null, location: "x@gone:0" }))).toBe("local");
});

test("the server menu lists every location, this machine first, the selected one checked", () => {
  const rows = serverMenuEntries(state(), L).filter((e) => e !== "-" && e.kind === "location");
  expect(rows).toEqual([
    { kind: "location", key: "local", conn: null, name: "This Mac", detail: "", selected: true },
    { kind: "location", key: BOX_KEY, conn: BOX, name: "box", detail: "dev@box:22", selected: false },
    { kind: "location", key: CI_KEY, conn: CI, name: "ci", detail: "ci:2222", selected: false },
  ]);
});

test("with this machine selected the server menu is the locations, its Rename…, then + Connect a server…", () => {
  expect(labels(serverMenuEntries(state(), L))).toEqual([
    "[This Mac]", "[box]", "[ci]", "-", "Rename…", "-", "+ Connect a server…",
  ]);
  expect(serverMenuEntries(state(), L).find((e) => e.action === "rename")).toEqual(
    { kind: "action", action: "rename", label: "Rename…", conn: null });
  const connect = serverMenuEntries(state(), L).at(-1);
  expect(connect).toEqual({ kind: "action", action: "connect", label: "+ Connect a server…" });
});

test("with a server selected its actions follow the locations", () => {
  const entries = serverMenuEntries(state({ activeAnchorId: "b1" }), L);
  expect(labels(entries)).toEqual([
    "[This Mac]", "[box]", "[ci]",
    "-",
    "Open folder on box…", "Reconnect", "Connection…", "Rename…",
    "-",
    "Forget server…",
    "-",
    "+ Connect a server…",
  ]);
  expect(entries.find((e) => e.kind === "location" && e.selected).key).toBe(BOX_KEY);
  const actions = entries.filter((e) => e !== "-" && e.kind === "action" && e.action !== "connect");
  expect(actions.map((a) => a.action)).toEqual(["openFolder", "reconnect", "connection", "rename", "forget"]);
  for (const a of actions) expect(a.conn).toEqual(BOX);
  expect(actions.find((a) => a.action === "forget").danger).toBe(true);
});

test("a server selected in No project gets its actions too", () => {
  const entries = serverMenuEntries(state({ activeAnchorId: null, location: CI_KEY }), L);
  expect(labels(entries)).toContain("Open folder on ci…");
  expect(entries.find((e) => e.kind === "location" && e.selected).key).toBe(CI_KEY);
});

test("a server only a project names is a location too", () => {
  const entries = serverMenuEntries(state({ servers: [] }), L);
  expect(labels(entries)).toEqual(["[This Mac]", "[box]", "-", "Rename…", "-", "+ Connect a server…"]);
});

test("named places read as their names everywhere, the address (or this machine's label) under them", () => {
  const serverNames = { [BOX_KEY]: "Build box", local: "Studio" };
  const rows = serverMenuEntries(state({ serverNames }), L).filter((e) => e !== "-" && e.kind === "location");
  expect(rows.map((r) => [r.name, r.detail])).toEqual([
    ["Studio", "This Mac"], ["Build box", "dev@box:22"], ["ci", "ci:2222"],
  ]);
  expect(labels(serverMenuEntries(state({ serverNames, activeAnchorId: "b1" }), L))).toContain("Open folder on Build box…");
  const m = projectMenuModel(state({ serverNames, activeAnchorId: null, location: BOX_KEY, anchors: [] }), L);
  expect(m.empty).toBe("No projects on Build box yet");
  expect(m.open.label).toBe("+ Open folder on Build box…");
  expect(projectMenuModel(state({ serverNames, anchors: [] }), L).empty).toBe("No projects on Studio yet");
  // The picker's section reads the name, so a query for it finds the projects.
  const picked = projectPickerModel(state({ serverNames }), "build box", L).rows.filter((r) => r.kind === "project");
  expect(picked.map((r) => r.anchor.id)).toContain("b1");
});

test("the project menu lists only the selected location's projects, worktrees under their parent", () => {
  const m = projectMenuModel(state(), L);
  expect(m.items.map((i) => [i.anchor.id, i.depth])).toEqual([["l1", 0], ["l1w", 1], ["l2", 0]]);
  expect(m.open).toEqual({ label: "+ Open folder…", conn: null });
  expect(m.empty).toBe(null);

  const b = projectMenuModel(state({ activeAnchorId: "b2" }), L);
  expect(b.items.map((i) => [i.anchor.id, i.depth])).toEqual([["b1", 0], ["b1w", 1], ["b2", 0]]);
  expect(b.open).toEqual({ label: "+ Open folder on box…", conn: BOX });
});

test("a location with no projects says so, and still offers its + Open folder…", () => {
  const m = projectMenuModel(state({ activeAnchorId: null, location: CI_KEY }), L);
  expect(m.items).toEqual([]);
  expect(m.empty).toBe("No projects on ci yet");
  expect(m.open).toEqual({ label: "+ Open folder on ci…", conn: CI });

  const bare = projectMenuModel({ anchors: [], activeAnchorId: null, servers: [] }, L);
  expect(bare.empty).toBe("No projects on This Mac yet");
  expect(bare.open).toEqual({ label: "+ Open folder…", conn: null });
});

test("most recently used is the largest lastUsed at that location, worktrees included", () => {
  const anchors = [
    local("l1", { lastUsed: 100 }),
    local("l1w", { parentId: "l1", lastUsed: 300 }),
    local("l2", { lastUsed: 200 }),
    onBox("b1", { lastUsed: 900 }),
    onBox("b2", { lastUsed: 50 }),
  ];
  expect(mostRecentProject(anchors, "local").id).toBe("l1w");
  expect(mostRecentProject(anchors, BOX_KEY).id).toBe("b1");
  expect(mostRecentProject(anchors, CI_KEY)).toBe(null);
});

test("with no recency, the first top-level project there; a tie goes to the earlier one", () => {
  const plain = [local("l1w", { parentId: "l1" }), local("l1"), local("l2")];
  expect(mostRecentProject(plain, "local").id).toBe("l1");
  const tie = [onBox("b1", { lastUsed: 5 }), onBox("b2", { lastUsed: 5 })];
  expect(mostRecentProject(tie, BOX_KEY).id).toBe("b1");
  // Some stamped, some not: the stamped one is the most recent.
  expect(mostRecentProject([local("l1"), local("l2", { lastUsed: 1 })], "local").id).toBe("l2");
});

test("choosing a location switches to its most recent project", () => {
  const s = state({
    anchors: [local("l1", { lastUsed: 10 }), onBox("b1", { lastUsed: 1 }), onBox("b2", { lastUsed: 2 })],
  });
  expect(chooseLocation(s, BOX_KEY)).toEqual({ kind: "switch", id: "b2" });
  // From No project on a server, back to this machine.
  const none = { ...s, activeAnchorId: null, location: BOX_KEY };
  expect(chooseLocation(none, "local")).toEqual({ kind: "switch", id: "l1" });
});

test("choosing a location with no projects opens its folder picker", () => {
  expect(chooseLocation(state(), CI_KEY)).toEqual({ kind: "pick", key: CI_KEY, conn: CI });
  const onlyRemote = { anchors: [onBox("b1")], activeAnchorId: "b1", servers: [BOX] };
  expect(chooseLocation(onlyRemote, "local")).toEqual({ kind: "pick", key: "local", conn: null });
});

test("choosing the selected location, or one that names nothing, stays put", () => {
  expect(chooseLocation(state(), "local")).toEqual({ kind: "stay" });
  expect(chooseLocation(state({ activeAnchorId: null, location: CI_KEY }), CI_KEY)).toEqual({ kind: "stay" });
  expect(chooseLocation(state(), "x@gone:0")).toEqual({ kind: "stay" });
});

test("switching to a project stamps lastUsed and records its location", () => {
  expect(activationOps(state(), "b1w", 1234)).toEqual([
    { op: "setActive", id: "b1w" },
    { op: "patch", id: "b1w", patch: { lastUsed: 1234 } },
    { op: "setLocation", location: BOX_KEY },
  ]);
  expect(activationOps(state({ activeAnchorId: "b1" }), "l2", 99)).toEqual([
    { op: "setActive", id: "l2" },
    { op: "patch", id: "l2", patch: { lastUsed: 99 } },
    { op: "setLocation", location: "local" },
  ]);
});

test("No project stamps nothing and keeps the location it was chosen in", () => {
  expect(activationOps(state({ activeAnchorId: "b2" }), null, 5)).toEqual([
    { op: "setActive", id: null },
    { op: "setLocation", location: BOX_KEY },
  ]);
  expect(activationOps(state({ activeAnchorId: null, location: CI_KEY }), null, 5)).toEqual([
    { op: "setActive", id: null },
    { op: "setLocation", location: CI_KEY },
  ]);
});

// --- Removal: the location stays put ---
// A project leaving the list under you (its × in the project menu, or its
// server forgotten) must not carry you to another location: you land on the
// most recent project left where you stood, else No project there, and only a
// location that names nothing any more gives way to this machine.

const recent = (extra = {}) =>
  state({
    anchors: [
      local("l1", { lastUsed: 90 }),
      local("l2", { lastUsed: 10 }),
      onBox("b1", { lastUsed: 5 }),
      onBox("b1w", { path: "/home/dev/b1/.claude/worktrees/w", parentId: "b1", lastUsed: 7 }),
      onBox("b2", { lastUsed: 20 }),
    ],
    ...extra,
  });

test("removing the active server project lands on that server's next most recent project", () => {
  const r = removal(recent({ activeAnchorId: "b2" }), ["b2"], 500);
  expect(r.anchors.map((a) => a.id)).toEqual(["l1", "l2", "b1", "b1w"]);
  expect(r.activeAnchorId).toBe("b1w");
  expect(r.location).toBe(BOX_KEY);
  expect(r.ops).toEqual([
    { op: "remove", ids: ["b2"] },
    { op: "setActive", id: "b1w" },
    { op: "patch", id: "b1w", patch: { lastUsed: 500 } },
    { op: "setLocation", location: BOX_KEY },
  ]);
  // The stamp is in the returned anchors too, not only in the ops.
  expect(r.anchors.find((a) => a.id === "b1w").lastUsed).toBe(500);
  // Not the doc's first anchor, which is on this machine.
  expect(selectedLocation(r)).toBe(BOX_KEY);
});

test("removing a server's last project leaves No project on that server", () => {
  const s = recent({ activeAnchorId: "b2", anchors: recent().anchors.filter((a) => a.id === "l1" || a.id === "b2") });
  const r = removal(s, ["b2"], 500);
  expect(r.activeAnchorId).toBe(null);
  expect(r.location).toBe(BOX_KEY);
  expect(r.ops).toEqual([
    { op: "remove", ids: ["b2"] },
    { op: "setActive", id: null },
    { op: "setLocation", location: BOX_KEY },
  ]);
  expect(selectedLocation(r)).toBe(BOX_KEY);
  expect(projectMenuModel(r, L).empty).toBe("No projects on box yet");
});

test("forgetting the server you stand on lands on this machine's most recent project", () => {
  // The caller has already dropped the server from `servers`.
  const r = removal(recent({ activeAnchorId: "b1", servers: [CI] }), ["b1", "b1w", "b2"], 500);
  expect(r.activeAnchorId).toBe("l1");
  expect(r.location).toBe("local");
  expect(r.ops).toEqual([
    { op: "remove", ids: ["b1", "b1w", "b2"] },
    { op: "setActive", id: "l1" },
    { op: "patch", id: "l1", patch: { lastUsed: 500 } },
    { op: "setLocation", location: "local" },
  ]);
});

test("forgetting the server you stand on in No project leaves No project on this machine", () => {
  const s = recent({ activeAnchorId: null, location: BOX_KEY, servers: [CI] });
  const r = removal(s, ["b1", "b1w", "b2"], 500);
  expect(r.activeAnchorId).toBe(null);
  expect(r.location).toBe("local");
  expect(r.ops).toEqual([
    { op: "remove", ids: ["b1", "b1w", "b2"] },
    { op: "setActive", id: null },
    { op: "setLocation", location: "local" },
  ]);
});

test("removing a project you are not in moves nothing", () => {
  const r = removal(recent({ activeAnchorId: "l1", location: "local" }), ["b2"], 500);
  expect(r.activeAnchorId).toBe("l1");
  expect(r.location).toBe("local");
  expect(r.ops).toEqual([{ op: "remove", ids: ["b2"] }, { op: "setActive", id: "l1" }]);
  // No project on a server that keeps other projects stays there.
  const none = removal(recent({ activeAnchorId: null, location: BOX_KEY }), ["b2"], 500);
  expect(none.activeAnchorId).toBe(null);
  expect(none.location).toBe(BOX_KEY);
  expect(none.ops).toEqual([{ op: "remove", ids: ["b2"] }, { op: "setActive", id: null }]);
});

test("the docs send you to the server menu for servers, and don't group projects under them", () => {
  const repo = join(import.meta.dir, "../..");
  for (const doc of ["README.md", "docs/remote-server.md"]) {
    const text = readFileSync(join(repo, doc), "utf8").replace(/\s+/g, " ");
    expect([doc, text.includes("server menu ▸ **+ Connect a server…**")]).toEqual([doc, true]);
    expect([doc, /workspace menu ▸/.test(text)]).toEqual([doc, false]);
    expect([doc, /projects grouped under it/.test(text)]).toEqual([doc, false]);
  }
});

test("⌘P lists every project on every location, most recent first, and opens on the previous one", () => {
  const st = state({ anchors: state().anchors.map((a) => ({ ...a, lastUsed: { l1: 30, b2: 20, l2: 10 }[a.id] })) });
  const m = projectPickerModel(st, "", L);
  expect(m.rows.map((r) => r.anchor?.id ?? r.kind)).toEqual(["l1", "b2", "l2", "l1w", "b1", "b1w", "open", "none"]);
  expect(m.rows[0].active).toBe(true);
  expect(m.sel).toBe(1); // b2: ⌘P ⏎ flips back
  expect(m.rows[1].title).toBe("b2");
});

test("⌘P's query matches the name first, then host and path", () => {
  const m = projectPickerModel(state(), "b2", L);
  expect(m.rows[0].anchor.id).toBe("b2");
  expect(m.sel).toBe(0);
  expect(projectPickerModel(state(), "box", L).rows.map((r) => r.anchor.id)).toEqual(["b1", "b1w", "b2"]);
  expect(projectPickerModel(state({ activeAnchorId: "b1" }), "open", L).rows[0].title).toBe("Open folder on box…");
});

// Sorting the project menu (owner request 2026-10-21: "sort project from the
// chip menu. drag and drop or up and down arrows").
const ids = (anchors) => anchors.map((a) => a.id);
const moved = (anchors, op) => ids(applyMove(anchors, op));

test("a project sorts only among the projects listed with it", () => {
  const { anchors } = state();
  expect(siblingIds(anchors, "l1")).toEqual(["l1", "l2"]);
  expect(siblingIds(anchors, "b2")).toEqual(["b1", "b2"]);
  expect(siblingIds(anchors, "l1w")).toEqual(["l1w"]);
  expect(siblingIds(anchors, "gone")).toEqual([]);
});

test("Move up / Move down step one place, and do nothing at either end", () => {
  const { anchors } = state();
  expect(stepOp(anchors, "l2", -1)).toEqual({ op: "move", id: "l2", before: "l1" });
  expect(moved(anchors, stepOp(anchors, "l2", -1))).toEqual(["l2", "l1", "l1w", "b1", "b1w", "b2"]);
  // Down past a sibling lands right after it, ahead of the next location's.
  expect(moved(anchors, stepOp(anchors, "l1", 1))).toEqual(["l1w", "l2", "l1", "b1", "b1w", "b2"]);
  expect(projectMenuModel({ ...state(), anchors: applyMove(anchors, stepOp(anchors, "l1", 1)) }, L).items.map((i) => i.anchor.id))
    .toEqual(["l2", "l1", "l1w"]);
  // The last anchor in the doc moves last.
  expect(stepOp(anchors, "b1", 1)).toEqual({ op: "move", id: "b1", before: null });
  expect(stepOp(anchors, "l1", -1)).toBeNull();
  expect(stepOp(anchors, "l2", 1)).toBeNull();
  expect(stepOp(anchors, "l1w", 1)).toBeNull();
  expect(stepOp(anchors, "gone", 1)).toBeNull();
});

test("dropping a chip on a sibling's upper half lands before it, lower half after", () => {
  const anchors = [local("a"), local("b"), local("c"), onBox("x")];
  expect(moved(anchors, dropOp(anchors, "c", "a", false))).toEqual(["c", "a", "b", "x"]);
  expect(moved(anchors, dropOp(anchors, "a", "b", true))).toEqual(["b", "a", "c", "x"]);
  expect(moved(anchors, dropOp(anchors, "a", "c", true))).toEqual(["b", "c", "a", "x"]);
  // Where it already is, onto itself, or onto another location's: nothing.
  expect(dropOp(anchors, "a", "b", false)).toBeNull();
  expect(dropOp(anchors, "b", "a", true)).toBeNull();
  expect(dropOp(anchors, "a", "a", true)).toBeNull();
  expect(dropOp(anchors, "a", "x", false)).toBeNull();
});

test("a move applies like anchors.rs: unknown before goes last, unknown id changes nothing", () => {
  const anchors = [local("a"), local("b"), local("c")];
  expect(moved(anchors, { id: "a", before: "gone" })).toEqual(["b", "c", "a"]);
  expect(moved(anchors, { id: "a", before: null })).toEqual(["b", "c", "a"]);
  expect(moved(anchors, { id: "gone", before: "a" })).toEqual(["a", "b", "c"]);
  expect(moved(anchors, { id: "b", before: "b" })).toEqual(["a", "b", "c"]);
});

// The touch app has no "this machine" (docs/mockups/ipad-parity #1, #2).
test("remote-only: ⌘P lists server projects, then a project per server and a new server", () => {
  const m = projectPickerModel(state({ activeAnchorId: "b1" }), "", { ...L, remoteOnly: true });
  expect(m.rows.map((r) => r.anchor?.id ?? r.title)).toEqual([
    "b1", "b1w", "b2", "Add a project on box…", "Add a project on ci…", "Add a server…",
  ]);
  expect(m.rows.some((r) => r.kind === "none")).toBe(false);
  expect(m.rows.at(-2).conn).toEqual(CI);
  expect(m.rows.at(-1).kind).toBe("server");
});

test("remote-only: the server menu has no row for this machine", () => {
  const rows = serverMenuEntries(state({ activeAnchorId: "b1" }), { ...L, remoteOnly: true });
  expect(labels(rows).filter((l) => l.startsWith("["))).toEqual(["[box]", "[ci]"]);
  // Nor a Rename… for it, with nothing selected.
  expect(labels(serverMenuEntries(state({ activeAnchorId: null }), { ...L, remoteOnly: true }))).not.toContain("Rename…");
});
