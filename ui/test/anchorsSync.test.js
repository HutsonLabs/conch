// Pins the client-side rules for adopting an authoritative anchors doc from
// the backend (ui/src/anchorsSync.js): rev-guarded staleness with an epoch
// escape hatch for backend restarts, verbatim adoption of the shared anchor
// list, and the active anchor staying per-client view state so one client's
// switch never yanks another's window.
import { test, expect } from "bun:test";
import { adoptDoc, shouldAdopt, mergeAliases, resolveAlias, healActive, namesToMigrate } from "../src/anchorsSync.js";

test("the phone's old localStorage names move to the doc: known servers with no name there yet", () => {
  const box = { host: "box", user: "dev" };
  const ci = { host: "ci", port: 2222 };
  const lab = { host: "lab" };
  const snap = {
    servers: [box, ci],
    anchors: [{ id: "p", path: "/x", connection: lab }],
    serverNames: { "@ci:2222": "CI (named here)" },
  };
  const old = { "dev@box:0": " Build box ", "@ci:2222": "CI", "@lab:0": "Lab", "@gone:0": "Gone", "dev@box:22": "", bad: 7 };
  expect(namesToMigrate(old, snap)).toEqual([[box, "Build box"], [lab, "Lab"]]);
  expect(namesToMigrate(null, snap)).toEqual([]);
  expect(namesToMigrate(["x"], snap)).toEqual([]);
});

const a = (id, extra = {}) => ({ id, path: `/w/${id}`, ...extra });

test("shouldAdopt drops stale and duplicate echoes, including our own broadcast", () => {
  const local = { rev: 3, epoch: "e1" };
  expect(shouldAdopt(local, { rev: 4, epoch: "e1" })).toBe(true);
  expect(shouldAdopt(local, { rev: 3, epoch: "e1" })).toBe(false); // our own apply's broadcast
  expect(shouldAdopt(local, { rev: 2, epoch: "e1" })).toBe(false); // out-of-order older doc
  expect(shouldAdopt(local, { epoch: "e1" })).toBe(false); // no rev — not authoritative
  expect(shouldAdopt(local, null)).toBe(false);
});

test("a new backend epoch makes a lower rev adoptable (restart / WS reconnect)", () => {
  // The web page survives a backend restart via WS reconnect: its module-level
  // rev (say 57) must not gag the fresh backend's rev-1 docs for 56 mutations.
  const local = { rev: 57, epoch: "before-restart" };
  expect(shouldAdopt(local, { rev: 2, epoch: "after-restart" })).toBe(true);
  expect(shouldAdopt(local, { rev: 2, epoch: "before-restart" })).toBe(false);
});

test("adoption with aliases remaps a stored id, including across chains", () => {
  // The backend collapsed our freshly minted X onto the survivor Y: every id
  // we stored before the response (conversation keys, transient maps) must
  // now resolve to Y — otherwise later updateAnchor(X, { agentId }) drops the
  // detached-agent binding on the floor.
  const aliases = new Map();
  mergeAliases(aliases, { X: "Y" });
  expect(resolveAlias(aliases, "X")).toBe("Y");
  expect(resolveAlias(aliases, "Y")).toBe("Y"); // survivors resolve to themselves
  expect(resolveAlias(aliases, "unrelated")).toBe("unrelated");
  // A later batch collapses Y onto Z: old references to X follow the chain.
  mergeAliases(aliases, { Y: "Z" });
  expect(resolveAlias(aliases, "X")).toBe("Z");
  expect(resolveAlias(aliases, "Y")).toBe("Z");
  // Non-object / empty alias payloads are no-ops.
  mergeAliases(aliases, undefined);
  mergeAliases(aliases, {});
  expect(resolveAlias(aliases, "X")).toBe("Z");
});

// --- "No project" (a null active id) ---
// The switcher offers "No project" as a real destination — terminal only, no
// file sidebar, the readout following the shell's own cwd. Every place that
// used to read a null active id as "nobody has chosen yet" would silently
// throw the user back into a project, so the rule is pinned here once.

test("healActive keeps 'No project' — a null active id is a choice, not a gap", () => {
  const anchors = [a("one"), a("two")];
  expect(healActive(anchors, null)).toBe(null);
  expect(healActive(anchors, undefined)).toBe(null); // never chosen reads the same
  expect(healActive(anchors, null, "two")).toBe(null); // not even a fallback overrides it
});

test("healActive only fills in a DANGLING id, in fallback order", () => {
  const anchors = [a("one"), a("two")];
  expect(healActive(anchors, "two")).toBe("two"); // still exists — left alone
  expect(healActive(anchors, "gone", "two")).toBe("two"); // the caller's alternative
  expect(healActive(anchors, "gone", "alsoGone")).toBe("one"); // then the first anchor
  expect(healActive([], "gone")).toBe(null); // nothing left to stand in
});

test("another client's switch never drags us out of 'No project'", () => {
  const local = { anchors: [a("mine")], activeAnchorId: null };
  const res = adoptDoc(local, { anchors: [a("mine"), a("theirs")], activeAnchorId: "theirs", rev: 2 });
  expect(res.state.activeAnchorId).toBe(null);
  expect(res.activeChanged).toBe(false);
});

test("another client's added workspace is adopted without stealing our active", () => {
  const local = { anchors: [a("mine")], activeAnchorId: "mine" };
  const incoming = { anchors: [a("mine"), a("theirs")], activeAnchorId: "theirs", rev: 2 };
  const res = adoptDoc(local, incoming);
  expect(res.state.anchors.map((x) => x.id)).toEqual(["mine", "theirs"]);
  expect(res.state.activeAnchorId).toBe("mine"); // their switch stays theirs
  expect(res.activeChanged).toBe(false); // nothing to re-broadcast locally
});

test("trusted forges are the backend's verbatim, and none without the field", () => {
  const local = { anchors: [], activeAnchorId: null, trustedForges: ["https://old.example/"] };
  const res = adoptDoc(local, { anchors: [], trustedForges: ["https://s.example/"], rev: 2 });
  expect(res.state.trustedForges).toEqual(["https://s.example/"]);
  expect(adoptDoc(local, { anchors: [], rev: 3 }).state.trustedForges).toEqual([]);
  // This device's place names come along too; a doc from before them has none.
  expect(adoptDoc(local, { anchors: [], serverNames: { local: "Studio" }, rev: 4 }).state.serverNames).toEqual({ local: "Studio" });
  expect(adoptDoc(local, { anchors: [], rev: 5 }).state.serverNames).toEqual({});
  expect(adoptDoc(local, { anchors: [], serverNames: ["x"], rev: 6 }).state.serverNames).toEqual({});
});

test("losing the active anchor falls back to the doc's active, then first, then null", () => {
  const local = { anchors: [a("gone"), a("other")], activeAnchorId: "gone" };
  const res = adoptDoc(local, { anchors: [a("other"), a("new")], activeAnchorId: "new", rev: 5 });
  expect(res.state.activeAnchorId).toBe("new");
  expect(res.activeChanged).toBe(true);

  const res2 = adoptDoc(local, { anchors: [a("other")], activeAnchorId: "missing", rev: 5 });
  expect(res2.state.activeAnchorId).toBe("other");

  const res3 = adoptDoc(local, { anchors: [], activeAnchorId: null, rev: 5 });
  expect(res3.state.activeAnchorId).toBe(null);
  expect(res3.activeChanged).toBe(true);
});

test("a healed path or changed connection on the active anchor re-broadcasts", () => {
  const local = {
    anchors: [{ id: "ssh1", path: "~/repo", connection: { host: "h" } }],
    activeAnchorId: "ssh1",
  };
  const healed = {
    anchors: [{ id: "ssh1", path: "/home/u/repo", connection: { host: "h" } }],
    activeAnchorId: "ssh1",
    rev: 2,
  };
  expect(adoptDoc(local, healed).activeChanged).toBe(true);
  // Same place, new metadata (e.g. lastSessionId) — no re-broadcast churn.
  const patched = {
    anchors: [{ id: "ssh1", path: "~/repo", connection: { host: "h" }, lastSessionId: "s9" }],
    activeAnchorId: "ssh1",
    rev: 2,
  };
  expect(adoptDoc(local, patched).activeChanged).toBe(false);
});

test("the saved servers are the backend's, verbatim; a doc without them has none", () => {
  const local = { anchors: [a("mine")], activeAnchorId: "mine", servers: [] };
  const box = { host: "box", user: "dev" };
  const res = adoptDoc(local, { anchors: [a("mine")], activeAnchorId: "mine", servers: [box], rev: 2 });
  expect(res.state.servers).toEqual([box]);
  expect(res.activeChanged).toBe(false);
  expect(adoptDoc(local, { anchors: [a("mine")], rev: 3 }).state.servers).toEqual([]);
});

// --- The selected location (locations.js) ---
// Like the active anchor it is per-client view state: another client standing
// somewhere else must not move this window's location, but a server forgotten
// elsewhere can't stay selected here.

test("the selected location survives adoption while it still names a place", () => {
  const box = { host: "box", user: "dev" };
  const local = { anchors: [], activeAnchorId: null, servers: [box], location: "dev@box:0" };
  const doc = { anchors: [], activeAnchorId: null, servers: [box], location: "local", rev: 2 };
  expect(adoptDoc(local, doc).state.location).toBe("dev@box:0");
  const home = { ...local, location: "local" };
  expect(adoptDoc(home, { ...doc, location: "dev@box:0" }).state.location).toBe("local");
});

test("a location forgotten elsewhere falls back to the doc's, then to local", () => {
  const box = { host: "box", user: "dev" };
  const ci = { host: "ci", port: 2222 };
  const local = { anchors: [], activeAnchorId: null, servers: [box, ci], location: "dev@box:0" };
  expect(adoptDoc(local, { anchors: [], servers: [ci], location: "@ci:2222", rev: 2 }).state.location)
    .toBe("@ci:2222");
  expect(adoptDoc(local, { anchors: [], servers: [ci], rev: 3 }).state.location).toBe("local");
  // A server only a project names still counts as a place.
  const project = { id: "p", path: "/srv", connection: box };
  expect(adoptDoc(local, { anchors: [project], servers: [], rev: 4 }).state.location).toBe("dev@box:0");
});

// Losing the active project to another client follows the same rule as
// removing it here (locations.js removal): the location stays put.

test("another client removing our active server project keeps us on that server", () => {
  const box = { host: "box", user: "dev" };
  const on = (id, lastUsed) => ({ id, path: `/srv/${id}`, connection: box, lastUsed });
  const local = {
    anchors: [a("l1"), on("b1", 5), on("b2", 20), on("b3", 9)],
    activeAnchorId: "b2",
    servers: [box],
    location: "dev@box:0",
  };
  // The doc's own active is on this machine; the first anchor is too.
  const res = adoptDoc(local, {
    anchors: [a("l1"), on("b1", 5), on("b3", 9)], activeAnchorId: "l1", servers: [box], rev: 2,
  });
  expect(res.state.activeAnchorId).toBe("b3");
  expect(res.state.location).toBe("dev@box:0");
  expect(res.activeChanged).toBe(true);
  // The doc's active wins when it is on the same server.
  const theirs = adoptDoc(local, {
    anchors: [a("l1"), on("b1", 5), on("b3", 9)], activeAnchorId: "b1", servers: [box], rev: 2,
  });
  expect(theirs.state.activeAnchorId).toBe("b1");
});

test("another client removing our server's last project leaves No project on that server", () => {
  const box = { host: "box", user: "dev" };
  const local = {
    anchors: [a("l1"), { id: "b1", path: "/srv/b1", connection: box }],
    activeAnchorId: "b1",
    servers: [box],
    location: "dev@box:0",
  };
  const res = adoptDoc(local, { anchors: [a("l1")], activeAnchorId: "l1", servers: [box], rev: 2 });
  expect(res.state.activeAnchorId).toBe(null);
  expect(res.state.location).toBe("dev@box:0");
  expect(res.activeChanged).toBe(true);
});

test("another client forgetting our server lands us on this machine", () => {
  const box = { host: "box", user: "dev" };
  const local = {
    anchors: [a("l1", { lastUsed: 1 }), a("l2", { lastUsed: 3 }), { id: "b1", path: "/srv/b1", connection: box }],
    activeAnchorId: "b1",
    servers: [box],
    location: "dev@box:0",
  };
  const doc = { anchors: [a("l1", { lastUsed: 1 }), a("l2", { lastUsed: 3 })], servers: [], rev: 2 };
  const res = adoptDoc(local, { ...doc, activeAnchorId: null });
  expect(res.state.activeAnchorId).toBe("l2");
  expect(res.state.location).toBe("local");
  // A doc active on this machine is where the other client stands; take it.
  expect(adoptDoc(local, { ...doc, activeAnchorId: "l1" }).state.activeAnchorId).toBe("l1");
});
