// A workspace on another machine is presented as a remote server, the way
// Zed presents it ("Remote Projects", "Connect to a server"); SSH is only
// how term.hut gets there (owner request 2026-09-26). This suite pins the
// surfaces a user reads in a real browser engine: the titlebar's server
// button and the project folder's tooltip, the server menu's row for it and
// its "+ Connect a server…", the connect dialog's titles and the
// line that names SSH as the method, and the tree's delete confirmation. The wording rules for
// the rest of ui/src are pinned by ui/test/remoteNaming.test.js.
//
// The backend is harness.js's fake: one workspace on build-box, no daemon,
// nothing of the user's real ~/.ssh touched. Nothing is ever deleted: every
// confirmation is cancelled, and the suite checks that fs_trash never ran.
//
// Needs ui/e2e's `bun install` (playwright-core) and a Chromium in
// Playwright's cache; without either the suite is skipped, not failed.
import { test, expect, describe } from "bun:test";
import { browserPath, openUi, playwright } from "./harness.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;

const BOX = { host: "build-box", user: "dev", port: 22 };
const ROOT = "/srv/app";
const ANCHOR = { id: "a1", name: "app", path: ROOT, connection: BOX };

/// The one line the connect dialog uses to say how it connects.
const METHOD_LINE = "Connects over SSH using your ~/.ssh keys and config";

/// Boot the page on the build-box workspace, its root listing `names`.
async function boot(names = []) {
  const ui = await openUi(pw, (b) => {
    b.on("font_families", () => []);
    b.on("anchors_load", () => ({ anchors: [ANCHOR], activeAnchorId: "a1", rev: 1 }));
    b.on("fs_list", ({ path }) => ({
      entries: path === ROOT ? names.map((name) => ({ name, isDir: false, size: 1, mtime: 0 })) : [],
      capped: false,
      total: path === ROOT ? names.length : 0,
    }));
  });
  await ui.page.waitForFunction(() => document.querySelector("#path-menu .anchor-chip"));
  ui.state = async (state, extra = {}) => {
    ui.backend.emit("remote://state", { conn: BOX, state, status: null, error: null, ...extra });
    await ui.page.waitForTimeout(50);
  };
  return ui;
}

describe.skipIf(!ready)("a remote workspace is named a remote server", () => {
  test("the titlebar names the server, and the folder's tooltip names the remote server", async () => {
    const ui = await boot();
    try {
      const server = ui.page.locator("#status-server");
      await server.waitFor({ state: "visible" });
      expect(await ui.page.textContent("#status-server-host")).toBe("build-box");
      expect(await server.getAttribute("title")).toContain("Remote server dev@build-box:22");
      expect(await ui.page.getAttribute("#status-path", "title"))
        .toBe(`Project folder on remote server dev@build-box:22\n${ROOT}`);
      expect(await ui.page.textContent("#status-path-text")).toBe("app");
      await ui.state("connected");
      expect(await server.getAttribute("data-tone")).toBe("ok");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("the server menu lists the server and offers + Connect a server…; the project menu opens folders on it", async () => {
    const ui = await boot();
    try {
      await ui.page.click("#status-server");
      const row = ui.page.locator('#server-menu .loc-row[data-location="dev@build-box:22"]');
      expect(await row.locator(".loc-name").textContent()).toBe("build-box");
      const items = await ui.page.locator('#server-menu [role="menuitem"]').allTextContents();
      expect(items).toContain("+ Connect a server…");
      expect(items).not.toContain("+ Remote project");
      const buttons = await ui.page.locator("#path-menu .anchor-add").allTextContents();
      expect(buttons).toEqual(["+ Open folder on build-box…"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a new connection's dialog is Connect to a remote server, and says it connects over SSH", async () => {
    const ui = await boot();
    try {
      await ui.page.evaluate(async () => {
        (await import("/src/sshModal.js")).openSshModal();
      });
      const modal = ui.page.locator(".ssh-modal");
      await modal.waitFor();
      expect(await modal.locator(".modal-title").textContent()).toBe("Connect to a remote server");
      expect(await modal.textContent()).toContain(METHOD_LINE);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("an existing workspace's dialog is Remote server connection, with the same method line", async () => {
    const ui = await boot();
    try {
      await ui.page.evaluate(async (anchor) => {
        (await import("/src/sshModal.js")).openSshModal({ anchor });
      }, ANCHOR);
      const modal = ui.page.locator(".ssh-modal");
      await modal.waitFor();
      expect(await modal.locator(".modal-title").textContent()).toBe("Remote server connection");
      expect(await modal.textContent()).toContain(METHOD_LINE);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("deleting on a remote server names the remote server in the title and says there's no Trash, for one item and for several", async () => {
    const ui = await boot(["a.txt", "b.txt"]);
    try {
      await ui.state("connected");
      await ui.page.evaluate(async () => (await import("/src/tree.js")).refreshTree());
      const row = (name) => ui.page.locator(`#tree-root .tree-item[data-path="${ROOT}/${name}"]`);
      const confirm = ui.page.locator(".confirm-overlay");
      await row("a.txt").waitFor();

      await row("a.txt").click();
      await ui.page.keyboard.press("Meta+Backspace");
      await confirm.waitFor();
      expect(await confirm.locator(".modal-title").textContent())
        .toBe("Delete file “a.txt” on the remote server?");
      expect(await confirm.locator(".confirm-body").textContent())
        .toBe("There's no Trash on a remote server — this deletes it outright.");
      await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
      await confirm.waitFor({ state: "detached" });

      await row("b.txt").click({ modifiers: ["Meta"] });
      await ui.page.keyboard.press("Meta+Backspace");
      await confirm.waitFor();
      expect(await confirm.locator(".modal-title").textContent())
        .toBe("Delete 2 items on the remote server?");
      expect(await confirm.locator(".confirm-body").textContent())
        .toBe("There's no Trash on a remote server — this deletes them outright.");
      await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
      await confirm.waitFor({ state: "detached" });

      expect(ui.backend.callsOf("fs_trash")).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
