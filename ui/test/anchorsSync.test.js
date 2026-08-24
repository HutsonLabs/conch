// Pins the client-side rules for adopting an authoritative anchors doc from
// the backend (ui/src/anchorsSync.js): rev-guarded staleness with an epoch
// escape hatch for backend restarts, verbatim adoption of the shared anchor
// list, and the active anchor staying per-client view state so one client's
// switch never yanks another's window.
import { test, expect } from "bun:test";
import { adoptDoc, shouldAdopt, mergeAliases, mirrorOps, resolveAlias, healActive } from "../src/anchorsSync.js";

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

// --- mirroring a paired device's workspaces --------------------------------
//
// Two paired machines show each other's folders. Each publishes only what it
// owns, and the other stores those as workspaces *on that device*. The rules
// below are what keep the two lists from fighting over the same folder or
// deleting each other's.

let minted = 0;
const mint = (path) => ({ id: `m${++minted}`, path, connection: { kind: "peer", id: "peer-a" } });
const docOf = (...anchors) => ({ anchors });

test("only the device's own local, top-level folders cross", () => {
  minted = 0;
  const { added } = mirrorOps(
    [],
    "peer-a",
    docOf(
      { id: "1", path: "/work/api" },
      // Its SSH workspace: this machine may have no route to that host, so an
      // anchor for it would be a chip that cannot open.
      { id: "2", path: "/srv/app", connection: { host: "build.local" } },
      // Its own mirror of a third device — somebody else's news twice removed.
      { id: "3", path: "/work/web", connection: { kind: "peer", id: "peer-c" } },
      // A worktree child; this side re-derives those from the repo itself.
      { id: "4", path: "/work/api/.claude/worktrees/x", parentId: "1" },
    ),
    mint,
  );
  expect(added.map((a) => a.path)).toEqual(["/work/api"]);
  expect(added[0].connection).toEqual({ kind: "peer", id: "peer-a" });
});

test("every mirror is stamped with the device it came from", () => {
  // Unstamped, a mirror is indistinguishable from a workspace the user opened
  // by hand — and unpairing would take theirs along with it.
  minted = 0;
  const { added } = mirrorOps([], "peer-a", docOf({ id: "1", path: "/work/api" }), mint);
  expect(added[0].origin).toBe("peer-a");
});

test("a folder the device stopped listing loses its mirror, and only its mirror", () => {
  const mirrored = { id: "m1", path: "/work/api", origin: "peer-a" };
  const otherDevice = { id: "m2", path: "/work/api", origin: "peer-b" };
  const byHand = { id: "h1", path: "/work/api", connection: { kind: "peer", id: "peer-a" } };
  const local = { id: "l1", path: "/work/api" };
  const { ops, anchors } = mirrorOps(
    [mirrored, otherDevice, byHand, local],
    "peer-a",
    docOf(),
    mint,
  );
  expect(ops).toEqual([{ op: "remove", id: "m1" }]);
  expect(anchors.map((a) => a.id)).toEqual(["m2", "h1", "l1"]);
});

test("re-running against an unchanged document is a no-op", () => {
  // The poll runs every 30s forever; a mirror that churned would rewrite the
  // anchors file — and every client's view of it — twice a minute.
  const have = [{ id: "m1", path: "/work/api", origin: "peer-a" }];
  const doc = docOf({ id: "1", path: "/work/api" });
  const { ops, anchors } = mirrorOps(have, "peer-a", doc, mint);
  expect(ops).toEqual([]);
  expect(anchors).toEqual(have);
});

test("a document listing one path twice mirrors it once", () => {
  minted = 0;
  const { added } = mirrorOps(
    [],
    "peer-a",
    docOf({ id: "1", path: "/work/api" }, { id: "2", path: "/work/api" }),
    mint,
  );
  expect(added).toHaveLength(1);
});

test("an empty or unreadable document removes nothing it was never told about", () => {
  // mirrorFrom only calls this with an answer it actually got; a device that
  // is asleep never gets here. But a device that legitimately has no folders
  // must still be able to say so.
  const have = [{ id: "m1", path: "/work/api", origin: "peer-a" }];
  expect(mirrorOps(have, "peer-a", null, mint).ops).toEqual([{ op: "remove", id: "m1" }]);
  expect(mirrorOps(have, "peer-b", null, mint).ops).toEqual([]);
});
