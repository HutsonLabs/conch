// The remote workspace UI in a real browser engine (docs/plans/remote-server.md
// T5.7 offline editing, T8.2 the chip and the incident message: "Covered by
// bun test and Playwright"). The pure modules are pinned under ui/test; this
// suite pins the DOM wiring in editor.js, remoteUi.js, titlebar.js and
// sshModal.js that joins them — the store events, the save round trips and
// the buttons a user actually clicks.
//
// The backend is a fake (harness.js): one SSH workspace on build-box whose
// files live in a Map, with fs_read_text / fs_write_text answering the way
// conch-server does (a hash with every read, a base-hash check on every write,
// hut-core's `conflict: … (now <hex>)` refusal). Link state arrives as the
// backend's remote://state events, pushed by each test.
//
// Needs ui/e2e's `bun install` (playwright-core) and a Chromium in
// Playwright's cache; without either the suite is skipped, not failed.
import { test, expect, describe } from "bun:test";
import { createHash } from "node:crypto";
import { browserPath, openUi, playwright, workspaceReady } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const h = (text) => createHash("sha256").update(text, "utf8").digest("hex");

const BOX = { host: "build-box", user: "dev", port: 22 };
const ROOT = "/srv/app";
const F = `${ROOT}/main.rs`;
const BACKUP_KEY = `termhut.remoteBackup.v1:dev@build-box:22\u0000${F}`;

/// A host: files by path, a switch that makes every read fail (the host is
/// unreachable), and an optional gate every write waits on (a slow host).
function makeHost(files) {
  const host = { files: new Map(Object.entries(files)), down: false, gate: null };
  host.read = ({ path, withHash }) => {
    if (host.down) throw "connection lost";
    const text = host.files.get(path);
    if (text === undefined) throw `not found: ${path}`;
    return withHash ? { text, hash: h(text) } : text;
  };
  host.write = async ({ path, contents, baseHash }) => {
    if (host.gate) await host.gate;
    const cur = host.files.get(path);
    if (baseHash != null && cur !== undefined && h(cur) !== baseHash) {
      throw `conflict: the file changed on disk since it was loaded (now ${h(cur)})`;
    }
    host.files.set(path, contents);
    return { hash: h(contents) };
  };
  return host;
}

/// A second, local workspace to switch to.
const ELSEWHERE = { id: "a2", name: "elsewhere", path: "/tmp/elsewhere" };

/// Boot the page on the build-box workspace with `host` behind it. `anchors`
/// adds workspaces after it (not active).
async function boot(host, { init, anchors = [] } = {}) {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({
      anchors: [{ id: "a1", name: "app", path: ROOT, connection: BOX }, ...anchors],
      activeAnchorId: "a1",
      rev: 1,
    }));
    b.on("fs_list", () => ({ entries: [] }));
    b.on("fs_read_text", host.read);
    b.on("fs_write_text", host.write);
  }, init);
  const { page, backend } = ui;
  ui.state = async (state, extra = {}) => {
    backend.emit("remote://state", { conn: BOX, state, status: null, error: null, ...extra });
    await page.waitForTimeout(50);
  };
  /// Open `path` the way `th open` does: into the editor, then show the pane.
  ui.open = (path) => page.evaluate(async (p) => {
    await (await import("/src/editor.js")).openInEditor(p);
    window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" }));
  }, path);
  /// The buffer's text, one `.cm-line` per line (innerText doubles the last
  /// newline).
  ui.buffer = () => page.evaluate(() =>
    [...document.querySelectorAll("#editor-host .cm-content .cm-line")].map((l) => l.textContent).join("\n"));
  ui.tabDirty = () => page.evaluate(() =>
    document.querySelector('.pane-tab[data-tab^="editor:"][aria-selected="true"], #editor-pane .pane-tab[aria-selected="true"]')?.classList.contains("dirty") ?? null);
  ui.conflictShown = () => page.evaluate(() => {
    const bar = document.getElementById("editor-conflict");
    return !!bar && !bar.hidden;
  });
  /// Type `text` at the start of the buffer.
  ui.typeAtStart = async (text) => {
    await page.click("#editor-host .cm-content");
    await page.keyboard.press("Meta+ArrowUp");
    await page.keyboard.type(text);
  };
  ui.writes = () => backend.callsOf("fs_write_text");
  /// Make workspace `id` the active one, as a click in the workspace list does.
  ui.switchTo = (id) => page.evaluate(async (a) => (await import("/src/anchors.js")).setActiveAnchor(a), id);
  /// The live buffer's text, read from the view (it is there even while the
  /// pane is hidden, when CodeMirror draws no lines).
  ui.doc = () => page.evaluate(async () => (await import("/src/editor.js")).activeEditorView()?.state.doc.toString() ?? null);
  /// The local backup of `path` on build-box, or null.
  ui.backup = (path = F) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "null"),
    `termhut.remoteBackup.v1:dev@build-box:22\u0000${path}`);
  /// Switch the editor on, as ⌘2 does.
  ui.showEditor = () => page.evaluate(() => window.dispatchEvent(new CustomEvent("show-panel", { detail: "editor" })));
  /// The editor's tabs: `[{ name, active, dirty }]`.
  ui.tabs = () => page.evaluate(() => [...document.querySelectorAll('.pane-tab[data-tab^="editor:"], #editor-pane .pane-tab')].map((t) => ({
    name: t.querySelector(".tab-name")?.textContent,
    active: t.getAttribute("aria-selected") === "true",
    dirty: t.classList.contains("dirty"),
  })));
  await workspaceReady(page, ROOT);
  return ui;
}

const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
};

const sessionLost = { stage: "session", kind: "transient", retryable: true, tried: [], remedy: "retry", detail: "", status: null };

describe.skipIf(!ready)("remote workspaces in the browser", () => {
  test("a comeback through the connect stages re-checks unsaved buffers against the host", async () => {
    const host = makeHost({ [F]: "v1\n" });
    const ui = await boot(host);
    try {
      await ui.state("connected");
      await ui.open(F);
      await ui.state("disconnected", { error: sessionLost });
      await ui.typeAtStart("offline ");
      // The autosave is deferred, not sent: the link is down.
      await until(async () => (await ui.page.textContent("#editor-status"))?.includes("offline"));
      expect(ui.writes()).toEqual([]);
      host.files.set(F, "theirs\n"); // someone else saved meanwhile
      // Retry walks the stages again: connecting, then connected.
      await ui.state("connecting", { status: "connecting" });
      await ui.state("connecting", { status: "handshaking" });
      await ui.state("connected");
      expect(await until(ui.conflictShown)).toBe(true);
      expect(ui.writes()).toEqual([]); // flagged, never written by itself
      expect(host.files.get(F)).toBe("theirs\n");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("opening a file that has a backup from a launch while the host was down shows the backup, unsaved", async () => {
    const host = makeHost({ [F]: "v1\n" });
    host.down = true; // the launch can't read anything, so nothing is restored
    const backup = { conn: BOX, path: F, text: "offline edit\n", baseHash: h("v1\n"), savedAt: 1 };
    const ui = await boot(host, {
      init: [(args) => localStorage.setItem(args.key, JSON.stringify(args.backup)), { key: BACKUP_KEY, backup }],
    });
    try {
      await ui.page.waitForTimeout(500);
      host.down = false; // the link is back; no reconnect event arrives
      await ui.open(F);
      expect(await ui.buffer()).toBe("offline edit\n");
      expect(await ui.tabDirty()).toBe(true);
      await ui.page.waitForTimeout(1200); // past the autosave debounce
      expect(ui.writes()).toEqual([]); // put back, not saved
      expect(await ui.page.evaluate((k) => localStorage.getItem(k) != null, BACKUP_KEY)).toBe(true);
    } finally {
      await ui.close();
    }
  }, T);

  /// Open F, let the host move on underneath, and type: the autosave comes
  /// back a conflict and the bar is up.
  async function conflicted(host) {
    const ui = await boot(host);
    await ui.state("connected");
    await ui.open(F);
    host.files.set(F, "theirs\n");
    await ui.typeAtStart("X");
    expect(await until(ui.conflictShown)).toBe(true);
    return ui;
  }

  test("keep mine against a slow host keeps what was typed while it answered", async () => {
    const host = makeHost({ [F]: "v1\n" });
    const ui = await conflicted(host);
    try {
      let release;
      host.gate = new Promise((r) => (release = r));
      await ui.page.click("#editor-conflict-keep");
      await ui.page.waitForTimeout(100);
      // Back in the buffer (the click took focus), typed while the host is
      // still answering; the caret is where it was, after the X.
      await ui.page.focus("#editor-host .cm-content");
      await ui.page.keyboard.type("Y");
      release();
      host.gate = null;
      // The keep-mine write lands, and the text typed since is written after it.
      expect(await until(() => host.files.get(F) === "XYv1\n")).toBe(true);
      expect(await until(async () => !(await ui.tabDirty()))).toBe(true);
    } finally {
      await ui.close();
    }
  }, T);

  test("take theirs puts the host's text in and leaves the tab clean", async () => {
    const host = makeHost({ [F]: "v1\n" });
    const ui = await conflicted(host);
    try {
      await ui.page.click("#editor-conflict-reload");
      expect(await until(async () => (await ui.buffer()) === "theirs\n")).toBe(true);
      expect(await ui.conflictShown()).toBe(false);
      await ui.page.waitForTimeout(1200); // past the autosave debounce
      expect(await ui.tabDirty()).toBe(false);
      expect(host.files.get(F)).toBe("theirs\n");
    } finally {
      await ui.close();
    }
  }, T);

  test("an outage is one line; its details and remedies are in the server menu", async () => {
    const host = makeHost({ [F]: "v1\n" });
    const ui = await boot(host);
    try {
      await ui.state("connected");
      const spawn = {
        stage: "spawn", kind: "fixable", retryable: true, remedy: "reinstall_server",
        tried: ["started ~/.hutsonlabs/term.hut/server/hut-server-26.9.3", "reinstalled"],
        detail: "exited with status 127\nline 2\nline 3\nline 4\nline 5", status: null,
      };
      // Reconnecting says nothing in the corner: the chip already does.
      await ui.state("reconnecting");
      expect(await ui.page.$$eval("#toasts .toast", (els) => els.length)).toBe(0);
      // Reconnecting gave up: one line, no card.
      await ui.state("disconnected", { error: spawn });
      const line = ui.page.locator("#toasts .toast");
      await line.waitFor();
      expect(await line.allTextContents()).toEqual(["Lost connection to build-box — click for details"]);
      expect(await ui.page.$(".remote-incident")).toBe(null);
      // The requests failing meanwhile are its symptoms: the bell, no popup.
      await ui.page.evaluate(async () => (await import("/src/toast.js")).toast("Couldn't save main.rs: connection lost", "err"));
      expect(await line.count()).toBe(1);
      expect(await ui.page.evaluate(async () => (await import("/src/toast.js")).notifyLog().entries.map((e) => e.message)))
        .toContain("Couldn't save main.rs: connection lost");

      // Its click opens the server menu, details on top.
      await line.click();
      const box = ui.page.locator("#server-menu.open .srv-incident");
      await box.waitFor();
      // The app's name, as the page carries it (index.html's <title>).
      const app = await ui.page.title();
      expect(await box.locator(".si-headline").textContent()).toBe(`Couldn't start ${app}'s server on build-box`);
      expect(await box.locator(".si-detail").textContent()).toBe(spawn.detail);
      // Folded to three lines until asked.
      const lines = () => box.locator(".si-detail").evaluate((e) =>
        Math.round(e.getBoundingClientRect().height / parseFloat(getComputedStyle(e).lineHeight)));
      expect(await lines()).toBe(3);
      await box.getByText("Show more").click();
      expect(await lines()).toBe(5);
      expect(await box.locator(".si-tried summary").textContent()).toBe("Tried 2 things");
      expect(await box.locator(".si-actions button").allTextContents())
        .toEqual(["Reinstall server", "Retry", "Open terminal on host", "Copy diagnostics"]);
      await box.getByText("Retry").click();
      expect(await until(() => ui.backend.callsOf("remote_remedy").length === 1)).toBe(true);
      expect(ui.backend.callsOf("remote_remedy")[0]).toEqual({ conn: BOX, remedy: "retry" });
      // The chip opens it again. The terminal needs only SSH: it opens with
      // the server down, and never goes through the backend's remedy.
      await ui.page.click("#status-server");
      const spawnsBefore = ui.backend.callsOf("pty_spawn").length;
      await box.getByText("Open terminal on host").click();
      expect(await until(() => ui.backend.callsOf("pty_spawn").length > spawnsBefore)).toBe(true);
      expect(ui.backend.callsOf("remote_remedy").length).toBe(1);
      // Recovery takes the details away.
      await ui.state("connected");
      expect(await ui.page.$$eval("#server-menu .srv-incident", (els) => els.length)).toBe(0);
    } finally {
      await ui.close();
    }
  }, T);

  test("a server that stops answering says so on the chip, with Restart server in its menu", async () => {
    const host = makeHost({ [F]: "v1\n" });
    const ui = await boot(host);
    try {
      await ui.state("connected");
      for (let n = 1; n <= 3; n++) {
        ui.backend.emit("remote://timeout", { conn: BOX, cmd: "fs_list", afterMs: 30000, consecutive: n, wedged: n === 3 });
      }
      await ui.page.waitForTimeout(50);
      expect(await ui.page.textContent("#status-server-state")).toBe("Not answering");
      // The first timeout is a connection note: the bell only, by default.
      expect(await ui.page.locator("#toasts .toast").allTextContents())
        .toEqual([`${await ui.page.title()}'s server on build-box isn't answering — click for details`]);
      await ui.page.click("#status-server");
      const box = ui.page.locator("#server-menu.open .srv-incident");
      expect(await box.locator(".si-actions button").allTextContents())
        .toEqual(["Restart server", "Show server log", "Copy diagnostics"]);
      await box.getByText("Restart server").click();
      expect(await until(() => ui.backend.callsOf("remote_remedy").some((c) => c.remedy === "restart_server"))).toBe(true);
      expect(await until(async () => (await ui.page.textContent("#status-server-state")) === "")).toBe(true);
    } finally {
      await ui.close();
    }
  }, T);

  test("the server's badge and words follow the link through a cut and back", async () => {
    const host = makeHost({ [F]: "v1\n" });
    const ui = await boot(host);
    try {
      const words = () => ui.page.textContent("#status-server-state");
      const tone = () => ui.page.getAttribute("#status-server .srv-mark", "data-tone");
      const offline = () => ui.page.evaluate(() => document.getElementById("session-status").classList.contains("offline"));
      await ui.state("connecting", { status: "connecting" });
      expect(await words()).toContain("Connecting");
      expect(await tone()).toBe("busy");
      await ui.state("connected");
      expect(await words()).toBe("");
      expect(await tone()).toBe("ok");
      await ui.state("reconnecting");
      expect(await words()).toContain("Reconnecting");
      await ui.state("disconnected", { error: sessionLost });
      expect(await words()).toContain("Disconnected");
      expect(await tone()).toBe("bad");
      expect(await offline()).toBe(true);
      await ui.state("connected");
      expect(await tone()).toBe("ok");
      expect(await offline()).toBe(false);
    } finally {
      await ui.close();
    }
  }, T);

  test("a new SSH connect shows the connect stages for the host being connected", async () => {
    const host = makeHost({ [F]: "v1\n" });
    const ui = await boot(host);
    try {
      ui.backend.on("ssh_probe", () => ({
        user: "dev", hostname: "build-box", port: 22, identities: [], fromConfig: false,
        diagnosis: { kind: "tcp", detail: "connection refused" },
      }));
      await ui.state("connecting", { status: "connecting" });
      await ui.state("disconnected", { error: { ...sessionLost, stage: "connect", status: "connecting" } });
      await ui.page.evaluate(async () => {
        (await import("/src/sshModal.js")).openSshModal();
      });
      await ui.page.fill(".ssh-modal input", "dev@build-box");
      await ui.page.getByRole("button", { name: "Connect", exact: true }).click();
      const stages = ui.page.locator(".ssh-modal .connect-stages");
      await stages.waitFor({ timeout: 5000 });
      expect(await stages.locator(".connect-stage.failed").textContent()).toBe("Connecting");
    } finally {
      await ui.close();
    }
  }, T);

  // --- a workspace switch inside the backup debounce ------------------------------

  test("offline edits made just before a workspace switch stay backed up, and come back", async () => {
    const host = makeHost({ [F]: "v1\n" });
    const ui = await boot(host, { anchors: [ELSEWHERE] });
    try {
      await ui.state("connected");
      await ui.open(F);
      await ui.state("disconnected", { error: sessionLost });
      await ui.typeAtStart("offline ");
      await ui.switchTo("a2"); // well inside the backup debounce
      await ui.page.waitForTimeout(1000); // past it, and past the autosave's
      expect(ui.writes()).toEqual([]);
      expect((await ui.backup())?.text).toBe("offline v1\n");
      await ui.switchTo("a1");
      expect(await until(async () => (await ui.doc()) === "offline v1\n")).toBe(true);
      expect((await ui.backup())?.text).toBe("offline v1\n");
    } finally {
      await ui.close();
    }
  }, T);

  test("edits saved on a workspace switch are not later backed up stale, nor put back over the save", async () => {
    const host = makeHost({ [F]: "v1\n" });
    const ui = await boot(host, { anchors: [ELSEWHERE] });
    try {
      await ui.state("connected");
      await ui.open(F);
      await ui.typeAtStart("X");
      await ui.switchTo("a2"); // the switch saves; the backup timer is still pending
      expect(await until(() => host.files.get(F) === "Xv1\n")).toBe(true);
      await ui.page.waitForTimeout(1000); // past the backup debounce
      expect(await ui.backup()).toBeNull();
      await ui.switchTo("a1");
      expect(await until(async () => (await ui.doc()) === "Xv1\n")).toBe(true);
      await ui.page.waitForTimeout(1200); // past the autosave debounce
      expect(host.files.get(F)).toBe("Xv1\n");
      expect(ui.writes().length).toBe(1);
    } finally {
      await ui.close();
    }
  }, T);

  test("closing a tab inside the backup debounce keeps its latest offline edits", async () => {
    const host = makeHost({ [F]: "v1\n" });
    const ui = await boot(host);
    try {
      await ui.state("connected");
      await ui.open(F);
      await ui.state("disconnected", { error: sessionLost });
      await ui.typeAtStart("offline ");
      await ui.page.evaluate(async () => (await import("/src/editor.js")).closeActiveEditorTab());
      await ui.page.waitForTimeout(1000);
      expect(ui.writes()).toEqual([]);
      expect((await ui.backup())?.text).toBe("offline v1\n");
    } finally {
      await ui.close();
    }
  }, T);

  // --- the server directory ---------------------------------------------------------

  test("the server directory setting reaches the backend before the workspace connects, and again when it changes", async () => {
    const host = makeHost({ [F]: "v1\n" });
    const ui = await boot(host, {
      init: [(dir) => localStorage.setItem("termhut.ui.v1", JSON.stringify({ settings: { remoteServerDir: dir } })), "/opt/hut"],
    });
    try {
      const sent = () => ui.backend.callsOf("remote_settings");
      expect(await until(() => sent().length >= 1)).toBe(true);
      expect(sent()[0]).toEqual({ serverDir: "/opt/hut" });
      // Before any command that would open the workspace's session.
      const first = (pred) => ui.backend.calls.findIndex(pred);
      const settingsAt = first((c) => c.cmd === "remote_settings");
      const remoteAt = first((c) => c.args?.conn?.host === BOX.host);
      expect(remoteAt === -1 || settingsAt < remoteAt).toBe(true);
      await ui.page.evaluate(async () => (await import("/src/settings.js")).setSettings({ remoteServerDir: "~/tools/hut" }));
      expect(await until(() => sent().length === 2)).toBe(true);
      expect(sent()[1]).toEqual({ serverDir: "~/tools/hut" });
    } finally {
      await ui.close();
    }
  }, T);

  // --- the connect dialog during a first connect -------------------------------------

  /// Open the SSH dialog and connect to the ~/.ssh/config alias `box`, which
  /// the probe resolves to dev@build-box.lan:22. Resolves once the dialog has
  /// handed the new workspace back (`window.__sshResult`).
  async function connectToAlias(ui) {
    ui.backend.on("ssh_probe", () => ({
      user: "dev", hostname: "build-box.lan", port: 22, identities: ["~/.ssh/id_ed25519"], fromConfig: true,
      diagnosis: { kind: "ok", method: "publickey" },
    }));
    ui.backend.on("ssh_realpath", () => "/srv/app");
    await ui.page.evaluate(async () => {
      (await import("/src/sshModal.js")).openSshModal().then((v) => (window.__sshResult = v));
    });
    await ui.page.fill(".ssh-modal input", "box");
    await ui.page.getByRole("button", { name: "Connect", exact: true }).click();
    expect(await until(() => ui.page.evaluate(() => window.__sshResult !== undefined))).toBe(true);
    expect(await ui.page.evaluate(() => window.__sshResult)).toEqual({ host: "box", path: "/srv/app" });
  }

  /// The alias as the workspace carries it, and so as the backend reports it.
  const ALIAS = { host: "box" };
  const aliasState = async (ui, state, extra = {}) => {
    ui.backend.emit("remote://state", { conn: ALIAS, state, status: null, error: null, ...extra });
    await ui.page.waitForTimeout(50);
  };

  test("a first connect keeps the dialog up through the server's stages for the host as typed, until connected", async () => {
    const host = makeHost({ [F]: "v1\n" });
    const ui = await boot(host);
    try {
      await connectToAlias(ui);
      const modal = ui.page.locator(".ssh-modal");
      expect(await modal.count()).toBe(1); // the workspace exists; its server is still coming up
      await aliasState(ui, "connecting", { status: "connecting" });
      await aliasState(ui, "connecting", { status: "downloading_server" });
      const active = modal.locator(".connect-stage.active");
      await active.waitFor({ timeout: 5000 });
      expect(await active.textContent()).toBe("Downloading remote development server on host");
      await aliasState(ui, "connecting", { status: "handshaking" });
      await aliasState(ui, "connected");
      expect(await until(async () => (await modal.count()) === 0)).toBe(true);
    } finally {
      await ui.close();
    }
  }, T);

  test("a first connect that fails shows the failed stage and what went wrong in the dialog", async () => {
    const host = makeHost({ [F]: "v1\n" });
    const ui = await boot(host);
    try {
      await connectToAlias(ui);
      await aliasState(ui, "connecting", { status: "connecting" });
      await aliasState(ui, "connecting", { status: "starting_proxy" });
      await aliasState(ui, "disconnected", {
        error: {
          stage: "spawn", kind: "fixable", retryable: true, remedy: "reinstall_server", tried: [],
          detail: "exited with status 127", status: "starting_proxy",
        },
      });
      const modal = ui.page.locator(".ssh-modal");
      const failed = modal.locator(".connect-stage.failed");
      await failed.waitFor({ timeout: 5000 });
      expect(await failed.textContent()).toBe("Starting proxy");
      expect(await modal.textContent()).toContain(`Couldn't start ${await ui.page.title()}'s server on box`);
      expect(await modal.textContent()).toContain("exited with status 127");
      // It stays until the user closes it.
      await ui.page.waitForTimeout(500);
      expect(await modal.count()).toBe(1);
      await modal.getByRole("button", { name: "Close", exact: true }).click();
      expect(await until(async () => (await modal.count()) === 0)).toBe(true);
    } finally {
      await ui.close();
    }
  }, T);

  test("a connect the backend reports no stages for (the legacy SSH path) closes the dialog as before", async () => {
    const host = makeHost({ [F]: "v1\n" });
    const ui = await boot(host);
    try {
      await connectToAlias(ui);
      expect(await until(async () => (await ui.page.locator(".ssh-modal").count()) === 0, 8000)).toBe(true);
    } finally {
      await ui.close();
    }
  }, T);

  // --- restoring backups when a workspace opens ----------------------------------

  const LIB = `${ROOT}/lib.rs`;
  const GONE = `${ROOT}/gone.rs`;
  /// localStorage as a previous launch left it: main.rs in front of the
  /// workspace, and unsaved backups for `backups` ({ path: text }).
  const leftBehind = (backups) => [
    ({ root, file, entries }) => {
      localStorage.setItem("termhut.ui.v1", JSON.stringify({ editorFiles: { [root]: { file, cursor: 0 } } }));
      for (const [k, v] of entries) localStorage.setItem(k, JSON.stringify(v));
    },
    {
      root: ROOT,
      file: F,
      entries: Object.entries(backups).map(([path, text]) => [
        `termhut.remoteBackup.v1:dev@build-box:22\u0000${path}`,
        { conn: BOX, path, text, baseHash: h("old\n"), savedAt: 1 },
      ]),
    },
  ];

  test("restored buffers open behind the file the workspace had in front", async () => {
    const host = makeHost({ [F]: "v1\n", [LIB]: "old\n" });
    const ui = await boot(host, { init: leftBehind({ [LIB]: "lib edit\n" }) });
    try {
      // The fixture leaves no panel set, so the editor starts switched off —
      // and an engine that's off has no tabs in any panel (panels.js).
      await ui.showEditor();
      expect(await until(async () => (await ui.tabs()).length === 2)).toBe(true);
      await ui.page.waitForTimeout(300);
      const tabs = await ui.tabs();
      expect(tabs.find((t) => t.active)?.name).toBe("main.rs");
      expect(tabs.find((t) => t.name === "lib.rs")?.dirty).toBe(true);
      expect(await ui.doc()).toBe("v1\n");
      expect(ui.writes()).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a backup for a file the host no longer has can be discarded, and then stays gone", async () => {
    const host = makeHost({ [F]: "v1\n" });
    const ui = await boot(host, { init: leftBehind({ [GONE]: "orphan edit\n" }) });
    try {
      const card = ui.page.locator(".toast", { hasText: "gone.rs" }).filter({ has: ui.page.getByRole("button", { name: "Discard" }) });
      await card.waitFor({ timeout: 5000 });
      expect((await ui.backup(GONE))?.text).toBe("orphan edit\n"); // nothing dropped until the user says so
      await card.getByRole("button", { name: "Discard" }).click();
      expect(await until(async () => (await ui.backup(GONE)) === null)).toBe(true);
      expect(await until(async () => !(await ui.tabs()).some((t) => t.name === "gone.rs"))).toBe(true);
      await ui.showEditor(); // off in this fixture; see the test above
      expect(await until(async () => (await ui.tabs()).find((t) => t.active)?.name === "main.rs")).toBe(true);
    } finally {
      await ui.close();
    }
  }, T);

  // --- what the host's events leave alone ------------------------------------------

  test("a background refresh relists the tree in place, keeping the selection and a pending cut", async () => {
    const host = makeHost({ [F]: "v1\n" });
    const ui = await boot(host);
    try {
      let names = ["a.txt", "b.txt"];
      const listing = () => ({
        entries: names.map((name) => ({ name, isDir: false, size: 1, mtime: 0 })),
        capped: false,
        total: names.length,
      });
      ui.backend.on("fs_list", ({ path }) => (path === ROOT ? listing() : { entries: [], capped: false, total: 0 }));
      await ui.state("connected");
      await ui.page.evaluate(async () => (await import("/src/tree.js")).refreshTree());
      const row = ui.page.locator(`#tree-root .tree-item[data-path="${ROOT}/a.txt"]`);
      await row.waitFor();
      await row.click();
      await ui.page.keyboard.press("Meta+x");
      const marked = () => row.evaluate((r) => r.classList.contains("selected") && r.classList.contains("cut"));
      expect(await marked()).toBe(true);

      // The host dropped events while the link was down: the window re-reads.
      names = ["a.txt", "b.txt", "c.txt"];
      ui.backend.emit("remote://refresh", { conn: BOX });
      await ui.page.locator(`#tree-root .tree-item[data-path="${ROOT}/c.txt"]`).waitFor({ timeout: 3000 });
      expect(await marked()).toBe(true);
    } finally {
      await ui.close();
    }
  }, T);

  test("the open-file watch names this machine as its conn and keeps a local tab open in a host's workspace", async () => {
    // Saved output opens as a scratch file on this machine, pinned local
    // whatever workspace is in front (openTextInEditor).
    const SCRATCH = "/Users/me/.term-hut/scratch/build.log";
    const host = makeHost({ [F]: "v1\n", [SCRATCH]: "output\n" });
    const ui = await boot(host);
    try {
      ui.backend.on("scratch_write", () => SCRATCH);
      await ui.state("connected");
      await ui.open(F);
      await ui.page.evaluate(async () => (await import("/src/editor.js")).openTextInEditor("build", "log", "output\n"));
      const last = () => ui.backend.callsOf("fs_watch_files").at(-1);
      expect(await until(() => last()?.paths?.includes(SCRATCH))).toBe(true);
      expect(last()).toEqual({ paths: [SCRATCH], conn: null });
    } finally {
      await ui.close();
    }
  }, T);
});
