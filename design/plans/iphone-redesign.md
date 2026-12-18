# iPhone redesign — build plan

The plan a lead session follows to build the iPhone redesign (design/iphone/) into the app,
test-first, in slices that worktree subagents land one at a time, and then ship it in a release.
It points at the sources rather than restating them: the mockup pages are the source of truth
for visuals and behaviour, and each screen is named by page and letter (`session F` is
"Reading with the D-pad" in [design/iphone/session.html](../iphone/session.html)).

Inputs: the mockups ([index](../iphone/index.html), [now](../iphone/now.html),
[projects](../iphone/projects.html), [project](../iphone/project.html),
[session](../iphone/session.html), [review](../iphone/review.html),
[search](../iphone/search.html), [settings](../iphone/settings.html),
[add-server](../iphone/add-server.html), [states](../iphone/states.html),
[accessibility](../iphone/accessibility.html), [kit.css](../iphone/kit.css)); the brief and the
open questions from the job that drew them (outside the repo:
`~/.claude/jobs/8e0b1918/tmp/brief.md` and `open-questions.md`; §2 carries every question); [docs/mobile.md](../../docs/mobile.md);
[PRODUCT.md](../../PRODUCT.md); devkit's rules (kit/claude/CLAUDE.md, kit/README.md).

Served by kit trace: the mockups at `http://127.0.0.1:4747/iphone/`, the app as it is on main at
`/view/phone` (the demo backend, [design/app/demo.ts](../app/demo.ts)). `kit trace url` gives the
address for the phone.

---

## 1. Goal and non-goals

**Goal.** Ship the redesign to the iPhone layout (`html.mobile`): the Now · Projects · Settings
tabs plus the Search tab, the bottom accessory, the pushed Project, Session, Review screens, the
D-pad, the designed states, and the accessibility behaviour on the accessibility page, matching
every mockup screen, in a TestFlight build cut by a release.

**Unchanged.** The desktop (macOS, Linux, `th web`) and the iPad (`html.ipad`) look and behave
as they do now. Every new rule is scoped under `html.mobile` (a unit test enforces it, F1) and
the iPad e2e tests in [ui/e2e/mobile.test.js](../../ui/e2e/mobile.test.js) stay green.

**Non-goals** (docs/mobile.md's, kept):
- No "this machine": every project is remote.
- No `th web` dependency, no relay.
- No push notifications or alerts outside the app.
- **No approve, stop or delete-agent buttons.** You answer in the TUI. The D-pad and Review only
  send keys or open the session. [ui/test/noAgentControl.test.js](../../ui/test/noAgentControl.test.js)
  and [src-tauri/tests/no_agent_control.rs](../../src-tauri/tests/no_agent_control.rs) stay green.
- No split terminals. No split editor.
- Also out of scope here: Android, the iPad's compact-width fallback, new backend features
  beyond what a screen needs (a few small native iOS commands, NAT1, are in).

---

## 2. Decisions to make first

The lead asks these at the start with AskUserQuestion: up to 4 questions per call, each with
the recommended default as its first option, so a few calls cover the blocking ones. The rest
go out as one final question: "Take the recommended defaults for the rest?" The answers go in
the **Decisions log** below before any slice that a decision blocks is dispatched.

"Blocks" names the slices (§4) that can't start until it's answered. Q1 to Q29 are the mockup
agents' open questions. Q30 to Q34 come from reading the code for this plan.

| # | Question | Recommended default | Blocks |
|---|---|---|---|
| Q1 | Diff styles move into kit.css? | Yes, design-only. The app keeps its own in `ui/mobile/review.css` | — |
| Q2 | Pushed reader screens hide the tab bar? | Yes: every pushed screen hides the tab bar and the accessory | N1, N2 |
| Q3 | Hunk header as "−84 +91 · fn" instead of the raw @@? | Yes. The raw @@ goes in the VoiceOver hint and in ⋯ › Copy as patch | REV2 |
| Q4 | Folding a hunk counts as "reviewed" and syncs to desktop review? | No. A fold is view state only, kept per hunk on the device (mobileStore). Review state is untouched | REV2 |
| Q5 | Compose line at Claude's input box too, not only at a shell prompt? | Yes, for agents whose input box agentSessions.js can recognise. Never at a permission or choice prompt | SES3 |
| Q6 | Landscape short layout drops the compose line? | Yes (session D) | SES3 |
| Q7 | Combo keys as filled chips, not peach? | Yes: peach means waiting | SES3, SET2 |
| Q8 | Close session ends the agent, with a confirmation. Is that inside the "no stop button" non-goal? | Allowed, behind a confirmation. Precedent: the Sessions view ends a session through `shellPersist.stopSessions` behind a confirm (owner request 2026-11-01, noted in noAgentControl.test.js). It closes the terminal tab and never calls a removed agent command | SES2 |
| Q9 | Switch sessions by swiping the bottom bar? | Yes (session A, note 4) | SES1 |
| Q10 | Does the accessory stay inside a project? | No. It shows on tab roots only (follows Q2) | N2 |
| Q11 | New agent primary, New shell secondary? | Yes | PJ1 |
| Q12 | Sync/Push on Changes, or read-only? | In scope, reusing the push the phone already has (mobileUi.js `paintAhead`) and the existing pull. One button: Sync / Push N / none | PJ3 |
| Q13 | Staging from the phone? | Yes: a swipe stages or unstages (today's `initSwipeToStage`). Discard sits behind a confirmation | PJ3 |
| Q14 | A disconnected server keeps its place? | Yes, with its last-known projects dimmed | PRJ1, NOW2 |
| Q15 | Add project in the server's ⋯? | Yes | PRJ1 |
| Q16 | Light peach fails contrast (4.38:1). Apply hsl(20,62%,42%) (5.10:1)? | Yes, as a contrast floor computed per theme: a new `--state-waiting-text` token (themes.js) that the phone reads and the desktop doesn't. Default-as-light lands at hsl(20,62%,42%). The badge number on peach is white | F2 |
| Q17 | 44pt hit areas for server chips (30pt) and the segmented control (40pt)? | Yes: invisible hit slop to 44pt, drawn size unchanged | F3 (helper), NOW1, PJ1 |
| Q18 | Does the terminal follow Dynamic Type? | It starts at 19pt at the AX sizes (accessibility C) and stays its own setting (⋯ A− A+). Today's phone default is 12pt (settings.js `termFontSize`); the mockups draw 13pt. Make it 13 | A11Y1, SES2 |
| Q19 | VoiceOver reads the server strip as one adjustable element? | Yes (`role="slider"` with `aria-valuetext`) | NOW1 |
| Q20 | Is "Ended" its own state, or Done's check? | Done's check glyph with its own word and time ("Ended · 9:27"), grouped under Done recently | F3 |
| Q21 | Drop UI scale on the phone in favour of Dynamic Type? | Yes: `uiScale` hidden on the phone (settingsModal.js `forPhone`) and its value ignored there | SET1, A11Y1 |
| Q22 | Customize keys is drawn in session E and settings C. Which is canonical? | One editor (mobileKeyEditor.js), shown as a large sheet from both places. Session E is canonical. Settings C is the same sheet opened from Settings › Keyboard | SET2 |
| Q23 | Add server's Connect becomes a full-width bottom button? | Yes | ADD1 |
| Q24 | A Top hit row in Search? | No. Return opens the first result (search B) | SRCH1 |
| Q25 | Move the D-pad by a grabber bar and flick to the edge to tuck it (or long-press the rim)? | Grabber and flick, as drawn (session H, J) | DP1, DP2 |
| Q26 | A faded pad's first touch sends its key? | Yes (session I) | DP1 |
| Q27 | Left-hand default snap spot higher? | No: mirror the right hand's low spot. Revisit after device testing | DP1 |
| Q28 | Enter on a "tell Claude…" option opens the keyboard? | No (session G: the keyboard never opens by itself) | DP2 |
| Q29 | Rename Settings "Customize keys" to "Keyboard"? | Yes (session M) | SET1, DP4 |
| Q30 | There is no built-in light theme (themes.js: both neutrals became Default, "there is no light twin"). The mockups' light is "Default as a light source". Add a built-in Default Light? | No. Adding one would change the desktop's theme picker. Light screens are checked with a test-only light source matching kit.css `.light` (F2), plus a sample of Gogh light themes for the contrast floors | F2, F5 |
| Q31 | Haptics need native code: the app has no haptics plugin (src-tauri/Cargo.toml). An in-crate command or `tauri-plugin-haptics`? | In-crate: `src-tauri/src/ios_haptics.rs` beside ios_a11y.rs, using objc2 (already an iOS dependency). No new plugin or capability file | NAT1 |
| Q32 | Build behind a flag and cut over in one slice, or replace in place? | A flag: the `mobile.redesign` setting and `?redesign=1`, off on main until X1 turns it on. Main stays shippable and a rollback is one line | F1, N2, X1 |
| Q33 | `kit release` isn't wired for term.hut (§8): no `[release]` in .devkit.toml, so it falls back to scripts/release.sh, which refuses on any Mac but the release mini. Add a `[release]` block that dispatches the CI release? | Yes, as slice R1 (it changes .devkit.toml, a process file) | R1, R2 |
| Q34 | Ship one release at the end, or a TestFlight-only check partway (after N2 + NOW1 + SES1, flag on in a debug build)? | One release at the end. A device smoke test partway, with a local `cargo tauri ios dev` build | — |

### Decisions log

_The lead fills this in after asking: one line per question, the answer, who answered and when.
Until a line is filled in, its default stands only for slices it doesn't block._

| # | Answer | By, date |
|---|---|---|
| Q1 | Yes (default): diff styles move into kit.css, design-only; the app keeps its own in `ui/mobile/review.css` | Dr. Hutson, 2026-12-18 |
| Q2 | Yes (default): every pushed screen hides the tab bar and the accessory | Dr. Hutson, 2026-12-18 |
| Q3 | Yes (default): "−84 +91 · fn"; the raw @@ goes in the VoiceOver hint and ⋯ › Copy as patch | Dr. Hutson, 2026-12-18 |
| Q4 | No (default): a fold is view state only, per hunk on the device (mobileStore); review state untouched | Dr. Hutson, 2026-12-18 |
| Q5 | Yes (default): at agent input boxes agentSessions.js recognises; never at a permission or choice prompt | Dr. Hutson, 2026-12-18 |
| Q6 | Yes (default): the landscape short layout drops the compose line | Dr. Hutson, 2026-12-18 |
| Q7 | Yes (default): combo keys as filled chips; peach means waiting | Dr. Hutson, 2026-12-18 |
| Q8 | Allowed (default), behind a confirmation, as the Sessions view's `shellPersist.stopSessions`; never a removed agent command | Dr. Hutson, 2026-12-18 |
| Q9 | Yes (default): swipe the bottom bar to switch sessions | Dr. Hutson, 2026-12-18 |
| Q10 | No (default): the accessory shows on tab roots only | Dr. Hutson, 2026-12-18 |
| Q11 | Yes (default): New agent primary, New shell secondary | Dr. Hutson, 2026-12-18 |
| Q12 | In scope (default): one button, Sync / Push N / none, reusing `paintAhead`'s push and the existing pull | Dr. Hutson, 2026-12-18 |
| Q13 | Yes (default): a swipe stages or unstages (`initSwipeToStage`); Discard behind a confirmation | Dr. Hutson, 2026-12-18 |
| Q14 | **No — collapse it.** A disconnected server's projects are not shown (no dimmed last-known rows). Its section keeps its header with the health shape + word and the inline error row (cause, host, hint), no project rows. Now shows no last-known rows for it. A deviation from projects C and states D | Dr. Hutson, 2026-12-18 |
| Q15 | Yes (default): Add project in the server's ⋯ | Dr. Hutson, 2026-12-18 |
| Q16 | Yes (default): a per-theme contrast floor, `--state-waiting-text` (themes.js), hsl(20,62%,42%) in Default-as-light; white badge number on peach | Dr. Hutson, 2026-12-18 |
| Q17 | Yes (default): invisible hit slop to 44pt, drawn size unchanged | Dr. Hutson, 2026-12-18 |
| Q18 | Default: the terminal starts at 19pt at the AX sizes and stays its own setting; the phone default becomes 13pt | Dr. Hutson, 2026-12-18 |
| Q19 | Yes (default): `role="slider"` with `aria-valuetext` | Dr. Hutson, 2026-12-18 |
| Q20 | Default: Done's check glyph with its own word and time ("Ended · 9:27"), under Done recently | Dr. Hutson, 2026-12-18 |
| Q21 | Yes (default): `uiScale` hidden on the phone and ignored there | Dr. Hutson, 2026-12-18 |
| Q22 | Default: one editor (mobileKeyEditor.js) as a large sheet from both places; session E is canonical | Dr. Hutson, 2026-12-18 |
| Q23 | Yes (default): a full-width Connect at the bottom | Dr. Hutson, 2026-12-18 |
| Q24 | No (default): no Top hit row; Return opens the first result | Dr. Hutson, 2026-12-18 |
| Q25 | Default: grabber and flick, as drawn (session H, J) | Dr. Hutson, 2026-12-18 |
| Q26 | Yes (default): a faded pad's first touch sends its key | Dr. Hutson, 2026-12-18 |
| Q27 | No (default): mirror the right hand's low spot; revisit after device testing | Dr. Hutson, 2026-12-18 |
| Q28 | No (default): the keyboard never opens by itself | Dr. Hutson, 2026-12-18 |
| Q29 | Yes (default): "Keyboard" | Dr. Hutson, 2026-12-18 |
| Q30 | No (default): no built-in Default Light; a test-only light source matching kit.css `.light`, plus a sample of Gogh light themes | Dr. Hutson, 2026-12-18 |
| Q31 | **Exclude haptics.** No ios_haptics.rs, no haptics.js, no haptics plugin. NAT1 is only `os_voiceover` and `os_increase_contrast`; dpad.js `createRepeat` returns no haptic kinds | Dr. Hutson, 2026-12-18 |
| Q32 | **Replace in place, no flag.** No `mobile.redesign` setting, no `mobileFlags.js`, no `?redesign=1`. Slices change the live iPhone UI as they land | Dr. Hutson, 2026-12-18 |
| Q33 | **No R1.** .devkit.toml is unchanged; the release is `kit push` then `scripts/spaces-dispatch.sh release.yml dry_run=false --wait` (after the preflight dispatch) | Dr. Hutson, 2026-12-18 |
| Q34 | **One release, when the full mobile experience is complete** (§7's definition of done). A device smoke test partway with a local dev build | Dr. Hutson, 2026-12-18 |

### What the answers change

These amend the rest of the plan; the lines that contradicted them are edited to match.

1. **No flag (Q32).** F1 drops `mobileFlags.js`, its test and the `mobile.redesign` key. N2's
   router replaces the old IA directly, but each registered view's stub renders the old screen's
   content where one exists (now and projects → today's servers/server rendering, search →
   today's search, settings → today's settings), so main stays usable until the screen's slice
   replaces it. `ui/e2e/mobile.test.js` is no longer frozen: the slice that replaces a screen
   moves that screen's old-IA tests out of mobile.test.js, rewriting them to pin the new screen
   in its own `ui/e2e/mobile<Screen>.test.js` (never deleting one without its replacement); the
   iPad tests stay untouched. Slices that edit mobile.test.js run one at a time. e2e uses
   `/app/?mobile=1`. X1 becomes the cleanup only: delete the old IA's leftover code and
   mobile.css rules, reshoot mobileShots.js, rewrite docs/mobile.md (no flag flip, no X1a/X1b
   split). Rollback is `jj revert` of the offending slice and a new release.
2. **No haptics (Q31).** NAT1's write set drops ios_haptics.rs and ui/src/haptics.js; DP2 has no
   haptics; §9's haptics row notes they're out.
3. **No R1 (Q33).** R2 uses `kit push` and the dispatch.
4. **Offline servers collapse (Q14).** NOW2 and PRJ1 implement the collapsed form: the header
   with health shape + word and the inline error row, no project rows, nothing last-known on
   Now. Both note it as a deviation from projects C and states D.

---

## 3. Architecture mapping

### The pattern to follow

The phone code already splits pure logic from DOM. [mobileNav.js](../../ui/src/mobileNav.js),
[mobileTabs.js](../../ui/src/mobileTabs.js), [mobileViewport.js](../../ui/src/mobileViewport.js),
[keyRow.js](../../ui/src/keyRow.js), [composeLine.js](../../ui/src/composeLine.js),
[connectStages.js](../../ui/src/connectStages.js) and [agentModel.js](../../ui/src/agentModel.js)
are pure, with no DOM at import, and pinned by `ui/test/<module>.test.js`. The DOM modules over
them are thin: [mobileUi.js](../../ui/src/mobileUi.js), [mobileTyping.js](../../ui/src/mobileTyping.js),
[mobileKeyEditor.js](../../ui/src/mobileKeyEditor.js), [mobileServerSheet.js](../../ui/src/mobileServerSheet.js).
The wiring is tested in [ui/e2e](../../ui/e2e) on the fake backend
([harness.js](../../ui/e2e/harness.js), [mobileFixture.js](../../ui/e2e/mobileFixture.js)).
Every new screen follows suit: a pure `*Model.js` (or a pure module named for its job) with a
unit test, a thin DOM module, its own stylesheet, and its own e2e file.

### Structure changes that keep slices apart

- **Per-screen stylesheets.** A new directory `ui/mobile/`, one sheet per screen (`tabbar.css`,
  `now.css`, `projects.css`, `project.css`, `project-files.css`, `project-changes.css`,
  `session.css`, `session-states.css`, `dpad.css`, `typing.css`, `review.css`, `search.css`,
  `settings.css`, `add-server.css`, `sheet.css`, `states.css`, `a11y.css`). F1 creates them all empty and links
  them all in [ui/index.html](../../ui/index.html) after `mobile.css` (line ~3884), so no later
  slice touches index.html. `ui/mobile/` is a new top-level entry of ui/, so F1 also adds the
  symlink `src-tauri/frontend/mobile -> ../../ui/mobile`. Without it the iOS build ships without
  the sheets; [src-tauri/tests/frontend_dist.rs](../../src-tauri/tests/frontend_dist.rs) fails
  until it's there. [ui/mobile.css](../../ui/mobile.css) keeps the tokens, the frame and today's
  rules. Old rules are deleted in the cleanup (X1).
- **A router with registered views (N2).** mobileUi.js becomes a router: `render()` looks the
  route's view up in a registry and calls its module. N2 registers every new view as a stub, so
  screen slices fill in their own module and never edit mobileUi.js. A stub renders the old
  screen's content where one exists (now and projects → today's servers/server rendering, search
  → today's search, settings → today's settings), so main stays usable until the screen lands (Q32). The contract:
  `registerView(name, { render(screen, route, ctx), chrome: { tabBar, accessory, largeTitle } })`,
  where `ctx` is `{ nav, setNav, push, pop, openSession(ref), openReview(target),
  compose(prefill), sheet(opts), menu(anchor, entries) }`. A slice that needs a new ctx hook asks
  the lead, who batches such requests into one small wiring slice.
- **Store keys up front (F1).** [mobileStore.js](../../ui/src/mobileStore.js) gets generic
  `storeGet(key)` / `storeSet(key, value)` and the named keys every slice needs (§ State below),
  so slices don't share edits to it.
- **Settings defaults up front (F1).** Every new `mobile.*` key goes into
  [settings.js](../../ui/src/settings.js) DEFAULTS (beside `mobile.keyRow.*`, line ~317) in F1.
- **Glyphs up front (F3).** Every new icon the mockups use (kit.css `.i-*`: `i-dpad`, `i-filter`
  and the rest) goes into [mobileIcons.js](../../ui/src/mobileIcons.js) in F3.
- **Events instead of edits.** Typing announces the keyboard with a `m-keyboard` CustomEvent
  (`{ up, short }`) on `window`, added in N2. The D-pad listens for it rather than editing
  mobileTyping.js.

### Tokens (F2)

- kit.css's roles (`--k-screen`, `--k-cell`, `--k-cell-press`, `--k-sep`, `--k-label(-2/-3)`,
  `--k-tint`, `--k-on-tint`, `--k-fill(-2)`, `--k-waiting/working/done/error`, the glass recipe)
  move into mobile.css's `html.mobile` block as `--m-*` roles. Glass is already there
  (`--m-glass-*`, the same recipe). Add the D-pad's thin glass (`--m-glass-thin`, kit.css
  `.dpad`), the Increase Contrast variants (accessibility D: denser 80% tint, 1pt rim,
  `--m-label-2/-3` a step up, a lighter tint) keyed on `html[data-contrast="more"]`, and the
  light roles keyed on `html[data-appearance="light"]` (the existing hook).
- The palette stays the theme's: themes.js `fromSource` already produces each theme's
  `--ctp-*`, and kit.css's `.light` values are what Default gives as a light source (Q30). No
  palette literal is copied into the app.
- **Peach contrast (Q16).** themes.js `makeTheme` gains semantic tokens for state text:
  `--state-waiting-text` (and, for symmetry, `-working`, `-done`, `-error`), darkened in light
  themes until `contrast()` (themes.js already exports it) is at least 4.5:1 on white. Dark
  themes keep the hue as it is. `--m-waiting` reads it. The desktop reads none of these, so it
  doesn't change. The badge's number on peach is white in light.

### Navigation (N1, N2)

Today: `TABS = ["servers", "search"]` and views `servers`, `server`, `project`, `deviceKey`,
`search`, `settings` (mobileNav.js header). New:

- `TABS = ["now", "projects", "settings", "search"]`. Search is the trailing tab, drawn as a
  separate circle (now A, search A).
- Root views: `now`, `projects`, `settings` (and its pushes `settingsAppearance`,
  `settingsKeyboard`, `settingsServer`, `deviceKey`), `search`.
- Pushed views: `project` (`id`, `seg`: sessions | files | changes, plus `path` for files),
  `session` (`id`, `ref`), `review` (`target`, `file`).
- `routeKey` ignores `seg` and the file path, as it ignores `pane` today.
- `hidesTabBar(route)`: true for every pushed view (Q2). The accessory shows only where the tab
  bar does (Q10).
- `accessory(s)` returns the last live session (`{ view: "session", id, ref }`), not the last
  project.
- `restoreNav` migrates a saved shape from before (`{ last: { view: "project", … } }`) to the
  new tabs. A saved route that is no longer valid falls back to `now`.
- `openFromSearch` pushes onto the tab the result belongs to (a session or project onto Projects)
  and keeps Back to Search, as today.
- Gestures stay pure and as they are (`edgeStart`, `swipeDecision`, `dragLines`, fling). N1 adds
  `tabBarMinimized(scrollY, dir)` (now B) and `titleCollapsed(scrollY, titleH)`.

N2 draws the tab bar ([now A, B](../iphone/now.html)): a floating glass capsule with three tabs,
the separate Search circle, minimise on scroll with the accessory going inline, and the
large-title collapse with the scroll-edge fade. The DOM goes in a new `mobileTabBar.js`; the
rules go in `ui/mobile/tabbar.css`.

### Screen by screen

"Changes" are edits to existing modules. "New" modules are listed pure first, then DOM.
State keys are listed under State below.

| Screens | Changes | New (pure → DOM, css) | Data |
|---|---|---|---|
| **Now** A, B, C; states A (first run), D (server unreachable), E (offline); accessibility A, F, G, H | mobileUi.js (router stub only, N2) | `mobileNowModel.js`: groups every agent card on every server into Waiting / Working / Done recently, plus "Can't reach" for down servers as the header and error row only, no last-known rows (Q14); sort; badge count; relative time ("2m", "2 min ago" at AX); the one-sentence VoiceOver label in the fixed order (accessibility H); the server strip model → `mobileNow.js`, `now.css` | agentStore.js `agentCards()` / `onAgentCards`, agentModel.js, remoteStatus.js `chipModel`, servers.js `serverGroups` |
| **Projects** A, B, C | the server ⋯ actions move out of `renderServer` (mobileUi.js); the leftovers go at X1 | `mobileProjectsModel.js`: sections per server with health (shape + word), the inline error row (cause, host, timeout, hint), no project rows for a disconnected server (Q14), branch with ahead/behind, waiting and working counts, VoiceOver sentence → `mobileProjects.js`, `projects.css` | anchors.js `anchorsSnapshot`, `gitReadout`, remoteStatus, remoteIncident.js `incidentMessage` |
| **Project** A (Sessions) | — | `mobileProjectModel.js`: header (name, branch capsule, server health), segment badges, agent and shell rows (shape, word, last line), bottom actions (New agent primary, Q11) → `mobileProject.js`, `project.css` | mobileTabs.js `mergeTabs` (session order), terminals.js `tabStates`, agentStore |
| **Project** B (Files) | — | breadcrumbs and list rows in `mobileFilesModel.js` → `mobileProjectFiles.js`, `project-files.css`. The LSP label is read from lspStatus | `fs_list` / `fs_search` invokes (as mobileUi.js `runSearch`), lspStatus.js |
| **Project** C (Changes) | today's `initSwipeToStage` and `paintAhead` move here | `mobileChangesModel.js`: upstream line, the one branch action (Sync / Push N / none, Q12), staged and unstaged groups → `mobileProjectChanges.js`, `project-changes.css` | the `git://status` snapshot (gitSnapshot), the existing git invokes |
| **Project** D (branch sheet) | — | `mobileBranchSheet.js` on the F6 sheet | the existing `#branch-menu` data source |
| **Session** A, C, D; states B, C, F | mobileTabs.js (reused for the order), terminals.js (claim size, `focusTerminal`) | `sessionBar.js`: the project's sessions in order, the current one, the neighbour peeking in, swipe → next/prev, adjustable value text (Q9) → `mobileSession.js` (glass top: back, title capsule with state, ⋯; collapses to a 30pt capsule while typing or with the pad on), `session.css`. `mobileSessionMenu.js` (session C: A−/A+, Rename, Copy screen, Select text, Customize keys, D-pad toggle, Close session with confirm, Q8). The states: connectStages.js `foldStages` (F3) for states B; the dropped banner and dimmed terminal for states C; the ended transcript with New session and Review for states F | terminals.js, remoteStatus, shellPersist.js `stopSessions` (Q8) |
| **Session** B (typing), D (landscape) | mobileTyping.js (compose line at the agent input, Q5; capsule chrome; dispatches `m-keyboard`), composeLine.js (`composeVisible` gains `agentInput`), mobileViewport.js (short layout drops the compose line, Q6), keyRow.js (`combo` chips, Q7) | the typing rules move out of mobile.css into `typing.css` at X1. Until then, overrides live in `typing.css` | agentSessions.js (the agent's input state) |
| **Session** E / **Settings** C (Customize keys) | mobileKeyEditor.js: becomes a large sheet on F6, ✓/× toolbar, filled combo chips, Move up / Move down actions (Q22) | — | `mobile.keyRow.*` settings (unchanged) |
| **D-pad**: session F, G, H, I, J, K, L, M | — | **`dpad.js`** (pure, below) → `mobileDpad.js`, `dpad.css` (no haptics, Q31) | keyRow.js `keyBytes`; terminals.js `appCursor` (`pane.term.modes.applicationCursorKeysMode`, terminals.js:192) |
| **Review** A, A′, B, C, D, E | agentReviewUi.js unchanged (the desktop's). The phone gets its own screen | `mobileReviewModel.js`: summary, file rows (letter, turn, +/−, VoiceOver sentence), commits filter, "not this agent's" group, hunk heads ("−84 +91 · fn", Q3), fold state (Q4), pager, AX gutter rule (accessibility C, D) → `mobileReview.js`, `review.css`. Quote in session → `ctx.compose("path:line ")` | agentReview.js (`diffHunks`, `attribution`, `turnsOf`, `listRows`, `hunkExcerpt`), gitHunks.js `wordDiffParts`, agentModel.js `reviewTarget` |
| **Search** A, B, C | `renderSearch` / `runSearch` / `commands` in mobileUi.js are replaced by SRCH1; the leftovers go at X1 | `mobileSearchModel.js`: scopes with counts (dimmed when empty, never reshuffled), groups sessions → commands → files, recents, the no-results reason (names the servers, kinds and project count; an offline server first) → `mobileSearch.js` (the field at the bottom, standing on the keyboard), `search.css` | `fs_search`, agentStore, anchors, the commands list |
| **Settings** A, B; session M (Keyboard) | settingsModal.js: `forPhone` hides `uiScale` (Q21). The rest of the settings stay reachable as the "more" rows (Terminal, Editor, Git, Notifications, About) | `mobileSettingsModel.js`: server rows with state words, the device key group, the terminal text stepper bounds, the theme grid filtered by appearance (themePicker.js) → `mobileSettings.js`, `ui/mobile/settings.css` | settings.js `getSetting` / `setSettings`, deviceKey.js, themes.js `loadCatalog` |
| **Add server** A, B, C, D | mobileServerSheet.js: restyled onto F6's sheet (large detent); full-width Connect at the bottom (Q23); stages folded to four (`foldStages`, F3); host-key-changed screen; Ready with the projects found | — | hostForm.js, sshModal.js's probe loop (unchanged) |
| **States** across screens | — | `mobileStates.js` (F3): `stateOf(card | server)` → `{ kind: waiting / working / done / ended / error / unknown, word, glyph, tone, label }`, the brief's vocabulary in one place; `states.css` draws the glyphs (the ring stands still under Reduce Motion) | — |
| **Accessibility** A–H | settings.js `applyGlass`'s sibling sets `html[data-contrast]`, `html[data-ax]`, `html[data-vo]`. ios_a11y.rs gains `os_voiceover` and `os_increase_contrast` for iOS (NAT1) | `mobileA11y.js` (pure): the AX size from the measured `-apple-system-body` font size, target-size and label rules for tests, the fade-off rule; `mobileAnnounce.js` (a polite live region, accessibility H); the large content viewer in `mobileLcv.js` (accessibility B) | WKWebView's `prefers-reduced-motion` and `prefers-contrast`; the native answers on boot and `app://resumed`, as `os_reduce_transparency` does |

### The D-pad (`dpad.js`, pure)

All the numbers come from session F to M; the tests assert them.

- `DPAD_SIZES = { small: 132, medium: 144, large: 156 }`. `geometry(size)` gives the center
  Enter diameter (58 at medium; at least 56 at small), the wedge depth (43 at medium), the 8pt
  hit slop past the rim, and the arrow targets (at least 44 at every size). Large is the default
  at the AX sizes (session M).
- `hitTest(x, y, geom)` → `"up" | "down" | "left" | "right" | "enter" | null`. A touch on a
  hairline goes to the nearer wedge, so there are no dead spots. Past rim + 8 is `null`.
- `padBytes(key, { appCursor })`: arrows through keyRow.js `keyBytes(key, { appCursor })`, so
  ↓ is `ESC [ B`, or `ESC O B` under DECCKM. Enter is `keyBytes("enter")` = `\r`. Sticky ctrl
  and alt never apply (session G, note 3).
- `createRepeat({ delay: 400, interval: 83, enabled })`: a state machine on an injected clock.
  Down sends at once. The first repeat comes after 400ms, then one every 83ms until up. Sliding
  onto another wedge changes the direction without lifting. Sliding off the pad stops it.
  Returns no haptic kinds (Q31).
- `fadeOpacity({ idleMs, fade, voiceOver, increaseContrast, reduceTransparency })` → 1 or 0.35
  after 4000ms. Never faded under VoiceOver, Increase Contrast or Reduce Transparency, or with
  fade off. A faded pad's first touch still sends (Q26).
- `snapSpots(viewport, insets, size, bar)` gives four spots (low left, low right, high left, high
  right) inside the safe areas, 14pt above the full bar or down in the thumb zone with the bar
  minimised (session L). `nearestSpot(point, spots)`. `tuckOnFlick(velocity, point, viewport)` →
  `"left" | "right" | null`. The tuck tab is 26pt drawn and 44×64 to hit (session J).
- `placement({ orientation, hand, keyboardUp, barMinimized, spot, tucked })`: hidden while the
  keyboard is up (session L, note 4); in landscape with the keyboard down, a 160pt column on the
  hand's side (session K), which changes the terminal's columns (the size claim follows).
- Settings (F1 adds the defaults): `mobile.dpad` (off), `mobile.dpad.hand` ("right"),
  `mobile.dpad.size` ("medium"), `mobile.dpad.fade` (true), `mobile.dpad.repeat` (true).
  Device-local in mobileStore: `dpadSpot` (`{ portrait, landscape }`) and `dpadTucked`.

`mobileDpad.js` (DOM) draws it from kit.css's `.dpad` (wedges, center, slots, handle, puck,
`.touch`). It uses pointer events with `touch-action: none` on the pad only, and writes bytes
the way mobileTyping.js does: through xterm's `input()`, so the size claim and the paste gate
see them. VoiceOver: one group "Arrow keys", five buttons in reading order with the hint "Sends
to <agent>", the grabber labelled "Move D-pad" with an action per spot, and "Show D-pad" on the
tuck tab (session G, H, J).

### State and settings keys

| Key | Where | Owner slice |
|---|---|---|
| `mobile.dpad`, `.hand`, `.size`, `.fade`, `.repeat` | settings.js | F1 |
| `termFontSize` (phone default 12 → 13, Q18) | settings.js | A11Y1 |
| nav `{ tab, last }` (migrated) | mobileStore `NAV` | N1 |
| `searchRecents`, `nowServerFilter`, `reviewFolds`, `dpadSpot`, `dpadTucked`, `projectSeg` | mobileStore (named in F1) | F1 names them; each screen slice uses its own |
| `mobile.keyRow.terminal` / `.editor` | settings.js (unchanged) | — |

---

## 4. Workstreams and order

Each slice is sized for one subagent in one worktree, landing one commit (`kit merge` squashes),
occasionally two. At most four run at once, and no two at once may touch the same file. The
"Files" column is the slice's write set. A slice that finds it needs a file outside its set
stops and asks the lead.

### Hot files and who owns them

| File | Only these slices write it |
|---|---|
| ui/index.html | F1 |
| ui/mobile.css | F2, X1 |
| ui/src/settings.js | F1, then A11Y1 (serial) |
| ui/src/mobileUi.js | N2, then lead-batched wiring slices, then X1 |
| ui/src/mobileNav.js, ui/test/mobileNav.test.js | N1 |
| ui/src/mobileStore.js | F1, N1 (serial) |
| ui/src/mobileTyping.js, keyRow.js, composeLine.js, mobileViewport.js | SES3 |
| ui/src/themes.js, ui/test/themes.test.js | F2 |
| ui/src/connectStages.js, mobileIcons.js | F3 |
| src-tauri/src/lib.rs, src-tauri/src/web/dispatch.rs | NAT1 |
| design/app/demo.ts, ui/e2e/mobileFixture.js | F4, then by lead request |
| ui/e2e/mobile.test.js | nobody adds to it. The slice that replaces a screen moves that screen's old-IA tests out, rewritten in its own `ui/e2e/mobile<Screen>.test.js` (one such slice at a time); the iPad tests stay untouched. X1 removes what's left of the old IA |
| ui/e2e/mobileShots.js | X1 |

### Slices

| ID | Slice | Files (write set) | Depends on | Screens |
|---|---|---|---|---|
| **F1** | Scaffold: `ui/mobile/` with empty sheets, linked in index.html; the `src-tauri/frontend/mobile` symlink; settings defaults; mobileStore generic keys; a CSS scope test | ui/index.html, ui/mobile/*.css, src-tauri/frontend/mobile, ui/src/settings.js, ui/src/mobileStore.js, ui/test/mobileCssScope.test.js | — | — |
| **F2** | Tokens: kit roles → `--m-*`, light, Increase Contrast, thin glass; the `--state-*-text` floor | ui/mobile.css, ui/src/themes.js, ui/test/themes.test.js | F1, Q16, Q30 | accessibility D, G |
| **F3** | State vocabulary, glyphs, stage folding, hit-slop helper | ui/src/mobileStates.js, ui/test/mobileStates.test.js, ui/src/connectStages.js, ui/test/connectStages.test.js, ui/src/mobileIcons.js, ui/mobile/states.css | F1, Q20 | states (vocabulary), accessibility F |
| **F4** | The mockup world: the servers studio, box, pi (pi down), the projects, agents in every state with the mockups' last lines; shared by e2e and the demo | ui/e2e/iphoneWorld.js (new), ui/e2e/mobileFixture.js, design/app/demo.ts | F1 | — |
| **F5** | The comparison and a11y harness: `mockupShots.js` (§5) and `a11yChecks.js` (target sizes, names, contrast) | ui/e2e/mockupShots.js, ui/e2e/a11yChecks.js | F4 | — |
| **F6** | Sheets with detents (medium/large, drag, × / swipe to dismiss, ask-if-dirty) and the glass pull-down menu | ui/src/sheetDetents.js, ui/test/sheetDetents.test.js, ui/src/mobileSheet.js, ui/mobile/sheet.css | F2 | project D, add-server A, session C, E |
| **N1** | The nav model (§3 Navigation) | ui/src/mobileNav.js, ui/test/mobileNav.test.js, ui/src/mobileStore.js | F1, Q2, Q10 | — |
| **N2** | Router, view registry with stubs, tab bar, Search circle, accessory, minimise on scroll, large title, the `m-keyboard` event; stubs render the old screens (Q32) | ui/src/mobileUi.js, ui/src/mobileTabBar.js, ui/mobile/tabbar.css, ui/e2e/mobileShell.test.js | N1, F2, F3 | now A/B (chrome), accessibility B (LCV hook) |
| **NAT1** | Native iOS: `os_voiceover` and `os_increase_contrast` on iOS (no haptics, Q31), web-dispatch entries, demo stubs not needed (unknown commands return null) | src-tauri/src/ios_a11y.rs, src-tauri/src/lib.rs, src-tauri/src/web/dispatch.rs | F1 | accessibility |
| **DP1** | `dpad.js`, pure (§3) | ui/src/dpad.js, ui/test/dpad.test.js | F1, Q25–Q27 | session F–K numbers |
| **NOW1** | Now list | ui/src/mobileNowModel.js (+test), ui/src/mobileNow.js, ui/mobile/now.css, ui/e2e/mobileNow.test.js, ui/e2e/mobile.test.js (moving old tests) | N2, F3, F4, Q17, Q19 | now A, B; accessibility A, F, H |
| **NOW2** | Now's states; a down server collapsed (Q14, a deviation from states D) | same files as NOW1 | NOW1, Q14 | now C; states A, D, E; accessibility G |
| **PRJ1** | Projects; a disconnected server collapsed (Q14, a deviation from projects C) | ui/src/mobileProjectsModel.js (+test), ui/src/mobileProjects.js, ui/mobile/projects.css, ui/e2e/mobileProjects.test.js, ui/e2e/mobile.test.js (moving old tests) | N2, F3, Q14, Q15 | projects A, B, C |
| **PJ1** | Project header, segments, Sessions, bottom actions | ui/src/mobileProjectModel.js (+test), ui/src/mobileProject.js, ui/mobile/project.css, ui/e2e/mobileProject.test.js | N2, F3, Q11 | project A |
| **PJ2** | Files segment | ui/src/mobileFilesModel.js (+test), ui/src/mobileProjectFiles.js, ui/mobile/project-files.css, ui/e2e/mobileProjectFiles.test.js | PJ1 | project B |
| **PJ3** | Changes segment | ui/src/mobileChangesModel.js (+test), ui/src/mobileProjectChanges.js, ui/mobile/project-changes.css, ui/e2e/mobileProjectChanges.test.js | PJ1, Q12, Q13 | project C |
| **PJ4** | Branch sheet | ui/src/mobileBranchSheet.js, ui/e2e/mobileBranch.test.js | PJ1, F6 | project D |
| **SES1** | Session chrome and session bar | ui/src/sessionBar.js (+test), ui/src/mobileSession.js, ui/mobile/session.css, ui/e2e/mobileSession.test.js | N2, Q9 | session A |
| **SES2** | The ⋯ menu, Close session | ui/src/mobileSessionMenu.js, ui/e2e/mobileSessionMenu.test.js | SES1, F6, Q8, Q18 | session C |
| **SES3** | Typing and landscape | ui/src/mobileTyping.js, ui/src/composeLine.js (+test), ui/src/mobileViewport.js (+test), ui/src/keyRow.js (+test), ui/mobile/typing.css, ui/e2e/mobileTyping.test.js | SES1, Q5, Q6, Q7 | session B, D; accessibility E |
| **SES4** | Session states | ui/src/mobileSessionStates.js (+ pure test), ui/mobile/session-states.css, ui/e2e/mobileSessionStates.test.js | SES1, F3 | states B, C, F |
| **DP2** | The D-pad on screen: draw, press, repeat, fade, drag, snap, tuck (no haptics, Q31) | ui/src/mobileDpad.js, ui/mobile/dpad.css, ui/e2e/mobileDpad.test.js | DP1, SES1, Q28 | session F, G, H, I, J |
| **DP4** | Landscape column, the bar toggle and ⋯ item, Settings › Keyboard | ui/src/mobileDpad.js, ui/mobile/dpad.css, ui/src/mobileSettingsKeyboard.js, ui/e2e/mobileDpad.test.js | DP2, SES2, SET1, Q29 | session K, L, M |
| **REV1** | Review summary and file list | ui/src/mobileReviewModel.js (+test), ui/src/mobileReview.js, ui/mobile/review.css, ui/e2e/mobileReview.test.js | N2, F3 | review A, A′ |
| **REV2** | The diff | same as REV1 | REV1, Q3, Q4 | review B, C, D; accessibility D |
| **REV3** | Long press and Quote in session | same as REV1 | REV2, SES3 (compose prefill) | review E |
| **SRCH1** | Search | ui/src/mobileSearchModel.js (+test), ui/src/mobileSearch.js, ui/mobile/search.css, ui/e2e/mobileSearch.test.js, ui/e2e/mobile.test.js (moving old tests) | N2, F4, Q24 | search A, B, C |
| **SET1** | Settings root, Appearance | ui/src/mobileSettingsModel.js (+test), ui/src/mobileSettings.js, ui/mobile/settings.css, ui/src/settingsModal.js, ui/test/settingsModal.test.js, ui/e2e/mobileSettings.test.js, ui/e2e/mobile.test.js (moving old tests) | N2, Q21, Q29 | settings A, B |
| **SET2** | Customize keys as a sheet | ui/src/mobileKeyEditor.js, ui/e2e/mobileKeyEditor.test.js | SET1, F6, SES3 (chips), Q22 | settings C, session E |
| **ADD1** | Add server | ui/src/mobileServerSheet.js, ui/mobile/add-server.css, ui/e2e/mobileAddServer.test.js | F6, F3, Q23 | add-server A–D |
| **A11Y1** | Dynamic Type (AX sizes, reflow), Increase Contrast, Reduce Motion, VoiceOver flag plumbing; terminal start size | ui/src/mobileA11y.js (+test), ui/src/settings.js, ui/mobile/a11y.css, ui/e2e/mobileA11y.test.js | F2, NAT1, F1, Q18, Q21 | accessibility A, C, D, E, F |
| **A11Y2** | Large content viewer, announcements, the full a11y audit across every screen | ui/src/mobileLcv.js, ui/src/mobileAnnounce.js, ui/e2e/mobileA11y.test.js | all screen slices, A11Y1 | accessibility B, H |
| **X1** | Cleanup: the old IA's leftover code and mobile.css rules deleted (Servers/server views, the panel's tab strip, the Files/Changes drawer, old search); mobileShots.js reshot under mockup IDs; docs/mobile.md's iPhone section rewritten | ui/src/mobileUi.js, ui/mobile.css, ui/e2e/mobile.test.js, ui/e2e/mobileShots.js, docs/mobile.md | everything above | all |
| **X2** | The full gate and the device check (§7) | none (fixes go back to the owning slice's files as their own slices) | X1 | all |
| **R2** | Release (lead, main checkout): `kit push` + the dispatch (§8) | — | X2 | — |

X1 is one slice: the cleanup after every screen has replaced its old one (no flag to flip, Q32).

### The graph and the waves

```
F1 ─┬─ F2 ─┬─ F6 ─────────────┬─ PJ4, SES2, SET2, ADD1
    ├─ F3 ─┤                  │
    ├─ F4 ─┼─ F5              │
    ├─ N1 ─┴─ N2 ─┬─ NOW1 ─ NOW2
    ├─ DP1        ├─ PRJ1
    └─ NAT1       ├─ PJ1 ─┬─ PJ2, PJ3, PJ4
                  ├─ SES1 ┼─ SES2, SES3, SES4, DP2 (with DP1) ─ DP4 (with SES2, SET1)
                  ├─ REV1 ─ REV2 ─ REV3 (with SES3)
                  ├─ SRCH1
                  └─ SET1 ─ SET2
A11Y1 after F2 + NAT1; A11Y2 after every screen; X1 → X2 → R2
```

Waves, four at a time, starting each slice as a slot frees and its inputs land:

1. **F1** alone (it touches index.html, settings.js and mobileStore.js).
2. **F2, F3, F4, N1.**
3. **N2** (long: start it first), **DP1, NAT1, F6**; then **F5** when a slot frees.
4. After N2: **NOW1, SES1, PJ1, PRJ1.**
5. **REV1, SRCH1, SET1, ADD1**, filling in **NOW2, PJ2, PJ3, SES2, SES3, SES4, DP2** as slots free.
   SES2 and SES3 can run together (different files). DP2 needs SES1 and DP1.
6. **PJ4, SET2, REV2, DP4, A11Y1**, then **REV3**, then **A11Y2.**
7. **X1**, then **X2**, **R2.**

Rust builds are heavy and the guard limits concurrent builds, so NAT1 is the only Rust slice
and nothing else running alongside it builds Rust. F1's `cargo test --test frontend_dist` is
the one other Rust run.

---

## 5. TDD protocol per slice

Every slice runs these steps in its worktree, in order.

1. **Read** the slice's mockup screens (the page in a browser at
   `http://127.0.0.1:4747/iphone/<page>.html`, and its source for the numbers in the notes and
   kit.css), the modules in its write set, and their existing tests.
2. **Red: the unit test first.** `ui/test/<module>.test.js`, `import { test, expect } from
   "bun:test"`, importing the pure module by relative path (as
   [keyRow.test.js](../../ui/test/keyRow.test.js) does). Pin the mockup's numbers and words:
   sizes (44pt targets, the pad's 144/58/43/8, the 160pt column), timings (400ms, 83ms, 4s,
   35%), the strings VoiceOver reads (accessibility H's table), state words, the order of
   groups. Run `bun test ui/test/<module>.test.js` and see it fail for the right reason.
3. **Green: the pure module.** Run the same command until it passes.
4. **The DOM module and its stylesheet**, registered in place of the stub (no flag, Q32). Move
   the screen's old-IA tests out of ui/e2e/mobile.test.js into the new e2e file, rewritten to
   pin the new screen.
5. **The wiring test** in `ui/e2e/mobile<Screen>.test.js`, on the fake backend with the F4
   world (`bootPhone(pw, …)` from mobileFixture.js, at `/app/?mobile=1`).
   Assert what a person can see and do: the rows in their groups, a tap pushes the right route,
   the bytes written (`ui.backend.callsOf("pty_write")`, as mobile.test.js's `writes`), that the
   keyboard doesn't open by itself. Run it with
   `HUT_E2E_REQUIRED=1 bun test ui/e2e/mobile<Screen>.test.js`: without that variable a
   worktree with no `ui/e2e/node_modules` skips and "passes" with 0 tests. Install once per
   worktree with `bun install --cwd ui/e2e --frozen-lockfile` (Chromium is in the shared
   Playwright cache; if it's missing, scripts/check.sh's line installs it).
6. **Accessibility as tests**, in the same e2e file, through F5's `ui/e2e/a11yChecks.js`:
   - every interactive element on the screen has a hit box of at least 44×44 (`boundingBox()`
     of the element or its hit-slop pseudo-element);
   - every control has an accessible name (`locator.ariaSnapshot()` has no unnamed button), and
     a row is one element whose label follows accessibility H's order;
   - Reduce Motion (`page.emulateMedia({ reducedMotion: "reduce" })`): no running animation on
     the working ring, the pad's slides become fades;
   - Reduce Transparency (`html[data-glass="solid"]`): every glass control's computed
     `backdrop-filter` is `none` with a 1px border;
   - Increase Contrast (`html[data-contrast="more"]`) where the screen has accessibility D's
     changes;
   - contrast: state words and labels measured from computed colours with themes.js `contrast`,
     at least 4.5:1 for text, dark and light (Q30's light source).
7. **Visual comparison** with F5's `bun ui/e2e/mockupShots.js <page> <letters> [outDir]`. It
   screenshots the mockup's `figure.shot` `.phone` for each letter from kit trace (the mockups
   are on main, so the main checkout's site is right for them) and the same state in this
   worktree's app on the fake backend at 390×844, 1x (headless Chromium draws no xterm text at
   2x, as mobileShots.js notes), with the insets set to the mockup's (59pt status bar, 34pt home
   indicator; mobileFixture.js `phoneInsets` uses 47 today). It writes `<page>-<letter>.mock.png`,
   `.app.png` and a side-by-side `index.html` to `.scratch/mockup-shots/`. The agent reads both
   images (the Read tool shows them) and fixes what differs: layout, sizes, words, states,
   colours. Differences that are deliberate (real data in place of the mockup's text, a
   WKWebView limit) go in the commit body. Text and pixel-exact matching are not the goal; the
   numbers are, and those are asserted in steps 2 and 6.
8. **Before landing, the narrowest checks**: the slice's unit files, its e2e file, and
   `bun test ui/test/mobileCssScope.test.js ui/test/noAgentControl.test.js` (scope and the
   non-goal). If the slice touched Rust: `cargo test --manifest-path src-tauri/Cargo.toml
   --test <name>` for the affected test and `cargo clippy --manifest-path src-tauri/Cargo.toml
   --target aarch64-apple-ios --lib -- -D warnings` (the iOS target is installed on this Mac).
9. **The full suite before release only** (X2): `scripts/check.sh` (the ui unit suites, the e2e
   suites with `HUT_E2E_REQUIRED=1`, and cargo when src-tauri/ changed), plus clippy for the
   desktop and iOS (§7).

For a pure refactor (N2's router, X1's deletions), the existing e2e tests are the red/green: they
must pass before and after, and any test that pins the old IA is rewritten in the same slice to
pin the new one, never deleted without a replacement.

---

## 6. Landing protocol

- **One worktree per slice**: the lead spawns a subagent with `isolation: "worktree"` (a jj
  workspace under `.worktrees/`). No git writes anywhere; jj only (the `jj` skill).
- **Describe and land**: `jj describe -m "feat(mobile): <what changed, for a person>"` plus a
  body paragraph `-m "Slice: NOW1. Screens: now A, B. Deviations: …"`, then
  `kit merge -m "feat(mobile): …"` with the same subject. kit squashes, rebases onto main and
  moves main. Scopes, from the log's conventions: `feat(mobile)` / `fix(mobile)` for the phone
  UI, `feat(ios)` for the native side, `test(e2e)` for harness-only slices, `docs(mobile)` for
  docs/mobile.md. The subject is what the release notes show (§8), so write it for the user.
- **Never** move `main` by hand, `jj git push`, or `git push`. Pushing is `kit push` (the lead,
  when it wants origin current) or `kit release`.
- **Conflicts**: kit merge reports them. Fix forward in the worktree as the jj skill says
  (`jj new <change>`, edit, `jj squash -u`, `jj log -r 'conflicts()'` empty, `kit merge` again).
  A conflict in a hot file means the ownership table was broken: the lead finds out why.
- **The design site shows main.** kit trace serves the main checkout and reloads open pages, so
  the user watches `/view/phone` (and `/app/?mobile=1`) change as slices
  land. A worktree's preview before landing: `kit trace serve --port $(kit port)` from the
  worktree.
- **Keeping the served checkout current.** The main checkout's working copy (`default@`) can sit
  on another session's unlanded changes on top of an older main, and then the site serves old
  code. The lead checks after landings: `jj log -r 'main..default@'`. If `default@` doesn't
  descend from the current main, the lead (in the main checkout) runs
  `jj rebase -s 'roots(main..default@)' -o main`. That rebase moves the other session's
  changes without touching their content. If it reports a conflict, `jj undo` and tell the user;
  never resolve someone else's change. Never `jj edit`, `jj new` or `jj abandon` in the main
  checkout.
- **Other live sessions**: before each wave, `kit list` and the session context name the other
  agents and the files they're changing. A slice never edits those files; if it must, the lead
  asks the user.
- **kit trace pins during the build**, per the trace-comments skill: `kit trace comments --open`
  at the start of each wave; one subagent per pin (they count against the four slots). A pin on
  a mockup page is **design first**: change the mockup, land it; then a separate follow-up
  subagent lands the same change in the app. If the screen's slice hasn't started, fold the
  change into that slice's brief instead. A pin on `/view/phone` or `/app/` goes straight to the
  app. `kit trace done <id> --note …` and `kit trace rm <id>` only after the change is in main. A
  pin that needs a decision goes back to the user (AskUserQuestion) and into the Decisions log.

---

## 7. Definition of done

### Per screen (per slice)

- Every mockup screen the slice names has a side-by-side in `.scratch/mockup-shots/` that the
  agent compared, and the commit body lists the deliberate differences.
- Its pure module has a unit test that pins the mockup's numbers, words and order. Its e2e file
  covers the wiring.
- The accessibility checks of §5.6 pass for the screen, dark and light.
- `ui/test/mobileCssScope.test.js` passes (every rule in `ui/mobile/*.css` starts with
  `html.mobile`, so the desktop and the iPad can't change), and the iPad tests in
  ui/e2e/mobile.test.js still pass.
- noAgentControl.test.js passes: no new button approves, stops or deletes an agent.
- Landed with `kit merge`, and visible on the design site.

### For the whole effort

- Every screen on every mockup page is matched: now A–C; projects A–C; project A–D; session A–M;
  review A, A′, B–E; search A–C; settings A–C; add-server A–D; states A–F; accessibility A–H.
- `scripts/check.sh` is green from the main checkout's tip (ui unit, ui e2e, cargo test).
- Clippy is clean for both targets: `cargo clippy --manifest-path src-tauri/Cargo.toml
  --workspace --all-targets -- -D warnings` and the same with `--target aarch64-apple-ios`
  (68a1a488 made both pass; keep it so).
- `cargo test --manifest-path src-tauri/Cargo.toml --test frontend_dist` passes (the new
  `ui/mobile/` ships).
- The iOS app builds: locally with `cargo tauri ios build` (debug, or the simulator for a
  WKWebView check), and for real in the release's `testflight` job (archive and export run only
  on the runner: scripts/testflight.sh sources scripts/lib/runner-only.sh).
- `bun ui/e2e/mobileShots.js` shoots the new screens under the mockup IDs (X1), and a person has
  looked at the set.
- The device check (X2): the user, on an iPhone, runs a local dev build or an internal
  TestFlight build through the Now → session → D-pad → review path, with VoiceOver, Larger Text
  at AX3, Reduce Motion, Reduce Transparency and Increase Contrast each on once.
- docs/mobile.md's iPhone section describes the new IA (X1). Its non-goals are unchanged.
- The old IA's code and rules are gone (X1), in this one release (Q34).

---

## 8. Release

### What `kit release` does, and why it won't work here as is

`kit release` (from the main checkout, clean, on main) runs: (1) `kit push`; (2) the repo's
release step, from `[release] run` in .devkit.toml; (3) reads the version and pushes the tag if
it's only local; (4) with `spaces`, `kit spaces release-check V` (waits for the Release run to
go green, the Spaces release to exist and the registry's `:latest` to be V), then
`kit spaces latest V`; (5) deploys `[release] devices`. It runs only from the main checkout; from
a worktree it refuses and says so.

term.hut has **no `[release]` block**. kit then falls back to `scripts/release.sh`
(src-tauri/crates/hut-kit/src/ops/ship.rs `release_config`), which sources
scripts/lib/runner-only.sh and **refuses on any Mac but the release mini (m4mini64)**. On this
laptop (m5max128), `kit release` would push main in step 1 and then fail in step 2.

term.hut's real release is the CI train: `scripts/spaces-dispatch.sh release.yml dry_run=false
--wait` (scripts/land-milestone.sh does the same). On the runners,
[.workflows/release.yml](../../.workflows/release.yml) skips if main hasn't moved since the last
`v*` tag. Otherwise it bumps every manifest to main's ID `YYMMDD.HHMM.N` (scripts/version.sh);
builds hut-server and the signed, notarised dmg; commits `release <ID>` with every commit
subject since the last tag as its body (scripts/ci/commit-release.sh: **that body is the
changelog**; there is no CHANGELOG file) and tags `v<ID>`; builds the Linux and Arch packages;
publishes to the GitHub release repo; updates the Homebrew cask; and runs the `testflight` job:
archive, sign and upload to App Store Connect, then `--external` (adds the build to the "public
beta" group and submits it for Beta App Review). The marketing version is App Store Connect's
next (27.1 all of December 2026); the build number is the ID.

### R1: dropped (Q33)

No `[release]` block; .devkit.toml is unchanged. R2 releases with `kit push` and the dispatch.

### R2: the release (the lead, in the main checkout)

Preconditions:
- X2 is done: `scripts/check.sh` green, clippy clean for both targets, the device check passed.
- Main is clean and current: `jj st` shows nothing but the empty `@` on main, and other
  sessions' unlanded work isn't in the way (`kit list`).
- The preflight passes: `scripts/spaces-dispatch.sh release.yml --wait` (dry_run defaults to
  true, so this checks the delta, .env, signing identity, updater key, Linux signing secret,
  push access and the release-repo token, and builds nothing).
- The dispatch token is readable: `SPACES_TOKEN`, or `~/code/.spaces-tok` (present).

Steps:
1. `kit push`, then `scripts/spaces-dispatch.sh release.yml dry_run=false --wait` (Q33: no R1).
2. Fetch what the runner made: `jj git fetch`, then read the release commit and its tag (`jj log
   -r 'tags()' -n 3`, or `git log -1 v<ID>`). The release commit body lists the slices' subjects.

Verification:
- The run is green in Spaces, every job (`release`, `linux`, `arch`, `publish`, `brew`,
  `testflight`).
- `https://hutsonlabs.com/termhut/download` serves the new version (the `brew` job checks this).
- The desktop: the updater offers the release, and a smoke test on the Mac shows no change in the
  desktop layout.
- TestFlight: the build appears as 27.1 (<ID>) for internal testers; external testers get it
  after Beta App Review. If the `testflight` job ends "still processing", re-run only the
  distribution: `scripts/spaces-dispatch.sh testflight-distribute.yml version=<ID> --wait`.
- On the phone: install from TestFlight and repeat the device check.

Rollback:
- There is no flag (Q32). A bad slice: `jj revert -r <change> -B @` in a worktree, `kit merge`,
  then cut a new release (a new commit gets a new ID; release.sh refuses a tag that exists).
- TestFlight: expire the bad build in App Store Connect (manual). A published desktop release
  can't be unpublished; the next release supersedes it through the updater.

### What the user must know

- **`kit release` fails on this laptop** (no `[release]`; release.sh refuses off the mini), and
  R1 is dropped (Q33). Release with `kit push` and `scripts/spaces-dispatch.sh` as above.
- **Signing and secrets live on the runner** (the M4 mini): the apple-signing keychain
  (Developer ID, Apple Distribution, the updater key), the release `.env` (`TERMHUT_RELEASE_ENV`
  or ~/runners/term.hut/.env), `RELEASES_TOKEN`, `TAURI_SIGNING_PRIVATE_KEY`. Nothing to do on
  the laptop if the preflight passes.
- **External TestFlight needs Apple's Beta App Review**, which can take a day; internal testers
  get the build as soon as it's processed.
- **The release ships the desktop too.** Every release is the whole train: the dmg, the Linux
  packages and the Homebrew cask go out with the iPhone build.

---

## 9. Risks

| Risk | Mitigation |
|---|---|
| **Glass over a live terminal.** docs/mobile.md: a blur over xterm's canvas repaints every frame. The redesign puts glass over the terminal (session A's top bar, the capsule, the D-pad's 1.5pt blur). | Measure on a device in SES1 and DP2 (Safari Web Inspector's timeline on a dev build). If frames drop, the glass over the terminal goes tint-only (no `backdrop-filter`) and the commit says so. Reduce Transparency already removes the blur. |
| **The keyboard and the visual viewport.** WKWebView doesn't resize the layout viewport. Landscape with the keyboard leaves about 390pt. | Keep mobileViewport.js's model (`keyboardHeight`, `shortScreen`); the D-pad listens to `m-keyboard` instead of measuring again; e2e fakes the keyboard as mobileShots.js does (`--m-kb`, `data-mkb`). |
| **Safe areas.** The mockups draw a 59pt status bar; the fixture pretends 47; landscape has 59pt ears on both sides. | F5 sets the mockup's insets for comparisons; layouts use `--m-sat/sab/sal/sar` only; DP1's spots and K's column are computed inside the insets, and the tests use both. |
| **Gestures colliding.** A drag on the terminal scrolls, a long press selects, the left edge goes back, the bar swipes sessions, the pad drags. | Each gesture has one owner (mobileNav.js `edgeStart`, termScroll.js, `sessionBar.js`, `dpad.js` hit tests); the pad stops listening while it's being dragged (session H). The e2e tests drive each gesture next to the others. |
| **VoiceOver needs native code.** WebKit has no VoiceOver flag and no large content viewer. Haptics are out (Q31). | NAT1 adds the native commands; the large content viewer is drawn in the page (accessibility B); `role="slider"` with `aria-valuetext` stands in for "adjustable". |
| **Dynamic Type in a webview.** The app sizes UI by `rem` and `uiScale`. | A11Y1 reads the content size from a probe with `font: -apple-system-body` (WebKit sizes it to the user's text size), sets `html[data-ax]` and the root size from it, and hides `uiScale` (Q21). The bars cap their size (accessibility A, note 4). |
| **The size claim.** The ⋯ menu's A− / A+, the AX sizes and the D-pad column all change the terminal's columns. | They go through the existing claim path (terminals.js `claimFront`, `scheduleFit`); e2e asserts the pty resize. |
| **Desktop or iPad regressions.** | The `html.mobile` scope test; the iPad e2e tests; new themes.js tokens unused outside the phone; `jj revert` and a new release (no flag, Q32). |
| **Hot-file conflicts.** mobileUi.js (1469 lines), mobile.css, index.html, settings.js. | The ownership table (§4), the router registry, F1's up-front links, keys and glyphs. |
| **Other live sessions in the checkout.** Another agent's worktree may change the same files; the main checkout's working copy may carry another session's unlanded commits. | `kit list` before each wave; never edit their files; the served-checkout rebase in §6, which never resolves their conflicts. |
| **A stale served checkout.** The site shows an old main, and the user reviews the wrong thing. | The §6 check after landings. Say in chat which main commit the site is serving. |
| **The release path.** §8: `kit release` isn't wired; the first release under the ID scheme; Beta App Review delays. | `kit push` and the dispatch (no R1, Q33), the preflight dispatch, `jj revert` and a new release. |
| **Disk and build limits.** The guard denies builds when space is low or too many run. | One Rust slice at a time; the narrowest test; follow the guard's message. |
| **The demo and the fixture drifting from the mockups.** | One world module (F4) for both. |

---

## 10. Agent prompt templates

### A slice

> You are building slice **{ID}: {name}** of the iPhone redesign. The plan is
> design/plans/iphone-redesign.md: read §1, §3 (your rows), §5 and §6 first, and the Decisions
> log for {Q-list}.
>
> **Screens:** {page} {letters} (http://127.0.0.1:4747/iphone/{page}.html; source
> design/iphone/{page}.html and design/iphone/kit.css). The mockup is the source of truth for
> the layout, sizes, words and states.
>
> **Write set** (touch nothing else; if you need another file, stop and say which and why):
> {files}.
>
> **Already landed that you build on:** {deps and their modules/APIs, e.g. "N2's
> registerView(name, { render(screen, route, ctx), chrome })", "F3's mobileStates.stateOf"}.
>
> **Do:** follow §5 in order: the failing unit test (`bun test ui/test/{module}.test.js`), the
> pure module, the DOM module in place of the stub (no flag), the e2e file (moving the screen's
> old-IA tests out of ui/e2e/mobile.test.js)
> (`HUT_E2E_REQUIRED=1 bun test ui/e2e/{file}`, after `bun install --cwd ui/e2e
> --frozen-lockfile`), the accessibility checks, and the side-by-side with
> `bun ui/e2e/mockupShots.js {page} {letters}`. Read both images and fix what differs.
>
> **Don't:** add any control that approves, stops or deletes an agent; style anything outside
> `html.mobile`; edit mobileUi.js, index.html, mobile.css or settings.js unless they're in your
> write set; run git writes.
>
> **Land:** run the narrowest checks of §5.8, then
> `jj describe -m "feat(mobile): {subject a user would understand}" -m "Slice: {ID}. Screens:
> {…}. Deviations: {…}"` and `kit merge -m "feat(mobile): {same subject}"`.
>
> **Report back** (short): the commit, the tests added, the deliberate differences from the
> mockup, anything you needed outside your write set, and any open question. Don't decide an
> open question yourself: stop and return it.

### The native slice (NAT1)

> As above, plus: model the new commands on src-tauri/src/ios_a11y.rs (a `#[tauri::command]`
> per question, `cfg(target_os = "ios")`), register them in src-tauri/src/lib.rs's iOS handler
> list beside `ios_a11y::os_reduce_transparency`, and add each to src-tauri/src/web/dispatch.rs's
> list of local-only commands with a reason. No haptics (Q31). Checks: `cargo clippy
> --manifest-path src-tauri/Cargo.toml --target aarch64-apple-ios --lib -- -D warnings`, the same without `--target`, and the dispatch test.
> Use `feat(ios): …` for the subject.

### An independent visual review (optional, before X1)

> Compare the iPhone app with its mockups. Don't read the plan or the commits. Run
> `bun ui/e2e/mockupShots.js all` (from the main checkout's tip, in your worktree), read each
> pair in .scratch/mockup-shots/, and list every visible difference in layout, size, wording,
> state or colour, by page and letter, most important first. Change nothing.

### A kit trace pin

> Per the trace-comments skill: first `kit trace claim {id} --by {name}` (if it fails, return).
> The pin: {page, view, target, text, element}. {Design pin: change design/iphone/{page}.html or
> kit.css only, land it with `kit merge -m "fix(design): …"`.} {App pin: the owning slice's
> write set is {files}; TDD as §5.} Return the commit; the lead marks it done and removes it.

### The cleanup (X1)

> Delete the old IA's leftover code in mobileUi.js and its rules in mobile.css, remove any old-IA
> tests left in ui/e2e/mobile.test.js (the iPad tests stay), shoot `bun ui/e2e/mobileShots.js`
> under the mockup IDs, and rewrite docs/mobile.md's "iPhone" section for the new IA, keeping
> its non-goals. Run `scripts/check.sh` before landing.
