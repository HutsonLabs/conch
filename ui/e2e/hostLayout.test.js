// A remote project's terminal layout kept on the host (#58; terminals.js
// "Host layout", hostLayoutSync.js), on harness.js's fake backend: two pages
// stand for two devices (a Mac and an iPad) attached to one host, whose
// layout is a shared in-process copy of hut-core's (ui/src/hostLayout.js
// applies ops as hut_core::layout does) that answers `layout.*` and pushes
// `layout://changed` to both, as src-tauri/src/remote/session.rs relays it.
// The pure rules are pinned by ui/test/hostLayout.test.js and
// hostLayoutSync.test.js; the real daemon's round trip by session.rs's
// tests.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";
import { applyOp, emptyLayout, leafIdsOf } from "../src/hostLayout.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const BOX = { host: "build-box", user: "dev", port: 22 };
const ROOT = "/srv/app";
const ELSEWHERE = { id: "a2", name: "elsewhere", path: "/tmp/elsewhere" };

const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
};

/// The host: one project's layout, its log, and every attached page.
function makeHost() {
  const host = { doc: emptyLayout(ROOT), log: [], backends: new Set(), down: false };
  host.serve = (b) => {
    host.backends.add(b);
    b.on("layout.get", ({ project, since_rev }) => {
      if (host.down) throw "hut-server unavailable: the connect step failed: no route to host";
      if (project !== ROOT) return { rev: 0, doc: emptyLayout(project) };
      if (since_rev != null && since_rev <= host.doc.rev) return { rev: host.doc.rev, ops: host.log.filter((c) => c.rev > since_rev) };
      return { rev: host.doc.rev, doc: host.doc };
    });
    for (const op of ["split", "close", "move", "rename", "resize"]) {
      b.on(`layout.${op}`, ({ conn: _c, project: _p, ...fields }) => {
        if (host.down) throw "hut-server unavailable: the connect step failed: no route to host";
        let r;
        try {
          r = applyOp(host.doc, { op, ...fields });
        } catch (e) {
          throw String(e.message);
        }
        host.doc = r.doc;
        host.log.push(r.change);
        const changed = { project: ROOT, rev: r.change.rev, ops: [r.change] };
        for (const other of host.backends) other.emit("layout://changed", { ...changed, conn: BOX });
        return changed;
      });
    }
  };
  return host;
}

/// A device: a page on the build-box project (or `active`), its own install.
async function device(host, install, { init, active = "a1", probe = true } = {}) {
  let gen = 0;
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({
      anchors: [{ id: "a1", name: "app", path: ROOT, connection: BOX }, ELSEWHERE],
      activeAnchorId: active,
      rev: 1,
    }));
    b.on("fs_list", () => ({ entries: [] }));
    b.on("resolve_local_dir", () => "/tmp");
    b.on("install_id", () => install);
    b.on("holders_probe_remote", () => {
      if (!probe) throw "no route to host";
      return { available: true, path: "/home/dev/.hutsonlabs/term.hut/server/hut-server-stable-1" };
    });
    b.on("pane_list_remote", () => "");
    b.on("pty_spawn", () => ++gen);
    host.serve(b);
  }, init);
  ui.page.setDefaultTimeout(8000);
  ui.xterms = () => ui.page.evaluate(() => document.querySelectorAll(".term-split .xterm").length);
  ui.sessions = () => ui.backend.callsOf("pty_spawn").map((s) => s.session);
  return ui;
}

/// What a page left in localStorage, to boot another page as its restart.
const storage = (ui) => ui.page.evaluate(() => Object.fromEntries(Object.entries(localStorage)));
const seed = (saved) => [(s) => {
  for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v);
}, saved];

describe.skipIf(!ready)("host layout", () => {
  test("a split on device A appears on device B, attached to A's holder; offline, B opens the cached layout", async () => {
    const host = makeHost();
    const a = await device(host, "aaaa1");
    let b = null;
    try {
      // A opens the project first: its tab becomes the host's layout.
      await until(() => host.doc.tabs.length === 1);
      const [first] = leafIdsOf(host.doc);
      expect(first).toMatch(/^hut_aaaa1_sh_/);

      // B opens it: the host's tab, on A's holder, and no blank tab of its own.
      b = await device(host, "bbbb2");
      await until(async () => (await b.xterms()) === 1 && b.sessions().includes(first));
      await until(() => host.doc.tabs.length === 1);

      // ⌘D on A: B shows the split too, its new half on A's new holder.
      await a.page.evaluate(async () => (await import("/src/terminals.js")).splitActive("row"));
      await until(() => leafIdsOf(host.doc).length === 2);
      const second = leafIdsOf(host.doc)[1];
      expect(second).toMatch(/^hut_aaaa1_sh_/);
      await until(async () => (await b.xterms()) === 2);
      await until(() => b.sessions().includes(second));
      expect(host.doc.tabs.length).toBe(1);

      // A split on B goes the other way, on B's own holder.
      await b.page.evaluate(async () => (await import("/src/terminals.js")).splitActive("col"));
      await until(() => leafIdsOf(host.doc).length === 3);
      expect(leafIdsOf(host.doc).filter((id) => id.startsWith("hut_bbbb2_sh_")).length).toBe(1);
      await until(async () => (await a.xterms()) === 3);

      // A's first shell exits: its split collapses on A, and on B, which
      // lets go of it without ending anything.
      const spawns = a.backend.callsOf("pty_spawn");
      const at = spawns.findIndex((s) => s.session === first);
      a.backend.emit(`pty://exit/${spawns[at].termId}`, { gen: at + 1 });
      await until(() => leafIdsOf(host.doc).length === 2);
      await until(async () => (await b.xterms()) === 2);
      // (B's only kill is its own blank opening tab, dropped at adoption.)
      const killed = b.backend.callsOf("pane_kill_remote").flatMap((c) => c.sessions);
      expect(killed.filter((n) => !n.startsWith("hut_bbbb2_"))).toEqual([]);

      expect(a.errors).toEqual([]);
      expect(b.errors).toEqual([]);

      // B restarts with the host unreachable: the cached layout opens, on the
      // holders it names.
      const saved = await storage(b);
      await b.close();
      host.down = true;
      b = await device(host, "bbbb2", { init: seed(saved), probe: false });
      await until(async () => (await b.xterms()) === 2);
      await until(() => b.sessions().length === 2);
      expect(b.sessions().sort()).toEqual(leafIdsOf(host.doc).sort());
      expect(b.errors).toEqual([]);
    } finally {
      await a.close();
      await b?.close();
    }
  }, T);

  test("a pane link from another device opens the project and that pane, on its holder", async () => {
    const host = makeHost();
    const a = await device(host, "aaaa1");
    let b = null;
    try {
      await until(() => host.doc.tabs.length === 1);
      await a.page.evaluate(async () => (await import("/src/terminals.js")).newTab());
      await until(() => host.doc.tabs.length === 2);
      const holder = leafIdsOf(host.doc)[1];
      const key = holder.slice("hut_aaaa1_".length);

      // B is on another project; the link names A's pane on build-box.
      b = await device(host, "bbbb2", { active: "a2" });
      await until(async () => (await b.xterms()) === 1);
      const url = `termhut://pane/${key}?line=1&host=dev@build-box:22&path=${encodeURIComponent(ROOT)}&install=aaaa1`;
      await b.page.evaluate(async (u) => (await import("/src/paneLinkUi.js")).followPaneLink({ url: u }), url);
      await until(async () => (await b.page.evaluate(async () => (await import("/src/terminals.js")).activeTermId())) === key);
      expect(b.sessions()).toContain(holder);
      // On its holder, read-write: not the legacy read-only watch.
      const call = b.backend.callsOf("pty_spawn").find((s) => s.session === holder);
      expect(call.watch).toBe(null);
      expect(b.errors).toEqual([]);
    } finally {
      await a.close();
      await b?.close();
    }
  }, T);
});
