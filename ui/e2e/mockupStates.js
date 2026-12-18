// How to put the app in each iPhone mockup screen's state, for the side by
// side shots (bun ui/e2e/mockupShots.js; design/plans/iphone-redesign.md §5
// step 7). One entry per page and letter (`session F` is session.html's
// figure titled "F"); `_` is the page's default, merged under each letter's.
//
// The screen slices own their page's entries: a slice that builds a screen
// fixes its letters here (the route, the steps to the state) as it goes.
// Until then a letter shows whatever the app shows there.
//
// What the mockup draws on its `.phone` is read from the mockup itself and
// needs no entry: `.light` → appearance "light", `.land` → landscape,
// `.rt` → glass "solid", `.rm` → reducedMotion, `.ic` → contrast "more",
// `.ax3` / `.ax` → ax "AX3" / "AX1", a `.kbd` inside → keyboard (its
// height). An entry's own fields win over those.
//
// An entry's fields (all optional):
//   nav            { tab, route } — mobileNav.js saveNav's v2 form, seeded as
//                  the place the app reopens on (mobileStore "hut.mobile.nav")
//   worldOpts      iphoneWorld() options (bootPhone's worldOpts)
//   doc            an anchors doc override (bootPhone's doc), e.g. no servers
//   appearance     "light" | "dark" (a11yChecks.js setAppearance)
//   landscape      true: 844×390, 59pt ears, no status bar, 21pt home strip
//   glass          "solid": Reduce Transparency (html[data-glass])
//   contrast       "more": Increase Contrast (html[data-contrast], the media)
//   reducedMotion  true: prefers-reduced-motion: reduce
//   ax             "AX1".."AX5": html[data-ax] (A11Y1 sets it from the
//                  content size on a device)
//   keyboard       false, or the iOS keyboard's height in pt: a stand-in
//                  docked as mobileShots.js does (--m-kb, body[data-mkb])
//   steps          async ({ ui, page, sleep }) => …: taps, typing, scrolling,
//                  terminal output (ui.out) after boot, before the shot
//   settle         ms to wait before the shot (default 900)

import * as world from "./iphoneWorld.js";

/// The mockup pages, in the design index's order.
export const PAGES = ["now", "projects", "project", "session", "review", "search", "settings", "add-server", "states", "accessibility"];

// N2's routes: a project, session or review sits on Projects (mobileNav.js
// tabOf). The ids follow iphoneWorld.js; a slice corrects them to what its
// screen keys on.
const PROJECT = (seg = "sessions") => ({ tab: "projects", route: { view: "project", id: "termhut", seg } });
// A session's route is its ref, `<server key>/<project id>/term:<tab id>`
// (mobileRouter.js sessionRef): a project's first shell is term:tab1.
const SESSION = (project = "termhut", conn = "hutson@studio:0", tab = "term:tab1") => ({
  tab: "projects",
  route: { view: "session", id: `${project}/${tab}`, ref: `${conn}/${project}/${tab}` },
});
// A review's target is the agent's card id (agentStore.js): the done
// term.hut agent is a claude in a pane on studio (iphoneWorld.js), so its
// card is `<server key>|<holder>` (agentSessions.js sessionCards).
export const REVIEW_TARGET = "hutson@studio:0|hut_sh_termhutdone";
/// The id the review attributes its turns to: that pane's Claude session as
/// agentModel.js reviewTarget names it (`claude:<sessionId>`, the session
/// iphoneWorld.js claude_state reports for it).
export const REVIEW_AGENT_ID = "claude:termhut-done-session";
const REVIEW = { tab: "projects", route: { view: "review", target: REVIEW_TARGET } };

/// Review A, A′'s host: what the done term.hut agent on keyrow-dock changed,
/// answered as the commands the review reads (git_review_base, git_log,
/// git_show, git_file_diff, history_list) from iphoneWorld.js REVIEW — its
/// three commits, their files' counts, its turns (turn 3 said REVIEW's
/// summary), and keyRow.js, saved in the editor while it ran and left
/// uncommitted. Shared with ui/e2e/mobileReview.test.js.
export function scriptReview(backend) {
  const { REVIEW: R, reviewPath, unifiedDiff } = world;
  const now = Date.now();
  const T0 = now - 40 * 60_000; // the agent's first version
  const hash = (short) => short.padEnd(40, "0");
  const mins = (ago) => Number(String(ago).replace(/\D/g, "")) || 0;
  const other = { ...R.notMine[0], ts: T0 + 10 * 60_000 };
  // A file's diff with exactly its counts: its drawn hunks, then a hunk of
  // the lines the mockup leaves out.
  const diffOf = (f) => {
    const drawn = unifiedDiff(f);
    const body = drawn.split("\n").filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---) /.test(l));
    const add = Math.max(0, f.added - body.filter((l) => l[0] === "+").length);
    const del = Math.max(0, f.deleted - body.filter((l) => l[0] === "-").length);
    if (!add && !del) return drawn;
    const at = 900;
    const pad = `@@ -${at},${del} +${at},${add} @@\n` +
      [...Array.from({ length: del }, (_, i) => `-// before ${i + 1}`), ...Array.from({ length: add }, (_, i) => `+// after ${i + 1}`)].join("\n") + "\n";
    return f.newFile && !drawn.includes("@@") ? drawn + `@@ -0,0 +1,${add} @@\n` + Array.from({ length: add }, (_, i) => `+// line ${i + 1}`).join("\n") + "\n" : drawn + pad;
  };
  const otherDiff = `diff --git a/${reviewPath(other)} b/${reviewPath(other)}\n--- a/${reviewPath(other)}\n+++ b/${reviewPath(other)}\n` +
    `@@ -40,4 +40,4 @@\n const KEYS = [\n-  "esc", "tab",\n-  "ctrl",\n+  "esc", "tab", "ctrl",\n+  "alt",\n ];\n`;
  const summaries = { 1: "Find where the key row places itself", 2: "Wait for the visual viewport before moving the row", 3: R.summary };
  backend.on("git_review_base", () => ({
    files: [{ path: reviewPath(other), status: "modified", mtime: other.ts, btime: null }],
    capped: false, branch: R.branch, head_oid: hash(R.commits.at(-1).hash), vcs: "git",
  }));
  backend.on("git_log", () => [...R.commits].reverse().map((c) => ({
    hash: hash(c.hash), shortHash: c.hash, author: "claude", email: "", date: Math.floor((now - mins(c.ago) * 60_000) / 1000), subject: c.subject, refs: [],
  })));
  backend.on("git_show", ({ hash: h, file }) => {
    const c = R.commits.find((x) => hash(x.hash) === h);
    const files = R.files.filter((f) => f.commit === c?.hash && (!file || reviewPath(f) === file));
    return { meta: { hash: h, shortHash: c?.hash, subject: c?.subject ?? "" }, body: "", diff: files.map(diffOf).join("") };
  });
  backend.on("git_file_diff", ({ file, staged }) => {
    if (staged) return ""; // nothing staged
    if (file === reviewPath(other)) return otherDiff;
    const f = R.files.find((x) => reviewPath(x) === file);
    return f ? unifiedDiff(f) : "";
  });
  backend.on("history_list", ({ path }) => {
    const p = String(path ?? "");
    const entries = [];
    if (p.endsWith(`/${reviewPath(other)}`)) entries.push({ ts: other.ts, path: p, hash: "h-other", origin: "saved" });
    const f = R.files.find((x) => p.endsWith(`/${reviewPath(x)}`));
    if (f) entries.push({ ts: T0 + f.turn * 5 * 60_000, path: p, hash: `h-${f.name}`, origin: "agent", agent: REVIEW_AGENT_ID, turn: f.turn, summary: summaries[f.turn] });
    return { entries: entries.reverse() };
  });
}

/// Review A, A′: the host scripted, the review read again, and for A′ the
/// list scrolled to the commits and what wasn't the agent's.
const reviewSteps = (scroll = 0) => async ({ ui, page, sleep }) => {
  scriptReview(ui.backend);
  await page.evaluate(() => import("/src/mobileReview.js").then((m) => m.refreshReview()));
  await page.waitForSelector(".m-rv-row.file", { timeout: 8000 }).catch(() => {});
  if (scroll) await page.evaluate((y) => (document.querySelector(".m-screen").scrollTop = y), scroll);
  await sleep(200);
};

/// Review B, C, D; accessibility D: a file's diff, reached as a person
/// does — the summary, Read the changes (mobileTyping.js), and `next` taps
/// of the pager's next. `imports`: mobileTyping.js gets the imports hunk the
/// mockup draws first, folded (the world's file has no lines for it).
const reviewFileSteps = ({ imports = false, next = 0 } = {}) => async ({ ui, page, sleep }) => {
  scriptReview(ui.backend);
  if (imports) {
    const { REVIEW: R, reviewPath, unifiedDiff } = world;
    const f = R.files.find((x) => x.name === "mobileTyping.js");
    const hunk = "@@ -12,0 +12,7 @@ imports\n" +
      ["queue", "placeRow", "keyRow", "dock", "vv", "kb", "lastBottom"].map((n) => `+import { ${n} } from "./${n}.js";`).join("\n") + "\n";
    const drawn = unifiedDiff(f);
    const at = drawn.indexOf("@@");
    const typing = drawn.slice(0, at) + hunk + drawn.slice(at);
    const script = new Map();
    scriptReview({ on: (cmd, fn) => script.set(cmd, fn) });
    const base = script.get("git_show");
    ui.backend.on("git_show", (args) => (args.file === reviewPath(f)
      ? { meta: { hash: args.hash, shortHash: f.commit, subject: "" }, body: "", diff: typing }
      : base(args)));
    // The folded hunk is folded on this device (Q4), as you'd left it.
    const { hunkKey } = await import("../src/agentReview.js");
    const { parseUnifiedDiff } = await import("../src/gitHunks.js");
    const h = parseUnifiedDiff(typing)[0].hunks[0];
    await page.evaluate((k) => localStorage.setItem("hut.mobile.reviewFolds", JSON.stringify({ [k]: true })), hunkKey(reviewPath(f), h));
  }
  await page.evaluate(() => import("/src/mobileReview.js").then((m) => m.refreshReview()));
  await page.waitForSelector(".m-rv-read:not([disabled])", { timeout: 8000 }).catch(() => {});
  await page.click(".m-rv-read").catch(() => {});
  await page.waitForSelector(".m-df-hh", { timeout: 8000 }).catch(() => {});
  for (let i = 0; i < next; i++) {
    const at = await page.textContent(".m-rv-pmid b").catch(() => "");
    await page.click(".m-rv-pg.next").catch(() => {});
    await page.waitForFunction((was) => document.querySelector(".m-rv-pmid b")?.textContent !== was, at, { timeout: 8000 }).catch(() => {});
    await page.waitForSelector(".m-df-hh", { timeout: 8000 }).catch(() => {});
  }
  await sleep(200);
};

/// Review E: mobile.css (the pager's next), and a long press on line 517.
async function reviewLineMenu(args) {
  const { page, sleep } = args;
  await reviewFileSteps({ next: 1 })(args);
  const line = page.locator('.m-df-l[data-ln="517"]');
  await line.waitFor({ timeout: 8000 }).catch(() => {});
  await line.scrollIntoViewIfNeeded().catch(() => {});
  const b = await line.boundingBox().catch(() => null);
  if (b) {
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await sleep(700);
    await page.mouse.up();
  }
  await page.waitForSelector(".m-rv-lmenu", { timeout: 4000 }).catch(() => {});
  await sleep(400);
}

const enc = (str) => [...new TextEncoder().encode(str)];

/// Session A: three sessions in term.hut — claude asking (the transcript of
/// iphoneWorld.js SCREENS), zsh, claude working — with the first in front.
async function sessionA({ ui, page, sleep }) {
  const { SCREENS } = await import("./iphoneWorld.js");
  await page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length >= 1);
  await page.evaluate(async () => {
    const t = await import("/src/terminals.js");
    await t.newTab();
    await t.newTab();
  });
  await page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length >= 3);
  const ids = [...new Set(ui.backend.callsOf("pty_spawn").map((a) => a.termId))];
  const out = (id, s) => ui.backend.emit(`pty://output/${id}`, { gen: 1, bytes: enc(s) });
  out(ids[0], `\x1b]0;✳ Claude Code\x07${SCREENS.hut_sh_termhutwait.replace(/\n/g, "\r\n")}`);
  out(ids[1], "\x1b]0;zsh\x07");
  out(ids[2], "\x1b]0;⠂ Claude Code\x07⏺ Writing project.html\r\n");
  await sleep(300);
  // Back to the first by the bar, as VoiceOver's adjustable would.
  await page.focus(".m-ses-pages");
  await page.keyboard.press("ArrowLeft");
  await sleep(200);
  await page.focus(".m-ses-pages");
  await page.keyboard.press("ArrowLeft");
  await page.evaluate(() => document.activeElement?.blur());
}

/// Session C: session A, then ⋯ (the menu grown and settled).
async function sessionC(ctx) {
  await sessionA(ctx);
  await ctx.page.click(".m-ses-more");
  await ctx.page.waitForSelector('.m-menu[role="menu"]');
  await ctx.sleep(400);
}

/// Projects: term.hut is the watched project, so the status service's
/// snapshot (its ↑/↓) is in; the agents' first read is in.
async function projectsSteps({ ui, page, sleep }) {
  const p = ui.world.projects.find((x) => x.id === "termhut");
  ui.backend.emit("git://status", { root: p.path, snapshot: ui.world.snapshot(p) });
  await page.waitForSelector(".m-psec", { timeout: 8000 }).catch(() => {});
  await sleep(600);
}

const RULE = "─".repeat(62);
/// Session B / accessibility E: claude took back the edit you refused (3 on
/// the prompt) and waits at its own input box (session.html's claude-reply).
export const CLAUDE_REPLY = [
  "  between the two and win. I'll record the",
  "  claim first and resize only if it's still",
  "  the latest.",
  "",
  "⏺ Update(crates/hut-server/src/attach.rs)",
  "  ⎿  User rejected update to attach.rs",
  "      88    let size = req.size;",
  "      89 -  holder.resize(size)?;",
  "      89 +  let seq = holder.claim(client, size);",
  "      90 +  if holder.latest_claim() == seq {",
  "     …",
  "",
  RULE,
  "> ",
  RULE,
  "  ? for shortcuts",
].join("\r\n");

/// The keyboard, on purpose (the session's keyboard button does the same).
const keyboardOn = (page) => page.evaluate(async () => (await import("/src/mobileTyping.js")).showKeyboard());

/// Session B: typing a reply to claude in the compose line, the top folded.
async function sessionB({ ui, page, sleep }) {
  await page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length >= 1);
  const [id] = ui.backend.callsOf("pty_spawn").map((a) => a.termId);
  ui.out(id, `\x1b]0;✳ Claude Code\x07${CLAUDE_REPLY}`);
  await sleep(300);
  await keyboardOn(page);
  await page.waitForSelector(".m-compose:not([hidden])");
  await page.fill(".m-compose-field", "drop stale claims in claim()");
}

/// Session D: on its side at a shell prompt with the keyboard up (the
/// visual viewport 200 of 390 tall: the short layout), ctrl locked.
async function sessionD({ ui, page, sleep }) {
  await page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length >= 1);
  const [id] = ui.backend.callsOf("pty_spawn").map((a) => a.termId);
  const osc = (s) => `\x1b]133;${s}\x07`;
  ui.out(id, "\x1b]0;zsh\x07" + [
    "test attach::tests::resize_after_claim ... ok",
    "test attach::tests::stale_claim_is_dropped ... ok",
    "test attach::tests::two_clients_race ... ok",
    "",
    "test result: ok. 41 passed; 0 failed; 0 ignored; finished in 0.84s",
    "",
    "hutson@studio ~/code/term.hut main 2.1s",
  ].join("\r\n") + `\r\n${osc("A")}❯ ${osc("B")}git commit -am "hut-server: record the size claim before resizing"`);
  await sleep(300);
  await keyboardOn(page);
  await page.evaluate(() => {
    Object.defineProperty(window.visualViewport, "height", { configurable: true, get: () => 200 });
    window.visualViewport.dispatchEvent(new Event("resize"));
  });
  await page.waitForSelector(".m-kacc .m-keyrow", { state: "visible" });
  await page.click('.m-key[data-key="ctrl"]');
  await page.click('.m-key[data-key="ctrl"]');
}

// --- session E / settings C: Customize keys (SET2) --------------------------------

/// Customize keys open on the terminal row stored as `row`, then `id` moved
/// up `ups` places by its ≡ (as VoiceOver's Move up would): the key just
/// moved is outlined in the preview.
const customizeKeys = (row, id, ups) => async ({ page, sleep }) => {
  await page.evaluate(async (row) => {
    (await import("/src/settings.js")).setSettings({ "mobile.keyRow.terminal": row });
    (await import("/src/mobileKeyEditor.js")).openKeyEditor("terminal");
  }, row);
  await page.waitForSelector(".m-sheet.m-keysheet");
  await page.focus(`.m-ke-row[data-id="${id}"] .m-ke-grip`);
  for (let i = 0; i < ups; i++) await page.keyboard.press("ArrowUp");
  await page.evaluate(() => document.activeElement?.blur());
  await page.$eval(".m-keysheet .m-sheet-body", (b) => (b.scrollTop = 0));
  await sleep(300);
};

/// Session E: claude at its input box behind; ⇧⇥ moved up next to the arrows.
async function sessionE(ctx) {
  await ctx.page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length >= 1);
  const [id] = ctx.ui.backend.callsOf("pty_spawn").map((a) => a.termId);
  ctx.ui.out(id, `\x1b]0;✳ Claude Code\x07${CLAUDE_REPLY}`);
  await ctx.sleep(300);
  await customizeKeys(["esc", "ctrl", "alt", "tab", "arrows", "slash", "pipe", "tilde", "shift-tab"], "shift-tab", 3)(ctx);
}

/// Settings C: over Settings, ⇧⇥ moved up to third.
const settingsC = customizeKeys(["esc", "ctrl", "tab", "arrows", "slash", "bang", "pipe", "tilde", "dash", "colon",
  "ctrl-c", "ctrl-d", "ctrl-z", "ctrl-r", "shift-tab"], "shift-tab", 12);

// --- session F–J: the D-pad (DP2) ---------------------------------------------

const BLUE = (t) => `\x1b[1;34m${t}\x1b[0m`;
/// Claude's choice list with ❯ on `sel` (session.html's data-sel).
const choices = (opts, sel) => opts.map((o, i) => (i + 1 === sel ? ` ${BLUE(`❯ ${o.label}`)}` : `   ${o.label}`) + (o.more ? `\r\n      ${o.more}` : ""));
/// Session F, G: claude asking to edit attach.rs (session.html's claude-ask).
const claudeAsk = (sel) => [
  "> the attach resize race: when the phone and",
  "  the mac attach at once, the holder ends up",
  "  at the wrong size. fix it in hut-server",
  "",
  "⏺ I'll look at how attach applies the size",
  "  claim.",
  "",
  "⏺ Read(crates/hut-server/src/attach.rs)",
  "  ⎿  Read 214 lines",
  "",
  '⏺ Search(pattern: "fn resize", path: "crates")',
  "  ⎿  Found 3 files",
  "",
  "⏺ The holder resizes before it records the",
  "  claim, so a second client's claim can land",
  "  between the two and win. I'll record the",
  "  claim first and resize only if it's still",
  "  the latest.",
  "",
  RULE,
  " Edit file",
  " crates/hut-server/src/attach.rs",
  "╌".repeat(56),
  " 88    let size = req.size;",
  " 89 -  holder.resize(size)?;",
  " 89 +  let seq = holder.claim(client, size);",
  " 90 +  if holder.latest_claim() == seq {",
  " 91 +      holder.resize(size)?;",
  " 92 +  }",
  " 93    Ok(Attached { pane, size })",
  "╌".repeat(56),
  " Do you want to make this edit to attach.rs?",
  ...choices([
    { label: "1. Yes" },
    { label: "2. Yes, allow all edits during this session", more: "(shift+tab)" },
    { label: "3. No, and tell Claude what to do", more: "differently (esc)" },
  ], sel),
].join("\r\n");
/// Session H, I, J: claude's plan for the D-pad, asking to proceed (claude-plan).
const BOX = (t) => `│ ${t.padEnd(43)}│`;
const claudePlan = [
  "> add a d-pad to the phone for when the",
  "  keyboard is closed. same bytes as the key",
  "  row. plan it first",
  "",
  "⏺ I'll read how the key row builds its bytes",
  "  and where the phone's settings live.",
  "",
  "⏺ Read(ui/src/keyRow.js)",
  "  ⎿  Read 412 lines",
  "⏺ Read(ui/src/mobileTyping.js)",
  "  ⎿  Read 268 lines",
  '⏺ Search(pattern: "mobileKeys", path: "ui/src")',
  "  ⎿  Found 4 files",
  "",
  "⏺ Here's the plan. Nothing is written yet.",
  "",
  `╭${"─".repeat(44)}╮`,
  BOX("Plan: a D-pad for reading mode"),
  BOX(""),
  BOX("1. ui/src/dpad.js: a pad that calls"),
  BOX("   keyBytes(id, { appCursor }) on"),
  BOX("   pointerdown, repeats after 400ms at"),
  BOX("   12/s, and stops on pointerup or cancel."),
  BOX("2. mobileTyping.js: hide the pad while the"),
  BOX("   keyboard is open; show it after."),
  BOX("3. settings.js: mobileDpad (on/off), hand"),
  BOX("   (left/right), size (132/144/156)."),
  BOX("4. Haptics through the native bridge: a"),
  BOX("   light impact on each press."),
  BOX("5. e2e: ↓ ↓ ⏎ answers a three-way prompt."),
  `╰${"─".repeat(44)}╯`,
  "",
  " Would you like to proceed?",
  "",
  ...choices([{ label: "1. Yes, and auto-accept edits" }, { label: "2. Yes, and manually approve edits" }, { label: "3. No, keep planning" }], 1),
].join("\r\n");

const PI_UP = { states: { pi: "connected" } };
/// The D-pad on, with `store` kept on the device (mobileStore dpadSpot,
/// dpadTucked), claude's `screen` in term.hut's first shell.
const dpadOn = (screen, store = {}) => async ({ ui, page, sleep }) => {
  await page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length >= 1);
  const [id] = ui.backend.callsOf("pty_spawn").map((a) => a.termId);
  ui.out(id, `\x1b]0;✳ Claude Code\x07${screen}`);
  await page.evaluate(async (store) => {
    for (const [k, v] of Object.entries(store)) localStorage.setItem(`hut.mobile.${k}`, JSON.stringify(v));
    (await import("/src/settings.js")).setSettings({ "mobile.dpad": true });
  }, store);
  await sleep(600);
};
/// A finger put down at the first point and moved through the rest, held there for the shot.
async function hold(page, points) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [points[0]] });
  for (const p of points.slice(1)) {
    await new Promise((r) => setTimeout(r, 40));
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [p] });
  }
}
/// Session G: ↓ held (the first press out, the choice on 3).
async function sessionG(ctx) {
  await dpadOn(claudeAsk(3))(ctx);
  const b = await ctx.page.locator(".m-dpad-face").boundingBox();
  await hold(ctx.page, [{ x: b.x + 72, y: b.y + 122 }]);
}
/// Session H: dragged by the grabber toward the left (session H's finger at 108, 615).
async function sessionH(ctx) {
  await dpadOn(claudePlan)(ctx);
  const h = await ctx.page.locator(".m-dpad-handle").boundingBox();
  const from = { x: h.x + 22, y: h.y + 8 };
  const to = { x: 108, y: 615 };
  await hold(ctx.page, Array.from({ length: 11 }, (_, i) => ({ x: from.x + ((to.x - from.x) * i) / 10, y: from.y + ((to.y - from.y) * i) / 10 })));
}

/// Session K: claude's plan at the landscape terminal's width (claude-plan-wide).
const WIDE = (t) => `│ ${t.padEnd(66)}│`;
const claudePlanWide = [
  "⏺ Read(ui/src/mobileTyping.js)",
  "  ⎿  Read 268 lines",
  '⏺ Search(pattern: "mobileKeys", path: "ui/src")',
  "  ⎿  Found 4 files",
  "",
  "⏺ Here's the plan. Nothing is written yet.",
  "",
  `╭${"─".repeat(67)}╮`,
  WIDE("Plan: a D-pad for reading mode"),
  WIDE(""),
  WIDE("1. ui/src/dpad.js: keyBytes(id, { appCursor }) on pointerdown;"),
  WIDE("   repeats after 400ms at 12/s, stops on pointerup or cancel."),
  WIDE("2. mobileTyping.js: hide the pad while the keyboard is open."),
  WIDE("3. settings.js: mobileDpad, hand (left/right), size (132–156)."),
  WIDE("4. Haptics through the native bridge: a light impact per press."),
  WIDE("5. e2e: ↓ ↓ ⏎ answers a three-way prompt."),
  `╰${"─".repeat(67)}╯`,
  "",
  " Would you like to proceed?",
  "",
  ...choices([{ label: "1. Yes, and auto-accept edits" }, { label: "2. Yes, and manually approve edits" }, { label: "3. No, keep planning" }], 1),
].join("\r\n");
/// Session L: claude asking, the pad turned on from the bar's switch, ⋯ open.
async function sessionL({ ui, page, sleep }) {
  await page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length >= 1);
  const [id] = ui.backend.callsOf("pty_spawn").map((a) => a.termId);
  ui.out(id, `\x1b]0;✳ Claude Code\x07${claudeAsk(1)}`);
  await sleep(300);
  // Turned on from the session, the top and the bar stay up, the pad over the
  // bar, until the first press on the pad (mobileDpad.js).
  await page.click(".m-ses-keys > .m-dpad-switch");
  await sleep(800);
  await page.click(".m-ses-more");
  await page.waitForSelector('.m-menu[role="menu"]');
  await sleep(400);
}

/// Project A: term.hut's Sessions — the world's agents there (the server's
/// own desktop's panes: claude asking, claude working, claude done), then a
/// shell running cargo watch and one at its prompt; the branch against its
/// upstream and the changes from the world's status (iphoneWorld.js
/// CHANGES: ↑2 ↓1, six files).
async function projectA({ ui, page, sleep }) {
  const { iphoneWorld, PROJECTS } = await import("./iphoneWorld.js");
  await page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length >= 1);
  await page.evaluate(async () => (await import("/src/terminals.js")).newTab());
  await page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length >= 2);
  const ids = [...new Set(ui.backend.callsOf("pty_spawn").map((a) => a.termId))];
  const out = (id, s) => ui.backend.emit(`pty://output/${id}`, { gen: 1, bytes: enc(s) });
  const osc = (s) => `\x1b]133;${s}\x07`;
  out(ids[0], `\x1b]0;cargo watch -x test\x07${osc("A")}$ ${osc("B")}cargo watch -x test\r\n${osc("C")}`);
  out(ids[1], `\x1b]0;zsh\x07${osc("A")}$ ${osc("B")}`);
  const p = PROJECTS.find((x) => x.id === "termhut");
  ui.backend.emit("git://status", { root: p.path, snapshot: iphoneWorld().snapshot(p) });
  await page.waitForSelector('.m-pj-row[data-state="waiting"]', { timeout: 8000 }).catch(() => {});
  await sleep(1200);
}

/// Project D: the branch sheet over term.hut's Sessions, at the medium
/// detent (PJ4). The world's working claude in .worktrees/ios-projects
/// (claude_state's worktree, as BRANCHES draws it), and main tracking
/// origin/main as git_branches says it.
async function projectD({ ui, page, sleep }) {
  const p = world.PROJECTS.find((x) => x.id === "termhut");
  const wt = `${p.path}/${world.BRANCHES.worktrees[1].path}`;
  const claudeState = ui.world.handlers().claude_state;
  ui.backend.on("claude_state", (args) => {
    const out = claudeState(args);
    for (const s of out.sessions) {
      if (s.cwd === p.path && s.status === "busy") Object.assign(s, { worktree: wt, cwd: wt, branch: world.BRANCHES.worktrees[1].branch });
    }
    return out;
  });
  const cur = world.BRANCHES.worktrees[0];
  ui.backend.on("git_branches", () => ({
    local: [
      ...world.BRANCHES.worktrees.map((w) => ({ name: w.branch, current: !!w.current, upstream: w.current ? `origin/${w.branch}` : null, ahead: w.ahead ?? null, behind: w.behind ?? null })),
      ...world.BRANCHES.branches.map((b) => ({ name: b.name, current: false, upstream: b.upstream ?? null, ahead: b.upstream ? 0 : null, behind: b.upstream ? 0 : null })),
    ],
    remote: [`origin/${cur.branch}`, ...world.BRANCHES.branches.filter((b) => b.upstream).map((b) => b.upstream)],
  }));
  await page.waitForSelector(".m-pj-branch");
  ui.backend.emit("git://status", { root: p.path, snapshot: world.iphoneWorld().snapshot(p) });
  await page.waitForSelector('.m-pj-row[data-state="waiting"]', { timeout: 8000 }).catch(() => {});
  // The agent cards read in on their own clock (agentStore.js paces 4–10s).
  await page.evaluate(async () => {
    const { agentCards } = await import("/src/agentStore.js");
    for (let i = 0; i < 250 && !agentCards().some((c) => c.where?.path); i++) await new Promise((r) => setTimeout(r, 100));
  });
  await page.click(".m-pj-branch");
  await page.waitForSelector(".m-br-row", { timeout: 8000 }).catch(() => {});
  await sleep(600);
}

/// Now (now A, B; accessibility A, F, H): the agents' first read in, the
/// list scrolled to `y` (now B's 352: the title inline, the bar minimized).
const nowSteps = (y = 0) => async ({ page, sleep }) => {
  // (4: the world's ended agent, 25 minutes ago, has aged out of Done recently)
  await page.waitForFunction(() => document.querySelectorAll(".m-now-row").length >= 4, null, { timeout: 15000 }).catch(() => {});
  if (y) {
    // A list long enough to scroll that far, as the mockup's is.
    await page.addStyleTag({ content: "html.mobile .m-screen::after { content: ''; display: block; height: 600px; }" });
    await page.evaluate((y) => {
      const s = document.getElementById("m-screen");
      s.scrollTop = y;
      s.dispatchEvent(new Event("scroll"));
    }, y);
  }
  await sleep(400);
};

/// Search A: the recents seeded on this device (mobileStore searchRecents
/// and searchOpened), then the tab drawn again with them. Shared with
/// ui/e2e/mobileSearch.test.js.
export async function seedSearchRecents(page) {
  await page.evaluate(async () => {
    const { agentCards } = await import("/src/agentStore.js");
    const { storeSet } = await import("/src/mobileStore.js");
    const find = () => agentCards().find((c) => c.ref && c.status === "waiting" && c.anchorId === "termhut");
    for (let i = 0; i < 150 && !find(); i++) await new Promise((r) => setTimeout(r, 100));
    const wait = find();
    if (!wait) throw new Error("no waiting card yet");
    const now = Date.now();
    storeSet("searchRecents", ["hostkey", "mobileNav", "cargo test"]);
    storeSet("searchOpened", [
      { kind: "session", key: wait.ref, at: now - 2 * 60_000 },
      { kind: "file", key: "termhut:ui/src/keyRow.js", at: now - 60 * 60_000 },
      { kind: "project", key: "vtparse", at: now - 3 * 60 * 60_000 },
      { kind: "command", key: "agent:hutserver", at: now - 26 * 60 * 60_000 },
    ]);
  });
  await page.click(".m-tfold");
  await page.click("#m-tab-search");
  await page.waitForSelector(".m-sopened .m-srow");
}

async function searchA({ page }) {
  await seedSearchRecents(page);
}

async function searchB({ page, sleep }) {
  await page.waitForSelector(".m-srch");
  await page.click(".m-sinput");
  await page.keyboard.type("key");
  await page.waitForSelector('.m-ssec .m-srow[data-kind="file"]');
  await sleep(300);
}

async function searchC({ page }) {
  await page.waitForSelector(".m-srch");
  await page.click(".m-sinput");
  await page.keyboard.type("deploy-staging");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".m-sempty");
}

/// Now C: nothing waiting or working. The world's waiting and working
/// agents are gone from their servers (their holders and Claude sessions);
/// the ones that finished stay. Shared with ui/e2e/mobileNow.test.js.
export function scriptQuiet(backend, opts = {}) {
  const w = world.iphoneWorld(opts);
  const h = w.handlers();
  const busy = world.AGENTS.filter((a) => a.state === "waiting" || a.state === "working");
  const sessions = new Set(busy.map((a) => a.session).filter(Boolean));
  const pids = new Set(busy.map((a) => a.pid));
  backend.on("pane_list_remote", (args) => String(h.pane_list_remote(args)).split("\n")
    .filter((l) => !sessions.has(l.split("\t")[1])).join("\n"));
  backend.on("claude_state", (args) => {
    const r = h.claude_state(args);
    return {
      sessions: r.sessions.filter((x) => x.status !== "waiting" && x.status !== "busy"),
      panes: r.panes.filter((p) => !pids.has(p.panePid)),
    };
  });
}

/// The phone offline (states E): navigator.onLine false and the `offline`
/// event, as WKWebView says it when the path goes.
export const goOffline = (page, off = true) => page.evaluate((off) => {
  Object.defineProperty(navigator, "onLine", { configurable: true, get: () => !off });
  window.dispatchEvent(new Event(off ? "offline" : "online"));
}, off);

/// Now C: quiet scripted, the agents read again.
const quietSteps = async ({ ui, page, sleep }) => {
  scriptQuiet(ui.backend, { states: { pi: "connected" } });
  await page.evaluate(() => import("/src/agentStore.js").then((m) => m.refreshAgentCards()));
  await page.waitForSelector(".m-now-empty", { timeout: 15000 }).catch(() => {});
  await sleep(400);
};

/// A project's Sessions, by id.
const PROJECT_OF = (id) => ({ tab: "projects", route: { view: "project", id, seg: "sessions" } });

/// States B: box connecting again, walked to its handshake.
async function statesB({ ui, page, sleep }) {
  await page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length >= 1);
  const [id] = ui.backend.callsOf("pty_spawn").map((a) => a.termId);
  ui.out(id, "\x1b]0;✳ Claude Code\x07");
  const conn = world.connOf("box");
  for (const status of ["connecting", "authenticating", "probing", "starting_proxy", "handshaking"]) {
    ui.backend.emit("remote://state", { conn, state: "connecting", status });
    await sleep(status === "authenticating" ? 600 : 80);
  }
  await page.waitForSelector(".m-sst-stages", { timeout: 8000 }).catch(() => {});
}

/// States C: claude at work in term.hut, then studio's link drops.
async function statesC({ ui, page, sleep }) {
  await page.waitForFunction(() => document.querySelectorAll(".term-shell .xterm").length >= 1);
  const [id] = ui.backend.callsOf("pty_spawn").map((a) => a.termId);
  ui.out(id, `\x1b]0;⠂ Claude Code\x07${world.SCREENS.hut_sh_termhutwait.split("\n").slice(0, 19).join("\r\n")}\r\n\r\n✻ Testing… (34s · esc to interrupt)\r\n`);
  await sleep(300);
  ui.backend.emit("remote://state", { conn: world.connOf("studio"), state: "reconnecting" });
  await page.waitForSelector(".m-sst-banner", { timeout: 8000 }).catch(() => {});
}

/// States F: hut-server's Ended row, its transcript on the tab it attached.
async function statesF({ ui, page, sleep }) {
  await page.waitForSelector('.m-pj-row[data-state="ended"]', { timeout: 15000 });
  await page.click('.m-pj-row[data-state="ended"]');
  await page.waitForSelector(".m-sst-end", { timeout: 8000 }).catch(() => {});
  const id = ui.backend.callsOf("pty_spawn").map((a) => a.termId).at(-1);
  ui.out(id, world.SCREENS.hut_mac0001_sh_hutserverended.replace(/\n/g, "\r\n"));
  await sleep(300);
}

export const MOCKUP_STATES = {
  now: {
    _: { nav: { tab: "now" }, steps: nowSteps() },
    B: { steps: nowSteps(352) },
    // Nothing needs you: studio, box and pi all up, nothing waiting or working.
    C: { worldOpts: { states: { pi: "connected" } }, steps: quietSteps },
  },
  projects: {
    _: { nav: { tab: "projects" }, steps: projectsSteps },
    A: { worldOpts: { states: { pi: "connected" } } },
    // C: box's session resuming after a wake; pi is back.
    C: { worldOpts: { states: { pi: "connected", box: "reconnecting" } } },
  },
  project: {
    _: { nav: PROJECT() },
    A: { steps: projectA },
    // Files (PJ2): term.hut/ui/src (iphoneWorld.js FILES), the git letters
    // from the world's status, the TypeScript server ready on studio.
    B: {
      nav: { tab: "projects", route: { view: "project", id: "termhut", seg: "files", path: "ui/src" } },
      worldOpts: PI_UP, // pi's lost-connection toast would cover the list
      steps: async ({ ui, page, sleep }) => {
        const p = world.PROJECTS.find((x) => x.id === "termhut");
        await page.waitForSelector(".m-fl .m-fl-row", { timeout: 8000 }).catch(() => {});
        ui.backend.emit("git://status", { root: p.path, snapshot: world.iphoneWorld().snapshot(p) });
        ui.backend.emit("lsp://status", { key: `typescript-language-server --stdio@hutson@studio:0:${p.path}`, state: "ready" });
        await page.waitForFunction(() => document.querySelector('.m-fl-row[data-path="ui/src/themes"] .m-fl-meta')?.textContent, null, { timeout: 8000 }).catch(() => {});
        await sleep(1200);
      },
    },
    // Changes (PJ3): term.hut's six changes on ios-now, ↑2 ↓1 — the status
    // service's event, which the header, the count and the segment read.
    C: {
      nav: PROJECT("changes"),
      worldOpts: PI_UP, // pi's lost-connection toast would cover the list

      steps: async ({ ui, page, sleep }) => {
        const p = world.PROJECTS.find((x) => x.id === "termhut");
        await page.waitForSelector(".m-ch .m-ch-row", { timeout: 8000 }).catch(() => {});
        ui.backend.emit("git://status", { root: p.path, snapshot: world.iphoneWorld().snapshot(p) });
        await page.waitForSelector(".m-ch-branch", { timeout: 8000 }).catch(() => {});
        await sleep(1200);
      },
    },
    D: { worldOpts: PI_UP, steps: projectD },
  },
  session: {
    _: { nav: SESSION() },
    // Reading: claude waiting on you in term.hut's first shell, a shell and
    // a second claude after it; the bar on the first.
    A: { steps: sessionA },
    // Typing: claude at its input box, a reply in the compose line (Q5).
    B: { steps: sessionB },
    // The ⋯ menu (SES2): session A's three sessions, claude asking in front,
    // and the menu open off ⋯.
    C: { worldOpts: PI_UP, steps: sessionC },
    // On its side with the keyboard up: the short layout, no compose line (Q6).
    D: { steps: sessionD },
    // Customize keys (SET2, Q22): the large sheet over claude at its input box.
    E: { worldOpts: PI_UP, steps: sessionE },
    // The D-pad (DP2): F one ↓ in (❯ on 2), G ↓ held (❯ on 3), H dragged
    // toward the left, I at low left and idle (faded after 4s), J tucked.
    // (pi up, so its lost-connection toast doesn't cover the pad.)
    F: { worldOpts: PI_UP, steps: dpadOn(claudeAsk(2)) },
    G: { worldOpts: PI_UP, steps: sessionG, settle: 300 },
    H: { worldOpts: PI_UP, steps: sessionH, settle: 300 },
    I: { worldOpts: PI_UP, steps: dpadOn(claudePlan, { dpadSpot: { portrait: "low-left", landscape: null } }), settle: 4800 },
    J: { worldOpts: PI_UP, steps: dpadOn(claudePlan, { dpadTucked: { side: "right", y: 640 } }) },
    // DP4. K: on its side with the keyboard down, the pad's column on the
    // right with the title and tools (Reduce Transparency, from the mockup).
    K: { worldOpts: PI_UP, steps: dpadOn(claudePlanWide) },
    // L: turned on from the bar's switch, the capsule tapped (the top and
    // bar back, the pad over the bar), then ⋯ open with its D-pad item checked.
    L: { worldOpts: PI_UP, steps: sessionL },
    // M: Settings › Keyboard in light, the D-pad on.
    M: {
      worldOpts: PI_UP,
      nav: { tab: "settings", route: { view: "settingsKeyboard" } },
      steps: async ({ page, sleep }) => {
        await page.evaluate(async () => (await import("/src/settings.js")).setSettings({ "mobile.dpad": true }));
        await sleep(200);
      },
    },
  },
  review: {
    _: { nav: REVIEW },
    A: { steps: reviewSteps() },
    "A′": { steps: reviewSteps(560) },
    // mobileTyping.js's diff, its imports hunk folded (Q4).
    B: { steps: reviewFileSteps({ imports: true }) },
    // The same at AX1 (the .ax the mockup draws): no numbers, wrapped heads.
    C: { steps: reviewFileSteps() },
    // mobile.css, the second file, in light.
    D: { steps: reviewFileSteps({ next: 1 }) },
    // mobile.css, line 517 held: lifted, the rest dimmed, its menu open.
    E: { steps: reviewLineMenu },
  },
  search: {
    _: { nav: { tab: "search" } },
    // Opened: the mockup's recent searches, and places opened from here
    // (claude waiting in term.hut, keyRow.js, vtparse, a command).
    A: { steps: searchA },
    // Typing "key": the field focused, standing on the keyboard.
    B: { steps: searchB },
    // Nothing for "deploy-staging", Return pressed (the keyboard down), in
    // light; pi is down, so it's the reason.
    C: { steps: searchC },
  },
  settings: {
    _: { nav: { tab: "settings" } },
    // Appearance with Catppuccin Latte picked (the mockup's light theme):
    // the grid on Light, the Latte card selected.
    B: {
      nav: { tab: "settings", route: { view: "settingsAppearance" } },
      steps: async ({ page, sleep }) => {
        await page.evaluate(async () => {
          const t = await import("/src/themes.js");
          const s = await import("/src/settings.js");
          const src = (await t.loadCatalog()).find((x) => x.id === "gogh:catppuccin-latte");
          s.setSettings({ theme: src.id, themeSource: src });
        });
        await sleep(300);
      },
    },
    // Customize keys (SET2, Q22): the same sheet, opened over Settings.
    C: { nav: { tab: "settings" }, worldOpts: PI_UP, steps: settingsC },
  },
  "add-server": {
    _: { nav: { tab: "projects" } },
  },
  states: {
    _: { nav: { tab: "now" } },
    // First run: no servers.
    A: { doc: { anchors: [], servers: [] }, steps: async ({ page, sleep }) => {
      await page.waitForSelector(".m-now-first", { timeout: 8000 }).catch(() => {});
      await sleep(300);
    } },
    // pi unreachable (the world's default): its section and error row, no rows (Q14).
    D: { steps: nowSteps() },
    // Offline (the .light the mockup draws): one card, the strip as empty rings.
    E: { steps: async (env) => {
      await nowSteps()(env);
      await goOffline(env.page);
      await env.sleep(300);
    } },
    // Opening claude on box: hut-server's shell, the connect at its
    // handshake (step 2 of 3), its SSH sign-in done 0.6 s before.
    B: { nav: SESSION("hutserver", "dev@box.tail3c1e.ts.net:0"), worldOpts: PI_UP, steps: statesB },
    // claude at work in term.hut on studio, then the link drops.
    C: { nav: SESSION(), worldOpts: PI_UP, steps: statesC },
    // The ended hut-server claude on box, opened from its project's Ended row.
    F: { nav: PROJECT_OF("hutserver"), worldOpts: PI_UP, steps: statesF },
  },
  accessibility: {
    _: { nav: { tab: "now" } },
    // Now at AX3 (the .ax3 the mockup draws), scrolled as drawn.
    A: { steps: nowSteps(196) },
    // The large content viewer (A11Y2): Now at AX3, scrolled as drawn and
    // nudged back up so the bar stands at full size (scrolling down
    // minimizes it), term.hut's claude as the accessory, and Projects held,
    // not lifted (mobileLcv.js). pi up: its toast would cover the bar.
    B: {
      nav: { tab: "now", last: { view: "session", id: "termhut/term:tab1", ref: "hutson@studio:0/termhut/term:tab1" } },
      worldOpts: PI_UP,
      steps: async (env) => {
        await nowSteps(236)(env);
        await env.page.evaluate(() => {
          const s = document.getElementById("m-screen");
          s.scrollTop = 196;
          s.dispatchEvent(new Event("scroll"));
        });
        await env.sleep(400);
        const r = await env.page.locator("#m-tab-projects").boundingBox();
        if (!r) return;
        await env.page.mouse.move(r.x + r.width / 2, r.y + r.height / 2);
        await env.page.mouse.down();
        await env.sleep(700);
      },
    },
    // Now with Reduce Motion (.rm), and with VoiceOver's order (H). H's
    // spoken updates are heard, not drawn (mobileAnnounce.js).
    F: { steps: nowSteps() },
    H: { nav: { tab: "now", last: { view: "session", id: "termhut/term:tab1", ref: "hutson@studio:0/termhut/term:tab1" } }, steps: nowSteps() },
    // Now in light (the .light the mockup draws).
    G: { steps: nowSteps() },
    C: { nav: SESSION() },
    // Review B under Increase Contrast (the .ic the mockup draws).
    D: { nav: REVIEW, steps: reviewFileSteps({ imports: true }) },
    // Session B under Reduce Transparency (the .rt the mockup draws).
    E: { nav: SESSION(), steps: sessionB },
  },
};

/// The phone classes a mockup draws, as state fields.
export function derivedState({ classes = [], keyboard = 0 } = {}) {
  const has = (c) => classes.includes(c);
  const s = {};
  if (has("light")) s.appearance = "light";
  if (has("land")) s.landscape = true;
  if (has("rt")) s.glass = "solid";
  if (has("rm")) s.reducedMotion = true;
  if (has("ic")) s.contrast = "more";
  if (has("ax3")) s.ax = "AX3";
  else if (has("ax")) s.ax = "AX1";
  if (keyboard) s.keyboard = keyboard;
  return s;
}

/// The state for `page`'s `letter`: what the mockup draws (`drawn`, as
/// derivedState takes it), under the page's `_`, under the letter's entry.
export function stateFor(page, letter, drawn = {}, table = MOCKUP_STATES) {
  const p = table[page] ?? {};
  return { appearance: "dark", ...derivedState(drawn), ...(p._ ?? {}), ...(p[letter] ?? {}) };
}
