// A remote project's panel layout kept on the host (#58; terminals.js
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
import { bootPhone } from "./mobileFixture.js";
import { applyOp, emptyLayout, leafIdsOf, panelIdsOf } from "../src/hostLayout.js";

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
      if (host.down) throw "conch-server unavailable: the connect step failed: no route to host";
      if (project !== ROOT) return { rev: 0, doc: emptyLayout(project) };
      if (since_rev != null && since_rev <= host.doc.rev) return { rev: host.doc.rev, ops: host.log.filter((c) => c.rev > since_rev) };
      return { rev: host.doc.rev, doc: host.doc };
    });
    for (const op of ["open", "close", "move", "rename", "resize"]) {
      b.on(`layout.${op}`, ({ conn: _c, project: _p, ...fields }) => {
        if (host.down) throw "conch-server unavailable: the connect step failed: no route to host";
        // The link drops with the request on it: it never ran, but the
        // client can't know that.
        if (host.loseNext === op) {
          host.loseNext = null;
          host.down = true;
          throw `unverified: the server restarted while layout.${op} was running; check the result before retrying`;
        }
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
    b.on("fs_read_text", ({ withHash }) => (withHash ? { text: "let a;\n", hash: "h" } : "let a;\n"));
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
  ui.xterms = () => ui.page.evaluate(() => document.querySelectorAll(".term-shell .xterm").length);
  ui.sessions = () => ui.backend.callsOf("pty_spawn").map((s) => s.session);
  return ui;
}

/// How many panels a page shows.
const panels = (ui) => ui.page.evaluate(() => document.querySelectorAll(".panel:not([hidden])").length);

/// What a page left in localStorage, to boot another page as its restart.
const storage = (ui) => ui.page.evaluate(() => Object.fromEntries(Object.entries(localStorage)));
const seed = (saved) => [(s) => {
  for (const [k, v] of Object.entries(s)) localStorage.setItem(k, v);
}, saved];

describe.skipIf(!ready)("host layout", () => {
  test("a new panel on device A appears on device B, on A's holder; offline, B opens the cached layout", async () => {
    const host = makeHost();
    const a = await device(host, "aaaa1");
    let b = null;
    try {
      // A opens the project first: its tab becomes the host's layout.
      await until(() => leafIdsOf(host.doc).length === 1);
      const [first] = leafIdsOf(host.doc);
      expect(first).toMatch(/^hut_aaaa1_sh_/);
      expect(panelIdsOf(host.doc).length).toBe(1);

      // B opens it: the host's tab, on A's holder, and no blank tab of its own.
      b = await device(host, "bbbb2");
      await until(async () => (await b.xterms()) === 1 && b.sessions().includes(first));
      await until(() => leafIdsOf(host.doc).length === 1);

      // ⌘D on A: a new panel to the right with a new shell; B shows it too,
      // in a panel of its own, on A's new holder.
      await a.page.evaluate(async () => (await import("/src/panels.js")).newShellBeside("row"));
      await until(() => leafIdsOf(host.doc).length === 2);
      const second = leafIdsOf(host.doc)[1];
      expect(second).toMatch(/^hut_aaaa1_sh_/);
      expect(panelIdsOf(host.doc).length).toBe(2);
      expect(host.doc.root.split.dir).toBe("row");
      await until(async () => (await b.xterms()) === 2);
      await until(() => b.sessions().includes(second));
      await until(async () => (await panels(b)) === 2);

      // ⌘⇧D on B goes the other way, below B's focused panel, on B's own holder.
      await b.page.evaluate(async () => (await import("/src/panels.js")).newShellBeside("col"));
      await until(() => leafIdsOf(host.doc).length === 3);
      expect(leafIdsOf(host.doc).filter((id) => id.startsWith("hut_bbbb2_sh_")).length).toBe(1);
      expect(panelIdsOf(host.doc).length).toBe(3);
      await until(async () => (await a.xterms()) === 3);
      await until(async () => (await panels(a)) === 3);

      // A closes its first shell: its panel goes on A, and on B, which lets
      // go of it without ending anything.
      const key = first.slice("hut_aaaa1_".length);
      await a.page.evaluate(async (k) => {
        const t = await import("/src/terminals.js");
        t.focusShell(k);
        t.closeActiveTab();
      }, key);
      await until(() => leafIdsOf(host.doc).length === 2);
      await until(async () => (await b.xterms()) === 2);
      await until(async () => (await panels(b)) === 2);
      // (B's only kill is its own blank opening tab, dropped at adoption.)
      const killed = b.backend.callsOf("pane_kill_remote").flatMap((c) => c.sessions);
      expect(killed.filter((n) => !n.startsWith("hut_bbbb2_"))).toEqual([]);

      expect(a.errors).toEqual([]);
      expect(b.errors).toEqual([]);

      // B restarts with the host unreachable: the cached layout opens, on the
      // holders it names, in its panels.
      const saved = await storage(b);
      await b.close();
      host.down = true;
      b = await device(host, "bbbb2", { init: seed(saved), probe: false });
      await until(async () => (await b.xterms()) === 2);
      await until(() => b.sessions().length === 2);
      expect(b.sessions().sort()).toEqual(leafIdsOf(host.doc).sort());
      await until(async () => (await panels(b)) === 2);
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
      await until(() => leafIdsOf(host.doc).length === 1);
      await a.page.evaluate(async () => (await import("/src/terminals.js")).newTab());
      await until(() => leafIdsOf(host.doc).length === 2);
      const holder = leafIdsOf(host.doc)[1];
      const key = holder.slice("hut_aaaa1_".length);

      // B is on another project; the link names A's pane on build-box.
      b = await device(host, "bbbb2", { active: "a2" });
      await until(async () => (await b.xterms()) === 1);
      const url = `conch://pane/${key}?line=1&host=dev@build-box:22&path=${encodeURIComponent(ROOT)}&install=aaaa1`;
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

  /// The shells on a page, by pane key.
  const keysOf = (ui) => ui.page.evaluate(async () => (await import("/src/uistate.js")).getUiState().termSplits?.["/srv/app"] ?? null);
  const openTab = (ui) => ui.page.evaluate(async () => { await (await import("/src/terminals.js")).newTab(); });
  /// Close the shell in `holder` the way the user does.
  const closeShell = (ui, holder) => ui.page.evaluate(async (k) => {
    const t = await import("/src/terminals.js");
    t.focusShell(k);
    t.closeActiveTab();
  }, holder.slice(holder.indexOf("_sh_") + 1));
  const settle = () => new Promise((r) => setTimeout(r, 700));
  const terminalOn = (ui) => ui.page.evaluate(() => document.body.dataset.terminal === "on");
  const go = (ui, anchor) => ui.page.evaluate(async (a) => (await import("/src/terminals.js")).setAnchor(a), anchor);
  const APP = { id: "a1", name: "app", path: ROOT, connection: BOX };

  test("a tab another device opened, closed here, stays closed on both, and its own holder is what ends", async () => {
    const host = makeHost();
    const a = await device(host, "aaaa1");
    let b = null;
    try {
      await until(() => leafIdsOf(host.doc).length === 1);
      await openTab(a);
      await until(() => leafIdsOf(host.doc).length === 2);
      const [first, second] = leafIdsOf(host.doc);
      b = await device(host, "bbbb2");
      await until(async () => (await b.xterms()) === 2);
      await settle();

      // One of two, then the last.
      await closeShell(b, second);
      await settle();
      expect(leafIdsOf(host.doc)).toEqual([first]);
      expect(await b.xterms()).toBe(1);
      await until(async () => (await a.xterms()) === 1);
      await closeShell(b, first);
      await settle();
      expect(leafIdsOf(host.doc)).toEqual([]);
      expect(await b.xterms()).toBe(0);
      await until(async () => (await a.xterms()) === 0);
      // The device that only heard of it has no empty terminal left standing.
      await until(async () => !(await terminalOn(a)));
      const killed = b.backend.callsOf("pane_kill_remote").flatMap((c) => c.sessions);
      expect(killed).toContain(first);
      expect(killed).toContain(second);

      // A shell opened there shows again here.
      await openTab(b);
      await until(async () => (await a.xterms()) === 1 && (await terminalOn(a)));
      expect(a.errors).toEqual([]);
      expect(b.errors).toEqual([]);
    } finally {
      await a.close();
      await b?.close();
    }
  }, T);

  test("every shell closed stays closed: over a reload, and a switch away and back; a new one opens when asked", async () => {
    const host = makeHost();
    const a = await device(host, "aaaa1");
    try {
      await until(() => leafIdsOf(host.doc).length === 1);
      await settle();
      await closeShell(a, leafIdsOf(host.doc)[0]);
      await until(() => leafIdsOf(host.doc).length === 0);
      expect(await a.xterms()).toBe(0);

      await a.page.reload();
      await settle();
      await settle();
      expect(await a.xterms()).toBe(0);
      expect(leafIdsOf(host.doc)).toEqual([]);
      expect(await terminalOn(a)).toBe(false);

      await go(a, ELSEWHERE);
      await go(a, APP);
      await settle();
      expect(await keysOf(a)).toEqual([]);
      expect(leafIdsOf(host.doc)).toEqual([]);

      await a.page.keyboard.press("Meta+T");
      await until(() => leafIdsOf(host.doc).length === 1);
      expect(a.errors).toEqual([]);
    } finally {
      await a.close();
    }
  }, T);

  test("a tab closed while the host is away stays closed over a restart, and once the host is back", async () => {
    const host = makeHost();
    let a = await device(host, "aaaa1");
    try {
      await until(() => leafIdsOf(host.doc).length === 1);
      await openTab(a);
      await until(() => leafIdsOf(host.doc).length === 2);
      await settle();
      const [first, second] = leafIdsOf(host.doc);
      host.down = true;
      await closeShell(a, first);
      await settle();
      expect(await a.xterms()).toBe(1);
      const saved = await storage(a);
      host.backends.clear();
      await a.close();
      a = await device(host, "aaaa1", { init: seed(saved), probe: false });
      await until(async () => (await a.xterms()) === 1);
      await until(() => a.sessions().length > 0);
      expect(a.sessions()).toEqual([second]);
      host.down = false;
      a.backend.emit("remote://state", { state: "connected", conn: BOX });
      await until(() => leafIdsOf(host.doc).length === 1);
      await settle();
      expect(leafIdsOf(host.doc)).toEqual([second]);
      expect(await a.xterms()).toBe(1);
      expect(a.errors).toEqual([]);
    } finally {
      await a.close();
    }
  }, T);

  test("a close the link dropped on before it ran stays closed, and reaches the host on reconnect", async () => {
    const host = makeHost();
    const a = await device(host, "aaaa1");
    try {
      await until(() => leafIdsOf(host.doc).length === 1);
      await openTab(a);
      await until(() => leafIdsOf(host.doc).length === 2);
      await settle();
      const [first, second] = leafIdsOf(host.doc);
      const spawns = a.sessions().length;
      host.loseNext = "close";
      await closeShell(a, second);
      await settle();
      expect(await a.xterms()).toBe(1);
      expect(a.sessions().length).toBe(spawns);
      host.down = false;
      a.backend.emit("remote://state", { state: "connected", conn: BOX });
      await until(() => leafIdsOf(host.doc).length === 1);
      await settle();
      expect(leafIdsOf(host.doc)).toEqual([first]);
      expect(await a.xterms()).toBe(1);
      expect(a.errors).toEqual([]);
    } finally {
      await a.close();
    }
  }, T);

  test("a tab closed before the host's layout was taken up stays closed once it is", async () => {
    const host = makeHost();
    let a = await device(host, "aaaa1");
    try {
      await until(() => leafIdsOf(host.doc).length === 1);
      await openTab(a);
      await until(() => leafIdsOf(host.doc).length === 2);
      await settle();
      const [first, second] = leafIdsOf(host.doc);
      // Its saved tabs, but no copy of the host's layout, and no answer yet.
      const saved = await storage(a);
      const blob = JSON.parse(saved["termhut.ui.v1"]);
      delete blob.termHostLayouts;
      saved["termhut.ui.v1"] = JSON.stringify(blob);
      host.backends.clear();
      await a.close();
      host.down = true;
      a = await device(host, "aaaa1", { init: seed(saved) });
      await until(async () => (await a.xterms()) === 2);
      await settle();
      await closeShell(a, second);
      host.down = false;
      a.backend.emit("remote://state", { state: "connected", conn: BOX });
      await settle();
      expect(leafIdsOf(host.doc)).toEqual([first]);
      expect(await a.xterms()).toBe(1);
      expect(a.errors).toEqual([]);
    } finally {
      await a.close();
    }
  }, T);

  test("a tab let go of on one device only (keepSession) stays off it, on the others and in the layout", async () => {
    const host = makeHost();
    const a = await device(host, "aaaa1");
    let b = null;
    try {
      await until(() => leafIdsOf(host.doc).length === 1);
      await openTab(a);
      await until(() => leafIdsOf(host.doc).length === 2);
      b = await device(host, "bbbb2");
      await until(async () => (await b.xterms()) === 2);
      await settle();
      const kills = b.backend.callsOf("pane_kill_remote").length;
      await b.page.evaluate(async () => {
        const t = await import("/src/terminals.js");
        t.closeTabQuietly(document.querySelector('.pane-tab[data-tab^="term:"]').dataset.tab.slice(5), { keepSession: true });
      });
      // A change elsewhere reconciles B; what it let go of stays gone.
      await openTab(a);
      await until(async () => (await b.xterms()) === 2);
      await settle();
      expect(await b.xterms()).toBe(2);
      expect(leafIdsOf(host.doc).length).toBe(3);
      expect(await a.xterms()).toBe(3);
      expect(b.backend.callsOf("pane_kill_remote").length).toBe(kills);
      expect(b.errors).toEqual([]);
    } finally {
      await a.close();
      await b?.close();
    }
  }, T);

  /// A close by a client of another daemon on the host: no push reaches the pages.
  const closeQuietly = (host, leaf) => {
    const r = applyOp(host.doc, { op: "close", leaf });
    host.doc = r.doc;
    host.log.push(r.change);
  };

  test("a tab another device closed while this one was shut is never started again: from the saved copy, or from saved tabs alone", async () => {
    for (const copy of [true, false]) {
      const host = makeHost();
      let a = await device(host, "aaaa1");
      try {
        await until(() => leafIdsOf(host.doc).length === 1);
        await openTab(a);
        await until(() => leafIdsOf(host.doc).length === 2);
        await settle();
        const [first, second] = leafIdsOf(host.doc);
        const saved = await storage(a);
        if (!copy) {
          const blob = JSON.parse(saved["termhut.ui.v1"]);
          delete blob.termHostLayouts;
          saved["termhut.ui.v1"] = JSON.stringify(blob);
        }
        host.backends.clear();
        await a.close();
        closeQuietly(host, second);
        a = await device(host, "aaaa1", { init: seed(saved) });
        await until(async () => (await a.xterms()) === 1);
        await settle();
        expect(a.sessions()).toEqual([first]);
        expect(leafIdsOf(host.doc)).toEqual([first]);
        expect(a.errors).toEqual([]);
      } finally {
        await a.close();
      }
    }
  }, T);

  test("a link that comes back doesn't start a shell another device closed meanwhile", async () => {
    const host = makeHost();
    const a = await device(host, "aaaa1");
    try {
      await until(() => leafIdsOf(host.doc).length === 1);
      await openTab(a);
      await until(() => leafIdsOf(host.doc).length === 2);
      await settle();
      const [first, second] = leafIdsOf(host.doc);
      closeQuietly(host, second);
      const spawn = a.backend.callsOf("pty_spawn").findLast((s) => s.session === second);
      a.backend.emit(`pty://exit/${spawn.termId}`, { gen: 99, lost: true });
      await until(async () => (await a.xterms()) === 1, 15000);
      await settle();
      expect(a.sessions().filter((s) => s === second).length).toBe(1);
      expect(leafIdsOf(host.doc)).toEqual([first]);
      expect(a.errors).toEqual([]);
    } finally {
      await a.close();
    }
  }, T);

  test("the phone starts no shell by looking at a project, and closing its last session closes it on every device", async () => {
    const host = makeHost();
    let gen = 0;
    const phone = await bootPhone(pw, {
      doc: { anchors: [APP], servers: [BOX], activeAnchorId: "a1" },
      extra: (b) => {
        b.on("install_id", () => "phone1");
        b.on("holders_probe_remote", () => ({ available: true }));
        b.on("pane_list_remote", () => "");
        b.on("pty_spawn", () => ++gen);
        host.serve(b);
      },
    });
    let mac = null;
    try {
      const p = phone.page;
      await settle();
      await settle();
      expect(phone.ids()).toEqual([]);
      expect(host.doc.rev).toBe(0);
      mac = await device(host, "aaaa1");
      await until(() => leafIdsOf(host.doc).length === 1);
      const [leaf] = leafIdsOf(host.doc);
      await p.evaluate(async () => (await import("/src/terminals.js")).linkedPane({ pane: null }));
      await until(() => p.evaluate(() => document.querySelectorAll(".term-shell .xterm").length === 1));
      await p.evaluate(async () => {
        const t = await import("/src/terminals.js");
        t.closeTabQuietly([...t.tabStates().keys()][0]);
      });
      await until(() => leafIdsOf(host.doc).length === 0);
      expect(phone.backend.callsOf("pane_kill_remote").flatMap((c) => c.sessions)).toContain(leaf);
      await until(async () => (await mac.xterms()) === 0);
      await settle();
      expect(leafIdsOf(host.doc)).toEqual([]);
      expect(phone.ids().length).toBe(1);
      expect(phone.errors).toEqual([]);
      expect(mac.errors).toEqual([]);
    } finally {
      await phone.close();
      await mac?.close();
    }
  }, T);

  test("a project never laid out on the host still opens with a shell", async () => {
    const host = makeHost();
    const a = await device(host, "aaaa1");
    try {
      await until(async () => (await a.xterms()) === 1);
      await until(() => leafIdsOf(host.doc).length === 1);
    } finally {
      await a.close();
    }
  }, T);

  test("files closed in a remote project stay closed over a reload", async () => {
    const host = makeHost();
    const a = await device(host, "aaaa1");
    try {
      await until(() => leafIdsOf(host.doc).length === 1);
      const files = () => a.page.evaluate(() => [...document.querySelectorAll('.panel:not([hidden]) .pane-tab[data-tab^="editor:"]')].length);
      for (const f of ["a.js", "b.js"]) {
        await a.page.evaluate(async (p) => {
          await (await import("/src/editor.js")).openInEditor(p);
          window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
        }, `${ROOT}/${f}`);
      }
      await until(async () => (await files()) === 2);
      for (const left of [1, 0]) {
        await a.page.click('.panel:not([hidden]) .pane-tab[data-tab^="editor:"]');
        await a.page.click("#editor-host .cm-content");
        await a.page.keyboard.press("Meta+Shift+W");
        await until(async () => (await files()) === left);
        await a.page.reload();
        await settle();
        await settle();
        expect(await files()).toBe(left);
      }
      expect(a.errors).toEqual([]);
    } finally {
      await a.close();
    }
  }, T);
});
