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
const REVIEW = { tab: "projects", route: { view: "review", target: "termhut-done" } };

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
  out(ids[0], `\x1b]0;✳ Claude Code\x07${SCREENS.hut_studio_termhut_wait.replace(/\n/g, "\r\n")}`);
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

export const MOCKUP_STATES = {
  now: {
    _: { nav: { tab: "now" } },
  },
  projects: {
    _: { nav: { tab: "projects" }, steps: projectsSteps },
    A: { worldOpts: { states: { pi: "connected" } } },
    // C: box's session resuming after a wake; pi is back.
    C: { worldOpts: { states: { pi: "connected", box: "reconnecting" } } },
  },
  project: {
    _: { nav: PROJECT() },
    B: { nav: PROJECT("files") },
    C: { nav: PROJECT("changes") },
    D: { nav: PROJECT("changes") },
  },
  session: {
    _: { nav: SESSION() },
    // Reading: claude waiting on you in term.hut's first shell, a shell and
    // a second claude after it; the bar on the first.
    A: { steps: sessionA },
    // Typing: claude at its input box, a reply in the compose line (Q5).
    B: { steps: sessionB },
    // On its side with the keyboard up: the short layout, no compose line (Q6).
    D: { steps: sessionD },
    M: { nav: { tab: "settings", route: { view: "settingsKeyboard" } } },
  },
  review: {
    _: { nav: REVIEW },
  },
  search: {
    _: { nav: { tab: "search" } },
  },
  settings: {
    _: { nav: { tab: "settings" } },
    B: { nav: { tab: "settings", route: { view: "settingsAppearance" } } },
    C: { nav: { tab: "settings", route: { view: "settingsKeyboard" } } },
  },
  "add-server": {
    _: { nav: { tab: "projects" } },
  },
  states: {
    _: { nav: { tab: "now" } },
    A: { doc: { anchors: [], servers: [] } },
    C: { nav: SESSION() },
    F: { nav: SESSION("hutserver", "dev@box.tail3c1e.ts.net:0") },
  },
  accessibility: {
    _: { nav: { tab: "now" } },
    C: { nav: SESSION() },
    D: { nav: REVIEW },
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
