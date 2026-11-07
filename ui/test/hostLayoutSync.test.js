// Pins ui/src/hostLayoutSync.js: one remote project's copy of the host's
// layout (#58). Clients here are in-process, against a fake host that
// applies ops with the same applyOp the app does (hut-core's own `Store` is
// what it ports; src-tauri/src/remote/session.rs pins the real daemon's
// round trip). The rules: the host is the truth when connected; a local
// edit shows at once and goes out as an op; offline, edits queue on the
// cached layout and replay on reconnect where they still can; a mutation
// whose fate is unknown is never resent.
import { test, expect } from "bun:test";
import { createLayoutSync } from "../src/hostLayoutSync.js";
import { applyOp, docView, emptyLayout } from "../src/hostLayout.js";

const P = "/srv/app";
const H = (k, i = "aaaa") => `hut_${i}_sh_${k}`;
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => {
  for (let i = 0; i < 10; i++) await tick();
};

/// A host holding one project's layout and log, pushing every change to
/// every client attached. `down` makes every request fail as the app's
/// session does while disconnected.
function fakeHost() {
  const host = { doc: emptyLayout(P), log: [], clients: new Set(), down: false, calls: [], old: false };
  host.request = (client) => async (cmd, args) => {
    host.calls.push({ client, cmd, args });
    if (host.down) throw "hut-server unavailable: the connect step failed: no route";
    if (host.old) throw "unknown command: " + cmd;
    if (cmd === "layout.get") {
      const since = args.since_rev;
      if (since != null && since <= host.doc.rev) {
        return { rev: host.doc.rev, ops: host.log.filter((c) => c.rev > since) };
      }
      return { rev: host.doc.rev, doc: structuredClone(host.doc) };
    }
    const { project: _p, ...fields } = args;
    let r;
    try {
      r = applyOp(host.doc, { op: cmd.slice("layout.".length), ...fields });
    } catch (e) {
      throw String(e.message);
    }
    host.doc = r.doc;
    host.log.push(r.change);
    const changed = { project: P, rev: r.change.rev, ops: [r.change] };
    for (const c of host.clients) queueMicrotask(() => c.changed(structuredClone(changed)));
    return changed;
  };
  return host;
}

function client(host, name, store = memStore()) {
  const views = [];
  const sync = createLayoutSync({ project: P, request: host.request(name), store, onView: (v) => views.push(v) });
  host.clients.add(sync);
  return { sync, views, store };
}

function memStore(initial = null) {
  let saved = initial;
  return { load: () => saved && structuredClone(saved), save: (s) => (saved = structuredClone(s)), get: () => saved };
}

const panesOf = (doc) => docView(doc).map((t) => Object.values(t.holders));

test("a split on client A appears on client B", async () => {
  const host = fakeHost();
  const a = client(host, "A");
  const b = client(host, "B");
  await a.sync.sync();
  await b.sync.sync();
  await a.sync.send({ op: "split", leaf: { pane: H("aaaaaa") }, tab: "tab_1" });
  await a.sync.send({ op: "split", leaf: { pane: H("bbbbbb") }, target: H("aaaaaa"), dir: "row", ratio: 0.5 });
  await settle();
  expect(host.doc.rev).toBe(2);
  expect(b.sync.view()).toEqual(host.doc);
  expect(panesOf(b.views.at(-1))).toEqual([[H("aaaaaa"), H("bbbbbb")]]);
  // Each op went out once, from A only.
  expect(host.calls.filter((c) => c.cmd !== "layout.get").map((c) => c.client)).toEqual(["A", "A"]);
});

test("a local edit shows at once, before the host answers", async () => {
  const host = fakeHost();
  const a = client(host, "A");
  await a.sync.sync();
  const sent = a.sync.send({ op: "split", leaf: { pane: H("aaaaaa") }, tab: "tab_1" });
  expect(panesOf(a.sync.view())).toEqual([[H("aaaaaa")]]);
  await sent;
  await settle();
  expect(a.sync.view()).toEqual(host.doc);
});

test("a change pushed past a gap is fetched with since_rev, not guessed", async () => {
  const host = fakeHost();
  const a = client(host, "A");
  const b = client(host, "B");
  await a.sync.sync();
  await b.sync.sync();
  host.clients.delete(b.sync); // B misses the next two pushes (another daemon's clients, say)
  await a.sync.send({ op: "split", leaf: { pane: H("aaaaaa") } });
  await a.sync.send({ op: "split", leaf: { pane: H("bbbbbb") } });
  host.clients.add(b.sync);
  await a.sync.send({ op: "split", leaf: { pane: H("cccccc") } });
  await settle();
  expect(b.sync.view()).toEqual(host.doc);
  const gets = host.calls.filter((c) => c.client === "B" && c.cmd === "layout.get");
  expect(gets.at(-1).args).toEqual({ project: P, since_rev: 0 });
});

test("offline: the cached layout opens, edits apply to it, and replay on reconnect", async () => {
  const host = fakeHost();
  const a = client(host, "A");
  await a.sync.sync();
  await a.sync.send({ op: "split", leaf: { pane: H("aaaaaa") }, tab: "tab_1" });
  await settle();

  // The app restarts with the host unreachable: the cache is what opens.
  host.down = true;
  host.clients.clear();
  const again = client(host, "A2", memStore(a.store.get()));
  expect(again.sync.state).toBe("cached");
  expect(panesOf(again.sync.view())).toEqual([[H("aaaaaa")]]);
  await again.sync.sync();
  expect(again.sync.state).toBe("offline");
  again.sync.send({ op: "split", leaf: { pane: H("bbbbbb") }, target: H("aaaaaa"), dir: "col", ratio: 0.5 });
  await settle();
  expect(panesOf(again.sync.view())).toEqual([[H("aaaaaa"), H("bbbbbb")]]);
  // Kept across another restart while still offline.
  expect(again.store.get().offline.length).toBe(1);
  const third = client(host, "A3", memStore(again.store.get()));
  expect(panesOf(third.sync.view())).toEqual([[H("aaaaaa"), H("bbbbbb")]]);

  host.down = false;
  await third.sync.sync();
  await settle();
  expect(third.sync.state).toBe("synced");
  expect(panesOf(host.doc)).toEqual([[H("aaaaaa"), H("bbbbbb")]]);
  expect(third.sync.view()).toEqual(host.doc);
  expect(third.store.get().offline).toEqual([]);
});

test("offline edits that no longer fit the host's layout: a split keeps its pane in a tab of its own, the rest go", async () => {
  const host = fakeHost();
  const a = client(host, "A");
  const b = client(host, "B");
  await a.sync.sync();
  await a.sync.send({ op: "split", leaf: { pane: H("aaaaaa") }, tab: "tab_1" });
  await a.sync.send({ op: "split", leaf: { pane: H("cccccc") }, target: H("aaaaaa"), dir: "row", ratio: 0.5 });
  await b.sync.sync();
  await settle();

  host.down = true;
  a.sync.send({ op: "split", leaf: { pane: H("bbbbbb") }, target: H("aaaaaa"), dir: "col", ratio: 0.5 });
  a.sync.send({ op: "resize", tab: "tab_1", path: "", ratio: 0.3 });
  a.sync.send({ op: "close", leaf: H("cccccc") });
  await settle();
  expect(a.sync.state).toBe("offline");

  // Meanwhile B closes the pane A split.
  host.down = false;
  host.clients.delete(a.sync);
  await b.sync.send({ op: "close", leaf: H("aaaaaa") });
  host.clients.add(a.sync);
  await a.sync.sync();
  await settle();
  // A's new pane lives on in a tab of its own; the close of a pane that is
  // already gone, and anything else the host refuses, is dropped.
  expect(panesOf(host.doc).flat().sort()).toEqual([H("bbbbbb")]);
  expect(a.sync.view()).toEqual(host.doc);
});

test("a mutation whose fate is unknown is never resent: the host's layout decides", async () => {
  const host = fakeHost();
  const a = client(host, "A");
  await a.sync.sync();
  const real = host.request("A");
  let once = true;
  a.sync._setRequest(async (cmd, args) => {
    if (cmd === "layout.split" && once) {
      once = false;
      await real(cmd, args); // it ran ...
      throw "unverified: the server restarted while layout.split was running; check the result before retrying";
    }
    return real(cmd, args);
  });
  await a.sync.send({ op: "split", leaf: { pane: H("aaaaaa") }, tab: "tab_1" });
  await settle();
  expect(host.calls.filter((c) => c.cmd === "layout.split").length).toBe(1);
  expect(a.sync.view()).toEqual(host.doc);
  expect(panesOf(a.sync.view())).toEqual([[H("aaaaaa")]]);
});

test("a daemon without the layout cap leaves the workspace as it was", async () => {
  const host = fakeHost();
  host.old = true;
  const a = client(host, "A");
  await a.sync.sync();
  expect(a.sync.state).toBe("unsupported");
  expect(a.sync.managed()).toBe(false);
});

test("dependent ops are never pipelined: the next goes out only once the last is answered", async () => {
  // hut-server runs each request on a thread of its own, so two in flight
  // may apply in either order: a split targeting a pane whose own split is
  // still unanswered would be refused. A burst of sends (adopting a tab of
  // three panes, say) must go one at a time.
  const host = fakeHost();
  const a = client(host, "A");
  await a.sync.sync();
  const real = host.request("A");
  let inFlight = 0;
  let most = 0;
  a.sync._setRequest(async (cmd, args) => {
    inFlight++;
    most = Math.max(most, inFlight);
    // Answer late, and out of order if anything else were in flight.
    await new Promise((r) => setTimeout(r, 5));
    try {
      return await real(cmd, args);
    } finally {
      inFlight--;
    }
  });
  const sent = [
    a.sync.send({ op: "split", leaf: { pane: H("aaaaaa") }, tab: "tab_1" }),
    a.sync.send({ op: "split", leaf: { pane: H("bbbbbb") }, target: H("aaaaaa"), dir: "row", ratio: 0.5 }),
    a.sync.send({ op: "split", leaf: { pane: H("cccccc") }, target: H("bbbbbb"), dir: "col", ratio: 0.5 }),
    a.sync.send({ op: "resize", tab: "tab_1", path: "b", ratio: 0.3 }),
  ];
  await Promise.all(sent);
  await settle();
  expect(most).toBe(1);
  expect(host.calls.filter((c) => c.cmd !== "layout.get").length).toBe(4);
  expect(panesOf(host.doc)).toEqual([[H("aaaaaa"), H("bbbbbb"), H("cccccc")]]);
  expect(a.sync.view()).toEqual(host.doc);
});
