# term.hut desktop and mobile review: consolidated recommendation

2026-12-15 · tree `ceb394d3` · read-only review (no builds, profilers or device runs)

**Team.** Four reviewers (performance, reliability, desktop features, mobile app) wrote 54 findings. Two adversarial red-teamers then tried to refute each one against the code, the tests that pin removed features, and git history. This file keeps what survived, with severities corrected by the red team. The raw reports and verdict tables are in [`2026-12-15-app-review/`](2026-12-15-app-review/).

**Red-team outcome.** Of the 54 findings, about 26 were confirmed as written and about 24 were confirmed but overstated (downgraded below). 2 were disputed because they were deliberate decisions, and 2 more were turned into owner decisions. The red team also found 8 issues the first pass missed; the most serious are marked **(new)**.

---

## Bottom line

The one product promise most at risk is "the app is a viewer, not the owner": **work survives**. Four kinds of problem threaten it:

1. **Shells and agents get killed too easily.** The project ×, closing a tab, and a kill that can go to the wrong host.
2. **Terminal I/O on the Rust side can stall the app or lose input.** Input writes block worker threads, and output is a JSON array per read.
3. **Quitting or updating doesn't flush.** Editor buffers and snapshots aren't saved first.
4. **The app tracks two different agent models.** Review, the phone and ⌘⇧N all read the *detached* agent list, while users run Claude in a terminal tab.

Fix those first. Most of the rest is cheap idle-cost and polish work.

---

## Tier 1: fix now (correctness and data loss, mostly small)

| # | Issue | Evidence | Fix | Sev / effort |
|---|---|---|---|---|
| 1 | **Removing a project kills its shells, sometimes on the wrong host (new).** The project chip × removes with no confirm. `destroyPane` kills using the *active* project's connection (`anchor?.connection`), not the pane's own (`pane.conn`), so removing a parked project on another host sends the kill to the wrong host: the real shells leak, and a same-numbered pane on the wrong host may be killed. The confirm text "Nothing on the server is deleted" is false. | `anchors.js:809-813`, `terminals.js:2628`, `terminals.js:3379-3391`, `mobileUi.js:1116`, `anchors.js:634` | Use `pane.conn`; confirm like "Stop this project's shells…" already does (`anchors.js:851`); correct the copy. | High / S |
| 2 | **Closing any tab other than the last kills a running `claude` with no confirm (new).** Only the last tab is protected (`termCloseLastTab: "idle"`). | `terminals.js:2671-2672, 2689-2693` | Apply the last tab's "running or agent" check to every close; confirm, or detach. | High / S |
| 3 | **Quit and update-relaunch don't flush.** ⌘Q calls `.quit()` and the updater calls `app.restart()` with no handshake. Local editor tabs that are conflicted or failed to save are dropped without a prompt, and the scrollback snapshot can be up to 45 s old. | `lib.rs:2052, 2655, 3414-3420`, `update.js:30`, `editor.js:3848` | `ExitRequested` → `prevent_exit` → UI flushes editors and `snapshotAll` → `exit(0)`, letting the re-entered `Some(0)` through. Prompt when buffers are unsaved. Apply the same to Dock Quit and logout. | High / M |
| 4 | **One stuck local or holder pane can starve the tokio runtime.** `pty_write` and friends are sync commands on tokio workers, and their writes block with no timeout. Resize drags take the same lock and exhaust workers fastest. Remote writes are already safe (`block_in_place` + 5 s timeout). | `lib.rs:1088`, `panes.rs:147`, `holders.rs:952-977` | One ordered writer task per pane with a bounded queue and write timeouts; resize goes through the same queue. | High (trigger unverified) / M |
| 5 | **Holder deadlock (new).** If a program stops reading stdin and then fills stdout, the holder's reply to an OSC 7501 query waits on the input lock held by a blocked write, and the pane is permanently wedged; ^C can't get through. | `hut-server hold.rs:554` vs `:637` | Never send the query reply under the input lock (non-blocking master or a separate writer). Covered by #4's design. | Med / S–M |
| 6 | **Input ordering and loss.** Each keystroke is its own unawaited `invoke` and errors are ignored. A remote write that times out drops part of a paste. Reordering only happens under #4's backpressure. | `terminals.js:1273`, `ssh.rs:243` | Falls out of #4's per-pane queue; surface write errors. | Med / (with #4) |
| 7 | **Workspace persistence race.** `persist` runs after the lock is released, with a fixed `.tmp` name. Two quick *sequential* edits are enough for the file watcher to re-adopt a stale document as a new revision. | `workspace.rs:83-104, 166-205, 311-317` | Serialize persist (lock or single-flight writer) and use unique temp names. | Med / S |
| 8 | **`find_claude` ignores the existing login-PATH resolver.** It uses `zsh -lc` plus 3 fixed paths, so bash and fish users (and zsh users who set PATH in `.zshrc`) can't use ⌘⇧N, `th agent run` or ghost text. | `claude.rs:13-38`, `toolpath.rs:1-40` | Call `hut_core::toolpath::probe`. | Med / S |
| 9 | **WebGL context loss isn't handled** on main terminals (desktop and iOS), unlike the quick terminal. | `terminals.js:855-863` vs `quick.js:63` | `onContextLoss` → dispose and re-create the addon. | Med / S |
| 10 | **Option is hard-wired to Meta.** On UK, DE and similar layouts `#`, `@` and `[` can't be typed at all. (⌥↩ already gives a newline in Claude Code, so Shift+Enter is a smaller issue.) | `terminals.js:933` | Setting: Option = Meta / left only / off. Optionally map Shift+Enter to the same sequence as ⌥↩. | High for non-US users / S |
| 11 | **The local PTY reader treats EINTR as EOF (new)** and reports the shell as exited; hut-server retries on EINTR. | `lib.rs:697-699` vs `hold.rs:541` | Retry on `Interrupted`. | Low / S |

## Tier 2: next (the biggest product and performance wins)

| # | Issue | Fix | Value / effort |
|---|---|---|---|
| 12 | **Merge the two agent models.** ⌘⇧N and "+ New session" create detached agents that the Sessions view never shows; ⌘⇧Y review only credits detached agents; the phone pills and "waiting on you" ignore Claude running in a tab; agent review on the phone is empty. (D1, D2, M4, M9; root cause shared.) | One shared "agent sessions" model built from TUI shells plus Claude transcripts (`claude_state.rs:22` already parses `~/.claude/projects/*.jsonl`) that review, the phone and the Sessions view all read. Give ⌘T the "agent" option its label promises. | High / M–L |
| 13 | **Remote shells have no shell integration** (desktop *and* phone): no command blocks, exit chips, compose line, "copy last output" or "Send to agent" on stock hosts. This breaks "remote is not a lesser mode". | Have hut-server inject the same integration local holders get (`holders.rs:464,1210`). | High / M |
| 14 | **Terminal output path.** Each 8 KB read becomes a JSON number array and a separate `eval`, with an extra clone when nothing is listening. | Interim: base64 plus read batching up to about 64 KB (low risk). Final: a per-pane raw `Channel` that also carries exit, size and status in order (otherwise exit can overtake the last output); keep `emit_all` for `th web`. Design it together with #4. | High / M→L |
| 15 | **Touch select and copy on the phone.** Nothing on the phone can create a selection, so Copy never appears. | A "Select text" mode that uses native iOS selection over a text mirror. | High / M |
| 16 | **First-run explanation of projects.** First launch is a bare terminal with the sidebar closed; hints only cover the editor; the UI mixes "anchor" and "project". | A start-screen variant on first run, consistent with hints.js's contextual-hint policy; one term everywhere. | High / M |
| 17 | **iOS lifecycle.** No network-change watching (Wi-Fi→cellular takes 15–30 s to detect while the app is in front; resume is already ≤5 s), no flush when backgrounded, no mobile crash log, and a 1 Hz hang heartbeat that does nothing on iOS. | `NWPathMonitor` → immediate reconnect, which also lets keepalives slow down for battery (this settles the conflict between perf P10 and reliability R5). Flush on `visibilitychange`/`pagehide`, `beginBackgroundTask`, a mobile panic log, and gate `ui_heartbeat` to desktop. | Med / M |
| 18 | **Accessibility.** No `screenReaderMode`, no `minimumContrastRatio` (across 1,250 themes), no Increase Contrast support, and panel dividers can't be moved from the keyboard. | Turn on the xterm options, add `prefers-contrast`, add keyboard-operable separators, and `announce()` agent state changes. | Med-High / M |

## Tier 3: cheap idle-cost and polish (batch into one or two PRs)

- **Git status.** It polls every 5 s with no focus gate and re-runs on every file event, including `target/`. Debounce file events, skip ignored paths, and back off when unfocused **for local repos only** (remote repos rely on the poll). Med / S.
- **The agent-sessions poller is the main remote cost.** On every pass it runs a remote listing, a screen capture of each agent pane, and a `claude_state` call per host, and it keeps running while the window is hidden (intended for the notch). Longer term, have hut-server push changes; for now, skip captures whose pane hasn't changed. Med / M.
- **LSP.** It re-sends the full text and bumps the version on every (already debounced) request. Skip the resend when the content hash is unchanged. Med / S.
- **Crash snapshot.** It walks every pane's full scrollback every 45 s. Add a dirty flag, walk backwards, and make each pane's save single-flight with unique temp names (which also fixes the R8 truncation race). Low-Med / S.
- **Startup.** Boot eagerly loads 198 modules (3.7 MB) including CodeMirror, imported by 20 modules (the phone UI among them), and waits for 4 font faces. Load only the Regular face first and lazy-load the editor where the import graph allows. Impact is unmeasured: profile on an iPhone first. Med / M–L.
- **Bundle hygiene.** `ui/` is embedded twice, and tests plus a screenshot ship in the binary. Exclude `ui/test`, `ui/e2e` and `*.png` at the root. Low / S.
- **Durability.** No fsync on `anchors.json` and other state files; on load, fall back to a `.bak` copy. Low-Med / S.
- **Mutex hygiene.** 246 `lock().unwrap()` calls; use `unwrap_or_else(PoisonError::into_inner)`. Low / S.
- **The silent 12-shell cap** also silently drops tabs past 12 on restore: show a message. Med / S.
- **Updater.** Show update failures in the UI, and re-check on wake (the 12 h timer stops counting during sleep). Low / S.
- **Phone layout.** Landscape with the keyboard up leaves about 3–4 rows: hide the nav and shrink chrome below a height threshold. Med-Low / S.
- **Duplicated PTY supervisor and spawn script** (`lib.rs` vs `hut-core`) have already drifted (see #11). Consolidate. Low / M.
- **Docs drift.** `docs/` was deleted in `eb69653a` but is cited from 11+ files. PRODUCT.md says tabs can't be renamed (they can), describes a macOS-only app (Linux and iOS ship), and its "no GitHub mirror / no tap" line is stale. Low-Med / S.
- **Tests to add.** A write-backpressure holder test, workspace sequential-edit persistence, quit-flush, an `app://resumed` e2e test, and mobileTyping units. Playwright WebKit is *not* iOS WKWebView, so don't rely on it for mobile behavior.

## Owner decisions (not recommended without your call)

| Decision | Context |
|---|---|
| **OS notifications, dock badge, phone push (D9, M6)** | Removed on purpose on 2026-09-26 and pinned by `tests/no_fleet_notify.rs` and `ui/test/noFleetNotify.test.js`. APNs would also need a cloud relay, against the local-only posture. Recommended: keep them out; make the notch discoverable at first run (#16) and put its UI on the phone (next row). |
| **Allow/Deny Claude permissions from the phone (M5)** | The backend is ready (`notch_listen`/`notch_decide` route to hut-server). Only the `hasDesktopShell` gate (`main.js:590-595`) blocks it. High leverage if you're comfortable with it. |
| **Device SSH key storage on iOS (M11)** | An unencrypted 0600 file. The file protection the reviewer proposed is already iOS's default. Moving the key to Keychain `ThisDeviceOnly` (the planned "Phase 1") means re-pairing after a restore. |
| **Reopen closed tab (D8)** | Needs a deferred kill with a grace window, because closing a tab kills its shell. ⌘⇧T is currently the deliberate twin of ⌘T. |
| **"New worktree…" UI (D5)** | The server side already exists for remote; only `anchors.js:314` blocks it. The `agentId`/`lastSessionId` anchor fields are never written: wire them up or delete them. |
| **Dead-agent pruning after 14 days** | Done by any client that lists agents (`rm -rf`). Documented, but a policy choice. |

## Disputed or dropped by the red team

- **Notifications, dock badge and push (D9, M6):** deliberate and pinned by tests (see above).
- **Raising the git poll to 30–60 s:** would break remote repos; kept only for local repos.
- **Prefiltering ligature runs:** costs about the same as the regex; dropped.
- **Pipelining remote writes (P11):** risks reordering or duplicating input when a write is retried after the link drops; revisit after #4/#6.
- **"Drop WebGL from panes not in front" (M3):** already true; only the active tab has WebGL.
- **Debounce keyboard-toggle resizes (M12):** a 120 ms settle delay already exists.

## Suggested sequence

1. **This week:** #1, #2, #7, #8, #9, #11 (all small), plus the Tier 3 docs and bundle-hygiene items.
2. **Next:** #3 (quit flush), then #4/#5/#6/#14 as one per-pane I/O redesign covering both input and output.
3. **Then:** #12 (one agent model, which unlocks phone review and pills), #13 (remote shell integration), #10, #15, #17.
4. **Ongoing:** #16, #18, the rest of Tier 3, and the owner decisions.
