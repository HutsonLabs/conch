// Remote ports (portsUi.js), driven through the real terminal on harness.js's
// fake backend: a remote workspace's shell prints Vite's banner, the host's
// listeners are read, the port is forwarded quietly (one line only when
// "ports.announce" asks for it); the Ports panel (from the command palette)
// ignores a process for good with "i", lists the
// forward and what else is listening and forwards from the keyboard; a
// localhost link in the remote shell opens on the forwarded port, and Open
// on a server listening on the network goes to the host's own address. A local
// workspace's localhost URL reads nothing and forwards nothing. The pure
// rules (parsing, diffing, rewriting) are pinned by ui/test/ports.test.js;
// the forward itself by ports.rs's tests.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const enc = (s) => [...new TextEncoder().encode(s)];
const BOX = { host: "build-box", user: "dev" };

const SCAN = `#ss
State  Recv-Q Send-Q Local Address:Port  Peer Address:PortProcess
LISTEN 0      128          0.0.0.0:22         0.0.0.0:*
LISTEN 0      511        127.0.0.1:5173       0.0.0.0:*    users:(("node",pid=31877,fd=21))
LISTEN 0      511                *:8080             *:*    users:(("api",pid=30112,fd=19))
#ps
  902     1 zsh
31877   902 node
 3000     1 claude
30112  3000 api
`;

async function boot({ conn = BOX } = {}) {
  let next = 0;
  let scan = SCAN;
  const live = new Map();
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ rev: 1, activeAnchorId: "a1", servers: [],
      anchors: [{ id: "a1", name: "api", path: "/srv/api", ...(conn ? { connection: conn } : {}), lastUsed: 1 }] }));
    b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
    b.on("pty_spawn", () => 1);
    b.on("host_facts", () => ({ os: "Linux", distro: "", shell: "/bin/zsh" }));
    b.on("ports_list", () => [...live.values()]);
    b.on("ports_address", () => "10.0.0.7");
    b.on("ports_scan", () => scan);
    b.on("ports_forward", ({ conn, remoteHost, remotePort }) => {
      const f = { id: ++next, conn, remoteHost, remotePort, localPort: remotePort === 5173 ? 5174 : remotePort, startedAt: Date.now() };
      live.set(f.id, f);
      setTimeout(() => b.emit("ports://changed", { forwards: [...live.values()] }), 0);
      return f;
    });
    b.on("ports_unforward", ({ id }) => {
      live.delete(id);
      b.emit("ports://changed", { forwards: [...live.values()] });
    });
  });
  ui.page.setDefaultTimeout(5000);
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
  const termId = () => ui.backend.callsOf("pty_spawn")[0].termId;
  ui.setScan = (text) => { scan = text; };
  ui.out = (s) => ui.backend.emit(`pty://output/${termId()}`, { gen: 1, bytes: enc(s) });
  return ui;
}

const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
};

describe.skipIf(!ready)("remote ports", () => {
  test("a printed URL is read, forwarded, announced; Ignore stops it; the panel lists, forwards and opens", async () => {
    const ui = await boot();
    try {
      // Let the boot settle: no shell is busy and nothing was typed, so no read.
      await new Promise((r) => setTimeout(r, 400));
      expect(ui.backend.callsOf("ports_scan").length).toBe(0);

      // Vite's banner, port in bold mid-URL.
      ui.out("  ➜  Local:   \x1b[36mhttp://localhost:\x1b[1m5173\x1b[22m/\x1b[39m\r\n");
      await until(() => ui.backend.callsOf("ports_forward").length === 1);
      expect(ui.backend.callsOf("ports_scan")[0].conn).toEqual(BOX);
      // Only the printed port: 8080 was already listening on the first look.
      expect(ui.backend.callsOf("ports_forward")[0]).toMatchObject({ conn: BOX, remoteHost: "localhost", remotePort: 5173 });

      // Quiet by default: no popup, just the forward.
      await new Promise((r) => setTimeout(r, 200));
      expect(await ui.page.$("#toasts .toast")).toBe(null);

      // A localhost link in the remote shell opens on the forwarded port.
      await ui.page.evaluate(async (conn) => {
        await (await import("/src/portsUi.js")).openTermLink("http://localhost:5173/src/App.tsx", conn);
      }, BOX);
      await until(() => ui.backend.callsOf("plugin:opener|open_url").length === 1);
      expect(ui.backend.callsOf("plugin:opener|open_url")[0].url).toBe("http://localhost:5174/src/App.tsx");

      // The panel, from the command palette.
      await ui.page.click(".term-split");
      await ui.page.keyboard.press("Meta+Shift+P");
      await ui.page.keyboard.type("ports");
      await ui.page.keyboard.press("Enter");
      await ui.page.waitForSelector(".ports-panel");
      await until(async () => (await ui.page.$$(".ports-item")).length === 2);
      // i on the forward: it goes, and node on this host is remembered
      // across restarts.
      await ui.page.keyboard.press("i");
      await until(() => ui.backend.callsOf("ports_unforward").length === 1);
      expect(await ui.page.evaluate(() => JSON.parse(localStorage.getItem("termhut.ui.v1") ?? "{}").portsIgnored))
        .toEqual({ "dev@build-box:0": ["node"] });

      const rows = () => ui.page.$$eval(".ports-item", (els) => els.map((e) => e.textContent));
      await until(async () => (await rows()).length === 2);
      const [vite, api] = await rows();
      expect(vite).toContain(":5173");
      expect(vite).toContain("ignored");
      expect(api).toContain(":8080");
      expect(api).toContain("agent · claude");
      expect(api).toContain("api pid 30112");

      // ↓ ⏎ forwards :8080 from the keyboard; the row turns into a forward.
      await ui.page.keyboard.press("ArrowDown");
      await ui.page.keyboard.press("Enter");
      await until(() => ui.backend.callsOf("ports_forward").some((a) => a.remotePort === 8080));
      await until(async () => (await rows()).some((r) => r.includes("localhost:8080")));
      expect(await ui.page.textContent(".ports-panel .qopen-foot")).toContain("1 forward · dev@build-box");
      // Open: api listens on every interface, so the browser goes to the
      // host's address, not the forward.
      await ui.page.click(".ports-item:has-text('localhost:8080') .pc-btn");
      await until(() => ui.backend.callsOf("plugin:opener|open_url").length === 2);
      expect(ui.backend.callsOf("plugin:opener|open_url")[1].url).toBe("http://10.0.0.7:8080/");
      // ⌫ stops it; ⎋ closes.
      await ui.page.keyboard.press("Backspace");
      await until(() => ui.backend.callsOf("ports_unforward").length === 2);
      await ui.page.keyboard.press("Escape");
      expect(await ui.page.$(".ports-panel")).toBe(null);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("ports.announce \"toast\": one line naming the process and the local port; a click opens the panel", async () => {
    const ui = await boot();
    try {
      await ui.page.evaluate(async () => (await import("/src/settings.js")).setSettings({ "ports.announce": "toast" }));
      ui.out("  ➜  Local:   http://localhost:5173/\r\n");
      await until(() => ui.backend.callsOf("ports_forward").length === 1);
      const t = await ui.page.waitForSelector("#toasts .toast");
      expect(await t.textContent()).toBe("node → localhost:5174");
      await t.click();
      await ui.page.waitForSelector(".ports-panel");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a URL still in the tail isn't re-hinted, and ⌫ in the panel keeps a forward stopped until its listener goes and comes back", async () => {
    const ui = await boot();
    try {
      const banner = "  ➜  Local:   http://localhost:5173/\r\n";
      const forwards = () => ui.backend.callsOf("ports_forward").filter((a) => a.remotePort === 5173).length;
      const scans = () => ui.backend.callsOf("ports_scan").length;
      // The clock jumps past HINT_MS (10 s) without waiting for it.
      await ui.page.evaluate(() => {
        const real = Date.now;
        window.__skew = 0;
        Date.now = () => real() + window.__skew;
      });
      const skip = () => ui.page.evaluate(() => { window.__skew += 11_000; });

      ui.out(banner);
      await until(() => forwards() === 1);

      // ⌫ on the forward in the Ports panel stops it.
      await ui.page.evaluate(() => window.dispatchEvent(new Event("ports-open")));
      await ui.page.waitForSelector(".ports-panel");
      const rows = () => ui.page.$$eval(".ports-item", (els) => els.map((e) => e.textContent));
      await until(async () => (await rows())[0]?.includes("localhost:5174"));
      await ui.page.keyboard.press("Backspace");
      await until(() => ui.backend.callsOf("ports_unforward").length === 1);
      await ui.page.keyboard.press("Escape");

      // Past HINT_MS, more output (no URL) while the banner is still in the
      // 160-char tail: nothing is re-hinted, nothing re-forwarded.
      await skip();
      const before = scans();
      ui.out("\x1b[2m12:01:07\x1b[22m page reload src/App.tsx\r\n");
      ui.out("x");
      await new Promise((r) => setTimeout(r, 400));
      expect(scans()).toBe(before);
      // The banner printed afresh is a hint, but the user stopped this one.
      await skip();
      ui.out(banner);
      await until(() => scans() > before);
      await new Promise((r) => setTimeout(r, 400));
      expect(forwards()).toBe(1);

      // The listener goes away (seen by a read)…
      ui.setScan(SCAN.replace(/^.*:5173 .*\n/m, ""));
      const gone = scans();
      await ui.page.evaluate(() => window.dispatchEvent(new Event("ports-open")));
      await until(() => scans() > gone);
      await ui.page.keyboard.press("Escape");
      // …and comes back: a new server, auto-forwarded as before.
      ui.setScan(SCAN);
      await skip();
      ui.out(banner);
      await until(() => forwards() === 2);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a local workspace's localhost URL reads nothing and forwards nothing", async () => {
    const ui = await boot({ conn: null });
    try {
      ui.out("ready on http://localhost:3000\r\n");
      await ui.page.click(".term-split");
      await ui.page.keyboard.press("Enter");
      await new Promise((r) => setTimeout(r, 3500)); // past one SCAN_MS tick
      expect(ui.backend.callsOf("ports_scan")).toEqual([]);
      expect(ui.backend.callsOf("ports_forward")).toEqual([]);
      // Its links open as printed.
      await ui.page.evaluate(async () => {
        await (await import("/src/portsUi.js")).openTermLink("http://localhost:3000/", null);
      });
      await until(() => ui.backend.callsOf("plugin:opener|open_url").length === 1);
      expect(ui.backend.callsOf("plugin:opener|open_url")[0].url).toBe("http://localhost:3000/");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
