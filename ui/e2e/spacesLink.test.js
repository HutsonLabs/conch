// Open in term.hut from Spaces (ui/src/spacesLinkUi.js), driven on
// harness.js's fake backend: one sheet with the clone's place and folder
// already chosen, its one button, and the steps after it. On the iPad the
// clone goes onto a server — the server's key is redeemed with, git runs
// there, the folder becomes a project on it — and nothing asks "this
// machine" for anything; on a desktop "This Mac" is a place too, and the
// local flow is the one it always was.
//
// The link is handed to openFromSpaces as drain() hands it: the queue and
// the deep link itself are the backend's (src-tauri/src/spaces_link.rs).
// The pure parts are pinned in ui/test/spacesLink.test.js.
import { test, expect, describe } from "bun:test";
import { browserPath, playwright, openUi, workspaceReady } from "./harness.js";
import { bootIpad, STUDIO, BOX, LOCAL_ONLY } from "./mobileFixture.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const FORGE = "https://spaces.hutson.cloud/";
const RESP = {
  user: { id: 1, login: "homelab", full_name: "Homelab", email: "h@spaces.hutson.cloud" },
  repo: {
    owner: "HutsonLabs", name: "spaces", full_name: "HutsonLabs/spaces",
    clone_url: "https://spaces.hutson.cloud/HutsonLabs/spaces.git",
    ssh_url: "ssh://git@spaces.hutson.cloud:2222/HutsonLabs/spaces.git",
  },
  launch: { action: "open", ref: "main", path: null, line: null, fetch: null, branch: null },
  key: { id: 7, fingerprint: "SHA256:x", added: true },
  forge: { name: "Spaces", root_url: FORGE },
};
// The local flow's commands: never on a device with no local machine.
const LOCAL_SPACES = ["spaces_key", "spaces_redeem", "spaces_start_folder", "spaces_clone"];

const dir = (name) => ({ name, isDir: true, size: null, mtime: 0 });
const HOMES = { studio: "/Users/hutson", "build-box": "/home/dev" };
const LISTINGS = { "/Users/hutson": [dir("Desktop"), dir("code")], "/home/dev": [dir("projects"), dir("src")] };

/// The servers' side: their homes and listings, the redeem and the clone.
function servers(b, { failClone = 0 } = {}) {
  b.on("ssh_realpath", ({ conn }) => HOMES[conn.host]);
  b.on("fs_list", ({ path }) => {
    const entries = LISTINGS[path] ?? [];
    return { entries, capped: false, total: entries.length };
  });
  b.on("spaces_server_redeem", () => RESP);
  let fails = failClone;
  b.on("spaces_server_clone", ({ chosen }) => {
    if (fails-- > 0) throw "Permission denied (publickey).";
    return { root: `${chosen.replace(/^~/, "/home/dev")}/spaces`, dirty: false };
  });
}

/// Hand the page a link, as drain() does — once the app has booted into
/// `root`, as main.js starts the link listener only after initAnchors.
/// Doesn't wait for the panel, which resolves its own promise as it closes.
const link = async (ui, root, ticket = "t1") => {
  await workspaceReady(ui.page, root);
  await ui.page.evaluate(([forge, ticket]) => {
    import("/src/spacesLinkUi.js").then((m) => m.openFromSpaces({ forge, ticket }));
  }, [FORGE, ticket]);
};

const sheetUp = (ui) => ui.page.waitForSelector(".spaces-link .spaces-go:not([disabled])");
const text = (ui, sel) => ui.page.textContent(sel).then((t) => t.trim());
const asked = (ui) => new Set(ui.backend.calls.map((c) => c.cmd));

describe.skipIf(!ready)("Open in term.hut", () => {
  test("iPad: one sheet on the active project's server, Trust & Clone, and the clone is a project there", async () => {
    const ui = await bootIpad(pw, { extra: (b) => servers(b) });
    try {
      ui.connect(STUDIO);
      await link(ui, "/Users/hutson/code/term.hut");
      await sheetUp(ui);
      expect(await text(ui, ".spaces-link .modal-title")).toBe("Open from Spaces");
      expect(await text(ui, ".spaces-line")).toBe("Clone from spaces.hutson.cloud onto studio in ~/code");
      // The app's name, as the page carries it (index.html's <title>).
      expect(await text(ui, ".spaces-trust")).toBe(`${await ui.page.title()} will add studio's key to your account at spaces.hutson.cloud.`);
      expect(await text(ui, ".spaces-go")).toBe("Trust & Clone");
      // One sheet: no trust dialog of its own, no folder picker, Change… folded.
      expect(await ui.page.$$eval(".modal-overlay", (els) => els.length)).toBe(1);
      expect(await ui.page.$(".confirm-overlay")).toBeNull();
      expect(await ui.page.isVisible(".spaces-change-box")).toBe(false);
      expect(ui.backend.callsOf("spaces_server_redeem")).toEqual([]); // nothing spent before the button

      await ui.page.click(".spaces-go");
      await ui.page.waitForSelector(".spaces-link", { state: "detached" });
      // The server's own key, the ticket once, then git on that server.
      expect(ui.backend.callsOf("spaces_server_redeem")).toEqual([{ conn: STUDIO, forge: FORGE, ticket: "t1" }]);
      expect(ui.backend.callsOf("spaces_server_clone")).toEqual([
        { conn: STUDIO, chosen: "/Users/hutson/code", resp: RESP, keySent: true },
      ]);
      // Trusted, and a project on studio, active.
      const ops = ui.backend.applied ?? [];
      expect(ops.some((o) => o.op === "trustForge" && o.forge === FORGE)).toBe(true);
      const up = ops.find((o) => o.op === "upsert" && o.anchor.path === "/Users/hutson/code/spaces");
      expect(up?.anchor.connection).toEqual(STUDIO);
      expect(await ui.page.evaluate(() => import("/src/anchors.js").then((a) => [a.activePath(), a.activeConn()])))
        .toEqual(["/Users/hutson/code/spaces", STUDIO]);
      // Nothing about "this machine".
      const all = asked(ui);
      expect([...LOCAL_ONLY, ...LOCAL_SPACES].filter((c) => all.has(c))).toEqual([]);
      // Remembered for the forge's next link.
      expect(await ui.page.evaluate(() => [localStorage.getItem("hut.spaces.lastPlace"), localStorage.getItem("hut.spaces.lastFolder")]))
        .toEqual([JSON.stringify({ [FORGE]: "hutson@studio:0" }), JSON.stringify({ [`hutson@studio:0 ${FORGE}`]: "~/code" })]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("iPad: Change… lists the servers only, a typed folder on another is cloned into, and Retry never redeems twice", async () => {
    const ui = await bootIpad(pw, {
      extra: (b) => {
        servers(b, { failClone: 1 });
        // A forge trusted already, and two servers.
        b.on("anchors_load", () => ({
          rev: 1, anchors: [{ id: "p1", path: "/Users/hutson/code/term.hut", connection: STUDIO, lastUsed: 3 }],
          activeAnchorId: "p1", servers: [STUDIO, BOX], location: null, trustedForges: [FORGE],
        }));
      },
    });
    try {
      ui.connect(STUDIO);
      ui.connect(BOX);
      await link(ui, "/Users/hutson/code/term.hut", "t2");
      await sheetUp(ui);
      expect(await text(ui, ".spaces-go")).toBe("Clone");
      expect(await ui.page.isVisible(".spaces-trust")).toBe(false);
      await ui.page.click(".spaces-change");
      expect(await ui.page.$$eval(".spaces-place", (els) => els.map((e) => e.textContent.trim()))).toEqual(["studio", "build-box"]);
      await ui.page.click('.spaces-place[data-place="dev@build-box:2222"] input');
      await ui.page.waitForFunction(() => document.querySelector(".spaces-folder input").value === "~/src");
      expect(await text(ui, ".spaces-line")).toBe("Clone from spaces.hutson.cloud onto build-box in ~/src");
      await ui.page.fill(".spaces-folder input", "~/work/it's here");
      expect(await text(ui, ".spaces-line")).toBe("Clone from spaces.hutson.cloud onto build-box in ~/work/it's here");
      await ui.page.click(".spaces-go");
      // The clone fails once: its row, the server's words, Retry.
      await ui.page.waitForSelector('.connect-stage[data-step="clone"][data-state="failed"]');
      expect(await ui.page.textContent(".ssh-note-detail")).toBe("Permission denied (publickey).");
      expect(await text(ui, '.connect-stage[data-step="folder"]')).toBe(
        "Choosing a folder — /home/dev/work/it's here on dev@build-box:2222");
      expect(await text(ui, ".spaces-link .modal-title")).toBe("Opening HutsonLabs/spaces from Spaces");
      await ui.page.click(".spaces-link .modal-btn.primary:not(.spaces-go)");
      await ui.page.waitForSelector(".spaces-link", { state: "detached" });
      expect(ui.backend.callsOf("spaces_server_redeem")).toEqual([{ conn: BOX, forge: FORGE, ticket: "t2" }]);
      expect(ui.backend.callsOf("spaces_server_clone").map((c) => [c.conn, c.chosen])).toEqual([
        [BOX, "/home/dev/work/it's here"], [BOX, "/home/dev/work/it's here"],
      ]);
      expect(await ui.page.evaluate(() => import("/src/anchors.js").then((a) => [a.activePath(), a.activeConn()])))
        .toEqual(["/home/dev/work/it's here/spaces", BOX]);
      const all = asked(ui);
      expect(LOCAL_SPACES.filter((c) => all.has(c))).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("desktop: a local project makes this computer the place, and the clone is the local flow", async () => {
    const ui = await openUi(pw, (b) => {
      b.on("font_families", () => []);
      b.on("anchors_load", () => ({
        rev: 1, anchors: [{ id: "l1", path: "/Users/me/code/term.hut", lastUsed: 1 }], activeAnchorId: "l1",
        servers: [STUDIO], location: null, trustedForges: [FORGE],
      }));
      b.on("anchors_apply", ({ ops }) => {
        b.applied = [...(b.applied ?? []), ...ops];
        return null;
      });
      b.on("git_status", () => ({ branch: "main", dirty: false, op: null }));
      b.on("fs_list", () => ({ entries: [], capped: false, total: 0 }));
      b.on("spaces_start_folder", () => "/Users/me/code");
      b.on("spaces_key", () => ({ publicKey: "ssh-ed25519 AAAA me", device: "Hutson's MacBook" }));
      b.on("spaces_redeem", () => RESP);
      b.on("spaces_clone", ({ chosen }) => ({ root: `${chosen}/spaces`, dirty: false }));
    });
    ui.page.setDefaultTimeout(8000);
    try {
      await ui.page.waitForSelector("#titlebar");
      await link(ui, "/Users/me/code/term.hut", "t3");
      await sheetUp(ui);
      expect(await text(ui, ".spaces-line")).toMatch(/^Clone from spaces\.hutson\.cloud onto (This Mac|Local) in \/Users\/me\/code$/);
      await ui.page.click(".spaces-change");
      expect(await ui.page.$$eval(".spaces-place", (els) => els.map((e) => e.dataset.place))).toEqual(["local", "hutson@studio:0"]);
      await ui.page.click(".spaces-go");
      await ui.page.waitForSelector(".spaces-link", { state: "detached" });
      expect(ui.backend.callsOf("spaces_redeem")).toEqual([
        { forge: FORGE, ticket: "t3", publicKey: "ssh-ed25519 AAAA me", device: "Hutson's MacBook" },
      ]);
      expect(ui.backend.callsOf("spaces_clone")).toEqual([{ chosen: "/Users/me/code", resp: RESP, keySent: true }]);
      expect(ui.backend.callsOf("spaces_server_redeem")).toEqual([]);
      expect(await ui.page.evaluate(() => import("/src/anchors.js").then((a) => [a.activePath(), a.activeConn()])))
        .toEqual(["/Users/me/code/spaces", null]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
