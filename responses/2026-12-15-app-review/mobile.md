# term.hut mobile app review (iPhone / iPad)

Reviewer scope: the iOS build (src-tauri/tauri.ios.conf.json, Info.ios.plist, gen/apple, `#[cfg(mobile)]` / `target_os = "ios"` code in src-tauri/src), the phone layer (ui/mobile.css, ui/src/mobile*.js, keyRow.js, termScroll.js, ipadShell.js, platform.js) and its tests (ui/test, ui/e2e/mobile*.js). Read-only review at `ceb394d3`. Nothing was run on a device or simulator. Items that need a real device to confirm say so.

## What is already solid (context, not items)

- **Key row.** keyRow.js has a full catalog: sticky ctrl/alt with once and lock states (keyRow.js:327-378), app-cursor arrows, F-keys, recorded combos, and a customizable row with its own editor. mobileTyping.js catches chords from the soft keyboard via `beforeinput` (mobileTyping.js:218-224) and never turns a multi-character autocorrect insert into a chord (keyRow.js:363-372). The WKWebView form accessory bar is removed natively (ios_keyboard.rs).
- **Keyboard and safe areas.** Keyboard height comes from visualViewport (mobileTyping.js:272-296). All four safe-area insets are tokens (mobile.css:26-30), and `viewport-fit=cover` is set (index.html:24).
- **Scrolling.** Finger drag with fling on scrollback, and a wheel-to-program path in the alternate screen (termScroll.js). The iPad gets a native indirect-scroll recogniser (ios_window.rs).
- **Persistence.** Remote shells live in hut-server holders, so a killed app reattaches. The nav stack is restored from storage (mobileUi.js:83). On resume, sessions are woken and lost panes re-attach (lib.rs:3372-3377, wake.rs:491-497, mobileUi.js:137-141).
- **Sizing between clients.** Multi-client sizing follows a deliberate tmux-style "latest client wins" rule (resizePolicy.js:1-25).
- **Tests.** The e2e suite is large (ui/e2e/mobile.test.js has about 27 scenarios on both iPhone and iPad layouts), plus unit tests for keyRow, mobileNav, mobileTabs, composeLine and platform.

## Ranked findings

### 1. Remote shells get no shell integration, so most phone terminal features never turn on. High, M

- **Current state:**
  - Every phone terminal is remote (platform.js:44-49; mobileUi.js:17 "Every project is remote").
  - Shell integration (OSC 133/7) is injected only into *local* holders: holders.rs:56, 464 and 1210 build a `shell_integration::Launch`. hut-server's hold.rs has no integration code. The setting's own doc says "remote shells are not covered either way" (settings.js:109-114).
  - Several phone features depend on integration:
    - The compose line only appears when `integrated` is true (composeLine.js:13-15; mobileTyping.js:256).
    - "Copy output of last command" and "Open output in the editor" need `pane.spans.lastOutput()` (terminals.js:1214-1236).
    - Command blocks and the "running" tab dot (`spans.running()`, terminals.js:177, 191) also need it.
  - The e2e fixture hides the gap: its fake shell's prompt emits OSC 133 (mobileFixture.js:4, 45). The compose-line test passes, but a real phone on a stock zsh/bash host never shows the compose line.
- **Problem:** On a phone the compose line and copy-last-output are the main ways to work around the soft keyboard and the missing text selection (#2). With a default host they are both absent.
- **Recommendation:**
  - Have `hut-server hold` apply the same `hut_core::shell_integration` launch (zsh ZDOTDIR shim, bash rcfile, fish vendor_conf) when the client asks. Pass the user's `shellIntegration` setting in the remote spawn request.
  - Add an e2e case with a non-integrated shell that asserts what the phone degrades to.
  - Add a conformance test (src-tauri/tests/remote_*.rs) checking that a remote holder emits 133;A.

### 2. You can't select or copy terminal text by touch on the phone. High, M

- **Current state:**
  - xterm draws its own selection (terminals.js:1185-1189).
  - On the phone a vertical drag scrolls (termScroll.js:83-96).
  - A long-press becomes `contextmenu` (mobileUi.js:357-388). That menu offers "Copy" only when `term.getSelection()` is already non-empty (terminals.js:1192, 1205), and nothing on the phone can create a selection.
  - What is left: "Copy path" (mobileUi.js:1132), copy-last-output (which needs #1), and "Copy link to line".
- **Problem:** Copying an error, a URL or an agent's answer off the screen is a core phone task, and right now it can't be done.
- **Recommendation:**
  - Add a "Select text" action to the long-press menu. It would open the visible screen plus scrollback in a read-only, natively selectable overlay (a `<pre>` from `buffer.active` lines). iOS then supplies its own handles, magnifier, Copy, Share and Look Up.
  - Optionally, add a "Copy screen" row, and "Select" with long-press-drag on the iPad.
  - Cover it with an e2e test: long-press, Select text, assert the overlay holds the buffer text.

### 3. WebGL context loss is not handled in the main terminals (likely blank terminals after backgrounding). High, S

- **Current state:** `giveWebgl` (terminals.js:855-863) loads `WebglAddon` and registers no `onContextLoss`. quick.js does register one (quick.js:63). WebGL is on for every WebKit, iOS included (termRenderer.js:17-19).
- **Problem:** iOS routinely drops GL contexts for backgrounded or memory-pressured web content. A lost context with no handler leaves the canvas blank or frozen until the pane is re-created. Not confirmed on a device.
- **Recommendation:**
  - On `onContextLoss`, call `dropWebgl(pane)` and fall back to the DOM renderer, then re-give WebGL on the next `app://resumed` or focus.
  - Optionally, drop WebGL from non-front panes on the phone to save GPU memory (`termRetainAnchors: 3` × up to 12 shells, settings.js:119 and terminals.js:101).
  - Add a unit test with a stub addon that fires context loss.

### 4. The phone's "agents working" and "waiting on you" signals miss the main agent type. High, M

- **Current state:**
  - Server and project pills come from `refreshAgents()`, which counts `agents_list` rows with `live === true` (mobileUi.js:1465-1486, 580-616). That list holds detached `th agent run` agents.
  - The README says the primary interactive mode is the `claude` TUI in a holder shell (README.md:19-25). Those sessions appear in the Sessions model (agentSessions.js header: pane listing + `claude_state` + pane capture), not in `agents_list`.
  - The "waiting on you" accessory looks only at the *last* project's tabs, and only when it is the active anchor (mobileUi.js:491-497: `here ? mergeTabs(...) : null`).
  - The Sessions view is reachable only inside a project, from the drawer (mobile.css:392-404).
- **Problem:** On the Servers list, a Claude TUI waiting on a permission prompt in another project shows nothing. Triage ("which agent needs me?") is the main reason to open the app on a phone.
- **Recommendation:**
  - Drive the root pills from the same sessions model the desktop Sessions tab and notch use, with a distinct "waiting" tone.
  - Add a root-level "Needs you" section, one row per waiting or erroring session, that opens its terminal.
  - Let the accessory pick the most urgent session across all projects, not just the last one.

### 5. Answer Claude permission prompts from the phone or iPad (the notch path, without the notch). Med-High, M

- **Current state:**
  - The notch's PermissionRequest broker was explicitly brought back on 2026-10-26 (tests/no_agent_control.rs header).
  - `notch_listen` and `notch_decide` take an optional `conn` and route to the host's hut-server (notch.rs:66-94). The hook relays asks to every listener ("whichever you answer first wins", README.md:56-58).
  - The UI feed is desktop-only: `initNotch()` sits behind `hasDesktopShell` (main.js:590-595, platform.js:59).
- **Problem:** The phone can answer a prompt only by opening the right terminal and typing into the TUI. An Allow/Deny card would be the highest-value phone interaction, and the backend already supports it.
- **Recommendation:**
  - Add a phone and iPad surface (a card in the root "Needs you" list from #4, plus a banner while inside a project) fed by `notch_listen{conn}` and answered with `notch_decide{conn}`.
  - Gate it behind the same "Answer permission prompts" setting.
- **Owner check needed:** this is the same capability the owner re-allowed for the notch, but on a new surface. Confirm before building.

### 6. Nothing reaches the phone while the app is backgrounded. Med (owner decision), L

- **Current state:**
  - There is no notification plugin. It was removed deliberately (tests/no_fleet_notify.rs:1-15: "no surface raises an OS banner").
  - There are no `UIBackgroundModes` or APNs entitlements (gen/apple entitlements is an empty dict; Info.ios.plist has no background keys).
  - JS and sockets freeze when backgrounded, and everything is re-established on `app://resumed`.
- **Problem:** "Agent is waiting on you" can't reach a phone in a pocket. That is the scenario where a phone client is most useful.
- **Recommendation (decision, not a defect):**
  - (a) Keep the decision and make #4/#5 excellent, so that opening the app answers the question in one glance.
  - (b) Reopen it narrowly for iOS only: APNs (needs a relay that hut-server can call, which conflicts with local-only, zero-cloud) or a Live Activity.
  - Record the decision either way so the review doesn't come back.

### 7. Network-change handling and resume latency on iOS. Med-High, S-M

- **Current state:**
  - On iOS `platform::on_network_change` is a no-op (wake.rs:463-470). macOS and Linux watch routing sockets.
  - On resume, `Sessions::on_wake` pings links that still look connected (session.rs:479-486, client.rs:675-689) with a 5 s timeout and 3 misses in front (hut-proto heartbeat.rs:16-25). A socket iOS silently killed can therefore show a frozen terminal for several seconds before reconnecting.
  - There is no `beginBackgroundTask` grace period, so a quick switch to Safari and back can still drop the link.
- **Problem:** Moving Wi-Fi to cellular, walking out of range, or a VPN toggling are everyday events on a phone. Each one currently waits out heartbeat misses and backoff.
- **Recommendation:**
  - Add an `NWPathMonitor` observer under `#[cfg(target_os = "ios")]` that calls `Sessions::on_network_change`.
  - On `Resumed`, record how long the app was backgrounded. Past about 10 s, mark links stale and reconnect at once instead of ping-then-wait.
  - Wrap backgrounding in `UIApplication.beginBackgroundTask` (about 30 s) so short app switches keep the SSH link.
  - Add a Rust test of the resume policy (fake clock) and an e2e test that fires `app://resumed` (no e2e test does today).

### 8. Landscape phone plus the keyboard leaves almost no terminal. Med, S

- **Current state:**
  - The top nav (48 px) and panel top (`--m-panel-top: sat + 64px`) stay while typing (mobile.css:36, 101-102, 278).
  - While typing, `#main` ends at `kb + kacc-h + 18px` (mobile.css:284).
  - There is no `@media (orientation)` or height rule in mobile.css. Landscape is allowed (Info.ios.plist UISupportedInterfaceOrientations).
  - Rough maths on a 390 pt-tall landscape iPhone with a ~200 pt keyboard: 390 − 64 − 200 − 66 ≈ 60 px, about 3-4 rows at 12 px.
  - The e2e fixture is portrait only (mobileFixture.js:7-14). There is no pinch-to-zoom font size (no gesture handler in the mobile modules).
- **Recommendation:**
  - When `data-mtyping` and the viewport is short, collapse the nav (`--m-panel-top: sat + 8px`) and the compose gap.
  - Add pinch-to-zoom on the terminal that adjusts `termFontSize` (settings.js:54) per device.
  - Add a landscape e2e viewport (844×390) that asserts at least N rows.

### 9. Agent review (`Review agent changes`) has no phone layout. Med, M

- **Current state:**
  - It is offered from the phone's ⋯ menu (mobileUi.js:1111).
  - Its CSS is desktop-only: `.rv-body{display:flex}` plus a fixed `.rv-list{width:15rem}` beside the diff (agentReviewUi.js:785-787). The only mobile reference is a background tweak (agentReviewUi.js:788).
  - No mobile e2e test covers review.
- **Problem:** On a 390 px phone the turn list takes about 240 px and leaves about 150 px for the diff. "What did the agent change?" is the second-most-likely phone task, after answering it.
- **Recommendation:** Under `html.mobile`, stack the layout: the turn and file list as a push level in the nav stack, then a full-width excerpt view, with verdict buttons sized for a thumb. Add one e2e test.

### 10. Test coverage doesn't exercise WebKit or the iOS lifecycle. Med, M

- **Current state:**
  - e2e runs Chromium only (ui/e2e/harness.js:57-62, 141) with a spoofed iPhone UA (mobileFixture.js:7-14). The app itself runs in WKWebView.
  - WebKit-specific behaviour the phone relies on is therefore never executed: visualViewport resizing, `beforeinput` from the soft keyboard, WKWebView's missing `contextmenu`, the clipboard paste bubble, `env(safe-area-inset-*)`.
  - No test fires `app://resumed` (grep in ui/e2e finds none).
  - There is no simulator or XCUITest smoke test, and scripts/testflight.sh only archives and uploads.
  - mobileTyping.js (chord capture, focus guard, keyboard-height maths) and termScroll.js have no unit tests. Only keyRow, mobileNav, mobileTabs, composeLine and platform do.
- **Recommendation:**
  - Run the existing mobile suite a second time under Playwright's `webkit` engine (same API).
  - Add resume, landscape and non-integrated-shell scenarios.
  - Extract the pure parts of mobileTyping (keyboard height from viewport, the `typingNow` decision) and test them.
  - Optionally, add a `xcrun simctl` boot-and-screenshot smoke step before `testflight.sh` uploads.

### 11. The device SSH key is an unencrypted file that goes into device backups. Med, S-M

- **Current state:**
  - `adopt_ios_home` moves HOME to `Library/Application Support/home` (lib.rs:2829-2843).
  - The device key is an unencrypted ed25519 OpenSSH file at mode 0600 in `<app data>/ssh` (ssh.rs:2209-2250, 64-69). The comment says "the app sandbox is its lock".
  - Application Support is included in iCloud and Finder backups by default. No `NSURLIsExcludedFromBackupKey` or `NSFileProtection*` is set (grep finds none). Secure Enclave is marked "Phase 1" (deviceKey.js:7-9, ssh.rs:2199-2200).
- **Problem:** A restored backup carries a valid login key to another device, and the key is readable whenever the device is unlocked-after-boot.
- **Recommendation:**
  - Now: set exclude-from-backup and `NSFileProtectionCompleteUntilFirstUserAuthentication` on the `ssh/` directory.
  - Next: keep the private key in the Keychain (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`), or deliver the Secure Enclave Phase 1 behind the same `ssh_keygen` and `ssh_pubkey` commands.

### 12. Each keyboard show/hide resizes the PTY, which also resizes the Mac's view of a shared shell. Low-Med, S

- **Current state:**
  - `#main` shrinks with the keyboard (mobile.css:284, 543). The fit runs on every `resize` the typing layer dispatches (mobileTyping.js:241, 260).
  - Under "latest client wins" (resizePolicy.js:5-11), tapping into a pane the Mac also shows makes the phone the driver and reflows the Mac's view to phone size.
  - A full-screen TUI like Claude Code redraws on every keyboard toggle.
- **Recommendation:**
  - Debounce fits until the keyboard animation settles (visualViewport is stable for about 150 ms).
  - Consider not claiming the size on a tap that only scrolls or reads. Claim it on the first keystroke instead; "Fit to this screen" already exists (mobileUi.js:1138).

### 13. Background polling while typing or idle. Low, S

- **Current state:** Four periodic timers run:
  - the typing sync every 400 ms (mobileTyping.js:267);
  - the tab-dot repaint every 1.2 s (mobileUi.js:58, 120-124);
  - `agents_list` over SSH every 15 s on list views, one round trip per server (mobileUi.js:55, 117-119);
  - the command poll every 3 s, remote hosts every 6 s (terminals.js:3263-3313).
  
  iOS suspends JS when backgrounded, so this costs battery only while the app is open.
- **Recommendation:** Make the prompt-state sync event-driven (OSC 133 / title-change events already exist), and pause the agent poll when no list is on screen. Low priority.

### 14. iPad hardware-keyboard ergonomics are unverified. Low, S (needs a device)

- **Current state:**
  - The iPad keeps desktop key bindings (keys.js hides only toggle-top-bar on mobile, keys.js:169-172).
  - There is no `UIKeyCommand` bridge (grep finds none). Holding ⌘ therefore shows iPadOS's shortcut overlay without term.hut's bindings.
  - Some ⌘ combinations can be taken by iPadOS or WebKit before the page sees them.
  - Keyboards without Esc (some iPad Magic Keyboards) depend on the soft key row, which hides when a hardware keyboard is attached (ipadShell.js:76-81).
- **Recommendation:**
  - Verify on a device which of keys.js's ⌘ bindings arrive.
  - Register the main ones as `UIKeyCommand`s so they show in the ⌘ overlay.
  - Offer a ⌘. or caps-lock-as-Esc option, or a minimal key row while a hardware keyboard is attached.

### 15. Documentation drift and small iOS platform details. Low, S

- `docs/mobile.md` is referenced by 11 source files (lib.rs:1-3, platform.js:2, wake.rs:487, ssh.rs:49, deviceKey.js:1 and others), but the whole `docs/` directory was deleted (commit `eb69653a`). The design contracts these comments point to ("Foreground = wake", "Keys", "Local-only code") are now unreachable. Either restore a trimmed docs/mobile.md or point the comments at the tests that pin each behaviour.
- `UIUserInterfaceStyle = Dark` is forced (Info.ios.plist:19-20), while the layout supports light themes (mobile.css:52-55). With a light theme, the system keyboard, paste bubble and share sheet stay dark. Follow the theme's appearance instead (set `overrideUserInterfaceStyle` from the page).
- All sizes in mobile.css are fixed px ("Sizes are px: this is a phone", mobile.css:20-21). Dynamic Type and Larger Text are ignored. Consider scaling the UI chrome (not the terminal) with `-apple-system-body`.

## Suggested order

1. Quick wins: #3 (S), #7 network monitor and resume staleness (S), #8 landscape (S).
2. Phone-critical features: #1 remote integration, #2 text selection, #4 cross-project attention.
3. Then #5 (after owner sign-off), #9 review layout, and #10 WebKit e2e run.
4. Decide #6 explicitly.
