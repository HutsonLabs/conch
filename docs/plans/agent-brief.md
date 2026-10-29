# Brief for an implementing agent

You implement one or two Spaces issues on HutsonLabs/term.hut in your own git
worktree and branch. The coordinator merges your branch; you do not push to
main, tag, release, or touch Spaces.

## Rules

- **TDD.** Write the failing test first (`ui/test/*.test.js` for UI, `#[test]`
  in the crate or `src-tauri/tests/*.rs` for Rust), see it fail, then
  implement. Put the logic you test in a small pure module so the test needs
  no DOM or PTY; keep the wiring into `terminals.js` / `keys.js` thin.
- **Don't guess.** Read the code you change and its tests before you edit.
  If the issue and the code disagree, follow the code's existing pattern and
  say so in your report.
- **Guard tests are product decisions**: `ui/test/noAgentControl.test.js`,
  `ui/test/noFleetNotify.test.js`, `src-tauri/tests/no_agent_control.rs`,
  `src-tauri/tests/no_fleet_notify.rs`. Never edit them to get green. No OS
  notification banners, no dock badge, nothing that types into or controls a
  running agent.
- Match the surrounding code: no build step, no framework, vendored deps
  only, comment density and naming as in neighbouring files. Keyboard
  shortcuts go through the keymap in `ui/src/keys.js` / `commands.js` so the
  palette lists them; check a chord is free before taking it.
- Gate: `scripts/check.sh` (ui unit + e2e, plus cargo when `src-tauri/`
  changed) must end with `check: all green`. Run the focused test file while
  iterating (`bun test ui/test/<file>`), the full gate once at the end.
- Commit on your branch with conventional messages
  (`feat(terminal): …`), ending with
  `Closes #<n>` and the line
  `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Report (your final message, ≤ 15 lines)

Branch name and commit SHA(s); the test files you added and their pass
counts; the `scripts/check.sh` summary lines; anything you deliberately left
out of scope, and any decision you made where the issue was ambiguous.
