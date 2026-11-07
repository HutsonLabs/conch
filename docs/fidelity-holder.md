# Escape fidelity: holders (the "after" record)

Spaces #45 (M6). The #38 harness rerun with a pane held by `hut-server hold`
instead of tmux: what reaches xterm.js when a program in a holder pane
prints the escape sequences agents and TUIs rely on. Compare it row by row
with the tmux baseline, [fidelity-tmux-baseline.md](fidelity-tmux-baseline.md),
which stays as it was recorded.

## Run it

```sh
HUT_FIDELITY_BACKEND=holder bun scripts/fidelity/run.js                                 # print the table
HUT_FIDELITY_BACKEND=holder bun scripts/fidelity/run.js --write docs/fidelity-holder.md # refresh this file's table
bun test ui/test/fidelity.test.js                                                       # the harness's own tests
```

Needs cargo only (no tmux); the first run builds `hut-server`. A run takes
about ten seconds.

## What is captured, and where

The same fixture as the baseline (`fixtureScript` in
`scripts/fidelity/fidelity.js`), through the attach path:

1. A real `hut-server hold` (`--pane hut_fidelity`, 80×24, a scratch holders
   dir under `/tmp`, never the user's) runs `/bin/sh -c 'read _ && exec
   /bin/sh fixture.sh'`: the shell waits for a key so that every byte the
   fixture prints is live output, not a Snapshot repaint.
2. `hut-server attach hut_fidelity --escape none --seq-marks`, the command a
   remote holder pane's SSH channel runs (src/remote/holders.rs), paints the
   (blank) screen, then the harness sends the key through it, as `pty_write`
   would.
3. **Backend's client output**: attach's stdout with its seq marks
   (`ESC ] 7707 ; seq=N BEL`) taken out, chunk by chunk, as the app's
   `panes::SeqMarks` does (`createSeqMarkStrip`): the bytes the app emits on
   `pty://output/<id>`. A local holder pane's in-process `Attachment`
   (src/holders.rs) hands the page the holder's same `Output` bytes, with no
   marks to take out.
4. Each read through `createTmuxStream` (`ui/src/tmuxStream.js`), because
   `terminals.js` routes every persistent pane through it, tmux or holder
   (`pane.tmux` is set from the pane's session name, not its backend). It
   only splices on tmux's own cues (an `ALT_MARK` title, a capped scroll),
   which a holder never sends, so it hands xterm the bytes unchanged.
5. **At xterm.write**: the bytes `term.write` is handed, into the vendored
   xterm.js 6.0.0 (headless under bun); the burst judged on the rows in
   xterm's buffer, as in the baseline.

Not covered: the SSH channel itself (a byte pipe), the Tauri IPC hop and
the serve-web output cursor (both pass bytes unchanged), and what xterm does
once written.

## Holders

<!-- fidelity:table -->
Backend: **holder** (hut-server 26.11.3, holder protocol v1, attach --seq-marks) · recorded 2026-11-07

At xterm.write — passed through: 14 · rewritten: 0 · dropped: 0

| Probe | Sent | Backend's client output | At xterm.write |
| --- | --- | --- | --- |
| OSC 9 message (iTerm2) | `\e]9;fid-osc9\a` | passed through — `\e]9;fid-osc9\a` | passed through — `\e]9;fid-osc9\a` |
| OSC 777 notify (urxvt) | `\e]777;notify;fid-title;fid-osc777\a` | passed through — `\e]777;notify;fid-title;fid-osc777\a` | passed through — `\e]777;notify;fid-title;fid-osc777\a` |
| OSC 99 notification (kitty) | `\e]99;i=fid:d=0;fid-kitty\e\` | passed through — `\e]99;i=fid:d=0;fid-kitty\e\` | passed through — `\e]99;i=fid:d=0;fid-kitty\e\` |
| OSC 9;4 progress (ConEmu) | `\e]9;4;1;42\a` | passed through — `\e]9;4;1;42\a` | passed through — `\e]9;4;1;42\a` |
| OSC 7501 program status | `\e]7501;blocked;fid-osc7501\a` | passed through — `\e]7501;blocked;fid-osc7501\a` | passed through — `\e]7501;blocked;fid-osc7501\a` |
| OSC 8 hyperlink | `\e]8;;https://example.com/fid-osc8\e\` | passed through — `\e]8;;https://example.com/fid-osc8\e\` | passed through — `\e]8;;https://example.com/fid-osc8\e\` |
| OSC 52 clipboard write | `\e]52;c;ZmlkLWNsaXA=\a` | passed through — `\e]52;c;ZmlkLWNsaXA=\a` | passed through — `\e]52;c;ZmlkLWNsaXA=\a` |
| kitty keyboard enable (CSI > 1 u) | `\e[>1u` | passed through — `\e[>1u` | passed through — `\e[>1u` |
| kitty keyboard query (CSI ? u) | `\e[?u` | passed through — `\e[?u` | passed through — `\e[?u` |
| SGR mouse enable (?1000 + ?1006) | `\e[?1000h\e[?1006h` | passed through — `\e[?1000h\e[?1006h` | passed through — `\e[?1000h\e[?1006h` |
| synchronized output (?2026) | `\e[?2026h` | passed through — `\e[?2026h` | passed through — `\e[?2026h` |
| alt screen enter (?1049h) | `\e[?1049h` | passed through — `\e[?1049h` | passed through — `\e[?1049h` |
| alt screen leave (?1049l) | `\e[?1049l` | passed through — `\e[?1049l` | passed through — `\e[?1049l` |
| 300-line burst (native scrollback) | `fid-line-001\x0afid-line-002\x0afid-line-003\x0afid-line-004…` | passed through — `300 of 300 lines, in order` | passed through — `300 of 300 lines, in order` |
<!-- /fidelity:table -->

## Reading it

Every probe reaches xterm exactly as the program sent it, at both
boundaries: a holder relays the shell's PTY bytes verbatim and keeps its
screen model (for a later Snapshot) to itself. Against the tmux baseline:

- **OSC 9 / 777 / 99** arrive inline, in order with the output around them,
  with no tap and no round trip.
- **OSC 9;4** is the program's own (`BEL`-terminated), not a re-emission.
- **OSC 7501** and **OSC 8** (no `id=tmux1`) pass through.
- **kitty keyboard** push and query, **SGR mouse** as sent, and
  **synchronized output** reach xterm, which answers or applies them itself.
- **Alt screen** is the real `?1049h` / `?1049l`, no title mark to undo.
- **The burst** lands whole in xterm's native scrollback (300 of 300, in
  order), with no skipped-lines marks and nothing to fetch from history.

No regressions against the baseline: every row tmux passed, holders pass;
every row tmux rewrote or dropped, holders pass.
