# Escape fidelity: holders (the "after" record)

Spaces #45 (M6), rerun for the fidelity gate #51 (M7) over both ways the
app reads a holder pane. The #38 harness with a pane held by `hut-server
hold` instead of tmux: what reaches xterm.js when a program in a holder pane
prints the escape sequences agents and TUIs rely on. Compare it row by row
with the tmux baseline, [fidelity-tmux-baseline.md](fidelity-tmux-baseline.md),
which stays as it was recorded.

**The gate (#51): every probe passes through byte-identical on both holder
paths, and the fixture's output arrives whole, byte for byte. #52 is not
blocked by fidelity.**

## Run it

```sh
HUT_FIDELITY_BACKEND=holder-attach bun scripts/fidelity/run.js --write docs/fidelity-holder.md  # attach path (`holder` is an alias)
HUT_FIDELITY_BACKEND=holder-cap bun scripts/fidelity/run.js --write docs/fidelity-holder.md     # term cap path
bun test ui/test/fidelity.test.js                                                               # the harness's own tests
```

Needs cargo only (no tmux); the first run builds `hut-server` (and, for the
cap, its `fidelity_term_cap` example). A run takes about ten seconds. Each
`--write` refreshes only its own backend's table below.

## What is captured, and where

The same fixture as the baseline (`fixtureScript` in
`scripts/fidelity/fidelity.js`). A real `hut-server hold` (`--pane
hut_fidelity`, 80×24, a scratch holders dir under `/tmp`, never the user's)
runs `/bin/sh -c 'read _ && exec /bin/sh fixture.sh'`: the shell waits for a
key so that every byte the fixture prints is live output, not a Snapshot
repaint. Then, by path:

**holder-attach.** `hut-server attach hut_fidelity --escape none
--seq-marks`, the command a remote holder pane's SSH channel runs
(src/remote/holders.rs, and remote::term's channel fallback), paints the
(blank) screen, then the harness sends the key through it, as `pty_write`
would. The **backend's client output** is attach's stdout with its seq marks
(`ESC ] 7707 ; seq=N BEL`) taken out, chunk by chunk, as the app's
`panes::SeqMarks` does (`createSeqMarkStrip`): the bytes the app emits on
`pty://output/<id>`. A local holder pane's in-process `Attachment`
(src/holders.rs) hands the page the holder's same `Output` bytes, with no
marks to take out.

**holder-cap.** hut-server's `fidelity_term_cap` example
(`src-tauri/crates/hut-server/examples/`) runs the daemon's own `Terms`
(src/term.rs) in-process with its event sink in place of the session, every
request and pushed event round-tripped through JSON as on the wire.
`term.spawn` starts the holder (the real `hut-server hold`), and the pane is
shown as the app's remote::term `TermPane::attach_cap` shows it:
`term.resize`, `term.snapshot` painted, `term.attach` from the snapshot's
seq, then each `term.output` painted from the tab's rendered seq on
(`take_output`); the key goes in as `term.write`. Any `term.gap` or seq jump
(a hole the app would repaint over from a snapshot, #49) is reported under
the table; none occurred. The **backend's client output** is those paints:
what `TabScreen::output` emits on the tab's `pty://output`. Not covered: the
hut-proto framing and SSH between `Terms` and the app (both carry the JSON
payload unchanged).

**At xterm.write**, either path: the client output handed to `term.write`
as it is, into the vendored xterm.js 6.0.0 (headless under bun); the burst
judged on the rows in xterm's buffer, as in the baseline. This is the app's
path once #50 lands: holder panes no longer go through
`ui/src/tmuxStream.js` (before #50, `terminals.js` routed every persistent
pane through it, since `pane.tmux` was set from the session name, not the
backend).

**Through tmuxStream.js**, the last column of the tables below as recorded
(the harness no longer produces it: `ui/src/tmuxStream.js` went with tmux
in #52, and a rerun prints the first four columns only): the same reads also
put through `createTmuxStream` into a second xterm, to show what the pre-#50
routing would have handed xterm. On this fixture it changes nothing (it only
splices on tmux's own cues, an `ALT_MARK` title or a run of exactly
rows−status bare line feeds, and asks for no repaint), so the gate does not
depend on #50 for these probes. It would still act on a holder program that
printed such cues itself (a raw-mode screenful of bare `\n`s, a title
starting with `ALT_MARK`), injecting OSC 7769 or a `?1049` switch and typing
`REFRESH_KEY` into the shell, which is why #50's bypass is the right path.

The whole-stream line under each table checks more than the probes: every
byte the fixture printed, each `\n` as the PTY's `\r\n`, arrives as one
contiguous run.

## Holders over attach

<!-- fidelity:table:holder-attach -->
Backend: **holder-attach** (hut-server 26.11.4, holder protocol v1, attach --seq-marks) · recorded 2026-11-07

At xterm.write — passed through: 14 · rewritten: 0 · dropped: 0

Through tmuxStream.js instead — passed through: 14 · rewritten: 0 · dropped: 0

| Probe | Sent | Backend's client output | At xterm.write | Through tmuxStream.js |
| --- | --- | --- | --- | --- |
| OSC 9 message (iTerm2) | `\e]9;fid-osc9\a` | passed through — `\e]9;fid-osc9\a` | passed through — `\e]9;fid-osc9\a` | passed through — `\e]9;fid-osc9\a` |
| OSC 777 notify (urxvt) | `\e]777;notify;fid-title;fid-osc777\a` | passed through — `\e]777;notify;fid-title;fid-osc777\a` | passed through — `\e]777;notify;fid-title;fid-osc777\a` | passed through — `\e]777;notify;fid-title;fid-osc777\a` |
| OSC 99 notification (kitty) | `\e]99;i=fid:d=0;fid-kitty\e\` | passed through — `\e]99;i=fid:d=0;fid-kitty\e\` | passed through — `\e]99;i=fid:d=0;fid-kitty\e\` | passed through — `\e]99;i=fid:d=0;fid-kitty\e\` |
| OSC 9;4 progress (ConEmu) | `\e]9;4;1;42\a` | passed through — `\e]9;4;1;42\a` | passed through — `\e]9;4;1;42\a` | passed through — `\e]9;4;1;42\a` |
| OSC 7501 program status | `\e]7501;blocked;fid-osc7501\a` | passed through — `\e]7501;blocked;fid-osc7501\a` | passed through — `\e]7501;blocked;fid-osc7501\a` | passed through — `\e]7501;blocked;fid-osc7501\a` |
| OSC 8 hyperlink | `\e]8;;https://example.com/fid-osc8\e\` | passed through — `\e]8;;https://example.com/fid-osc8\e\` | passed through — `\e]8;;https://example.com/fid-osc8\e\` | passed through — `\e]8;;https://example.com/fid-osc8\e\` |
| OSC 52 clipboard write | `\e]52;c;ZmlkLWNsaXA=\a` | passed through — `\e]52;c;ZmlkLWNsaXA=\a` | passed through — `\e]52;c;ZmlkLWNsaXA=\a` | passed through — `\e]52;c;ZmlkLWNsaXA=\a` |
| kitty keyboard enable (CSI > 1 u) | `\e[>1u` | passed through — `\e[>1u` | passed through — `\e[>1u` | passed through — `\e[>1u` |
| kitty keyboard query (CSI ? u) | `\e[?u` | passed through — `\e[?u` | passed through — `\e[?u` | passed through — `\e[?u` |
| SGR mouse enable (?1000 + ?1006) | `\e[?1000h\e[?1006h` | passed through — `\e[?1000h\e[?1006h` | passed through — `\e[?1000h\e[?1006h` | passed through — `\e[?1000h\e[?1006h` |
| synchronized output (?2026) | `\e[?2026h` | passed through — `\e[?2026h` | passed through — `\e[?2026h` | passed through — `\e[?2026h` |
| alt screen enter (?1049h) | `\e[?1049h` | passed through — `\e[?1049h` | passed through — `\e[?1049h` | passed through — `\e[?1049h` |
| alt screen leave (?1049l) | `\e[?1049l` | passed through — `\e[?1049l` | passed through — `\e[?1049l` | passed through — `\e[?1049l` |
| 300-line burst (native scrollback) | `fid-line-001\x0afid-line-002\x0afid-line-003\x0afid-line-004…` | passed through — `300 of 300 lines, in order` | passed through — `300 of 300 lines, in order` | passed through — `300 of 300 lines, in order` |

The fixture's 4754 bytes as a whole (\n as \r\n): at xterm.write byte-identical; through tmuxStream.js byte-identical.

tmuxStream.js asked for 0 tmux repaints (REFRESH_KEY) on these bytes.
<!-- /fidelity:table:holder-attach -->

## Holders over the term cap

<!-- fidelity:table:holder-cap -->
Backend: **holder-cap** (hut-server 26.11.4, holder protocol v1, term cap (in-process Terms)) · recorded 2026-11-07

At xterm.write — passed through: 14 · rewritten: 0 · dropped: 0

Through tmuxStream.js instead — passed through: 14 · rewritten: 0 · dropped: 0

| Probe | Sent | Backend's client output | At xterm.write | Through tmuxStream.js |
| --- | --- | --- | --- | --- |
| OSC 9 message (iTerm2) | `\e]9;fid-osc9\a` | passed through — `\e]9;fid-osc9\a` | passed through — `\e]9;fid-osc9\a` | passed through — `\e]9;fid-osc9\a` |
| OSC 777 notify (urxvt) | `\e]777;notify;fid-title;fid-osc777\a` | passed through — `\e]777;notify;fid-title;fid-osc777\a` | passed through — `\e]777;notify;fid-title;fid-osc777\a` | passed through — `\e]777;notify;fid-title;fid-osc777\a` |
| OSC 99 notification (kitty) | `\e]99;i=fid:d=0;fid-kitty\e\` | passed through — `\e]99;i=fid:d=0;fid-kitty\e\` | passed through — `\e]99;i=fid:d=0;fid-kitty\e\` | passed through — `\e]99;i=fid:d=0;fid-kitty\e\` |
| OSC 9;4 progress (ConEmu) | `\e]9;4;1;42\a` | passed through — `\e]9;4;1;42\a` | passed through — `\e]9;4;1;42\a` | passed through — `\e]9;4;1;42\a` |
| OSC 7501 program status | `\e]7501;blocked;fid-osc7501\a` | passed through — `\e]7501;blocked;fid-osc7501\a` | passed through — `\e]7501;blocked;fid-osc7501\a` | passed through — `\e]7501;blocked;fid-osc7501\a` |
| OSC 8 hyperlink | `\e]8;;https://example.com/fid-osc8\e\` | passed through — `\e]8;;https://example.com/fid-osc8\e\` | passed through — `\e]8;;https://example.com/fid-osc8\e\` | passed through — `\e]8;;https://example.com/fid-osc8\e\` |
| OSC 52 clipboard write | `\e]52;c;ZmlkLWNsaXA=\a` | passed through — `\e]52;c;ZmlkLWNsaXA=\a` | passed through — `\e]52;c;ZmlkLWNsaXA=\a` | passed through — `\e]52;c;ZmlkLWNsaXA=\a` |
| kitty keyboard enable (CSI > 1 u) | `\e[>1u` | passed through — `\e[>1u` | passed through — `\e[>1u` | passed through — `\e[>1u` |
| kitty keyboard query (CSI ? u) | `\e[?u` | passed through — `\e[?u` | passed through — `\e[?u` | passed through — `\e[?u` |
| SGR mouse enable (?1000 + ?1006) | `\e[?1000h\e[?1006h` | passed through — `\e[?1000h\e[?1006h` | passed through — `\e[?1000h\e[?1006h` | passed through — `\e[?1000h\e[?1006h` |
| synchronized output (?2026) | `\e[?2026h` | passed through — `\e[?2026h` | passed through — `\e[?2026h` | passed through — `\e[?2026h` |
| alt screen enter (?1049h) | `\e[?1049h` | passed through — `\e[?1049h` | passed through — `\e[?1049h` | passed through — `\e[?1049h` |
| alt screen leave (?1049l) | `\e[?1049l` | passed through — `\e[?1049l` | passed through — `\e[?1049l` | passed through — `\e[?1049l` |
| 300-line burst (native scrollback) | `fid-line-001\x0afid-line-002\x0afid-line-003\x0afid-line-004…` | passed through — `300 of 300 lines, in order` | passed through — `300 of 300 lines, in order` | passed through — `300 of 300 lines, in order` |

The fixture's 4754 bytes as a whole (\n as \r\n): at xterm.write byte-identical; through tmuxStream.js byte-identical.

tmuxStream.js asked for 0 tmux repaints (REFRESH_KEY) on these bytes.
<!-- /fidelity:table:holder-cap -->

## Reading it

Every probe reaches xterm exactly as the program sent it, at both
boundaries, over attach and over the term cap alike: a holder relays the
shell's PTY bytes verbatim and keeps its screen model (for a later
Snapshot) to itself, and `Terms` carries them as `term.output` unchanged. Against the tmux baseline:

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
