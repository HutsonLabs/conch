// The phone layout (html.mobile, docs/mobile.md "iPhone"), driven in an
// iPhone-sized page on harness.js's fake backend with `?mobile=1`: the
// Servers list, the server sheet's probe loop (trust on first use, a changed
// key refused, the password used once), the device key, a project's
// terminal with the key row, and the rule that a phone never asks for
// anything on "this machine".
//
// The pure parts are pinned in ui/test (mobileNav, keyRow, composeLine,
// deviceKey, hostForm, platform); this is the wiring.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright } from "./harness.js";
import { bootPhone, STUDIO, BOX, KEY, OSC } from "./mobileFixture.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const texts = (ui, sel) => ui.page.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));

// Commands a phone has no business calling: they are about the machine the
// app runs on, and on iOS there is no such machine to ask (docs/mobile.md
// "Local-only code").
const LOCAL_ONLY = [
  "cli_install", "cli_status", "lsp_install_probe", "lsp_install_start", "lsp_workspace_langs",
  "update_check", "update_status", "update_install", "font_faces", "serve_status",
  "quick_terminal_configure", "secure_input", "open_new_window", "ports_scan", "ports_list",
  "take_pending_opens", "tmux_probe", "tmux_style", "tmux_list", "resolve_local_dir",
];

const probeOk = { user: "dev", hostname: "build-box", port: 22, identities: ["~/.ssh/id_ed25519"], fromConfig: false,
  diagnosis: { kind: "ok", method: "publickey" } };
const probe = (diagnosis) => ({ ...probeOk, diagnosis });

describe.skipIf(!ready)("phone layout", () => {
  test("Servers lists each server with its projects, working agents counted, and none of the desktop chrome", async () => {
    const ui = await bootPhone(pw);
    try {
      ui.connect(STUDIO);
      ui.connect(BOX);
      await ui.page.waitForSelector('.m-cell[data-project="p1"] .m-pill');
      expect(await ui.page.evaluate(() => document.documentElement.classList.contains("mobile"))).toBe(true);
      expect(await ui.page.isVisible("#titlebar")).toBe(false);
      expect(await texts(ui, ".m-srvh-name")).toEqual(["studio", "build-box", "m1mini"]);
      expect(await texts(ui, ".m-srvh-state")).toEqual(["connected", "connected", "not connected"]);
      expect(await texts(ui, '.m-cell[data-project] .m-tx-title')).toEqual(["term.hut", "excali-rust", "api"]);
      expect(await ui.page.textContent('.m-cell[data-project="p1"] small')).toBe("main · ~/code/term.hut");
      expect(await ui.page.textContent('.m-cell[data-project="p1"] .m-pill')).toBe("1");
      expect(await ui.page.$('.m-cell[data-project="p2"] .m-pill')).toBeNull(); // its agent has exited
      expect(await ui.page.textContent(".m-title-main")).toBe("Servers");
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
      await ui.page.click('.m-navbar-right [aria-label="Add server"]');
      await ui.page.fill(".m-sheet input[aria-label=Host]", "dev@build-box:2200");
      await ui.page.click(".m-sheet .m-btn.primary");
      await ui.page.waitForSelector(".m-note.warn");
      expect(await ui.page.textContent(".m-note.warn .m-note-detail")).toContain("SHA256:abcdEFGH");
      expect(ui.backend.callsOf("ssh_probe")).toEqual([{ conn: { host: "build-box", user: "dev", port: 2200 }, trustHostKey: false }]);
      expect(ui.backend.applied ?? []).toEqual([]); // nothing saved before it connects

      await ui.page.click('.m-note [data-fix="trust"]');
      await ui.page.waitForFunction(() => document.querySelector(".m-note.ok"));
      expect(ui.backend.callsOf("ssh_probe").at(-1).trustHostKey).toBe(true);
      await sleep(100);
      expect(ui.backend.applied).toContainEqual({ op: "upsertServer", server: { host: "build-box", user: "dev", port: 2200 } });
      expect(ui.backend.callsOf("ssh_realpath")).toContainEqual({ conn: { host: "build-box", user: "dev", port: 2200 }, path: "~" });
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
      await ui.page.click('.m-navbar-right [aria-label="Add server"]');
      await ui.page.fill(".m-sheet input[aria-label=Host]", "build-box");
      await ui.page.click(".m-sheet .m-btn.primary");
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
      await ui.page.click('.m-navbar-right [aria-label="Add server"]');
      await ui.page.fill(".m-sheet input[aria-label=Host]", "dev@build-box");
      await ui.page.click(".m-radio-row:has-text('Password')");
      await ui.page.fill('.m-sheet input[type="password"]', "hunter2");
      await ui.page.click(".m-sheet .m-btn.primary");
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

  test("the device key is read (or made) through ssh_pubkey / ssh_keygen and offered to copy and share", async () => {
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
    } finally {
      await ui.close();
    }
  }, T);

  test("a project opens on its terminal: one pane, the toolbar, the key row on the keyboard", async () => {
    const ui = await bootPhone(pw);
    try {
      ui.connect(STUDIO);
      await ui.page.click('.m-cell[data-project="p1"]');
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
      expect(ui.backend.applied).toContainEqual({ op: "setActive", id: "p1" });
      const [spawn] = ui.backend.callsOf("pty_spawn");
      expect(spawn.conn).toEqual(STUDIO);
      expect(await ui.page.textContent(".m-title-main")).toBe("term.hut");
      expect(await ui.page.isVisible(".m-ptool")).toBe(true);
      expect(await ui.page.isVisible("#editor-pane")).toBe(false);
      expect(await ui.page.isVisible(".m-kacc")).toBe(false); // the keyboard isn't up until asked for

      // The keyboard button: the strip replaces the toolbar.
      await ui.page.click(".m-ctx");
      await ui.page.waitForSelector(".m-kacc .m-keyrow", { state: "visible" });
      expect(await ui.page.isVisible(".m-ptool")).toBe(false);
      expect(await texts(ui, ".m-key")).toEqual(["esc", "ctrl", "tab", "↑", "↓", "←", "→", "|", "~", ""]);
      const writes = () => ui.backend.callsOf("pty_write").map((w) => w.data).join("");
      await ui.page.click('.m-key[data-key="esc"]');
      await ui.page.click('.m-key[data-key="up"]');
      await ui.page.click('.m-key[data-key="ctrl"]');
      expect(await ui.page.getAttribute('.m-key[data-key="ctrl"]', "aria-pressed")).toBe("true");
      await ui.page.keyboard.press("c");
      await ui.page.waitForFunction(() => document.querySelector('.m-key[data-key="ctrl"]').getAttribute("aria-pressed") === "false");
      await sleep(150);
      expect(writes()).toBe("\x1b\x1b[A\x03");

      // At a prompt the shell announced, the compose line runs a command.
      ui.out(spawn.termId, `${OSC("A")}$ ${OSC("B")}`);
      await ui.page.waitForSelector(".m-compose:not([hidden])");
      await ui.page.fill(".m-compose-field", "git status");
      await ui.page.press(".m-compose-field", "Enter");
      await ui.page.waitForFunction(() => document.querySelector(".m-compose-field").value === "");
      await sleep(150);
      expect(writes()).toContain("git status");
      expect(writes().endsWith("\r")).toBe(true);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Back, the accessory card, and Files / Editor in the same place", async () => {
    const ui = await bootPhone(pw);
    try {
      ui.connect(STUDIO);
      await ui.page.click('.m-cell[data-project="p1"]');
      await ui.page.waitForSelector(".m-ptool", { state: "visible" });
      await ui.page.click('.m-seg-item[data-pane="files"]');
      await ui.page.waitForSelector("#sidebar", { state: "visible" });
      expect(await ui.page.isVisible("#terminal-pane")).toBe(false);
      await ui.page.click(".m-back");
      expect(await ui.page.textContent(".m-title-main")).toBe("Servers");
      // Where you were: the project, on Files.
      await ui.page.waitForSelector(".m-accessory", { state: "visible" });
      expect(await ui.page.textContent(".m-accessory b")).toBe("term.hut · Files");
      await ui.page.click(".m-accessory");
      await ui.page.waitForSelector("#sidebar", { state: "visible" });
      expect(await ui.page.isVisible(".m-back")).toBe(true);
      await ui.page.click(".m-back");
      expect(await ui.page.textContent(".m-title-main")).toBe("studio"); // the accessory rebuilt the stack under it
    } finally {
      await ui.close();
    }
  }, T);

  test("Search finds projects across servers and files in the current one", async () => {
    const ui = await bootPhone(pw);
    try {
      ui.connect(STUDIO);
      await ui.page.click('.m-cell[data-project="p1"]');
      await ui.page.waitForSelector(".m-ptool", { state: "visible" });
      await ui.page.click(".m-back");
      await ui.page.click(".m-tab.prom");
      await ui.page.fill(".m-sinput", "term");
      await ui.page.waitForSelector(".m-cell.file");
      expect(await texts(ui, ".m-cell.file .m-tx-title")).toEqual(["termLigatures.js", "terminals.js", "termAsk.js"]);
      expect(ui.backend.callsOf("fs_search").at(-1)).toEqual({ root: "/Users/hutson/code/term.hut", query: "term", conn: STUDIO });
      await ui.page.click(".m-cell:has-text('term.hut')");
      expect(await ui.page.textContent(".m-title-main")).toBe("term.hut");
      await ui.page.click(".m-back"); // back where it came from: Search
      expect(await ui.page.textContent(".m-title-main")).toBe("Search");
    } finally {
      await ui.close();
    }
  }, T);

  test("the phone never asks about this machine", async () => {
    const ui = await bootPhone(pw);
    try {
      ui.connect(STUDIO);
      await ui.page.click('.m-cell[data-project="p1"]');
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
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
      ui.connect(STUDIO);
      await ui.page.click('.m-cell[data-project="p1"]');
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
      await sleep(800);
      expect(await ui.page.evaluate(() => !!document.querySelector(".term-hint"))).toBe(false);
    } finally {
      await ui.close();
    }
  }, T);

  test("Settings on the phone leave out what only works on a desktop", async () => {
    const ui = await bootPhone(pw);
    try {
      await ui.page.click(".m-cell:has-text('Settings')");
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

  /// Chromium has no soft keyboard: put one up the way mobileTyping.js
  /// reads it (data-mkb and its height in --m-kb).
  const keyboard = (ui, kb) => ui.page.evaluate((kb) => {
    document.documentElement.style.setProperty("--m-kb", `${kb}px`);
    document.body.toggleAttribute("data-mkb", kb > 60);
  }, kb);

  test("with the keyboard up, screens and sheets end on it and still scroll", async () => {
    const ui = await bootPhone(pw);
    try {
      const KB = 336;
      const top = 844 - KB;
      await keyboard(ui, KB);
      const box = (sel) => ui.page.locator(sel).first().boundingBox();
      expect(Math.round((await box(".m-tabbar")).y + (await box(".m-tabbar")).height)).toBe(top);
      expect(Math.round((await box(".m-screen")).y + (await box(".m-screen")).height)).toBeLessThanOrEqual(top);
      // A sheet stands on the keyboard and scrolls its own content.
      await ui.page.click(".m-cell:has-text('Settings')");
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
  async function drag(ui, from, to, steps = 12) {
    const cdp = await ui.page.context().newCDPSession(ui.page);
    const at = (y) => [{ x: 195, y }];
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(from) });
    for (let i = 1; i <= steps; i++) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(from + ((to - from) * i) / steps) });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await cdp.detach();
  }

  test("the terminal scrolls by touch: scrollback, and a full-screen program's own scroll", async () => {
    const ui = await bootPhone(pw);
    try {
      ui.connect(STUDIO);
      await ui.page.click('.m-cell[data-project="p1"]');
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
      const [spawn] = ui.backend.callsOf("pty_spawn");
      ui.out(spawn.termId, Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\r\n"));
      await sleep(300);
      const r = await ui.page.locator(".term-split .xterm-screen").boundingBox();
      const viewportY = () => ui.page.evaluate(async () =>
        (await import("/src/terminals.js")).activeTerm().buffer.active.viewportY);
      const bottom = await viewportY();
      await drag(ui, r.y + 60, r.y + r.height - 20); // finger down: back into history
      await sleep(200);
      expect(await viewportY()).toBeLessThan(bottom);

      // A full-screen program that reads the mouse: each row is a wheel report.
      const writes = () => ui.backend.callsOf("pty_write").map((w) => w.data).join("");
      ui.out(spawn.termId, "\x1b[?1049h\x1b[?1000h\x1b[?1006h");
      await sleep(200);
      await drag(ui, r.y + r.height - 40, r.y + 40); // finger up: toward the end
      await sleep(200);
      expect(writes()).toMatch(/\x1b\[<65;\d+;\d+M/);
      // One that doesn't: ↑ / ↓, as a desktop wheel gives it.
      ui.out(spawn.termId, "\x1b[?1000l\x1b[?1006l");
      await sleep(200);
      await drag(ui, r.y + 40, r.y + r.height - 40);
      await sleep(200);
      expect(writes()).toContain("\x1b[A");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a long press on the terminal opens its menu, and Paste types the clipboard into the shell", async () => {
    const ui = await bootPhone(pw);
    try {
      ui.connect(STUDIO);
      await ui.page.click('.m-cell[data-project="p1"]');
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
      await ui.page.evaluate(() => {
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: async () => "echo pasted" } });
      });
      const r = await ui.page.locator(".term-split .xterm-screen").boundingBox();
      const cdp = await ui.page.context().newCDPSession(ui.page);
      const at = [{ x: r.x + r.width / 2, y: r.y + r.height / 2 }];
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at });
      await sleep(700);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await cdp.detach();
      expect(await texts(ui, ".tree-menu button")).toContain("Paste");
      await ui.page.click(".tree-menu button:text-is('Paste')");
      await sleep(200);
      expect(ui.backend.callsOf("pty_write").map((w) => w.data).join("")).toContain("echo pasted");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a phone's tmux terminal takes the window's size when it comes to the front", async () => {
    const ui = await bootPhone(pw, {
      extra: (b) => {
        b.on("install_id", () => "abc123");
        b.on("tmux_probe_remote", () => ({ available: true, install_hint: "", socket: "hut", version: "3.7c" }));
        b.on("tmux_list_remote", () => "");
      },
    });
    try {
      ui.connect(STUDIO);
      await ui.page.click('.m-cell[data-project="p1"]');
      await ui.page.waitForFunction(() => document.querySelectorAll(".term-split .xterm").length === 1);
      const [spawn] = ui.backend.callsOf("pty_spawn");
      expect(spawn.session).toBeTruthy();
      const claims = () => ui.backend.callsOf("pty_write").filter((w) => w.data === "\u{10FFFB}").length;
      expect(claims()).toBe(0); // not before the client is up
      ui.out(spawn.termId, "\x1b[H\x1b[2J$ ");
      await ui.page.waitForFunction(() => true);
      await sleep(300);
      expect(claims()).toBe(1);
      // Reaching for it claims again (once the throttle has passed).
      await sleep(1100);
      await ui.page.click(".m-ctx");
      await sleep(200);
      expect(claims()).toBe(2);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
