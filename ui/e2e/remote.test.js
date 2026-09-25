// The remote workspace UI in a real browser engine (docs/plans/remote-server.md
// T5.7 offline editing, T8.2 the chip and the incident message: "Covered by
// bun test and Playwright"). The pure modules are pinned under ui/test; this
// suite pins the DOM wiring in editor.js, remoteUi.js, titlebar.js and
// sshModal.js that joins them — the store events, the save round trips and
// the buttons a user actually clicks.
//
// The backend is a fake (harness.js): one SSH workspace on build-box whose
// files live in a Map, with fs_read_text / fs_write_text answering the way
// hut-server does (a hash with every read, a base-hash check on every write,
// hut-core's `conflict: … (now <hex>)` refusal). Link state arrives as the
// backend's remote://state events, pushed by each test.
//
// Needs ui/e2e's `bun install` (playwright-core) and a Chromium in
// Playwright's cache; without either the suite is skipped, not failed.
import { test, expect, describe } from "bun:test";
import { createHash } from "node:crypto";
import { browserPath, openUi, playwright } from "./harness.js";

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

/// Boot the page on the build-box workspace with `host` behind it.
async function boot(host, { init } = {}) {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({
      anchors: [{ id: "a1", name: "app", path: ROOT, connection: BOX }],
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
    document.querySelector('#editor-pane [aria-selected="true"]')?.classList.contains("dirty") ?? null);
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
  await page.waitForFunction(() => document.getElementById("editor-host"));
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

  test("the incident card names the failure, and its buttons run the remedies", async () => {
    const host = makeHost({ [F]: "v1\n" });
    const ui = await boot(host);
    try {
      await ui.state("connected");
      const spawn = {
        stage: "spawn", kind: "fixable", retryable: true, remedy: "reinstall_server",
        tried: ["started ~/.hut_server/hut-server-26.9.3", "reinstalled"], detail: "exited with status 127", status: null,
      };
      await ui.state("disconnected", { error: spawn });
      const card = ui.page.locator(".remote-incident");
      await card.waitFor();
      expect(await card.locator(".ri-headline").textContent()).toBe("Couldn't start term.hut's server on build-box");
      expect(await card.locator(".ri-detail").textContent()).toBe("exited with status 127");
      expect(await card.locator(".ri-actions button").allTextContents())
        .toEqual(["Reinstall server", "Retry", "Open terminal on host", "Copy diagnostics"]);
      await card.getByText("Retry").click();
      expect(await until(() => ui.backend.callsOf("remote_remedy").length === 1)).toBe(true);
      expect(ui.backend.callsOf("remote_remedy")[0]).toEqual({ conn: BOX, remedy: "retry" });
      // The terminal needs only SSH: it opens with the server down, and never
      // goes through the backend's remedy.
      const spawnsBefore = ui.backend.callsOf("pty_spawn").length;
      await card.getByText("Open terminal on host").click();
      expect(await until(() => ui.backend.callsOf("pty_spawn").length > spawnsBefore)).toBe(true);
      expect(ui.backend.callsOf("remote_remedy").length).toBe(1);
      // Recovery takes the card down.
      await ui.state("connected");
      expect(await until(async () => (await card.count()) === 0)).toBe(true);
    } finally {
      await ui.close();
    }
  }, T);

  test("the workspace chip follows the link through a cut and back", async () => {
    const host = makeHost({ [F]: "v1\n" });
    const ui = await boot(host);
    try {
      const chip = () => ui.page.textContent("#status-conn");
      await ui.state("connecting", { status: "connecting" });
      expect(await chip()).toContain("Connecting");
      await ui.state("connected");
      expect(await chip()).toBe("ssh");
      await ui.state("reconnecting");
      expect(await chip()).toContain("Reconnecting");
      await ui.state("disconnected", { error: sessionLost });
      expect(await chip()).toContain("Disconnected");
      await ui.state("connected");
      expect(await chip()).toBe("ssh");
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
});
