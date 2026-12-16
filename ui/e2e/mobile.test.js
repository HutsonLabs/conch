// The touch app (docs/mockups/ios), driven on harness.js's fake backend with
// `?mobile=1`: the iPhone at 390×844 — Servers › Projects › a project's panel,
// search stacking, the New server drawer's probe loop (trust on first use, a
// changed key refused, the password used once), the device key, the panel's
// mixed tab strip, the Files / Changes drawer, the two key rows and their
// editor — and the iPad's shell. Plus the rule that the touch app never asks
// for anything on "this machine".
//
// The pure parts are pinned in ui/test (mobileNav, mobileTabs, keyRow,
// composeLine, deviceKey, hostForm, platform); this is the wiring.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone, bootIpad, STUDIO, BOX, KEY, OSC, claudeSession, gitSnapshot, LOCAL_ONLY } from "./mobileFixture.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const texts = (ui, sel) => ui.page.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));
const writes = (ui) => ui.backend.callsOf("pty_write").map((w) => w.data).join("");


const probeOk = { user: "dev", hostname: "build-box", port: 22, identities: ["~/.ssh/id_ed25519"], fromConfig: false,
  diagnosis: { kind: "ok", method: "publickey" } };
const probe = (diagnosis) => ({ ...probeOk, diagnosis });

/// Open studio's term.hut from Servers' Recent projects; resolves once its
/// first shell is up.
async function openProject(ui) {
  ui.connect(STUDIO);
  await ui.page.click('.m-cell[data-project="p1"]');
  await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
}

/// Chromium has no soft keyboard: put one up the way mobileTyping.js reads
/// it (data-mkb and its height in --m-kb).
const keyboard = (ui, kb) => ui.page.evaluate((kb) => {
  document.documentElement.style.setProperty("--m-kb", `${kb}px`);
  document.body.toggleAttribute("data-mkb", kb > 60);
}, kb);

/// A finger drag through CDP's touch events.
async function touchDrag(ui, from, to, steps = 12) {
  const cdp = await ui.page.context().newCDPSession(ui.page);
  const at = (p) => [{ x: p.x, y: p.y }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(from) });
  for (let i = 1; i <= steps; i++) {
    const p = { x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps };
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(p) });
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await cdp.detach();
}

const center = async (ui, sel) => {
  const r = await ui.page.locator(sel).first().boundingBox();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2, r };
};

describe.skipIf(!ready)("phone layout", () => {
  test("Servers: Settings and Add server as glass circles, each server's status and agents, Recent projects, none of the desktop chrome", async () => {
    const ui = await bootPhone(pw);
    try {
      ui.connect(STUDIO);
      ui.connect(BOX);
      await ui.page.waitForSelector('.m-cell[data-project="p1"] .m-pill');
      expect(await ui.page.evaluate(() => document.documentElement.classList.contains("mobile"))).toBe(true);
      expect(await ui.page.isVisible("#titlebar")).toBe(false);
      expect(await ui.page.textContent(".m-ltitle")).toBe("Servers");
      expect(await ui.page.getAttribute(".m-nav .m-back", "aria-label")).toBe("Settings");
      expect(await ui.page.isVisible('.m-nav [aria-label="Add a server"].tint')).toBe(true);
      expect(await texts(ui, ".m-srv .m-tx-title")).toEqual(["studio", "build-box", "m1mini"]);
      expect(await texts(ui, ".m-srv small")).toEqual(["2 projects", "1 project", "not connected · 0 projects"]);
      expect(await ui.page.getAttribute('.m-srv[data-server="hutson@studio:0"] .m-st', "data-tone")).toBe("ok");
      // Recent projects skip the Projects step, newest first.
      expect(await texts(ui, ".m-cell[data-project] .m-tx-title")).toEqual(["term.hut", "api", "excali-rust"]);
      expect(await ui.page.textContent('.m-cell[data-project="p1"] small')).toBe("studio · main");
      expect(await ui.page.textContent('.m-cell[data-project="p1"] .m-pill.g')).toBe("1");
      expect(await ui.page.$('.m-cell[data-project="p2"] .m-pill')).toBeNull(); // its agent has exited
      // Search is collapsed to a circle; with nowhere to return to, no notification.
      expect(await ui.page.isVisible(".m-sbtn")).toBe(true);
      expect(await ui.page.isVisible(".m-sfield")).toBe(false);
      expect(await ui.page.isVisible(".m-accessory")).toBe(false);
      // Geometry: floating controls 21 in from the edges; the search circle 56.
      const s = await ui.page.locator(".m-sbtn").boundingBox();
      expect([Math.round(s.x), Math.round(844 - s.y - s.height), Math.round(s.width)]).toEqual([21, 21, 56]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Servers › Projects › panel is a push stack; ‹ and an edge swipe go back up it", async () => {
    const ui = await bootPhone(pw);
    try {
      ui.connect(STUDIO);
      await ui.page.click('.m-srv[data-server="hutson@studio:0"]');
      expect(await ui.page.textContent(".m-ltitle")).toBe("studio");
      expect(await ui.page.textContent(".m-lsub")).toContain("connected");
      expect(await ui.page.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to Servers");
      expect(await ui.page.isVisible('.m-nav [aria-label="Add a project"]')).toBe(true);
      expect(await texts(ui, ".m-cell[data-project] .m-tx-title")).toEqual(["term.hut", "excali-rust"]);
      await ui.page.click('.m-cell[data-project="p1"]');
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
      expect(await ui.page.getAttribute(".m-nav .m-back", "aria-label")).toBe("Back to studio");
      // The top bar: ‹, the name capsule (#status-path), ⋯.
      expect((await ui.page.textContent("#status-path")).trim()).toBe("term.hut");
      expect(await ui.page.isVisible('.m-nav [aria-label="Tab options"]')).toBe(true);
      // The panel: inset 8, its bottom corners concentric with the screen.
      const panel = await ui.page.locator("#main").boundingBox();
      expect([Math.round(panel.x), Math.round(390 - panel.x - panel.width), Math.round(844 - panel.y - panel.height)]).toEqual([8, 8, 8]);
      expect(await ui.page.$eval("#main", (e) => getComputedStyle(e).borderBottomLeftRadius)).toBe("42px");
      // An edge swipe goes back to the Projects list.
      await touchDrag(ui, { x: 6, y: 420 }, { x: 260, y: 424 });
      await ui.page.waitForFunction(() => document.body.dataset.mview === "server");
      expect(await ui.page.textContent(".m-ltitle")).toBe("studio");
      await ui.page.click(".m-nav .m-back");
      expect(await ui.page.textContent(".m-ltitle")).toBe("Servers");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a new server: an unknown host key is trusted only on a tap, then the server is saved and connected", async () => {
    const ui = await bootPhone(pw, {
      extra: (b) => b.on("ssh_probe", ({ trustHostKey }) =>
        trustHostKey ? probeOk : probe({ kind: "hostKeyUnknown", fingerprint: "SHA256:abcdEFGH" })),
    });
    try {
      await ui.page.click('[aria-label="Add a server"]');
      // The New server drawer: full screen, × and a tinted ✓.
      expect(await ui.page.textContent(".m-drawer .m-sht")).toBe("New server");
      expect(await ui.page.isVisible('.m-drawer [aria-label="Connect"].tint')).toBe(true);
      await ui.page.fill(".m-drawer input[aria-label=Host]", "dev@build-box:2200");
      await ui.page.click('.m-drawer [aria-label="Connect"]');
      await ui.page.waitForSelector(".m-note.warn");
      expect(await ui.page.textContent(".m-note.warn .m-note-detail")).toContain("SHA256:abcdEFGH");
      expect(ui.backend.callsOf("ssh_probe")).toEqual([{ conn: { host: "build-box", user: "dev", port: 2200 }, trustHostKey: false }]);
      expect(ui.backend.applied ?? []).toEqual([]); // nothing saved before it connects

      await ui.page.click('.m-note [data-fix="trust"]');
      await ui.page.waitForFunction(() => document.querySelector(".m-note.ok"));
      expect(ui.backend.callsOf("ssh_probe").at(-1).trustHostKey).toBe(true);
      // Connecting stays in the drawer: the stages replace the form.
      expect(await ui.page.$(".m-drawer.connecting")).not.toBeNull();
      expect(await ui.page.isVisible(".m-drawer .m-form")).toBe(false);
      await sleep(100);
      expect(ui.backend.applied).toContainEqual({ op: "upsertServer", server: { host: "build-box", user: "dev", port: 2200 } });
      expect(ui.backend.callsOf("ssh_realpath")).toContainEqual({ conn: { host: "build-box", user: "dev", port: 2200 }, path: "~" });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("server names the phone kept in localStorage move to the anchors doc once", async () => {
    const seed = () => localStorage.setItem("hut.mobile.serverNames",
      JSON.stringify({ "hutson@studio:0": "Studio Mac", "dev@build-box:2222": "Box", "@gone:0": "Gone" }));
    const ui = await bootPhone(pw, { init: [seed], doc: { serverNames: { "dev@build-box:2222": "Build box" } } });
    try {
      await ui.page.waitForFunction(() => localStorage.getItem("hut.mobile.serverNames") === null);
      const named = (ui.backend.applied ?? []).filter((o) => o.op === "nameServer");
      // build-box already has a name in the doc; gone is no server here.
      expect(named).toEqual([{ op: "nameServer", server: STUDIO, name: "Studio Mac" }]);
      await ui.page.waitForFunction(() => document.body.textContent.includes("Studio Mac"));
      expect(await ui.page.evaluate(() => document.body.textContent.includes("Build box"))).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a server's Name in the sheet goes to the anchors doc, not the descriptor", async () => {
    const ui = await bootPhone(pw, { extra: (b) => b.on("ssh_probe", () => probeOk) });
    try {
      await ui.page.click('[aria-label="Add a server"]');
      await ui.page.fill(".m-drawer input[aria-label=Host]", "dev@build-box:2200");
      await ui.page.fill(".m-drawer input[aria-label=Name]", "Lab box");
      await ui.page.click('.m-drawer [aria-label="Connect"]');
      await ui.page.waitForFunction(() => document.querySelector(".m-note.ok"));
      await sleep(100);
      const conn = { host: "build-box", user: "dev", port: 2200 };
      expect(ui.backend.applied).toContainEqual({ op: "upsertServer", server: conn });
      expect(ui.backend.applied).toContainEqual({ op: "nameServer", server: conn, name: "Lab box" });
      expect(await ui.page.evaluate(() => localStorage.getItem("hut.mobile.serverNames"))).toBeNull();
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a changed host key is refused: no trust button, only the deliberate removal", async () => {
    const ui = await bootPhone(pw, {
      extra: (b) => b.on("ssh_probe", () => probe({ kind: "hostKeyChanged", fingerprint: "SHA256:new" })),
    });
    try {
      await ui.page.click('[aria-label="Add a server"]');
      await ui.page.fill(".m-drawer input[aria-label=Host]", "build-box");
      await ui.page.click('.m-drawer [aria-label="Connect"]');
      await ui.page.waitForSelector(".m-note.bad");
      expect(await ui.page.textContent(".m-note.bad .m-note-title")).toContain("CHANGED");
      expect(await texts(ui, ".m-note [data-fix]")).toEqual(["Remove the old key…"]);
      await ui.page.click('.m-note [data-fix="forgetHostKey"]');
      await ui.page.waitForSelector(".confirm-overlay");
      await ui.page.click(".confirm-overlay .modal-btn:not(.primary)"); // Cancel
      await sleep(100);
      expect(ui.backend.callsOf("ssh_forget_host_key")).toEqual([]);
      expect(ui.backend.callsOf("ssh_probe").every((c) => c.trustHostKey === false)).toBe(true);
    } finally {
      await ui.close();
    }
  }, T);

  test("Password, once: the device key is installed with it, and it goes nowhere else", async () => {
    let installed = false;
    const ui = await bootPhone(pw, {
      extra: (b) => {
        b.on("ssh_probe", () => (installed ? probeOk : probe({ kind: "authRejected", tried: ["~/.ssh/id_ed25519"], offersPassword: true })));
        b.on("ssh_install_key", () => {
          installed = true;
          return null;
        });
      },
    });
    try {
      await ui.page.click('[aria-label="Add a server"]');
      await ui.page.fill(".m-drawer input[aria-label=Host]", "dev@build-box");
      await ui.page.click(".m-radio-row:has-text('Password')");
      await ui.page.fill('.m-drawer input[type="password"]', "hunter2");
      await ui.page.click('.m-drawer [aria-label="Connect"]');
      await ui.page.waitForSelector(".m-note.ok");
      expect(ui.backend.callsOf("ssh_install_key")).toEqual([
        { conn: { host: "build-box", user: "dev" }, password: "hunter2", pubkey: KEY },
      ]);
      expect(ui.backend.callsOf("ssh_pubkey")[0]).toEqual({ path: "~/.ssh/id_ed25519" });
      // Used once: gone from the field, from storage and from every other call.
      expect(await ui.page.$$eval('input[type="password"]', (els) => els.map((e) => e.value))).toEqual([""]);
      expect(await ui.page.evaluate(() => JSON.stringify(localStorage))).not.toContain("hunter2");
      const others = ui.backend.calls.filter((c) => c.cmd !== "ssh_install_key");
      expect(JSON.stringify(others)).not.toContain("hunter2");
    } finally {
      await ui.close();
    }
  }, T);

  test("the device key is read (or made) through ssh_pubkey / ssh_keygen and offered to copy and share; it lives in Settings", async () => {
    let made = false;
    const ui = await bootPhone(pw, {
      doc: { anchors: [], servers: [] },
      extra: (b) => {
        b.on("ssh_pubkey", () => {
          if (!made) throw "could not read the public key";
          return KEY;
        });
        b.on("ssh_keygen", () => {
          made = true;
          return "~/.ssh/id_ed25519";
        });
      },
    });
    try {
      // No servers: the welcome leads with the key.
      await ui.page.waitForSelector(".m-hero h1");
      expect(await ui.page.textContent(".m-hero h1")).toBe("A key for this iPhone");
      await ui.page.waitForFunction(() => document.querySelector(".m-keycard .m-tx-title")?.textContent === "ed25519");
      expect(ui.backend.callsOf("ssh_keygen")).toHaveLength(1);
      expect(await texts(ui, ".m-btnrow .m-btn")).toEqual(["Copy", "Share"]);
      expect(await ui.page.isVisible(".m-btn.primary.wide")).toBe(true); // Add a server
      // Settings › This iPhone's key.
      await ui.page.click('.m-nav [aria-label="Settings"]');
      expect(await ui.page.textContent(".m-ltitle")).toBe("Settings");
      await ui.page.click(".m-cell:has-text(\"This iPhone's key\")");
      await ui.page.waitForFunction(() => document.querySelector(".m-pubkey")?.textContent.startsWith("ssh-ed25519"));
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a project opens on its terminal; the key row docks on the keyboard and the strip steps aside", async () => {
    const ui = await bootPhone(pw);
    try {
      await openProject(ui);
      expect(ui.backend.applied).toContainEqual({ op: "setActive", id: "p1" });
      const [spawn] = ui.backend.callsOf("pty_spawn");
      expect(spawn.conn).toEqual(STUDIO);
      expect((await ui.page.textContent("#status-path")).trim()).toBe("term.hut");
      await ui.page.waitForSelector(".m-pt");
      expect(await texts(ui, ".m-pt")).toEqual(["Shell 1"]);
      expect(await ui.page.isVisible(".m-ptabs")).toBe(true);
      expect(await ui.page.isVisible(".m-newtab")).toBe(true);
      expect(await ui.page.isVisible("#editor-pane")).toBe(false);
      expect(await ui.page.isVisible(".m-kacc")).toBe(false); // the keyboard isn't up until asked for
      // The tab strip: a thin glass strip, 50 tall, 21 in; + beside it.
      const strip = await ui.page.locator(".m-ptabs").boundingBox();
      expect([Math.round(strip.x), Math.round(strip.height), Math.round(844 - strip.y - strip.height)]).toEqual([21, 50, 21]);
      // The terminal's rows end above the strip: glass never over live rows.
      const term = await ui.page.locator("#terminal-stack").boundingBox();
      expect(term.y + term.height).toBeLessThanOrEqual(strip.y);

      // A tap in the terminal raises the keyboard: the row replaces the strip.
      await ui.page.click(".term-shell .xterm-screen >> visible=true");
      await ui.page.waitForSelector(".m-kacc .m-keyrow", { state: "visible" });
      expect(await ui.page.isVisible(".m-ptabs")).toBe(false);
      const labels = await ui.page.$$eval(".m-ks .m-key", (els) => els.map((e) => e.dataset.key));
      expect(labels).toEqual(["esc", "ctrl", "alt", "tab", "left", "up", "down", "right", "slash", "bang", "pipe",
        "tilde", "dash", "colon", "ctrl-c", "ctrl-d", "ctrl-z", "ctrl-r", "customize"]);
      expect(await texts(ui, ".m-ks .m-key.combo")).toEqual(["^C", "^D", "^Z", "^R"]);
      await ui.page.click('.m-key[data-key="esc"]');
      await ui.page.click('.m-key[data-key="up"]');
      await ui.page.click('.m-key[data-key="ctrl"]');
      expect(await ui.page.getAttribute('.m-key[data-key="ctrl"]', "aria-pressed")).toBe("true");
      await ui.page.keyboard.press("c");
      await ui.page.waitForFunction(() => document.querySelector('.m-key[data-key="ctrl"]').getAttribute("aria-pressed") === "false");
      await sleep(150);
      expect(writes(ui)).toBe("\x1b\x1b[A\x03");
      await ui.page.$eval(".m-ks", (ks) => (ks.scrollLeft = ks.scrollWidth));
      await ui.page.click('.m-key[data-key="ctrl-c"]');
      await sleep(100);
      expect(writes(ui).endsWith("\x03")).toBe(true);

      // At a prompt the shell announced, the compose line runs a command.
      ui.out(spawn.termId, `${OSC("A")}$ ${OSC("B")}`);
      await ui.page.waitForSelector(".m-compose:not([hidden])");
      await ui.page.fill(".m-compose-field", "git status");
      await ui.page.press(".m-compose-field", "Enter");
      await ui.page.waitForFunction(() => document.querySelector(".m-compose-field").value === "");
      await sleep(150);
      expect(writes(ui)).toContain("git status");
      expect(writes(ui).endsWith("\r")).toBe(true);
      // The hide circle drops the keyboard and the strip comes back.
      await ui.page.click('.m-kacc [aria-label="Hide keyboard"]');
      await ui.page.waitForSelector(".m-ptabs", { state: "visible" });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("one panel of mixed tabs: terminals, Claude sessions and files, with their dots; the strip scrolls to the tab in front", async () => {
    const ui = await bootPhone(pw);
    try {
      await openProject(ui);
      const [first] = ui.ids();
      ui.out(first, claudeSession);
      // + : New terminal, New Claude session, Open file….
      await ui.page.click('[aria-label="New tab"]');
      expect(await texts(ui, ".tree-menu button")).toEqual(["New terminal", "New Claude session", "Open file…"]);
      await ui.page.click(".tree-menu button:text-is('New terminal')");
      await ui.page.waitForFunction(() => document.querySelectorAll(".m-pt").length === 2);
      await ui.page.click('[aria-label="New tab"]');
      await ui.page.click(".tree-menu button:text-is('New terminal')");
      await ui.page.waitForFunction(() => document.querySelectorAll(".m-pt").length === 3);
      // Two files, opened from the Files drawer.
      for (const f of ["README.md", "PRODUCT.md"]) {
        await ui.page.click("#status-path");
        await ui.page.waitForSelector("body[data-mdrawer] #sidebar");
        await ui.page.click(`#tree-root :text('${f}')`);
        await ui.page.waitForFunction((f) => document.querySelector(".m-pt.on")?.textContent === f, f);
      }
      expect(await ui.page.evaluate(() => document.body.dataset.mdrawer)).toBeUndefined();
      expect(await ui.page.isVisible("#editor-pane")).toBe(true);
      expect(await ui.page.isVisible("#terminal-pane")).toBe(false);
      expect(await texts(ui, ".m-pt")).toEqual(["Claude Code", "Shell 2", "Shell 3", "README.md", "PRODUCT.md"]);
      // The icons are the app's own: Claude Code's mark in its color, the
      // Catppuccin file icons.
      expect(await ui.page.$eval('.m-pt[data-ref^="term:"] .m-pt-ic', (e) => e.style.color)).toBe("rgb(217, 119, 87)");
      expect(await ui.page.$$eval(".m-pt-ic.file svg", (els) => els.length)).toBe(2);
      // Claude Code's idle frame (✳) is waiting on you: a yellow dot.
      await ui.page.waitForFunction(() => document.querySelector(".m-pt")?.dataset.dot === "wait");
      // The strip scrolled to bring the file in front into view.
      const inView = () => ui.page.$eval(".m-ptabs", (s) => {
        const on = s.querySelector(".m-pt.on");
        return s.scrollWidth > s.clientWidth &&
          on.offsetLeft >= s.scrollLeft - 1 && on.offsetLeft + on.offsetWidth <= s.scrollLeft + s.clientWidth + 1;
      });
      await ui.page.waitForFunction(() => {
        const s = document.querySelector(".m-ptabs");
        const on = s.querySelector(".m-pt.on");
        return s.scrollLeft > 0 && on.offsetLeft + on.offsetWidth <= s.scrollLeft + s.clientWidth + 1;
      });
      expect(await inView()).toBe(true);
      // Back to the first tab: the terminal comes forward, and the strip scrolls back.
      await ui.page.evaluate(() => document.querySelector(".m-pt").click());
      await ui.page.waitForFunction(() => document.querySelector(".m-pt").classList.contains("on"));
      expect(await ui.page.isVisible("#terminal-pane")).toBe(true);
      expect(await ui.page.isVisible("#editor-pane")).toBe(false);
      await ui.page.waitForFunction(() => document.querySelector(".m-ptabs").scrollLeft === 0);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("press and hold a tab: rename, reorder, close; ⋯ follows the tab in front", async () => {
    const ui = await bootPhone(pw);
    try {
      await openProject(ui);
      await ui.page.click('[aria-label="New tab"]');
      await ui.page.click(".tree-menu button:text-is('New terminal')");
      await ui.page.waitForFunction(() => document.querySelectorAll(".m-pt").length === 2);
      const menuOn = async (i) => {
        const r = await ui.page.locator(".m-pt").nth(i).boundingBox();
        const cdp = await ui.page.context().newCDPSession(ui.page);
        const at = [{ x: r.x + r.width / 2, y: r.y + r.height / 2 }];
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at });
        await sleep(700);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        await cdp.detach();
        await ui.page.waitForSelector(".tree-menu");
        return texts(ui, ".tree-menu button");
      };
      expect(await menuOn(0)).toEqual(["Rename…", "Move left", "Move right", "Close tab"]);
      await ui.page.click(".tree-menu button:text-is('Move right')");
      expect(await texts(ui, ".m-pt")).toEqual(["Shell 2", "Shell 1"]);
      await menuOn(0);
      await ui.page.click(".tree-menu button:text-is('Rename…')");
      await ui.page.waitForSelector(".confirm-overlay input");
      await ui.page.fill(".confirm-overlay input", "server logs");
      await ui.page.click(".confirm-overlay .modal-btn.primary");
      await ui.page.waitForFunction(() => document.querySelector(".m-pt").textContent === "server logs");
      // ⋯ for a terminal.
      await ui.page.click('.m-nav [aria-label="Tab options"]');
      const tabOpts = await texts(ui, ".tree-menu button");
      expect(tabOpts.slice(0, 6)).toEqual(["Keyboard", "Copy path", "Clear", "Reconnect", "Fit to this screen", "Close tab"]);
      expect(tabOpts).toContain("Files and changes");
      await ui.page.keyboard.press("Escape");
      // Close the renamed tab from its menu.
      await menuOn(0);
      await ui.page.click(".tree-menu button:text-is('Close tab')");
      await ui.page.waitForFunction(() => document.querySelectorAll(".m-pt").length === 1);
      expect(await texts(ui, ".m-pt")).toEqual(["Shell 1"]);
      // ⋯ for a file.
      await ui.page.click("#status-path");
      await ui.page.click("#tree-root :text('README.md')");
      await ui.page.waitForFunction(() => document.querySelector(".m-pt.on")?.textContent === "README.md");
      await ui.page.click('.m-nav [aria-label="Tab options"]');
      expect((await texts(ui, ".tree-menu button")).slice(0, 7))
        .toEqual(["Find", "Go to line", "Format", "Save", "Local history", "Reveal in Files", "Close tab"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the name opens Files / Changes as a full-screen solid drawer: branch capsule, commit row, swipe to stage, swipe down to close", async () => {
    const ui = await bootPhone(pw);
    try {
      await openProject(ui);
      gitSnapshot(ui);
      await ui.page.click("#status-path");
      await ui.page.waitForSelector("body[data-mdrawer] #sidebar");
      await sleep(450); // the slide-in
      const box = await ui.page.locator("#sidebar").boundingBox();
      expect([Math.round(box.x), Math.round(box.width), Math.round(box.y + box.height)]).toEqual([0, 390, 844]);
      expect(await ui.page.$eval("#sidebar", (e) => getComputedStyle(e).borderTopLeftRadius)).toBe("38px");
      // Solid: drawers hold reading.
      expect(await ui.page.$eval("#sidebar", (e) => getComputedStyle(e).backdropFilter)).toBe("none");
      expect(await ui.page.textContent(".m-dhead .m-dtitle")).toBe("term.hut");
      // The branch appears only in its capsule, which opens #branch-menu.
      expect((await ui.page.textContent(".m-dhead #status-git")).trim()).toBe("main");
      // Files / Changes, the dirty count on Changes.
      expect(await ui.page.textContent("#git-count")).toBe("3");
      await ui.page.click("#git-toggle");
      await ui.page.waitForFunction(() => document.getElementById("sidebar").dataset.view === "git");
      // The commit row: Commit, pull, push (with what's waiting), stash.
      expect(await ui.page.isVisible("#git-commit-btn")).toBe(true);
      for (const id of ["git-pull-btn", "git-push-btn", "git-stash"]) expect(await ui.page.isVisible(`#${id}`)).toBe(true);
      expect(await ui.page.textContent("#git-push-btn .m-ahead")).toBe("2");
      // Swipe a change left: Stage and Discard; a full swipe stages it.
      const row = '#git-root .gitem[data-path$="ui/src/titlebar.js"]';
      await ui.page.waitForSelector(row);
      const c = await center(ui, row);
      await touchDrag(ui, { x: c.r.x + c.r.width - 20, y: c.y }, { x: c.r.x + c.r.width - 120, y: c.y });
      await ui.page.waitForSelector(`${row}.m-swiped`);
      expect(await ui.page.$$eval(`${row} .git-act`, (els) => els.map((e) => e.dataset.label))).toEqual(["Stage", "Discard"]);
      await touchDrag(ui, { x: c.x - 40, y: c.y }, { x: 10, y: c.y }); // from the row itself, not its buttons
      await sleep(200);
      expect(ui.backend.callsOf("git_stage")).toContainEqual(expect.objectContaining({ file: "ui/src/titlebar.js" }));
      // The branch capsule opens the branch menu.
      await ui.page.click(".m-dhead #status-git");
      await ui.page.waitForSelector("#branch-menu.open", { state: "visible" });
      await ui.page.mouse.click(200, 500);
      // Pull it down by its head to close it.
      const g = await center(ui, ".m-dhead .m-grab");
      await touchDrag(ui, { x: g.x, y: g.y + 4 }, { x: g.x, y: g.y + 300 });
      await ui.page.waitForFunction(() => !document.body.dataset.mdrawer);
      expect(await ui.page.isVisible("#sidebar")).toBe(false);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("‹ and the notification: where you were, and back to it", async () => {
    const ui = await bootPhone(pw);
    try {
      await openProject(ui);
      await ui.page.click("#status-path");
      await ui.page.click("#tree-root :text('README.md')");
      await ui.page.waitForSelector("#editor-pane", { state: "visible" });
      await ui.page.click(".m-nav .m-back");
      expect(await ui.page.textContent(".m-ltitle")).toBe("studio"); // a recent project rebuilt the stack under it
      await ui.page.click(".m-nav .m-back");
      expect(await ui.page.textContent(".m-ltitle")).toBe("Servers");
      // Where you were: the project, on its file.
      await ui.page.waitForSelector(".m-accessory", { state: "visible" });
      expect(await ui.page.textContent(".m-accessory b")).toBe("term.hut · README.md");
      // Beside the search button, at the same height.
      const a = await ui.page.locator(".m-accessory").boundingBox();
      const s = await ui.page.locator(".m-sbtn").boundingBox();
      expect([Math.round(a.y), Math.round(a.height)]).toEqual([Math.round(s.y), 56]);
      await ui.page.click(".m-accessory");
      await ui.page.waitForSelector("#editor-pane", { state: "visible" });
      expect(await ui.page.isVisible(".m-nav .m-back")).toBe(true);
      await ui.page.click(".m-nav .m-back");
      expect(await ui.page.textContent(".m-ltitle")).toBe("studio");
    } finally {
      await ui.close();
    }
  }, T);

  test("Search expands from its circle into the stacked layout: the notification above a full-width field, × collapses it", async () => {
    const ui = await bootPhone(pw);
    try {
      await openProject(ui);
      await ui.page.click(".m-nav .m-back");
      await ui.page.click(".m-nav .m-back");
      await ui.page.waitForSelector(".m-accessory", { state: "visible" });
      await ui.page.click(".m-sbtn");
      await ui.page.waitForSelector(".m-sfield", { state: "visible" });
      expect(await ui.page.isVisible(".m-sbtn")).toBe(false);
      expect(await ui.page.isVisible(".m-sx")).toBe(true);
      expect(await ui.page.textContent(".m-ltitle")).toBe("Search");
      // Stacked: the notification over the field, full width.
      const acc = await ui.page.locator(".m-accessory").boundingBox();
      const field = await ui.page.locator(".m-sfield").boundingBox();
      expect(acc.y + acc.height).toBeLessThanOrEqual(field.y);
      expect(Math.round(acc.width)).toBe(390 - 42);
      await ui.page.fill(".m-sinput", "term");
      await ui.page.waitForSelector(".m-cell.file");
      expect(await texts(ui, ".m-cell.file .m-tx-title")).toEqual(["termLigatures.js", "terminals.js", "termAsk.js"]);
      expect(await ui.page.textContent(".m-cell.file mark")).toBe("term");
      expect(ui.backend.callsOf("fs_search").at(-1)).toEqual({ root: "/Users/hutson/code/term.hut", query: "term", conn: STUDIO });
      expect(await texts(ui, ".m-cmd .m-tx-title")).toEqual(["New terminal"]);
      await ui.page.click('.m-results .m-cell[data-project="p1"]');
      expect((await ui.page.textContent("#status-path")).trim()).toBe("term.hut");
      await ui.page.click(".m-nav .m-back"); // back where it came from: Search
      expect(await ui.page.textContent(".m-ltitle")).toBe("Search");
      await ui.page.click(".m-sx");
      await ui.page.waitForSelector(".m-sbtn", { state: "visible" });
      expect(await ui.page.isVisible(".m-sfield")).toBe(false);
      expect(await ui.page.textContent(".m-ltitle")).toBe("Servers");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("customize the key rows: remove, add, record a combo, drag, save — the row follows; × keeps it as it was", async () => {
    const ui = await bootPhone(pw);
    try {
      await openProject(ui);
      await ui.page.click(".term-shell .xterm-screen >> visible=true");
      await ui.page.waitForSelector(".m-kacc .m-keyrow", { state: "visible" });
      await ui.page.$eval(".m-ks", (ks) => (ks.scrollLeft = ks.scrollWidth));
      await ui.page.click('.m-key[data-key="customize"]');
      await ui.page.waitForSelector(".m-keyed");
      expect(await ui.page.textContent(".m-keyed .m-sht")).toBe("Key rowsSettings › Keyboard");
      expect(await ui.page.getAttribute('.m-seg [data-kind="terminal"]', "aria-selected")).toBe("true");
      const inRow = () => ui.page.$$eval(".m-inrow .m-ecell", (els) => els.map((e) => e.dataset.id));
      expect((await inRow()).slice(0, 4)).toEqual(["esc", "ctrl", "alt", "tab"]);
      // ⊖ alt: it moves to More keys.
      await ui.page.click('.m-inrow .m-ecell[data-id="alt"] .m-op.rm');
      expect(await inRow()).not.toContain("alt");
      expect(await ui.page.$('.m-more .m-ecell[data-id="alt"]')).not.toBeNull();
      // ⊕ ^L from More keys.
      await ui.page.click('.m-more .m-ecell[data-id="ctrl-l"] .m-op.ad');
      expect((await inRow()).at(-1)).toBe("ctrl-l");
      // Record a combo: ctrl is on; type x.
      await ui.page.click('.m-more .m-ecell[data-id="record"]');
      await ui.page.fill(".m-record .m-inp", "x");
      expect(await ui.page.textContent(".m-record .m-kl")).toBe("^X");
      await ui.page.click('.m-record [data-act="add-combo"]');
      expect((await inRow()).at(-1)).toBe("combo:ctrl+x");
      // Drag dash ahead of bang (the ≡ handle).
      await ui.page.$eval('.m-inrow .m-ecell[data-id="dash"]', (e) => e.scrollIntoView({ block: "center" }));
      const ids = await inRow();
      const from = await center(ui, '.m-inrow .m-ecell[data-id="dash"] .m-grip');
      const to = await center(ui, '.m-inrow .m-ecell[data-id="bang"]');
      await ui.page.mouse.move(from.x, from.y);
      await ui.page.mouse.down();
      for (let i = 1; i <= 8; i++) await ui.page.mouse.move(from.x, from.y + ((to.y - 6 - from.y) * i) / 8);
      await ui.page.mouse.up();
      const after = await inRow();
      expect(after.indexOf("dash")).toBe(ids.indexOf("bang"));
      // The preview updates live.
      expect(await ui.page.$$eval(".m-kprev .m-key", (els) => els.map((e) => e.textContent))).toContain("^X");
      await ui.page.click('.m-keyed [aria-label="Done"]');
      await ui.page.waitForSelector(".m-keyed", { state: "detached" });
      const stored = await ui.page.evaluate(() => JSON.parse(localStorage.getItem("termhut.ui.v1")).settings["mobile.keyRow.terminal"]);
      expect(stored).toEqual(after);
      // The live row follows.
      await ui.page.click(".term-shell .xterm-screen >> visible=true");
      await ui.page.waitForSelector(".m-kacc .m-keyrow", { state: "visible" });
      const keys = await ui.page.$$eval(".m-ks .m-key", (els) => els.map((e) => e.dataset.key));
      expect(keys).not.toContain("alt");
      expect(keys).toContain("ctrl-l");
      await ui.page.$eval(".m-ks", (ks) => (ks.scrollLeft = ks.scrollWidth));
      await ui.page.click('.m-key[data-key="combo:ctrl+x"]');
      await sleep(100);
      expect(writes(ui).endsWith("\x18")).toBe(true);
      // × leaves the rows as they were; Reset to defaults is there to use.
      await ui.page.click('.m-key[data-key="customize"]');
      await ui.page.waitForSelector(".m-keyed");
      await ui.page.click(".m-keyed .m-ecell.danger");
      expect((await inRow()).slice(0, 4)).toEqual(["esc", "ctrl", "alt", "tab"]);
      await ui.page.click('.m-keyed [aria-label="Cancel"]');
      expect(await ui.page.evaluate(() => JSON.parse(localStorage.getItem("termhut.ui.v1")).settings["mobile.keyRow.terminal"])).toEqual(after);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("typing in a file gets the editor's row: indent, arrows, undo, brackets — and it types into the editor", async () => {
    const ui = await bootPhone(pw);
    try {
      await openProject(ui);
      await ui.page.click("#status-path");
      await ui.page.click("#tree-root :text('README.md')");
      await ui.page.waitForSelector("#editor-pane .cm-content", { state: "visible" });
      await ui.page.click("#editor-pane .cm-content");
      await ui.page.waitForSelector('.m-ks[data-kind="editor"]', { state: "visible" });
      const keys = await ui.page.$$eval(".m-ks .m-key", (els) => els.map((e) => e.dataset.key));
      expect(keys.slice(0, 9)).toEqual(["indent", "outdent", "left", "up", "down", "right", "undo", "redo", "ch:("]);
      expect(keys).not.toContain("esc");
      expect(keys.at(-1)).toBe("customize");
      const doc = () => ui.page.evaluate(async () => (await import("/src/editor.js")).activeEditorView().state.doc.toString());
      const before = await doc();
      await ui.page.click('.m-key[data-key="ch:("]');
      await ui.page.click('.m-key[data-key="ch:)"]');
      expect(await doc()).not.toBe(before);
      expect((await doc()).includes("()")).toBe(true);
      await ui.page.click('.m-key[data-key="undo"]');
      await ui.page.click('.m-key[data-key="undo"]');
      expect(await doc()).toBe(before);
      // The slider opens the editor on this row.
      await ui.page.$eval(".m-ks", (ks) => (ks.scrollLeft = ks.scrollWidth));
      await ui.page.click('.m-key[data-key="customize"]');
      await ui.page.waitForSelector(".m-keyed");
      expect(await ui.page.getAttribute('.m-seg [data-kind="editor"]', "aria-selected")).toBe("true");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("going to the background saves an edit still in its autosave debounce", async () => {
    const ui = await bootPhone(pw);
    try {
      await openProject(ui);
      await ui.page.click("#status-path");
      await ui.page.click("#tree-root :text('README.md')");
      await ui.page.waitForSelector("#editor-pane .cm-content", { state: "visible" });
      await ui.page.click("#editor-pane .cm-content");
      await ui.page.waitForSelector('.m-ks[data-kind="editor"]', { state: "visible" });
      await ui.page.click('.m-key[data-key="ch:("]');
      const doc = await ui.page.evaluate(async () => (await import("/src/editor.js")).activeEditorView().state.doc.toString());
      expect(ui.backend.callsOf("fs_write_text")).toEqual([]);
      // iOS backgrounding the app: hidden, well inside the 800 ms debounce.
      await ui.page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      const until = async (f, ms = 600) => {
        for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (f()) return true;
        return f();
      };
      expect(await until(() => ui.backend.callsOf("fs_write_text").length > 0)).toBe(true);
      expect(ui.backend.callsOf("fs_write_text")[0]).toMatchObject({ contents: doc });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("glass controls over solid work; Reduce transparency swaps the glass for solid", async () => {
    const ui = await bootPhone(pw);
    try {
      await openProject(ui);
      const filter = (sel) => ui.page.$eval(sel, (e) => getComputedStyle(e).backdropFilter);
      expect(await ui.page.evaluate(() => document.documentElement.dataset.glass)).toBe("frost");
      expect(await filter(".m-ptabs")).toContain("blur");
      expect(await filter("#status-path")).toContain("blur");
      expect(await filter("#main")).toBe("none");
      await ui.page.evaluate(async () => (await import("/src/settings.js")).setSettings({ transparency: 0 }));
      await ui.page.waitForFunction(() => document.documentElement.dataset.glass === "solid");
      expect(await filter(".m-ptabs")).toBe("none");
      expect(await filter("#status-path")).toBe("none");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the phone never asks about this machine", async () => {
    const ui = await bootPhone(pw);
    try {
      await openProject(ui);
      await sleep(500);
      const asked = new Set(ui.backend.calls.map((c) => c.cmd));
      expect(LOCAL_ONLY.filter((c) => asked.has(c))).toEqual([]);
      // Every shell it opened is on a server.
      expect(ui.backend.callsOf("pty_spawn").every((s) => !!s.conn)).toBe(true);
    } finally {
      await ui.close();
    }
  }, T);

  test("the folder picker has a thumb-size Cancel, and a tap on the scrim closes it too", async () => {
    const ui = await bootPhone(pw, { extra: (b) => b.on("ssh_realpath", () => "/Users/hutson") });
    try {
      ui.connect(STUDIO);
      await ui.page.click('.m-srv[data-server="hutson@studio:0"]');
      const addCell = ".m-cell:has-text('Add a project…')";
      await ui.page.click(addCell);
      await ui.page.waitForSelector(".server-picker .sp-cancel", { state: "visible" });
      const box = await ui.page.locator(".server-picker .sp-cancel").boundingBox();
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.width).toBeGreaterThanOrEqual(44);
      await ui.page.click(".server-picker .sp-cancel");
      await ui.page.waitForSelector(".server-picker", { state: "detached" });

      await ui.page.click(addCell);
      await ui.page.waitForSelector(".server-picker");
      await ui.page.mouse.click(195, 4); // the sliver of scrim above the sheet
      await ui.page.waitForSelector(".server-picker", { state: "detached" });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  /// The desktop's "Shell integration is off" strip sat over the terminal's
  /// bottom rows (the prompt, tmux's status line) until dismissed.
  test("no shell-integration hint over the phone's terminal", async () => {
    // Bring the hint's 20s boot delay in, so not seeing it means something.
    const fast = () => {
      const st = window.setTimeout;
      window.setTimeout = (fn, ms, ...a) => st(fn, ms === 20_000 ? 200 : ms, ...a);
    };
    const ui = await bootPhone(pw, { init: [fast] });
    try {
      await openProject(ui);
      await sleep(800);
      expect(await ui.page.evaluate(() => !!document.querySelector(".term-hint"))).toBe(false);
    } finally {
      await ui.close();
    }
  }, T);

  test("Settings on the phone leave out what only works on a desktop", async () => {
    const ui = await bootPhone(pw);
    try {
      await ui.page.click('.m-nav [aria-label="Settings"]');
      await ui.page.click(".m-cell:has-text('All settings')");
      await ui.page.waitForSelector(".settings-rail");
      const rail = await texts(ui, ".settings-tab");
      expect(rail.some((t) => /CLI|Updates/.test(t))).toBe(false);
      expect(rail.some((t) => /Terminal/.test(t))).toBe(true);
      // iOS Settings' shape: the list of panes, then a pane over it with a way back.
      expect(await ui.page.isVisible(".settings-panes")).toBe(false);
      await ui.page.click(".settings-tab:has-text('Terminal')");
      expect(await ui.page.isVisible(".settings-rail")).toBe(false);
      expect(await ui.page.textContent(".settings-head .modal-title")).toBe("Terminal");
      const labels = await texts(ui, ".settings-pane .settings-label");
      expect(labels).toContain("Scrollback");
      for (const gone of ["Quick terminal", "Hotkey", "Offer tmux at launch", "tmux"])
        expect(labels).not.toContain(gone);
      await ui.page.click(".settings-back");
      expect(await ui.page.isVisible(".settings-rail")).toBe(true);
      await ui.page.click(".settings-tab:has-text('Editor')");
      const ed = await texts(ui, ".settings-pane .settings-label");
      expect(ed).toContain("Word wrap");
      for (const gone of ["Contextual hints", "AI inline completion", "Files the editor can't show"])
        expect(ed).not.toContain(gone);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("with the keyboard up, search rides on it and the lists and drawers end on it, still scrolling", async () => {
    const ui = await bootPhone(pw);
    try {
      const KB = 336;
      const top = 844 - KB;
      await ui.page.click(".m-sbtn");
      await keyboard(ui, KB);
      const box = (sel) => ui.page.locator(sel).first().boundingBox();
      const bar = await box(".m-rootbar");
      expect(Math.round(bar.y + bar.height)).toBe(top - 10);
      expect(Math.round((await box(".m-screen")).y + (await box(".m-screen")).height)).toBeLessThanOrEqual(top);
      await ui.page.click(".m-sx");
      // A drawer stands on the keyboard and scrolls its own content.
      await ui.page.click('.m-nav [aria-label="Settings"]');
      await ui.page.click(".m-cell:has-text('All settings')");
      await ui.page.waitForSelector(".settings-modal");
      await sleep(400); // the sheet's slide-in
      const sheet = await box(".settings-modal");
      expect(Math.round(sheet.y + sheet.height)).toBeLessThanOrEqual(top);
      // It opens on the list of panes; a pane is what has content to scroll.
      await ui.page.click(".settings-tab:has-text('Terminal')");
      const panes = await ui.page.$eval(".settings-panes", (e) => ({ scroll: e.scrollHeight, client: e.clientHeight, ov: getComputedStyle(e).overflowY }));
      expect(panes.scroll).toBeGreaterThan(panes.client);
      expect(["auto", "scroll"]).toContain(panes.ov);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  /// A finger drag on the terminal, through CDP's touch events.
  const drag = (ui, from, to) => touchDrag(ui, { x: 195, y: from }, { x: 195, y: to });

  test("the terminal scrolls by touch: scrollback, and a full-screen program's own scroll", async () => {
    const ui = await bootPhone(pw);
    try {
      await openProject(ui);
      const [spawn] = ui.backend.callsOf("pty_spawn");
      ui.out(spawn.termId, Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\r\n"));
      await sleep(300);
      const r = await ui.page.locator(".term-shell .xterm-screen").boundingBox();
      const viewportY = () => ui.page.evaluate(async () =>
        (await import("/src/terminals.js")).activeTerm().buffer.active.viewportY);
      const bottom = await viewportY();
      await drag(ui, r.y + 60, r.y + r.height - 20); // finger down: back into history
      await sleep(200);
      expect(await viewportY()).toBeLessThan(bottom);

      // A full-screen program that reads the mouse: each row is a wheel report.
      ui.out(spawn.termId, "\x1b[?1049h\x1b[?1000h\x1b[?1006h");
      await sleep(200);
      await drag(ui, r.y + r.height - 40, r.y + 40); // finger up: toward the end
      await sleep(200);
      expect(writes(ui)).toMatch(/\x1b\[<65;\d+;\d+M/);
      // One that doesn't: ↑ / ↓, as a desktop wheel gives it.
      ui.out(spawn.termId, "\x1b[?1000l\x1b[?1006l");
      await sleep(200);
      await drag(ui, r.y + 40, r.y + r.height - 40);
      await sleep(200);
      expect(writes(ui)).toContain("\x1b[A");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a long press on the terminal opens its menu, and Paste types the clipboard into the shell", async () => {
    const ui = await bootPhone(pw);
    try {
      await openProject(ui);
      await ui.page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: async () => "echo pasted" } });
      });
      const r = await ui.page.locator(".term-shell .xterm-screen").boundingBox();
      const cdp = await ui.page.context().newCDPSession(ui.page);
      const at = [{ x: r.x + r.width / 2, y: r.y + r.height / 2 }];
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at });
      await sleep(700);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await cdp.detach();
      expect(await texts(ui, ".tree-menu button")).toContain("Paste");
      await ui.page.click(".tree-menu button:text-is('Paste')");
      await sleep(200);
      expect(writes(ui)).toContain("echo pasted");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  /// A long press at the middle of the terminal: its menu's labels.
  async function longPressTerminal(ui) {
    const r = await ui.page.locator(".term-shell .xterm-screen").boundingBox();
    const cdp = await ui.page.context().newCDPSession(ui.page);
    const at = [{ x: r.x + r.width / 2, y: r.y + r.height / 2 }];
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at });
    await sleep(700);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
    return texts(ui, ".tree-menu button");
  }

  test("Select text: the long-press menu opens the screen's text in a sheet the system can select in, and Done closes it", async () => {
    const ui = await bootPhone(pw);
    try {
      await openProject(ui);
      const [id] = ui.ids();
      ui.out(id, "$ echo a-long-line-to-copy\r\na-long-line-to-copy\r\n$ ");
      await sleep(200);
      // No selection exists (a drag scrolls), so no Copy: Select text instead.
      const items = await longPressTerminal(ui);
      expect(items).not.toContain("Copy");
      expect(items).toContain("Select text");
      await ui.page.click(".tree-menu button:text-is('Select text')");
      await ui.page.waitForSelector(".m-select .m-select-text");
      expect(await ui.page.textContent(".m-select-text")).toBe("$ echo a-long-line-to-copy\na-long-line-to-copy\n$ ");
      const style = await ui.page.$eval(".m-select-text", (e) => getComputedStyle(e).webkitUserSelect || getComputedStyle(e).userSelect);
      expect(style).toBe("text");
      // A native selection works in it (what iOS's handles make).
      const picked = await ui.page.evaluate(() => {
        const t = document.querySelector(".m-select-text").firstChild;
        const r = document.createRange();
        r.setStart(t, 7);
        r.setEnd(t, 26);
        getSelection().removeAllRanges();
        getSelection().addRange(r);
        return getSelection().toString();
      });
      expect(picked).toBe("a-long-line-to-copy");
      // The terminal didn't take a byte from any of it.
      expect(writes(ui)).toBe("");
      await ui.page.click(".m-select-done");
      expect(await ui.page.$(".m-select")).toBeNull();
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("back from the background (app://resumed): a server that dropped is retried, a connected one is left alone, agents refresh", async () => {
    const ui = await bootPhone(pw);
    try {
      await openProject(ui);
      ui.connect(BOX);
      await sleep(100);
      // While suspended, studio's session gave up.
      ui.connect(STUDIO, "disconnected");
      await sleep(100);
      const remedies = () => ui.backend.callsOf("remote_remedy");
      const agentsBefore = ui.backend.callsOf("agents_list").length;
      expect(remedies()).toEqual([]);
      ui.backend.emit("app://resumed", null);
      await sleep(300);
      const got = remedies();
      expect(got.length).toBe(1);
      expect(got[0].remedy).toBe("retry");
      expect(got[0].conn.host).toBe("studio");
      expect(ui.backend.callsOf("agents_list").length).toBeGreaterThan(agentsBefore);
      // A resume with everything connected asks nothing of the servers.
      ui.connect(STUDIO);
      await sleep(100);
      ui.backend.emit("app://resumed", null);
      await sleep(300);
      expect(remedies().length).toBe(1);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("on its side with the keyboard up, the top bar steps aside and the terminal gets the height", async () => {
    const ui = await bootPhone(pw);
    try {
      await ui.page.setViewportSize({ width: 844, height: 390 });
      await openProject(ui);
      await ui.page.click(".term-shell .xterm-screen >> visible=true");
      await ui.page.waitForFunction(() => document.body.dataset.mtyping === "terminal");
      await keyboard(ui, 170);
      await ui.page.waitForSelector(".m-kacc .m-keyrow", { state: "visible" });
      const tall = await ui.page.locator("#main").boundingBox();
      expect(await ui.page.isVisible(".m-nav")).toBe(true);
      // What mobileTyping.js sets when the visible height is under SHORT_PX.
      await ui.page.evaluate(() => document.body.setAttribute("data-mshort", ""));
      await sleep(100);
      expect(await ui.page.isVisible(".m-nav")).toBe(false);
      const short = await ui.page.locator("#main").boundingBox();
      expect(Math.round(short.y)).toBeLessThanOrEqual(8);
      expect(short.height).toBeGreaterThan(tall.height + 50);
      // The panel still ends above the key row.
      const row = await ui.page.locator(".m-kacc").boundingBox();
      expect(short.y + short.height).toBeLessThanOrEqual(row.y);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a phone's remote shells persist in shell holders on the host", async () => {
    const ui = await bootPhone(pw, {
      extra: (b) => {
        b.on("install_id", () => "abc123");
        b.on("holders_probe_remote", () => ({ available: true, path: "/home/dev/.hutsonlabs/term.hut/server/hut-server-stable-1" }));
        b.on("pane_list_remote", () => "");
      },
    });
    try {
      await openProject(ui);
      const [spawn] = ui.backend.callsOf("pty_spawn");
      expect(spawn.session).toMatch(/^hut_abc123_sh_/);
      expect(ui.backend.callsOf("holders_probe_remote").length).toBe(1);
      expect(ui.backend.callsOf("pane_list_remote").length).toBeGreaterThan(0);
      // The pane's bytes go straight in: nothing is typed back into it.
      ui.out(spawn.termId, "\x1b[H\x1b[2J$ ");
      await sleep(300);
      expect(ui.backend.callsOf("pty_write")).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});

describe.skipIf(!ready)("iPad", () => {
  test("the iPad keeps the Mac's chrome minus this machine: crumbs and their menus, tab menus, panels in a wide window", async () => {
    const ui = await bootIpad(pw);
    try {
      ui.connect(STUDIO);
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
      const cls = await ui.page.evaluate(() => [...document.documentElement.classList]);
      expect(cls).toContain("ipad");
      expect(cls).not.toContain("mobile");
      expect(await ui.page.$(".m-app")).toBeNull(); // not the phone's layer
      for (const sel of ["#titlebar", "#sidebar", "#tree-tabs", "#status-server", "#status-path"]) {
        expect(await ui.page.isVisible(sel)).toBe(true);
      }
      expect((await ui.page.textContent("#status-path-text")).trim()).toBe("term.hut");
      // Full glass by default, over the page's own wall.
      expect(await ui.page.getAttribute("html", "data-glass")).toBe("frost");
      // The server crumb: the Mac's server menu, with no row for this machine.
      await ui.page.click("#status-server");
      await ui.page.waitForSelector("#server-menu.open");
      const servers = await texts(ui, "#server-menu .loc-row");
      expect(servers.some((r) => /studio/.test(r))).toBe(true);
      expect(servers.some((r) => /this (mac|machine)|^local/i.test(r))).toBe(false);
      await ui.page.keyboard.press("Escape");
      // The project crumb: the server's projects, never "No project".
      await ui.page.click("#status-path");
      await ui.page.waitForSelector("#path-menu.open");
      expect(await ui.page.$("#path-menu .anchor-none")).toBeNull();
      expect(await texts(ui, "#path-menu .anchor-add")).toEqual(["+ Open folder on studio…"]);
      // Escape with focus still on the crumb leaves this menu open, so close
      // it the way it opened — it would otherwise sit over the first tab.
      await ui.page.click("#status-path");
      await ui.page.waitForSelector("#path-menu:not(.open)");
      // ⌘P: server projects only, then adding one.
      const picker = await ui.page.evaluate(async () =>
        (await import("/src/anchors.js")).projectPickerRows("").rows.map((r) => r.title));
      expect(picker).not.toContain("No project");
      expect(picker.at(-1)).toBe("Add a server…");
      // A tab's menu is the Mac's: rename, and the moves to a new panel.
      await ui.page.click(".panel .pane-tab", { button: "right" });
      const menu = await texts(ui, ".tree-menu button");
      expect(menu.some((r) => /^Rename/.test(r))).toBe(true);
      expect(menu.some((r) => /^Move to new panel right/.test(r))).toBe(true);
      await ui.page.keyboard.press("Escape");
      // The shell's own menu opens a new panel beside it (1180pt is wide).
      await ui.page.click(".term-shell .xterm-screen >> visible=true", { button: "right" });
      expect((await texts(ui, ".tree-menu button")).some((r) => /^New panel right/.test(r))).toBe(true);
      await ui.page.keyboard.press("Escape");
      // A narrower window (Split View, portrait) shows one panel at a time.
      expect(await ui.page.evaluate(async () => (await import("/src/panels.js")).panelLimit(900))).toBe(1);
      // The bell sits in the toggle group, between the toggle and settings.
      expect(await ui.page.evaluate(() => [...document.getElementById("sb-lead").children].map((e) => e.id)))
        .toEqual(["files-toggle", "notify-btn", "settings-btn"]);
      // The touch app's rule holds: nothing about this machine.
      const asked = new Set(ui.backend.calls.map((c) => c.cmd));
      expect(LOCAL_ONLY.filter((c) => asked.has(c))).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a long-press on a tab opens its menu", async () => {
    const ui = await bootIpad(pw);
    try {
      ui.connect(STUDIO);
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
      const box = await ui.page.locator(".panel .pane-tab").first().boundingBox();
      const at = [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }];
      const cdp = await ui.page.context().newCDPSession(ui.page);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at });
      await sleep(700);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await ui.page.waitForSelector(".tree-menu");
      expect((await texts(ui, ".tree-menu button")).some((r) => /^Rename/.test(r))).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a termhut://pane link from another device opens its project and watches that shell read-only, scrolled to the line", async () => {
    const key = "sh_abcdef123";
    const url = "termhut://pane/" + key + "?line=40&hash=" + "LINEHASH" +
      "&host=hutson%40studio&path=%2FUsers%2Fhutson%2Fcode%2Fexcali-rust&install=otherdev1";
    const ui = await bootIpad(pw);
    try {
      ui.connect(STUDIO);
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
      const hash = await ui.page.evaluate(async () => (await import("/src/lineLinks.js")).lineHash("cargo test: 12 passed"));
      // As spacesLinkUi.js hands it over (the queue itself is the app's, not a page's).
      const item = { pane: key, line: 40, url: url.replace("LINEHASH", hash) };
      ui.page.evaluate(async (item) => (await import("/src/paneLinkUi.js")).followPaneLink(item), item);
      // excali-rust (p2) opens, then a watcher tab attaches to the other install's window.
      await ui.page.waitForFunction(() => document.body.textContent.includes("Read-only ·"));
      expect(ui.backend.applied).toContainEqual({ op: "setActive", id: "p2" });
      const spawn = ui.backend.callsOf("pty_spawn").find((a) => a.termId === key);
      expect(spawn).toMatchObject({ session: "hut_otherdev1_" + key, watch: "ro", conn: STUDIO });
      // The replay arrives; the line is found by its text, not its number.
      ui.backend.emit("pty://output/" + key, { gen: 1, bytes: [...new TextEncoder().encode("a\r\nb\r\ncargo test: 12 passed\r\n$ ")] });
      await sleep(600);
      // Allow typing re-attaches without read-only.
      await ui.page.click(".panel .pane-tab:has-text('Read-only')", { button: "right" });
      await ui.page.click(".tree-menu button:text-is('Allow typing in this shell')");
      await ui.page.waitForFunction(() => document.body.textContent.includes("Shared ·"));
      expect(ui.backend.callsOf("pty_spawn").filter((a) => a.termId === key).at(-1).watch).toBe("rw");
      // Closing it detaches only: nothing of the other device's is killed.
      expect(ui.backend.callsOf("pane_kill_remote").flatMap((a) => a.sessions)).not.toContain("hut_otherdev1_" + key);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  // The guard against the next drift (docs/mockups/ipad-parity, Phase 0):
  // every control the desktop page shows in the same world and window, the
  // iPad shows too, unless it is on this list of things an iPad can't have.
  test("parity: the iPad shows every desktop control but the ones it can't have", async () => {
    const IPAD_REMOVED = new Set([
      "update-pill", // the App Store updates the app
      "ports-btn", // forwards land on this machine's localhost
      "tb-pin-cap", "tb-pin", // no top-bar pin on the iPad (Settings and ⌥⌘B leave it out too)
    ]);
    const chrome = (ui) => ui.page.evaluate(() =>
      [...document.querySelectorAll("#titlebar [id], #sidebar [id], #sb-lead [id]")]
        .filter((e) => e.offsetParent || e.getClientRects().length)
        .map((e) => e.id));
    const desk = await bootIpad(pw, { desk: true });
    let mac;
    try {
      desk.connect(STUDIO);
      await desk.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
      mac = await chrome(desk);
    } finally {
      await desk.close();
    }
    const ui = await bootIpad(pw);
    try {
      ui.connect(STUDIO);
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
      const ipad = new Set(await chrome(ui));
      expect(mac.length).toBeGreaterThan(10);
      expect(mac.filter((id) => !ipad.has(id) && !IPAD_REMOVED.has(id))).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the software keyboard brings the phone's key row: docked on it, a terminal's keys or a file's, the slider opens the editor; a hardware keyboard never sees it", async () => {
    const readme = "# term.hut\n\nA terminal for agents.\n";
    const ui = await bootIpad(pw, {
      extra: (b) => b.on("fs_read_text", ({ withHash }) => (withHash ? { text: readme, hash: "h" } : readme)),
    });
    try {
      ui.connect(STUDIO);
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
      expect(await ui.page.$("#m-kacc")).not.toBeNull();
      expect(await ui.page.isVisible(".m-kacc")).toBe(false);
      // A tap in the terminal keeps the focus (the desktop shell's, no guard),
      // but with no software keyboard (a hardware one) there is no row.
      await ui.page.click(".term-shell .xterm-screen >> visible=true");
      await ui.page.waitForFunction(() => document.activeElement?.matches(".xterm-helper-textarea"));
      await sleep(100);
      expect(await ui.page.isVisible(".m-kacc")).toBe(false);
      // The software keyboard comes up: the row docks on it and the panel ends above it.
      await keyboard(ui, 320);
      await ui.page.waitForSelector(".m-kacc .m-keyrow", { state: "visible" });
      expect(await ui.page.getAttribute(".m-ks", "data-kind")).toBe("terminal");
      const keys = await ui.page.$$eval(".m-ks .m-key", (els) => els.map((e) => e.dataset.key));
      expect(keys.slice(0, 4)).toEqual(["esc", "ctrl", "alt", "tab"]);
      expect(keys.at(-1)).toBe("customize");
      const row = await ui.page.locator(".m-kacc").boundingBox();
      const vh = await ui.page.evaluate(() => window.innerHeight);
      expect(Math.round(vh - row.y - row.height)).toBe(330);
      // (the row's height is re-read as it shows: the viewport's resize on
      // a device, the next sync here)
      await ui.page.waitForFunction(() =>
        document.querySelector("#terminal-stack").getBoundingClientRect().bottom <= document.querySelector(".m-kacc").getBoundingClientRect().top);
      const term = await ui.page.locator("#terminal-stack").boundingBox();
      expect(term.y + term.height).toBeLessThanOrEqual(row.y);
      const hide = await ui.page.locator('.m-kacc [aria-label="Hide keyboard"]').boundingBox();
      expect(hide.x).toBeGreaterThan(row.x + row.width / 2);
      // esc, and sticky ctrl + c.
      const before = writes(ui).length;
      await ui.page.click('.m-key[data-key="esc"]');
      await ui.page.click('.m-key[data-key="ctrl"]');
      expect(await ui.page.getAttribute('.m-key[data-key="ctrl"]', "aria-pressed")).toBe("true");
      await ui.page.keyboard.press("c");
      await ui.page.waitForFunction(() => document.querySelector('.m-key[data-key="ctrl"]').getAttribute("aria-pressed") === "false");
      await sleep(150);
      expect(writes(ui).slice(before)).toBe("\x1b\x03");
      // The hide circle drops the keyboard's focus and the row with it.
      await ui.page.click('.m-kacc [aria-label="Hide keyboard"]');
      await ui.page.waitForSelector(".m-kacc", { state: "hidden" });
      // A file with the caret gets the editor's row.
      await ui.page.click("#tree-root :text('README.md')");
      await ui.page.waitForSelector("#editor-pane .cm-content", { state: "visible" });
      await ui.page.click("#editor-pane .cm-content");
      await ui.page.waitForSelector('.m-ks[data-kind="editor"]', { state: "visible" });
      expect((await ui.page.$$eval(".m-ks .m-key", (els) => els.map((e) => e.dataset.key))).slice(0, 2)).toEqual(["indent", "outdent"]);
      await ui.page.click('.m-kacc [aria-label="Hide keyboard"]');
      await ui.page.waitForSelector(".m-kacc", { state: "hidden" });
      await ui.page.click(".panel .pane-tab >> nth=0");
      // The slider, last in the row, opens the key-row editor on that row.
      await ui.page.click(".term-shell .xterm-screen >> visible=true");
      await ui.page.waitForSelector(".m-kacc .m-keyrow", { state: "visible" });
      await ui.page.$eval(".m-ks", (ks) => (ks.scrollLeft = ks.scrollWidth));
      await ui.page.click('.m-key[data-key="customize"]');
      await ui.page.waitForSelector(".m-keyed", { state: "visible" });
      expect(await ui.page.getAttribute('.m-seg [data-kind="terminal"]', "aria-selected")).toBe("true");
      // The row hides as the editor takes focus, a frame or two after the
      // editor shows: wait for it rather than sampling once.
      await ui.page.waitForSelector(".m-kacc", { state: "hidden" });
      await ui.page.click('.m-keyed [aria-label="Cancel"]');
      await ui.page.waitForSelector(".m-keyed", { state: "detached" });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the iPad scrolls a terminal by finger and by trackpad, and lays its top row out around the window controls", async () => {
    let wc = { cy: 30, right: 96 };
    const ui = await bootIpad(pw, { extra: (b) => b.on("ios_window_controls", () => wc) });
    try {
      ui.connect(STUDIO);
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length === 1);
      const [spawn] = ui.backend.callsOf("pty_spawn");
      const bytes = [...new TextEncoder().encode(Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\r\n"))];
      ui.backend.emit(`pty://output/${spawn.termId}`, { gen: 1, bytes });
      await sleep(300);
      const r = await ui.page.locator(".term-shell .xterm-screen >> visible=true").boundingBox();
      const viewportY = () => ui.page.evaluate(async () =>
        (await import("/src/terminals.js")).activeTerm().buffer.active.viewportY);
      const bottom = await viewportY();
      // A finger: down, back into history.
      await touchDrag(ui, { x: r.x + r.width / 2, y: r.y + 60 }, { x: r.x + r.width / 2, y: r.y + r.height - 20 });
      await sleep(200);
      const afterFinger = await viewportY();
      expect(afterFinger).toBeLessThan(bottom);
      // The trackpad, as the shell forwards it (ios_window.rs): content
      // moving down 200pt is history too, then up again toward the end.
      const pad = (a) => ui.page.evaluate((a) => window.__hutTrackpad(...a), a);
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      await pad(["began", x, y, 0, 0]);
      for (let i = 0; i < 5; i++) await pad(["changed", x, y, 40, 0]);
      await pad(["ended", x, y, 0, 0]);
      const afterPad = await viewportY();
      expect(afterPad).toBeLessThan(afterFinger);
      await pad(["began", x, y, 0, 0]);
      for (let i = 0; i < 5; i++) await pad(["changed", x, y, -40, 0]);
      await pad(["ended", x, y, 0, 0]);
      expect(await viewportY()).toBeGreaterThan(afterPad);
      // Over the sidebar, the shell's scroll is not the terminal's.
      const before = await viewportY();
      await pad(["began", 100, 300, 0, 0]);
      await pad(["changed", 100, 300, 200, 0]);
      await pad(["ended", 100, 300, 0, 0]);
      expect(await viewportY()).toBe(before);

      // Windowed: the sidebar's buttons (the bell among them) and the
      // crumbs centre on the controls' row (y 30).
      await ui.page.waitForFunction(() => document.documentElement.hasAttribute("data-wc"));
      await sleep(100);
      const mid = async (sel) => { const b = await ui.page.locator(sel).first().boundingBox(); return { y: b.y + b.height / 2, right: b.x + b.width }; };
      for (const sel of ["#sb-lead", "#status-server", "#notify-btn"]) expect([sel, Math.round((await mid(sel)).y)]).toEqual([sel, 30]);
      // Full screen: no controls, the plain layout.
      wc = null;
      await ui.page.evaluate(() => window.dispatchEvent(new Event("resize")));
      await ui.page.waitForFunction(() => !document.documentElement.hasAttribute("data-wc"));
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
