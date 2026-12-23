// The iPhone's Add server sheet (ui/src/mobileServerSheet.js over
// mobileSheet.js; design/iphone/add-server.html A–D), on the fake backend with
// the iPhone world at 390×844 and the mockup's safe areas. Pinned: the large
// sheet; the form's full-width Connect at the bottom, off until the form is
// valid, and its errors in words; the four folded stages advancing as the
// connect reports, "Step x of 4"; the changed host key (C) and its one fix,
// which asks first; Ready (D) with the projects found; the probe loop's trust
// on first use and the password used once; 44pt targets, names, Reduce
// Motion, Reduce Transparency and contrast, dark and light.
//
// The pure parts are pinned in ui/test/addServerModel.test.js.
//
// HUT_MOCKUP_SHOTS=1 also writes A–D at 1x to .scratch/mockup-shots/
// (add-server-<letter>.app.png), to read beside the mockup's screens.
import { test, expect, describe } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { browserPath, playwright } from "./harness.js";
import { bootPhone, KEY } from "./mobileFixture.js";

const pw = await playwright();
const ready = !!pw && !!browserPath();
if (!ready) console.warn("ui/e2e: playwright-core or Chromium missing — skipping (run `bun install` in ui/e2e)");

const T = 60_000;
const SHOTS = process.env.HUT_MOCKUP_SHOTS === "1" ? join(import.meta.dir, "..", "..", ".scratch", "mockup-shots") : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const texts = (ui, sel) => ui.page.$$eval(sel, (els) => els.map((e) => e.textContent.trim()));

const LAB = { host: "lab.tail9c2.ts.net", user: "dev" };
const HOME = "/home/dev";
const probeOk = { user: "dev", hostname: LAB.host, port: 22, identities: ["~/.ssh/id_ed25519"], fromConfig: false,
  diagnosis: { kind: "ok", method: "publickey" } };
const probe = (diagnosis) => ({ ...probeOk, diagnosis });

/// lab's home: two repositories under ~/code and dotfiles at home.
const TREE = {
  [HOME]: [{ name: "code", isDir: true }, { name: "dotfiles", isDir: true }, { name: ".cache", isDir: true }],
  [`${HOME}/code`]: [{ name: "conch-server", isDir: true }, { name: "vtparse", isDir: true }],
};
const BRANCH = { [`${HOME}/code/conch-server`]: "main", [`${HOME}/code/vtparse`]: "perf/table", [`${HOME}/dotfiles`]: "main" };

/// The backend for a new server, lab: `probe(args)` answers ssh_probe; its
/// home, folders and repositories answer the rest.
function labBackend(b, { onProbe = () => probeOk, more = null } = {}) {
  b.on("ssh_probe", onProbe);
  b.on("ssh_realpath", () => HOME);
  b.on("fs_list", ({ path }) => ({ entries: TREE[path] ?? [], capped: false, total: (TREE[path] ?? []).length }));
  b.on("git_status", ({ path }) => (BRANCH[path] ? { branch: BRANCH[path], dirty: false, op: null } : null));
  b.on("host_facts", () => ({ os: "Linux", distro: "", shell: "/bin/bash" }));
  more?.(b);
}

/// Boot the phone with the mockup's insets and open Add server.
async function openSheet(opts = {}) {
  const ui = await bootPhone(pw, { world: "iphone", extra: (b) => labBackend(b, opts) });
  await ui.page.addStyleTag({ content: "html.mobile { --m-sat: 59px; --m-sab: 34px; }" });
  await ui.page.click("#m-tab-projects");
  await ui.page.click('.m-nav [aria-label="Add server"]');
  await ui.page.waitForSelector(".m-sheet.m-add-server[data-view=form]");
  await settled(ui);
  return ui;
}

const settled = (ui) => ui.page.waitForFunction(() => {
  const s = document.querySelector(".m-add-server");
  return s && !s.getAnimations({ subtree: true }).some((a) => a.playState === "running" && a.effect?.getTiming().iterations !== Infinity);
});

const sheetSel = ".m-sheet.m-add-server";
const view = (ui) => ui.page.getAttribute(sheetSel, "data-view");
const waitView = (ui, v) => ui.page.waitForSelector(`${sheetSel}[data-view=${v}]`);
const fill = async (ui, label, value) => ui.page.fill(`${sheetSel} input[aria-label="${label}"]`, value);
const connectBtn = (ui) => ui.page.locator(`${sheetSel} .m-as-foot button`, { hasText: "Connect" });
const state = (ui, conn, s, extra = {}) => ui.backend.emit("remote://state", { conn, state: s, ...extra });

/// Every visible control in the sheet: its name and hit box (or its
/// hit-slop's, .m-slop).
const controls = (ui) => ui.page.$$eval(
  `${sheetSel} :is(button, input, [role=radio])`,
  (els) => els.filter((e) => e.getClientRects().length && getComputedStyle(e).visibility !== "hidden" && e.getAttribute("aria-hidden") !== "true")
    .map((e) => {
      const r = e.getBoundingClientRect();
      const label = e.labels?.[0]?.textContent;
      return { name: (e.getAttribute("aria-label") || label || e.textContent).trim(), w: r.width, h: r.height, tag: e.tagName };
    }),
);

async function expectTargets(ui) {
  const all = await controls(ui);
  expect(all.length).toBeGreaterThan(0);
  for (const c of all) {
    expect([c.name, c.name.length > 0]).toEqual([c.name, true]);
    // Inputs fill their 52pt row; the row is the target.
    expect([c.name, c.h >= 44 || c.tag === "INPUT"]).toEqual([c.name, true]);
    expect([c.name, c.w >= 44]).toEqual([c.name, true]);
  }
}

/// The contrast of each element's text on what's behind it, from computed
/// colours (canvas-resolved, so color-mix and oklab work).
const contrasts = (ui, sel) => ui.page.$$eval(sel, (els) => {
  const cv = document.createElement("canvas");
  cv.width = cv.height = 1;
  const cx = cv.getContext("2d", { willReadFrequently: true });
  const rgba = (c) => {
    cx.clearRect(0, 0, 1, 1);
    cx.fillStyle = "#000";
    cx.fillStyle = c;
    cx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = cx.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const over = (top, under) => top.slice(0, 3).map((v, i) => v * top[3] + under[i] * (1 - top[3]));
  const bgOf = (e) => {
    const layers = [];
    for (let n = e; n; n = n.parentElement) {
      const c = rgba(getComputedStyle(n).backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 1) break;
    }
    let base = [0, 0, 0];
    if (!layers.length || layers.at(-1)[3] < 1) base = rgba(getComputedStyle(document.body).backgroundColor).slice(0, 3);
    for (const l of layers.reverse()) base = over(l, base);
    return base;
  };
  const lum = (c) => {
    const [r, g, b] = c.map((v) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  return els.filter((e) => e.getClientRects().length && e.textContent.trim()).map((e) => {
    const bg = bgOf(e);
    const fg = over(rgba(getComputedStyle(e).color), bg);
    const [x, y] = [lum(fg), lum(bg)].sort((a, b) => b - a);
    return { text: e.textContent.trim().slice(0, 40), ratio: (x + 0.05) / (y + 0.05) };
  });
});

async function expectContrast(ui, sel) {
  for (const c of await contrasts(ui, sel)) expect([c.text, c.ratio >= 4.5 || c.ratio]).toEqual([c.text, true]);
}

/// kit.css's `.light` palette as a theme (Q30's test-only light source).
const KIT_LIGHT = (() => {
  const kit = readFileSync(join(import.meta.dir, "..", "..", "design", "iphone", "kit.css"), "utf8");
  const at = kit.indexOf("\n.light {");
  const body = kit.slice(at, kit.indexOf("}", at));
  return Object.fromEntries([...body.matchAll(/--ctp-([a-z0-9]+):\s*hsl\(([\d.]+), ([\d.]+)%, ([\d.]+)%\)/g)]
    .map(([, k, h, s, l]) => [k, [Number(h), Number(s), Number(l)]]));
})();
const goLight = (ui) => ui.page.evaluate(async (palette) => {
  const t = await import("/src/themes.js");
  t.applyTheme(t.makeTheme({ id: "default-light", name: "Default (light)", appearance: "light", palette }));
}, KIT_LIGHT).then(() => sleep(500)); // the sheet's colour transition

const shot = async (ui, letter) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await settled(ui);
  await sleep(300);
  await ui.page.screenshot({ path: join(SHOTS, `add-server-${letter}.app.png`) });
};

/// Fill the form as add-server A draws it.
async function fillLab(ui) {
  await fill(ui, "Host", LAB.host);
  await fill(ui, "User", LAB.user);
}

/// Connect, then walk the connect's reports to connected.
async function connectThrough(ui, statuses = ["connecting", "authenticating", "probing", "downloading_server", "installing", "starting_proxy", "handshaking"]) {
  await connectBtn(ui).click();
  await waitView(ui, "stages");
  for (const s of statuses) await state(ui, LAB, "connecting", { status: s });
}

describe.skipIf(!ready)("iPhone Add server", () => {
  test("A: a large sheet; Connect full width at the bottom, off until the form is valid; errors in words under the row", async () => {
    const ui = await openSheet();
    try {
      const sheet = await ui.page.locator(sheetSel).boundingBox();
      expect(await ui.page.getAttribute(sheetSel, "data-detent")).toBe("large");
      expect(sheet.width).toBe(390);
      expect(await ui.page.getAttribute(sheetSel, "aria-label")).toBe("Add server");
      expect(await ui.page.textContent(`${sheetSel} .m-sheet-title`)).toBe("Add server");
      expect(await ui.page.getAttribute(`${sheetSel} .m-sheet-btn.x`, "aria-label")).toBe("Cancel");
      // The keyboard doesn't open by itself.
      expect(await ui.page.evaluate(() => document.activeElement?.tagName)).not.toBe("INPUT");

      const c = await connectBtn(ui).boundingBox();
      expect(c.width).toBe(390 - 40);
      expect(c.height).toBeGreaterThanOrEqual(50);
      expect(c.y + c.height).toBeGreaterThan(844 - 34 - 40); // the thumb zone, over the home indicator
      expect(await connectBtn(ui).isDisabled()).toBe(true);

      expect(await texts(ui, `${sheetSel} [data-field] > label`)).toEqual(["Host", "User", "Port", "Name"]);
      expect(await texts(ui, `${sheetSel} [role=radio] .m-as-title`)).toEqual(["iPhone's key", "Password, once"]);
      expect(await ui.page.getAttribute(`${sheetSel} [role=radio]:first-child`, "aria-checked")).toBe("true");
      expect(await ui.page.getAttribute(`${sheetSel} input[aria-label=Port]`, "inputmode")).toBe("numeric");
      expect(await ui.page.getAttribute(`${sheetSel} input[aria-label=Host]`, "type")).toBe("url");

      await fill(ui, "Host", "my box");
      expect(await texts(ui, `${sheetSel} .m-as-err:not([hidden])`)).toEqual(["A host has no spaces"]);
      expect(await ui.page.getAttribute(`${sheetSel} input[aria-label=Host]`, "aria-invalid")).toBe("true");
      expect(await connectBtn(ui).isDisabled()).toBe(true);
      await fill(ui, "Host", "dev@box.tail9c2.ts.net:99999");
      expect(await texts(ui, `${sheetSel} .m-as-err:not([hidden])`)).toEqual([]);
      await fill(ui, "Port", "99999");
      expect(await texts(ui, `${sheetSel} .m-as-err:not([hidden])`)).toEqual(["1–65535"]);
      await fill(ui, "Port", "");
      await fill(ui, "Host", LAB.host);
      await fill(ui, "User", LAB.user);
      expect(await texts(ui, `${sheetSel} .m-as-err:not([hidden])`)).toEqual([]);
      expect(await connectBtn(ui).isDisabled()).toBe(false);
      // The Name defaults to the host's first label.
      expect(await ui.page.getAttribute(`${sheetSel} input[aria-label=Name]`, "placeholder")).toBe("lab");

      // Password, once: Connect waits for the password.
      await ui.page.click(`${sheetSel} [role=radio]:has-text("Password")`);
      expect(await connectBtn(ui).isDisabled()).toBe(true);
      await ui.page.fill(`${sheetSel} input[type=password]`, "pw");
      expect(await connectBtn(ui).isDisabled()).toBe(false);
      await ui.page.click(`${sheetSel} [role=radio]:has-text("iPhone's key")`);
      // Back to the key: the password is dropped, not kept.
      expect(await ui.page.$eval(`${sheetSel} input[type=password]`, (i) => i.value)).toBe("");

      await expectTargets(ui);
      await expectContrast(ui, `${sheetSel} :is(.m-sheet-title, .m-as-row > label, .m-as-title, .m-as-meta, .m-as-foot-note, .m-as-section-head)`);
      await shot(ui, "A");

      // Typed into: × asks before throwing it away.
      await ui.page.click(`${sheetSel} .m-sheet-btn.x`);
      await ui.page.waitForSelector(".m-menu");
      expect(await texts(ui, ".m-menu-row")).toEqual(["Discard changes", "Keep editing"]);
      await ui.page.click(".m-menu-row:has-text('Discard changes')");
      await ui.page.waitForFunction(() => !document.querySelector(".m-add-server"));
      expect(ui.backend.callsOf("ssh_probe")).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("B → D: four stages advance with the connect's reports, Step x of 4, then Ready with the projects found", async () => {
    const ui = await openSheet();
    try {
      await fillLab(ui);
      await fill(ui, "Name", "lab");
      await connectThrough(ui, ["connecting", "authenticating", "probing", "downloading_server"]);
      await ui.page.waitForFunction(() => document.querySelector(".m-as-stage[data-stage=install]")?.dataset.state === "active");
      expect(await ui.page.textContent(`${sheetSel} .m-as-stages h3`)).toBe("Setting up lab");
      expect(await ui.page.textContent(`${sheetSel} .m-as-sub`)).toBe("Step 2 of 4 · the first time takes about 20 seconds");
      expect(await texts(ui, `${sheetSel} .m-as-stage b`)).toEqual([
        "Signed in over SSH", "Installing conch-server", "Starting conch-server", "Finding your projects",
      ]);
      expect(await ui.page.$$eval(`${sheetSel} .m-as-stage .m-glyph`, (g) => g.map((e) => e.className.replace("m-glyph lg ", ""))))
        .toEqual(["done", "working", "pending", "pending"]);
      expect(await ui.page.textContent(`${sheetSel} .m-as-who b`)).toContain("Connecting");
      expect(await ui.page.textContent(`${sheetSel} .m-as-who small`)).toBe("dev@lab.tail9c2.ts.net");
      expect(await ui.page.getAttribute(`${sheetSel} .m-as-stages`, "aria-live")).toBe("polite");
      // Cancel is the only control while it works; × is hidden.
      expect(await texts(ui, `${sheetSel} .m-as-foot button`)).toEqual(["Cancel"]);
      expect(await ui.page.isVisible(`${sheetSel} .m-sheet-btn.x`)).toBe(false);
      expect(ui.backend.applied).toContainEqual({ op: "upsertServer", server: LAB });
      expect(ui.backend.applied).toContainEqual({ op: "nameServer", server: LAB, name: "lab" });
      // The name goes to the anchors doc, not the descriptor or localStorage.
      expect(await ui.page.evaluate(() => localStorage.getItem("hut.mobile.serverNames"))).toBeNull();
      await expectTargets(ui);
      await expectContrast(ui, `${sheetSel} :is(.m-as-stage b, .m-as-stage small, .m-as-sub, .m-as-stages h3, .m-as-who small)`);
      await shot(ui, "B");

      // Reduce Motion: the working ring stands still.
      await ui.page.emulateMedia({ reducedMotion: "reduce" });
      expect(await ui.page.$eval(`${sheetSel} .m-glyph.working`, (g) => getComputedStyle(g, "::before").animationName)).toBe("none");
      await ui.page.emulateMedia({ reducedMotion: "no-preference" });
      // Reduce Transparency: the glass Cancel turns solid, with a border.
      await ui.page.evaluate(() => document.documentElement.setAttribute("data-glass", "solid"));
      const solid = await ui.page.$eval(`${sheetSel} .m-as-btn.glass`, (b) => {
        const cs = getComputedStyle(b);
        return { filter: cs.backdropFilter, border: cs.borderTopWidth };
      });
      expect(solid).toEqual({ filter: "none", border: "1px" });
      await ui.page.evaluate(() => document.documentElement.removeAttribute("data-glass"));

      for (const s of ["installing", "starting_proxy"]) await state(ui, LAB, "connecting", { status: s });
      await ui.page.waitForFunction(() => document.querySelector(".m-as-sub")?.textContent.startsWith("Step 3 of 4"));
      expect(await texts(ui, `${sheetSel} .m-as-stage b`)).toEqual([
        "Signed in over SSH", "Installed conch-server", "Starting conch-server", "Finding your projects",
      ]);
      await state(ui, LAB, "connecting", { status: "handshaking" });
      await state(ui, LAB, "connected");

      await waitView(ui, "ready");
      expect(await ui.page.getAttribute(sheetSel, "aria-label")).toBe("lab is ready");
      expect(await ui.page.textContent(`${sheetSel} .m-as-hero h3`)).toBe("lab is ready");
      expect(await ui.page.textContent(`${sheetSel} .m-as-hero p`)).toMatch(/^Set up with iPhone's key in \d+ s\. Next time it takes under a second\.$/);
      expect(await texts(ui, `${sheetSel} .m-as-kv .m-as-val`)).toEqual(["dev@lab.tail9c2.ts.net", "conch-server · Linux"]);
      expect(await texts(ui, `${sheetSel} .m-as-section-head`)).toEqual(["Found 3 projects"]);
      expect(await texts(ui, `${sheetSel} .m-as-project .m-as-title`)).toEqual(["conch-server", "vtparse", "dotfiles"]);
      expect(await texts(ui, `${sheetSel} .m-as-project .m-as-meta`)).toEqual([
        "~/code/conch-server · main", "~/code/vtparse · perf/table", "~/dotfiles · main",
      ]);
      // "They're already in Projects too": filed under lab in one save, none
      // of them opened (no project made active).
      const found = [`${HOME}/code/conch-server`, `${HOME}/code/vtparse`, `${HOME}/dotfiles`];
      const saves = () => ui.backend.callsOf("anchors_apply").map((a) => a.ops.filter((o) => o.op === "upsert" && o.anchor.connection?.host === LAB.host))
        .filter((ops) => ops.length);
      const until = Date.now() + 3000;
      while (!saves().length && Date.now() < until) await sleep(50);
      expect(saves().map((ops) => ops.map((o) => [o.anchor.path, o.anchor.connection]))).toEqual([found.map((p) => [p, LAB])]);
      expect((ui.backend.applied ?? []).filter((o) => o.op === "setActive")).toEqual([]);
      expect(await ui.page.evaluate(async (host) => {
        const a = await import("/src/anchors.js");
        return [a.activeAnchor()?.id ?? null, a.allAnchors().filter((x) => x.connection?.host === host).map((x) => x.path)];
      }, LAB.host)).toEqual([null, found]);
      expect(await texts(ui, `${sheetSel} .m-as-foot button`)).toEqual(["Open lab"]);
      expect(await ui.page.getAttribute(`${sheetSel} .m-sheet-btn.done-glass`, "aria-label")).toBe("Done");
      expect(await ui.page.isVisible(`${sheetSel} .m-sheet-btn.x`)).toBe(false);
      await expectTargets(ui);
      await expectContrast(ui, `${sheetSel} :is(.m-as-hero h3, .m-as-hero p, .m-as-kv span, .m-as-project .m-as-title, .m-as-project .m-as-meta, .m-as-section-head)`);
      await shot(ui, "D");

      // Light (Q30's source): the same words still read.
      await goLight(ui);
      await expectContrast(ui, `${sheetSel} :is(.m-as-hero h3, .m-as-hero p, .m-as-kv span, .m-as-project .m-as-title, .m-as-project .m-as-meta, .m-as-section-head)`);

      // It doesn't close on its own; ✓ closes it.
      await sleep(300);
      expect(await view(ui)).toBe("ready");
      await ui.page.click(`${sheetSel} .m-sheet-btn.done-glass`);
      await ui.page.waitForFunction(() => !document.querySelector(".m-add-server"));
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("an install that wasn't needed stays a row: Already installed; Open <name> closes the sheet onto its projects", async () => {
    const ui = await openSheet();
    try {
      await fillLab(ui);
      await connectThrough(ui, ["connecting", "authenticating", "probing", "starting_proxy"]);
      await ui.page.waitForFunction(() => document.querySelector(".m-as-sub")?.textContent.startsWith("Step 3 of 4"));
      expect(await texts(ui, `${sheetSel} .m-as-stage b`)).toEqual([
        "Signed in over SSH", "Already installed", "Starting conch-server", "Finding your projects",
      ]);
      await state(ui, LAB, "connected");
      await waitView(ui, "ready");
      expect(await ui.page.textContent(`${sheetSel} .m-as-hero p`)).toMatch(/^Connected with iPhone's key in \d+ s\.$/);
      await ui.page.click(`${sheetSel} .m-as-foot button:has-text("Open lab")`);
      await ui.page.waitForFunction(() => !document.querySelector(".m-add-server"));
      // Its projects: the Projects tab at its root (no route pushed), not the server's page.
      await sleep(300);
      const nav = await ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nav")));
      expect([nav.tab, nav.route]).toEqual(["projects", null]);
      expect(await ui.page.evaluate(() => [document.body.dataset.mtab, document.body.dataset.mview])).toEqual(["projects", "projects"]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Ready: a project found opens that project — its Sessions pushed, the sheet closed — not the server's page", async () => {
    const ui = await openSheet();
    try {
      await fillLab(ui);
      await connectThrough(ui, ["connecting", "authenticating", "probing", "starting_proxy"]);
      await state(ui, LAB, "connected");
      await waitView(ui, "ready");
      await ui.page.waitForSelector(`${sheetSel} .m-as-project`);
      await ui.page.click(`${sheetSel} .m-as-project:has-text("vtparse")`);
      await ui.page.waitForFunction(() => !document.querySelector(".m-add-server"));
      await ui.page.waitForFunction(() => JSON.parse(localStorage.getItem("hut.mobile.nav")).route?.view === "project");
      const route = (await ui.page.evaluate(() => JSON.parse(localStorage.getItem("hut.mobile.nav")))).route;
      const id = await ui.page.evaluate(async ([host, path]) => (await import("/src/anchors.js")).allAnchors()
        .find((a) => a.connection?.host === host && a.path === path)?.id ?? null, [LAB.host, `${HOME}/code/vtparse`]);
      expect(id).not.toBe(null);
      expect(route).toMatchObject({ view: "project", id, seg: "sessions" });
      expect(await ui.page.evaluate(() => document.body.dataset.mview)).not.toBe("settingsServer");
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("a failed connect marks its stage, says why, and offers Try again", async () => {
    const ui = await openSheet();
    try {
      await fillLab(ui);
      await connectThrough(ui, ["connecting", "authenticating", "probing", "starting_proxy"]);
      await state(ui, LAB, "disconnected", {
        error: { stage: "spawn", status: "starting_proxy", kind: "transient", retryable: true, remedy: "retry", detail: "conch-server exited" },
      });
      await ui.page.waitForSelector(`${sheetSel} .m-as-stage[data-state=failed]`);
      expect(await ui.page.getAttribute(`${sheetSel} .m-as-stage[data-state=failed]`, "data-stage")).toBe("start");
      expect(await ui.page.isVisible(`${sheetSel} .m-as-fail[role=alert]`)).toBe(true);
      expect(await texts(ui, `${sheetSel} .m-as-foot button`)).toEqual(["Try again", "Close"]);
      await ui.page.click(`${sheetSel} .m-as-foot button:has-text("Try again")`);
      await sleep(100);
      expect(ui.backend.callsOf("remote_remedy")).toContainEqual({ conn: LAB, remedy: "retry" });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("C: a changed host key is named, both prints shown, the check copyable; its one fix asks first", async () => {
    const ui = await openSheet({ onProbe: () => probe({ kind: "hostKeyChanged", fingerprint: "SHA256:wP2v8Hn3kXc7f1JzRa" }) });
    try {
      await fill(ui, "Host", "hutson@pi2.tail9c2.ts.net");
      await connectBtn(ui).click();
      await waitView(ui, "hostkey");
      expect(await ui.page.getAttribute(sheetSel, "aria-label")).toBe("Add server, not connected: pi2's host key has changed");
      expect(await ui.page.textContent(`${sheetSel} .m-as-who b`)).toContain("Not connected");
      expect(await ui.page.$eval(`${sheetSel} .m-as-who .m-glyph`, (g) => g.classList.contains("error"))).toBe(true);
      const alert = `${sheetSel} .m-as-fail[role=alert]`;
      expect(await ui.page.textContent(`${alert} h3`)).toBe("pi2's host key has changedStopped before signing in");
      expect(await ui.page.textContent(`${alert} p`)).toContain("intercepted connection");
      expect(await texts(ui, `${alert} .m-as-fps code`)).toEqual(["SHA256:wP2v8Hn3kXc7f1JzRa"]);
      expect(await ui.page.textContent(`${alert} .m-as-cmd span`)).toBe("ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub");
      expect(await ui.page.getAttribute(`${alert} .m-as-copy`, "aria-label")).toBe("Copy command");
      // No trust button: one fix, destructive, and Not now.
      expect(await texts(ui, `${sheetSel} [data-fix]`)).toEqual(["Remove the old key…"]);
      expect(await texts(ui, `${sheetSel} .m-as-foot button`)).toEqual(["Remove the old key…", "Not now"]);
      expect(await ui.page.$eval(`${sheetSel} [data-fix=forgetHostKey]`, (b) => b.classList.contains("danger"))).toBe(true);
      expect(await ui.page.isVisible(`${sheetSel} .m-sheet-btn.x`)).toBe(true);
      await expectTargets(ui);
      await expectContrast(ui, `${sheetSel} :is(.m-as-fail h3, .m-as-fail h3 small, .m-as-fail p, .m-as-fps span, .m-as-fps code, .m-as-check b, .m-as-cmd span, [data-fix], .m-as-alt)`);
      await shot(ui, "C");

      // It asks first; backing out removes nothing.
      await ui.page.click(`${sheetSel} [data-fix=forgetHostKey]`);
      await ui.page.waitForSelector(".m-menu");
      expect(await ui.page.getAttribute(".m-menu", "aria-label")).toBe("Remove the saved key for lab.tail9c2.ts.net?");
      expect(await texts(ui, ".m-menu-row .txt")).toEqual([
        "Remove the old keyOnly once you've checked the new fingerprint on the server itself.", "Cancel",
      ]);
      await ui.page.click(".m-menu-row:has-text('Cancel')");
      await sleep(100);
      expect(ui.backend.callsOf("ssh_forget_host_key")).toEqual([]);
      expect(ui.backend.callsOf("ssh_probe").every((c) => c.trustHostKey === false)).toBe(true);

      // Confirmed: the old key goes, and it probes again.
      await ui.page.click(`${sheetSel} [data-fix=forgetHostKey]`);
      await ui.page.click(".m-menu-row:has-text('Remove the old key')");
      await ui.page.waitForFunction(() => document.querySelector(".m-add-server")?.dataset.view === "hostkey");
      await sleep(100);
      expect(ui.backend.callsOf("ssh_forget_host_key")).toEqual([{ hostname: LAB.host, port: 22 }]);
      expect(ui.backend.callsOf("ssh_probe").length).toBe(2);
      // Light: the failure still reads.
      await goLight(ui);
      await expectContrast(ui, `${sheetSel} :is(.m-as-fail h3, .m-as-fail h3 small, .m-as-fail p, .m-as-fps span, .m-as-fps code, .m-as-check b, [data-fix], .m-as-alt)`);
      // Not now leaves without saving anything.
      await ui.page.click(`${sheetSel} .m-as-alt:has-text("Not now")`);
      await ui.page.waitForFunction(() => !document.querySelector(".m-add-server"));
      expect((ui.backend.applied ?? []).filter((o) => o.op === "upsertServer")).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("an unknown host key is trusted only on a tap; nothing is saved before it connects", async () => {
    const ui = await openSheet({
      onProbe: ({ trustHostKey }) => (trustHostKey ? probeOk : probe({ kind: "hostKeyUnknown", fingerprint: "SHA256:abcdEFGH" })),
    });
    try {
      await fill(ui, "Host", "dev@lab.tail9c2.ts.net:2200");
      await connectBtn(ui).click();
      await waitView(ui, "problem");
      expect(await ui.page.textContent(`${sheetSel} .m-as-fail p`)).toContain("SHA256:abcdEFGH");
      expect(ui.backend.callsOf("ssh_probe")).toEqual([{ conn: { host: LAB.host, user: "dev", port: 2200 }, trustHostKey: false }]);
      expect(ui.backend.applied ?? []).not.toContainEqual(expect.objectContaining({ op: "upsertServer" }));
      expect(await texts(ui, `${sheetSel} .m-as-foot button`)).toEqual(["Trust and connect", "Edit details"]);
      await expectTargets(ui);
      await ui.page.click(`${sheetSel} [data-fix=trust]`);
      await waitView(ui, "stages");
      expect(ui.backend.callsOf("ssh_probe").at(-1).trustHostKey).toBe(true);
      await sleep(100);
      expect(ui.backend.applied).toContainEqual({ op: "upsertServer", server: { host: LAB.host, user: "dev", port: 2200 } });
      expect(ui.backend.callsOf("ssh_realpath")).toContainEqual({ conn: { host: LAB.host, user: "dev", port: 2200 }, path: "~" });
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);

  test("Password, once: the device key is installed with it, and it goes nowhere else", async () => {
    let installed = false;
    const ui = await openSheet({
      onProbe: () => (installed ? probeOk : probe({ kind: "authRejected", tried: ["~/.ssh/id_ed25519"], offersPassword: true })),
      more: (b) => b.on("ssh_install_key", () => {
        installed = true;
        return null;
      }),
    });
    try {
      await fillLab(ui);
      await ui.page.click(`${sheetSel} [role=radio]:has-text("Password")`);
      await ui.page.fill(`${sheetSel} input[type=password]`, "hunter2");
      await connectBtn(ui).click();
      await waitView(ui, "stages");
      await ui.page.waitForFunction(() => document.querySelector(".m-as-stage")?.dataset.state === "done");
      expect(ui.backend.callsOf("ssh_install_key")).toEqual([{ conn: LAB, password: "hunter2", pubkey: KEY }]);
      expect(ui.backend.callsOf("ssh_pubkey")[0]).toEqual({ path: "~/.ssh/id_ed25519" });
      expect(await ui.page.evaluate(() => JSON.stringify(localStorage))).not.toContain("hunter2");
      const others = ui.backend.calls.filter((c) => c.cmd !== "ssh_install_key");
      expect(JSON.stringify(others)).not.toContain("hunter2");
      expect(await ui.page.$$eval("input[type=password]", (els) => els.map((e) => e.value).filter(Boolean))).toEqual([]);
      expect(ui.errors).toEqual([]);
    } finally {
      await ui.close();
    }
  }, T);
});
