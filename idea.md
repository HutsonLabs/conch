I analyzed the frontend (ui/, ~250 KB of hand-written vanilla JS across 32 modules) and the Rust command surface. This is a no-build, no-bundler app, so "don't grow the build" mostly means: don't add a framework, and reuse the Tauri commands that already exist. Almost everything below is zero new bytes on disk.

## Context on where the bytes are today
ui/vendor is 2.4 MB: CodeMirror 1.2 MB, xterm 736 KB, Catppuccin icons 535 KB. Your own source is ~250 KB. The shipped dmg is 5.4 MB. So a few KB of new JS is noise; a 15–40 KB vendored addon is <1% of the bundle.

## Tier 1 — zero new dependencies, high value
1. A real keyboard layer. Today the app has exactly one global shortcut: ⌘, (ui/src/main.js:188). Everything else — toggling panels, resizing, switching workspace — is mouse-only, in an app whose whole premise is a terminal. A ~60-line ui/src/keys.js registering on window (capture phase, bailing when settingsModal/sshModal is open, since those already capture at ui/src/settingsModal.js:167 and ui/src/sshModal.js:69) buys:
  ⌘1/⌘2/⌘3 → showPanel("terminal"|"editor"|"claude") — setPanel already exists and persists (main.js:158)
  ⌘B → sidebar toggle (#files-toggle already wired)
  ⌘+ / ⌘- / ⌘0 → terminal font size. setSettings({termFontSize}) already re-measures and refits live (main.js:208–213) — this is a 6-line handler.
  ⌘K → term.clear()
  ⌘⌥→ / ⌘⌥← → cycle focus across open panes via the existing focusPanel (main.js:144)

2. ⌘P quick-open. The editor holds exactly one file (openInEditor replaces it wholesale, editor.js:542) and the only way to reach another is clicking the tree. Meanwhile fs_search already exists in Rust (src-tauri/src/main.rs:531), is SSH-aware, and is already consumed by the chat's @-mention picker (claude.js:817–819). A palette is ~120 lines of JS reusing that command and the existing .title-menu / modal CSS — no new backend, no new bytes beyond the module. Highest value-per-byte item on this list.

3. Editor back/forward. jumpToDefinition (editor.js:452) and openHit will happily throw you three files deep with no way home. A [{path, cursor}] stack plus ⌃- / ⌃⇧- (or ⌘[ / ⌘]) is ~30 lines against the existing openInEditor(path, cursor) signature, which already takes a cursor offset.

4. Terminal find (⌘F). There is no search in the terminal at all — no addon vendored, no key handler. Two options:

Vendor @xterm/addon-search (UMD, tens of KB against the 736 KB of xterm you already ship) and get match decorations for free. This is what I'd do.
Or hand-roll ~80 lines over term.buffer.active + term.select() + term.scrollToLine() for literally zero bytes, at the cost of no all-match highlighting.
Either way the find bar itself is new markup in #terminal-pane, which currently contains nothing but the xterm host (index.html:1209). For the chat log, window.find() works in WKWebView — a ⌘F over #chat-log is nearly free.

5. Stop using window.alert / window.confirm. Seven call sites in tree.js (:121, :132, :136, :141, :154, :463, :468) and one in sshModal.js:253. Native WebKit dialogs block the event loop, ignore your Catppuccin chrome, and — worse — the destructive ones ("Move to Trash", "Discard changes") are modal prompts where a toast with an undo window would be both faster and safer. You already have the toast pattern (tree.js:240 commitToast); promote it to an app-level toast() and add a small styled confirm reusing the modal CSS. ~80 lines, deletes eight bad interactions.

6. Coalesce fit() into a rAF. main.js:109 fits on every ResizeObserver callback while layout.js:190 calls applyLayout() on every pointermove of a gutter drag — so dragging a divider re-measures the xterm cell grid every frame. A one-line rAF guard makes drags visibly smoother at zero cost.

7. Focus visibility. The entire 1100-line stylesheet has exactly one :focus-visible rule (index.html:163, on agent pills). Keyboard users literally cannot see where they are. A single global rule using the --accent token you already have is ~4 lines — and it's a prerequisite for items 1 and 2 feeling right.

8. prefers-reduced-motion. You ship six @keyframes, four of them infinite (badge-breathe, pill-pulse, toolPulse, two spinners). Zero @media queries in the file. One block that neutralizes them is ~5 lines. Also ::selection is unstyled app-wide despite --accent-sel already existing for the editor and terminal.

## Tier 2 — worth doing, slightly more code
9. Tree keyboard navigation. Rows are bare <div class="tree-item"> with no tabindex and no role (tree.js:511), so the sidebar is unreachable from the keyboard. Roving tabindex + ↑↓ / ←→ / Enter / F2-rename is ~50 lines and reuses dirOpeners and openFileInEditor as-is.

10. Shortcut discoverability. Once item 1 lands, a ⌘/ cheat-sheet rendered from the same keymap table is ~25 lines and free of drift.

11. Git state in the titlebar. #status-git shows the branch (titlebar.js:93) but not whether the tree is dirty, while refreshGitStatus (tree.js:64) is already polling exactly that. A dot or ±count next to the branch is a few lines of an already-fetched value.

One thing I'd flag but not act on blindly
ui/vendor/catppuccin-icons/icons.data.js is 535 KB — 3,297 SVG string literals — statically imported by icons.js, so WebKit parses all of it on the main thread before the tree paints. You can't prune it (users open arbitrary file types), but re-shipping it as a .json file loaded with fetch() would swap a large JS parse for a much faster JSON.parse, at zero disk-size change and ~10 lines. Worth measuring in the profiler first — if launch already feels instant, skip it.

Recommended order if you want me to build it: 2 (⌘P) → 1 (keymap) → 4 (⌘F) → 5 (toasts) → 7+8 (focus/motion CSS). That's the set that changes daily use the most, and everything but the xterm search addon adds zero bytes to the bundle. Say which ones and I'll implement them.