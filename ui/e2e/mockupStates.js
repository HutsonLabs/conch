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
const SESSION = (id = "termhut-wait") => ({ tab: "projects", route: { view: "session", id, ref: `term:${id}` } });
const REVIEW = { tab: "projects", route: { view: "review", target: "termhut-done" } };

export const MOCKUP_STATES = {
  now: {
    _: { nav: { tab: "now" } },
  },
  projects: {
    _: { nav: { tab: "projects" } },
  },
  project: {
    _: { nav: PROJECT() },
    B: { nav: PROJECT("files") },
    C: { nav: PROJECT("changes") },
    D: { nav: PROJECT("changes") },
  },
  session: {
    _: { nav: SESSION() },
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
    F: { nav: SESSION("hutserver-ended") },
  },
  accessibility: {
    _: { nav: { tab: "now" } },
    C: { nav: SESSION() },
    D: { nav: REVIEW },
    E: { nav: SESSION() },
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
