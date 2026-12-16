# term.hut performance review

Scope: desktop (macOS Tauri v2/WKWebView) and mobile (iOS) builds, as of HEAD `ceb394d3`. I worked from code reading plus cheap measurements: the static import closure of `ui/src/main.js`, asset sizes, `cargo tree`, and greps of the installed `/Applications/term.hut.app` binary. I ran no builds or profilers, so impact estimates come from the mechanism. Each finding should be checked with a profile before and after the fix.

Measurements used below:
- `main.js` static import closure: **198 modules, 3.72 MB**, including `vendor/codemirror/codemirror.js` at **1.39 MB** (minified).
- `ui/typefaces/MapleMono-NF-*.woff2`: 4 faces, **3.9 MB** total.
- `ui/index.html`: 301 KB, mostly inline CSS.
- Installed `term-hut` binary: **57.8 MB**. It contains `ui/test` sources (121 `node:test` imports) and `ui/Screenshot 2026-08-16 … .png`, found by grepping the binary.
- `cargo tree -e normal`: about 601 unique crates.
- Tauri 2.12/2.13 `emit` serializes the payload to a JSON string and runs it with `webview.eval` in every webview that listens (`tauri-2.13.0/src/event/listener.rs:313-345`).

---

## Ranked findings

### 1. PTY output reaches the webview as a JSON array of numbers, one eval per 8 KB read, with no batching. Impact: High. Effort: M.
**Where:**
- `src-tauri/src/lib.rs:696-708`: local PTY reader, `serde_json::json!({ "gen": my_gen, "bytes": buf[..n].to_vec() })`.
- `lib.rs:597-603`: holder path, same shape.
- `src-tauri/src/remote/term.rs:1011`: remote panes, same shape.
- `src-tauri/src/web/mod.rs:187-227`: `emit_all` does `payload.clone()`, then for web-owned panes `serde_json::to_value` and then turns the `Value` array back into a `Vec<u8>` (`:209-213`).
- UI side, `ui/src/terminals.js:2357-2367`: `new Uint8Array(e.payload.bytes)`. For remote panes, `ui/src/portsUi.js:108` builds a second `Uint8Array` from the same array.

**How it works:** `json!` with a `Vec<u8>` builds a `Value::Array` of 8192 `Value::Number` nodes, about 32 B each, so about 256 KB of heap per 8 KB read. `emit_all` clones that whole tree. Tauri then serializes it to a string like `[27,91,51,…]` (about 3.6 chars per byte, so about 29 KB) and runs that string as JavaScript through `webview.eval` on the main thread. WebKit then parses the script and builds a JS array of 8192 numbers, which the listener copies into a `Uint8Array`. Nothing combines reads: the reader thread emits once per `read()`. Output like `cat bigfile`, a build log, or an agent TUI repainting at 60 fps becomes thousands of evals per second. Each eval ships about 3.6× the bytes and makes several full allocations. This is the main limit on throughput, and on the main-thread time that competes with input and rendering. It affects every shell, local and remote.

**Fix:**
1. Replace the per-term events with a `tauri::ipc::Channel<tauri::ipc::InvokeResponseBody>` passed into `pty_spawn`, and send `InvokeResponseBody::Raw(bytes)`. Tauri v2 channels deliver raw bodies as an `ArrayBuffer` through the IPC custom protocol, not through eval. Put `gen` and `seq` in a small fixed header in front of the bytes.
2. Batch in the reader. After a read returns, keep reading without blocking (`poll` with a zero timeout, or a 2–4 ms deadline) into a 64 KB buffer before sending. Holder and remote output should go through the same batcher.
3. In `web::emit_all`, pass `&[u8]` straight to `fanout_ws` and the replay ring rather than converting to a `Value` and back.

If a channel is too big a change for now, sending `bytes` as base64 (the `{ $bin }` convention already in `ui/src/tauri.js:155-160`) cuts the payload to 1.33× and removes the number-node trees.

### 2. Remote holder listing runs an SSH exec of a shell script every few seconds per host, from two separate pollers. Impact: High (remote and mobile). Effort: M.
**Where:**
- `ui/src/terminals.js:3263-3313`: `pollCommands` runs every 3 s. Remote hosts are polled every other tick, so every 6 s per host. The phone runs it too (`|| isMobile`).
- `ui/src/agentSessionsUi.js:168-215`: `load()` runs every 4 s when shown or when the notch is on, otherwise every 10 s, with no `document.hidden` check. It calls `listSessions()` (`ui/src/shellPersist.js:431-434`), which calls `pane_list_remote` again for every host.
- Both end at `src-tauri/src/remote/holders.rs:326-331` and `:159-171`. Each call opens an SSH exec channel and runs a remote `sh` that starts `hut-server holders --json`, a `cat` for each pane's `.project` file, and a legacy tmux listing.

**How it works:** For each connected host this costs roughly 0.25–0.4 exec round trips per second, each with 3 or more remote process spawns, all the time. A persistent hut-server session to the same host already exists (`remote/session.rs`) and already pushes events. On a phone this traffic keeps the cellular radio awake (see #10). On a slow link it competes with terminal traffic.

**Fix:** Have hut-server push holder changes as a `holders://changed` event over the existing session. It already watches its holders dir, which `holders_dir().list()` reads. Serve `pane_list_remote` from a cached copy. Until that exists, make one shared cache per host with a TTL of at least 5 s that both `pollCommands` and `agentSessionsUi.load` read, and skip polling while `document.hidden`.

### 3. Local background polling keeps running when the app is hidden: `ps -A`, screen captures, a `tmux` spawn, and a 1 Hz IPC heartbeat. Impact: Med. Effort: S.
**Where:**
- `ui/src/agentSessionsUi.js:168-207`: every 4 or 10 s, no `document.hidden` check. Each run does:
  - `claude_state`, which spawns `ps -A -o pid=,ppid=,args=` (`src-tauri/crates/hut-core/src/claude_state.rs:176`) and reads `~/.claude`;
  - one `pane_capture` for each agent pane, which builds the screen text by running the holder snapshot through a fresh `vt100::Parser` (`hut-core/src/screen.rs:24-30`);
  - `pane_sessions`.
- `pane_sessions` and `pane_list` (the latter every 3 s from `pollCommands`) both end in `legacy_tmux::list`/`list_raw` (`src-tauri/src/legacy_tmux.rs:312-319`). Each call walks every `$PATH` directory looking for `tmux` (`:165-190`, not cached), then spawns `tmux list-windows`, even when no legacy server exists.
- `ui/src/hangWatch.js:16,39`: `ui_heartbeat` IPC every 1 s, carrying the 30-entry breadcrumb array each time.

**How it works:** A user with tmux installed but no legacy panes (everyone after the migration) pays one `tmux` fork+exec every 3 s and one `ps -A` every 4–10 s, indefinitely, including with the window minimized. That costs CPU wakeups and energy for nothing.

**Fix:**
- Cache `tmux_path()` in a `OnceLock`.
- Cache "no legacy server" (for example, check the socket file `/tmp/tmux-$UID/<SOCKET>` before spawning).
- Gate `agentSessionsUi.load` on `!document.hidden || notchOn()`.
- Replace `ps -A` with `libproc` (`proc_listallpids` plus `proc_pidinfo`) on macOS. `hut-server/src/holders.rs:67-90` already uses `proc_pidinfo`.
- Send the heartbeat's breadcrumbs only when they changed. Drop the beat to 0.2 Hz while `document.visibilityState !== "visible"`.

### 4. Git status: a 5 s poll that never stops, re-run after every tree event (build output included), and each tick reads up to 64 MB of untracked files. Impact: Med-High. Effort: S-M.
**Where:**
- `src-tauri/src/worktrees.rs:439`: `GIT_POLL_INTERVAL = 5 s`.
- `:742-776`: the loop has no focus or visibility gate.
- `:564-603` (`compute_snapshot`) runs on every tick:
  - `git status --porcelain=v2`;
  - `vcs::detect`;
  - `git::operation`;
  - `git diff --numstat HEAD`;
  - up to `MAX_UNTRACKED = 64` full `std::fs::read`s of untracked files of up to 1 MB each (`:330`, `:352-364`, `:379-390`).
- `ui/src/tree.js:2624-2631`: every `fs://changed` flush (250 ms) calls `pokeGit()` without conditions.
- `hut-core/src/watch.rs:281-300` filters only `fs::EXCLUDED` (`.git`, `.jj`, `node_modules`, `.DS_Store`; `fs.rs:51`). `target/` and `dist/` (`WALK_EXCLUDED_EXTRA`, `fs.rs:56`) still produce events.

**How it works:** During `cargo build`, `vite` or `tsc -w`, `target/` and `dist/` change all the time. The tree watcher coalesces at 120–500 ms. The UI then pokes git, and the poller runs a full snapshot every ~450 ms (200 ms debounce plus run time) for the whole build. That means two `git` processes plus untracked file reads on each pass, on large repos where `git status` alone can take hundreds of ms. Even when idle, the 5 s poll repeats all of this whether or not anything changed. In a repo with 64 large untracked files, that is up to 64 MB of reads every 5 s.

**Fix:**
- In the tree watcher, don't forward events whose path has a `WALK_EXCLUDED_EXTRA` component or is gitignored to `pokeGit`. A cached `fs::git_ignored` matcher already exists. One option: send a separate `fs://changed` flag `{ tracked: bool }`, and have the UI poke only when it is true.
- Raise the fallback poll to 30–60 s. The git-dir watcher plus worktree events already cover the real triggers. Suspend the poll while no window is focused, and run one snapshot on focus.
- Cache untracked line counts by `(path, mtime, len)` so unchanged files are never read again.

### 5. LSP: every request sends the whole document over IPC and a full `didChange` to the server, even when nothing changed. Impact: Med-High (large files, SSH). Effort: M.
**Where:**
- `ui/src/lsp.js:101-110`: `positionRequest` sends `text` with every hover, completion, signature help and definition request. Code actions, rename, formatting and symbols do the same (`:171`, `:215-250`, `:386`).
- `src-tauri/src/lsp.rs:784-797`: `doc_request_params` always calls `sync_doc`.
- `:376-397`: `sync_doc` raises the version and sends `contentChanges: [{ text }]` with the full text every time, with no check for unchanged text.

**How it works:** Completion while typing, signature help that follows the caret, and hover each copy the full buffer webview → Rust (JSON) → LSP stdin. For SSH workspaces the buffer also crosses the network. A version bump with full text makes rust-analyzer, tsserver and similar servers reparse or invalidate on every request, even a hover on an unchanged file. For a 5,000-line file that is hundreds of KB per keystroke-driven request.

**Fix:**
- Keep a per-document hash or version on the Rust side and skip `didChange` when the text hash is unchanged.
- Better: keep text sync in the editor. Have a CodeMirror `updateListener` send incremental `contentChanges` (`TextDocumentSyncKind.Incremental`) through one debounced `lsp_did_change` command, and have position requests carry only `{ path, version }`.

### 6. Startup loads the whole UI eagerly: 198 ES modules / 3.7 MB, including the 1.39 MB CodeMirror bundle, on desktop and phone. Impact: High (startup, mobile especially). Effort: M.
**Where:** The `ui/src/main.js` static graph. `codemirror.js` is a static import of `editor.js`, `lspUi.js`, `searchMulti.js`, `excerptView.js`, `editorFindUi.js`, `minimapUi.js`, `gitGutterUi.js`, `hintsUi.js`, `ghostTextUi.js` and `preview.js`. The phone boot (`main.js:615`) imports `mobileUi.js` after the full desktop graph has already loaded. Also, `ui/index.html` holds about 300 KB of inline CSS, which every window parses, including on the phone.

**How it works:** WKWebView has to fetch every module over the `tauri://` custom protocol (one IPC request each), then parse and compile them before `main.js` runs. The CodeMirror bundle contains every grammar, about 120 legacy modes, and the vim and emacs keymaps. On an iPhone, parsing that 1.4 MB is probably the largest single item in time to first terminal. In a terminal-first session, which is the default view, none of it is needed.

**Fix:**
- Load `editor.js` and the modules around it only when the editor panel first opens or a file is opened. The terminal-only path should not import `codemirror.js`. The single-instance constraint in `vendor/codemirror/README.md` still holds, because one dynamic `import()` of the same URL returns the same module.
- `codeBlocks.js` uses only `highlightTree` and could share that lazy import.
- Move the non-critical inline CSS from `index.html` into separate stylesheets, so the phone skips desktop-only rules and the desktop skips `mobile.css` (`index.html:3844`).
- Measure with `performance.mark` around `main.js` top-level code, before and after.

### 7. Boot waits on all four Maple Mono **Nerd Font** faces (3.9 MB of woff2) before any UI code runs. Impact: Med. Effort: S.
**Where:**
- `ui/src/main.js:149-150`: top-level `await loadBundledFonts(); await Promise.all([ensureFontLoaded(...)])`.
- `ui/src/fontloader.js:27,140-145,180-184`: `loadFaces` loads all of `USED_FACES` (regular, bold, italic, bold italic).
- `ui/typefaces/typefaces.css`: each face is about 965 KB because the NF patch adds about 10k icon glyphs.

**How it works:** Four woff2 decodes (brotli) and font registrations, about 4 MB, sit on the critical path before `main.js` registers anything else. On a phone this is noticeable.

**Fix:**
- Block only on the Regular face. xterm needs Regular to measure cells, and bold and italic have the same advance in a monospace font. Load the other three in the background and call `term.refresh` / `clearTextureAtlas()` once they arrive.
- Better: ship plain Maple Mono (about 300 KB per face) and a separate subset "Symbols Nerd Font Mono" as a fallback family, so the icon glyphs are stored once rather than four times.

### 8. The crash snapshot walks every pane's entire scrollback every 45 s, changed or not. Impact: Med. Effort: S.
**Where:**
- `ui/src/terminals.js:3229-3246`: `snapshotAll` covers every pane in every parked workspace.
- `:2709-2726`: `captureBuffer` calls `translateToString` on every row of `buffer.normal`, which is up to `termScrollback` rows (default 10,000, max 200,000).
- `ui/src/shellRestore.js:25-31`: then keeps only the last 2,000 lines / 256 KB.
- `ui/src/shellPersist.js:478-482`: each snapshot is sent over IPC whether or not it changed.

**How it works:** 12 panes × 10k rows is about 120k string builds plus a JSON of up to 256 KB × 12 over IPC every 45 s. It runs while the app sits idle and hidden, as a main-thread stall that grows with the scrollback setting.

**Fix:**
- Walk the buffer backwards from `buf.length - 1` and stop at `MAX_LINES` / `MAX_BYTES` (add a `captureTail(term, maxLines, maxBytes)`).
- Keep a `pane.dirtySinceSnapshot` flag, set in the output listener, and skip clean panes.
- Skip the timer pass while `document.hidden`. `pagehide` still covers quitting.

### 9. Scrollback memory grows with the number of panes in parked workspaces, and the phone uses the desktop defaults. Impact: Med. Effort: S.
**Where:**
- `ui/src/settings.js:93`: `termScrollback: 10000`, up to 200,000 in `settingsModal.js:292`.
- `settings.js:119`: `termRetainAnchors: 3`. Every tab in up to 3 parked workspaces keeps its live xterm (`terminals.js:3127-3138`).
- `settings.js:99`: `termImages: true`. Each pane gets an `ImageAddon` with a storage cap of `IMAGE_PIXEL_LIMIT*4` = **32 MB** (`ui/src/termImages.js:17,25`).

**How it works:** xterm stores each cell as 3×Uint32, so 120 cols × 10k rows ≈ 14 MB per full buffer. Four workspaces × 4 tabs ≈ 230 MB of scrollback, plus up to 32 MB of image storage per pane. On iOS, WebContent memory limits (jetsam) are much lower, and the phone gets the same defaults.

**Fix:**
- Use a lower default on mobile (for example scrollback 3,000, retain 1).
- When a workspace is parked, cut its panes' scrollback (`term.options.scrollback = 1000`) and restore it on unpark. The holder ring / replay can fill history back in.
- Give `ImageAddon` a shared budget rather than 32 MB per pane, or create it only when the first image sequence arrives.

### 10. Mobile battery: separate heartbeat timers on each connection keep the cellular radio awake, and the hang heartbeat runs on iOS although nothing receives it. Impact: Med (mobile). Effort: S-M.
**Where:**
- `src-tauri/src/ssh.rs:424-445`: SSH keepalive every 5 s, watchdog ping every 10 s, TCP keepalive after 10 s idle.
- `src-tauri/crates/hut-proto/src/heartbeat.rs:16`: hut-proto heartbeat every 5 s.
- Phone UI timers:
  - `pollCommands` every 6 s for each remote host (#2);
  - `mobileUi.js:56,116-123`: `AGENTS_MS` 15 s;
  - `DOTS_MS` 1.2 s repaint;
  - `mobileTyping.js:267`: 400 ms while typing.
- `ui/src/hangWatch.js:39`: the 1 Hz `ui_heartbeat` runs whenever `inApp`, but the watchdog that reads it is desktop-only (`src-tauri/src/lib.rs:3088`, `hang::start` behind `#[cfg(desktop)]`).

**How it works:** An LTE or 5G radio stays in its high-power state for several seconds after each packet. Four unaligned timers with periods of 5–10 s per host mean the radio never goes idle while the app is in the foreground with a quiet terminal open.

**Fix:**
- On `cfg(mobile)`, run only the hut-proto heartbeat for liveness and drop the russh keepalive and the extra ping watchdog, or set them to 15–30 s and line them up on one timer.
- Don't start `initHangWatch` when `!hasLocalMachine`.
- Hold back remote polling while the visible view doesn't show its results.

### 11. Remote input is stop-and-wait: one `term.write` RPC in flight per pane, and an OS thread spawned for each burst. Impact: Med (high-RTT links). Effort: M.
**Where:** `src-tauri/src/remote/term.rs:594-601` (`kick` runs `std::thread::spawn` whenever the pump is idle) and `:606-628` (`pump` drains the queue and calls `self.call(...)` synchronously, one request at a time).

**How it works:** A key pressed while the previous write is in flight waits for that write's reply before it is sent. Typing at 8–10 keys/s on a 150 ms RTT link therefore adds up to one extra RTT to echo latency for every key after the first in a burst. A new OS thread for each burst adds jitter on top.

**Fix:**
- Allow N in-flight writes; ordering is already guaranteed by the single session stream. Alternatively, make `term.write` a notification with a byte-offset `seq` and acknowledge it in batches. Keep the retry-on-Down behavior by holding the unacknowledged range.
- Keep one long-lived pump thread (or a tokio task) per pane, woken by a `Condvar`.

### 12. The `ui/` folder is embedded in the desktop binary twice, once uncompressed, along with test files and a screenshot. Impact: Low-Med (download/update size, RSS). Effort: S.
**Where:**
- `src-tauri/src/web/mod.rs:39`: `include_dir!("$CARGO_MANIFEST_DIR/../ui")` for `th web`, uncompressed.
- Tauri's `frontendDist: "../ui"` (`tauri.conf.json:7`) embeds a second copy, brotli-compressed.
- Both copies include tracked `ui/test` (1.6 MB), `ui/e2e` and `ui/Screenshot 2026-08-16 at 10.13.41 AM.png`. Together these are about 2.5 MB, confirmed present in the installed binary.
- If the build machine has `ui/e2e/node_modules` (13 MB, installed by `scripts/check.sh:30`), it gets embedded too.
- Tracked `ui/` is 18.5 MB, mostly fonts, the excalidraw wasm (3.3 MB) and the vendored libraries.

**How it works:** This inflates the 57.8 MB binary, every updater download, and memory-mapped size.

**Fix:**
- Move `ui/test`, `ui/e2e` and the screenshot out of `ui/`, or build into a `ui-dist` staging directory that contains only the files that ship.
- For `th web`, serve from Tauri's embedded asset resolver (`app.asset_resolver()`) rather than a second `include_dir!` copy, or at least `include_dir!` a compressed archive.

### 13. Terminal ligatures (on by default) run a regex over every row on each render and fragment the WebGL glyph atlas. Impact: Low-Med. Effort: S.
**Where:**
- `ui/src/termLigatures.js:31-37,44`: `registerCharacterJoiner(ligatureRanges)`.
- `ui/src/settings.js:103`: `termLigatures: true`.
- `ui/src/terminals.js:988`.

**How it works:** xterm calls the joiners for each row it renders, on the row's text, and every joined run becomes its own atlas entry, which bypasses the per-cell glyph cache. A full-screen TUI redrawing at a high frame rate pays for this on every row of every frame.

**Fix:** Return early when the row has none of the characters ligatures use (`text.indexOf` for `-=<>!&|:` before `matchAll`). Consider defaulting it off on mobile.

---

## Suggested order
1. #1 (PTY output channel + batching) is the single largest throughput and main-thread improvement.
2. #3, #4 (the build-output part), #8 and #10 (iOS heartbeat) are each small and remove most of the idle CPU and energy use.
3. #6 and #7 for time to first terminal, especially on iPhone.
4. #2 and #5 for SSH workspaces.
5. #9, #11, #12 and #13 as follow-ups.
