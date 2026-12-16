# term.hut reliability review

Scope: desktop (macOS/Linux) and mobile (iOS/iPadOS) reliability. I read the code only; no repo files were edited.
Baseline: the persistence-related UI unit suites pass (`bun test` on shellPersist, shellRestore, editorCore, anchorsSync, remoteSave and shellReconcile: 134 pass, 0 fail). Under `node --test` they do not load, because they import `bun:`. hut-server is clearly hardened already (handlers under `catch_unwind`, fault injection, and the remote_chaos/remote_faults suites), and so are the PTY supervisor's HUP→TERM→KILL escalation, AnchorStore (persists under its lock, keeps a corrupt-file backup) and the hut-client replay/resume. The findings below are the gaps that remain.

Ranked by expected user impact against the "leave, come back, find work intact" promise.

---

## 1. One stalled pane can freeze the whole async runtime (heartbeats, IPC, SSH watchdog). Severity: High. Effort: M

**Where**
- `src-tauri/src/lib.rs:1084-1091`: `pty_write` is a sync fn marked `#[tauri::command(async)]`. Tauri 2.8's macro (`tauri-macros/src/command/wrapper.rs` `body_async`) runs the body inside `respond_async_serialized(async move { ... })`, which puts it directly on a **tokio worker thread**, not on `spawn_blocking`. 125 sync `#[tauri::command(async)]` fns in `src/` run this way.
- `src-tauri/src/panes.rs:147`: the local writer does `w.lock().unwrap().write_all(data)` with no timeout.
- `src-tauri/src/holders.rs:952-958`: `Attachment::write` holds `self.conn` and does a blocking `write_frame` on the holder socket, with no write timeout. `resize`/`ask_size` (`:961-977`) take the same `conn` lock.
- `crates/hut-server/src/hold.rs:634-638`: the holder does a blocking `write_all` on the PTY master under `holder.master`. `Resize` (`:640-647`) needs the same lock.

**Failure scenario.** A user pastes a large buffer (or keeps typing) into a raw-mode program that is not reading stdin: a busy TUI, a stopped `less`, or a program after XOFF/^S.
1. The holder's master `write_all` blocks, and its serve thread stalls.
2. The socket fills, so the app's `Attachment::write` blocks a tokio worker while holding `conn`.
3. xterm sends one `invoke("pty_write")` per keystroke or chunk (`ui/src/terminals.js:1273`). Each one becomes a new task, and that task blocks another worker on the `conn` mutex.

After about `num_cpus` keystrokes, every tokio worker is parked. Everything else on the runtime then stops: every async command, the hut-client heartbeat/reader tasks (`crates/hut-client/src/client.rs:1508ff`), the SSH ping watchdog (`ssh.rs:1354ff`) and event emission. Remote links are then declared dead, the whole window stops responding, and ^C cannot get through because it queues behind the blocked write.

**Fix**
- Give each pane one writer: a dedicated thread, or a `spawn_blocking` loop fed by a bounded `mpsc`. `pty_write` only enqueues, and returns `Err("input backlog")` when the queue is full.
- Set `set_write_timeout` on the holder `UnixStream`.
- In hold.rs, set the master non-blocking (or poll with a timeout), so `Resize`/`Signal` never wait behind a write.
- Make the other blocking commands (git, fs, process) `async fn` wrappers around `spawn_blocking`.
- Optionally run hut-client's link tasks on their own small runtime so UI commands can never starve them.

---

## 2. Terminal input can be reordered or silently dropped. Severity: High. Effort: M (shares the fix with #1)

**Where:** `ui/src/terminals.js:1273` (fire-and-forget `invoke("pty_write")`, no `.catch`, no ordering). `lib.rs:1093-1130` (`write_session`). `ssh.rs:243-251` (`ChannelIo::write`: 5 s timeout, then `Err("remote shell is not accepting input")`).

**Failure scenario**
- Every keystroke is its own concurrent task (see #1). Two tasks for the same term race to `state.sessions`, then to the writer/conn mutex. `std::sync::Mutex` is not FIFO, so under contention (exactly the backpressure case) bytes reach the shell out of order. A pasted command can become a different command.
- On a remote pane, a write that exceeds `REMOTE_WRITE_TIMEOUT` is abandoned mid-stream while later writes succeed. The middle of a paste disappears, and the JS side only gets an unhandled promise rejection.

**Fix**
- Use the per-pane ordered queue from #1, so ordering comes from the enqueue order on the IPC thread.
- Alternatively, chain writes per pane on the JS side (`pane.writeChain = pane.writeChain.then(() => invoke(...))`).
- When a write fails, show it on the pane ("input not delivered") instead of dropping it.

---

## 3. Quit, ⌘Q, close and update-relaunch never flush editor buffers or snapshots; unsaved local edits are lost silently. Severity: High. Effort: M

**Where**
- `lib.rs:2052`: the app menu uses `PredefinedMenuItem` `.quit()`, which goes straight to `NSApp terminate:`.
- `lib.rs:3414-3420`: `ExitRequested` is only prevented for serve mode.
- `lib.rs:2651-2656`: `relaunch_updated` → `app.restart()`.
- `ui/src/update.js:30`: the update path does no flush beforehand.
- `ui/src/editorCore.js:49,173`: 800 ms autosave debounce.
- `ui/src/editor.js:3848-3853`: `beforeunload` starts async `flushSave()` invokes that nothing waits for.
- `ui/src/terminals.js:3298-3301`: snapshots run on a 45 s timer plus `pagehide`.
- `ui/src/remoteBackup.js:1-6`: "Local files are never backed up: the disk is right there."
- `editor.js:3840-3842`: editor tabs are deliberately not restored.

**Failure scenario**
- The user edits a file and presses ⌘Q (or clicks the update pill) within 800 ms. The debounce timer never fires. The `beforeunload` handler (if WKWebView fires it at all at app termination) starts an `invoke` that dies with the process.
- Worse: a local tab in the **conflict** state (autosave paused, `editorCore.js:103`), or one whose save failed (`editorCore.js:147`, status only), holds edits that exist nowhere on disk. Quitting discards them with no "unsaved changes" prompt, and they are never backed up.
- Scrollback since the last 45 s tick is lost on any quit where `pagehide` does not run to completion.

**Fix**
- Replace `.quit()` with a custom Quit item, and catch `CloseRequested`/`ExitRequested`.
- Emit `app://before-quit`. JS then awaits `flushSave()` for every group and an awaited `snapshotAll()`, and invokes `quit_ready`. Exit on that ack, or after about 2 s.
- Run the same handshake before `app.restart()` in `update_install`.
- If any tab is conflicted or failed, show a native "Unsaved changes" dialog.
- Extend the local backup store to dirty local buffers too.

---

## 4. iOS: no backgrounding hook, so frozen autosaves are lost when iOS terminates the app; no crash logs on mobile. Severity: High (mobile). Effort: M

**Where**
- `src-tauri/src/remote/wake.rs:446-453`: the non-desktop `platform` is a no-op.
- `wake.rs:485-497`: only `Resumed` is handled.
- `grep` finds no `beginBackgroundTask`, `Suspended`, `visibilitychange` or `pagehide` handling for the editor or mobile UI.
- `src-tauri/src/crash.rs:57-62`: `logs_dir()` returns `None` on mobile, so `install_hook` writes nothing.

**Failure scenario**
1. On iPhone/iPad, the user edits a remote file and swipes home.
2. iOS suspends JS within seconds, so the 800 ms autosave timer (and the localStorage backup write, if it is debounced) never runs.
3. Any save already in flight to hut-server is frozen with its socket.
4. iOS often terminates suspended apps (memory pressure, an app update, a reboot). The edits are gone; the replay buffer that would have resent them lives only in process memory.
5. If the app panics, nothing is recorded anywhere, so mobile crash reports from users have no cause attached.

**Fix**
- In JS, on `visibilitychange` → hidden: flush every editor group, write the remote backups synchronously, and take snapshots.
- In Rust (iOS), observe `UIApplicationDidEnterBackgroundNotification` and wrap the drain of pending hut-client requests in `beginBackgroundTaskWithExpirationHandler`. Emit `app://backgrounded` to the page.
- Point `crash::logs_dir()` at `<container>/Library/Logs/term-hut` on iOS, and add a "Share diagnostics" action.

---

## 5. iOS: network changes in the foreground are not observed; reconnect waits for the heartbeat to give up. Severity: Medium. Effort: S–M

**Where:** `wake.rs:446-453` (`on_network_change` is a no-op on iOS). `crates/hut-proto/src/heartbeat.rs:16-25` (5 s interval, 3 foreground misses). `client.rs:708-716` ("~30 s").

**Failure scenario.** A phone in use walks off Wi-Fi onto cellular, or a VPN toggles. The old TCP link is half-open. Panes look alive but echo nothing until the heartbeat declares it dead (around 15–30 s), then go through reconnect. macOS gets an immediate `probe_link` through PF_ROUTE; iOS, which changes network far more often, gets nothing.

**Fix.** Add an `NWPathMonitor` (Network.framework, via objc2) in `platform` for iOS that calls `Sessions::on_network_change()`. That call already does `probe_link` + `retry_transient`. Also emit `online` to the page so `terminals.js:3396` nudges lost panes.

---

## 6. workspace.rs persists outside its lock, so a stale document can come back and win. Severity: Medium. Effort: S

**Where:** `src-tauri/src/workspace.rs:94-104` (`after_change` → `persist`, run after `local_mutate` has dropped `inner`, `:166-205`). `:83-88` (fixed tmp name `path.with_extension("tmp")`). Watcher `:296-318`.

**Failure scenario.** Two `workspace_update` calls run concurrently, on two serve-web clients or the GUI plus a browser:
1. Call A makes rev 5 and call B makes rev 6, both under the lock.
2. Both persist after releasing it. B's rename lands first, then A's, so the file holds rev 5.
3. The watcher reads rev 5 and sees that it differs from `inner` (rev 6).
4. `apply_incoming` rejects it under LWW, so the watcher assumes a hand edit and calls `local_mutate(.., replace=true)`.
5. The stale rev-5 content is re-stamped as rev 7 and broadcast to every client. B's change is lost everywhere.

The shared `.tmp` name also means one writer can rename the other's half-written temp file into place. The watcher skips unparsable JSON, but the race between the two writers remains.

**Fix**
- Persist while still holding `inner`, as `AnchorStore::commit` does (`anchors.rs:505-535`), or funnel every write through one writer that always writes the latest doc.
- Use unique tmp names.
- In the watcher, treat a file whose `rev` is ≤ the last persisted rev and whose `origin` is our own as an echo, not a hand edit.

---

## 7. No fsync on the critical JSON state; after a power loss the anchors "recovery" can wipe every workspace. Severity: Medium. Effort: S

**Where:** writes with no fsync:
- `anchors.rs:168-174` (`persist_doc`)
- `workspace.rs:83-88`
- `config.rs:336-343`
- `shells.rs:331-338`
- `crates/hut-core/src/history.rs:228-237`
- `remote/tailnet.rs:85`

`crates/hut-core/src/layout.rs:800-805` and `hut-core/src/fs.rs:567` already do this correctly.

**Failure scenario**
1. A kernel panic, power loss or forced shutdown happens shortly after an anchors mutation.
2. APFS can leave the renamed `anchors.json` zero-length, because the data was never flushed before the rename.
3. On the next launch, `load_doc` (`anchors.rs:61-95`) sees invalid JSON, renames the **empty** file to `anchors.json.corrupt-<ts>` and starts from `default_doc()`.

The result: every saved workspace, server and binding is gone, and the "backup" holds nothing.

**Fix**
- Write one shared `write_atomic` helper: write the tmp file, `sync_all` (use `fcntl(F_FULLFSYNC)` on macOS), rename, then fsync the directory.
- Use it in all of the places listed above.
- Keep rolling `anchors.json.bak` copies of the last good file, and have `load_doc` fall back to the newest `.bak` before falling back to the default.

---

## 8. Scrollback snapshot save can install a truncated file. Severity: Medium. Effort: S

**Where:** `src-tauri/src/shells.rs:329-338`, where the tmp name is the fixed `{pane_key}.json.tmp`. Callers: `terminals.js:3233-3248, 3298-3301`, `shellPersist.js:478-486`.

**Failure scenario.** The 45 s timer and `pagehide` (or a quit) overlap for the same pane, and each save is its own async task on a worker:
1. Save A finishes writing the tmp file.
2. Save B reopens it with `O_TRUNC` and is partway through its write.
3. A renames the partial file over `{pane}.json`.
4. B's rename then fails with ENOENT.

On the next start, `parseSnapshot` rejects the truncated JSON and the pane's history is gone, after an unclean exit, which is exactly when Tier 1 exists.

**Fix.** Use a unique tmp name (pid plus an atomic counter, as `history.rs:231` does), and remove the tmp file if the write fails. Or serialize saves per pane_key.

---

## 9. Mutex poisoning cascades on hot IPC paths. Severity: Medium. Effort: S–M

**Where:** 246 `.lock().unwrap()` calls in `src-tauri/src`. These include `AppState.sessions` (`lib.rs:474, 770, 799, 841, 877, 901, 949, 959, 1000, 1023, 1107, 1151, 3477`), `panes.rs:147`, `workspace.rs` (10 sites), `quick.rs` (10), `anchors.rs:479` and `assets.rs` (7 `expect`s). By contrast, `holders.rs:775` and `hold.rs:294` already recover from poisoning.

**Failure scenario.** A panic anywhere under `sessions` poisons it: for example a portable-pty error path, or an `unwrap` in a backend reached while the guard is held. From then on, every `pty_spawn`, `pty_write`, `pty_resize` and `pty_kill` panics on its own tokio task, so every terminal in the window is dead until restart. A panicking async command may never settle its JS `invoke` promise, so the UI waits instead of showing an error. On Exit (`lib.rs:3477`) the poisoned lock panics too; `crash::guard` catches that, but then no shell gets its hangup.

**Fix**
- Adopt one `lock()` helper with `unwrap_or_else(PoisonError::into_inner)` across `src/` (the codebase already has it), or switch to `parking_lot::Mutex`.
- Add a timeout to `nativeInvoke` in `ui/src/tauri.js:203` for commands that should be fast.

---

## 10. The updater's failures are invisible and its timer drifts across sleep. Severity: Low. Effort: S

**Where:** `ui/src/update.js:31-35` (the error goes only to `console.error`; the pill silently resets). `lib.rs:2693-2705` (a 12 h `tokio::time::sleep` loop).

**Failure scenario**
- If the download or signature check fails (a CDN move like the one in the latest commit, a disk-full, a quarantine issue), the user clicks "Update", sees "Updating…" go back to "X available", and gets no reason.
- Tokio's timer uses the monotonic clock, which on macOS does not advance while the machine sleeps. A laptop that sleeps most of the day can go many days without a check.

**Fix.** Toast the error text, or route it through the existing manual-check dialog. In the watch loop, sleep in short intervals and compare against `SystemTime`, or run a check from `Sessions::on_wake`.

---

## 11. Finished agents' transcripts are deleted after 14 days. Severity: Low. Effort: S

**Where:** `crates/hut-core/src/agents.rs:36` (`PRUNE_AFTER_SECS = 14 days`) and `:240` (`rm -rf "$d"` inside the *list* script).

**Failure scenario.** An agent that finished more than two weeks ago loses its whole directory: `out.ndjson` (the transcript the per-turn review reads), `meta.jsonl` and `err.log`. This happens as a side effect of *any* client listing agents on that host, a phone included. A user coming back to a paused project finds the agent gone, which cuts against PRODUCT.md's "find their work — agent session included".

**Fix.** Archive instead of deleting (gzip into `~/.term-hut/agents/.archive/`), make the window configurable, and never prune from a read path. Prune from an explicit housekeeping command instead.

---

## 12. Duplicated critical lifecycle code is likely to drift. Severity: Low. Effort: S–M

**Where:** the PTY supervisor and hangup ladder exist twice, in `src-tauri/src/lib.rs:148-345` and `crates/hut-core/src/pty.rs:139-280`. The agent spawn script exists twice, in `src-tauri/src/agents.rs:100-200` and `crates/hut-core/src/agents.rs:150-250`; a diff already shows wording and constant differences (e.g. `AGENTS_DIR`).

**Risk.** A future fix to reap or signal safety (pid reuse, Flatpak namespaces) lands in one copy only. The app's local non-holder path and hut-server then behave differently, which is the hardest kind of bug to reproduce.

**Fix.** Have `lib.rs` call `hut_core::pty`'s supervisor, and drop `src/agents.rs`'s script in favor of hut-core's. Or add a parity test that the two produce identical scripts and signal sequences, as `tests/local_core_parity.rs` does elsewhere.

---

## 13. Test coverage gaps on the critical paths. Severity: Medium (as a multiplier). Effort: M

There are no tests for the following. A `grep` of `ui/test` and `ui/e2e` finds no `pagehide`, `beforeunload`, `visibilitychange` or `app://resumed`.

**Add**
1. **Write ordering and backpressure** (Rust): start a holder whose program never reads stdin, fire 64 concurrent `write_session` calls, and assert that other async commands still complete within 1 s and that bytes arrive in order once the reader resumes.
2. **Quit flush** (e2e): type, then trigger the new before-quit path immediately, and assert the file on disk matches. Cover a conflicted local tab too (it should prompt or back up).
3. **workspace concurrency** (Rust, `workspace.rs`): run two threads of `local_mutate` while the watcher is running, and assert that the final file rev equals the in-memory rev and no stale doc is re-adopted.
4. **Snapshot save race**: call `shell_snapshot_save` in parallel for the same key with large payloads, and assert the final file always parses.
5. **Power-loss shape**: a zero-length `anchors.json` with a `.bak` present should restore from the `.bak` (once #7 is in).
6. **Mobile lifecycle** (`ui/e2e/mobile.test.js`): dispatch `visibilitychange` (hidden) and assert a pending edit was flushed or backed up. Dispatch `app://resumed` and assert lost panes are nudged.

---

### Lower-priority notes, not ranked
- `remote/install.rs:227, 622` and `hut-core/src/layout.rs:535-660` use `expect`s that rely on invariants. They look sound today, but in layout they sit on a path that applies ops from other devices; turning them into `Err(invalid(..))` costs nothing.
- `lib.rs:205-283` polls each live pane's child every 100 ms. Cheap per pane, but it wakes the CPU constantly with many panes open. A `waitpid`-driven SIGCHLD thread (or a longer idle interval) would be kinder to the battery.
- The iOS device key (`ssh.rs:2216-2268`) is written without fsync. If a crash leaves the file truncated, `load_secret_key` returns "device key unreadable" forever, with no regenerate path offered.
