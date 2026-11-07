# Escape fidelity: the tmux baseline (the "before" record)

> **History.** The tmux backend was removed in #52: term.hut no longer runs
> shells in tmux, `scripts/fidelity/run.js` no longer has a tmux backend,
> and the `fidelity_capture` example and `ui/src/tmuxStream.js` this run
> used are gone. This file is kept as the historical baseline the holders
> were gated against ([fidelity-holder.md](fidelity-holder.md)); its
> commands below no longer run.

Spaces #38. What reaches xterm.js when a program in a term.hut pane prints
the escape sequences agents and TUIs rely on, with tmux as the backend. This
is the record M8 measures holders against (#51 reruns the same harness with
`HUT_FIDELITY_BACKEND=holder`); tmux retires when the holder column has no
regressions against this one.

## Run it

```sh
bun scripts/fidelity/run.js                                        # print the table
bun scripts/fidelity/run.js --write docs/fidelity-tmux-baseline.md # refresh this file's table
HUT_FIDELITY_BACKEND=holder bun scripts/fidelity/run.js            # the holder run (docs/fidelity-holder.md)
bun test ui/test/fidelity.test.js                                  # the harness's own tests (offline, fast)
```

Needs tmux (3.7c here) and cargo; the first run builds hut-core's
`fidelity_capture` example. A run takes about ten seconds.

## What is captured, and where

The fixture is a generated `/bin/sh` script (`fixtureScript` in
`scripts/fidelity/fidelity.js`): each probe after a marker line
`[fid:<name>]`, 0.3 s apart, after setting its own pane title, then a 300-line burst in one write.

The path is the desktop app's local tmux path, minus the Tauri shell and the
webview:

1. `hut_core::pty::Ptys::spawn` with a tmux pane, exactly as the app spawns
   one: a scratch tmux server (`-L hutfid-<pid>`, temp `$HOME`, never
   `-L hut`) started with the config `render_conf` generates for the
   installed tmux, a project session, a grouped client session, the client
   attached on an 80×24 pty with `TERM=xterm-256color`. The window gets the
   OSC 9/777/99 tap (`hut_core::osc_tap`) through `pipe-pane`, run by the
   capture binary itself, as the app runs its own binary.
   (`src-tauri/crates/hut-core/examples/fidelity_capture.rs`)
2. **Backend's client output**: every read of the client's pty, the bytes the
   app emits on `pty://output/<id>`.
3. Each read through `createTmuxStream` (`ui/src/tmuxStream.js`) with the
   pane's rows and tmux's status line, as `terminals.js` does; its repaint
   key goes back into the client after a screen switch, as `pty_write` would.
4. **At xterm.write**: the bytes `term.write` is handed, into the vendored
   xterm.js 6.0.0 (headless under bun). The burst is judged on the rows in
   xterm's buffer afterwards — scrollback plus screen — since that is what
   native scrollback means.

Not covered: the Tauri IPC hop and the serve-web output cursor in between
(both pass the bytes unchanged), and xterm's own handling once written
(which OSC handlers fire is terminals.js / oscSignals.js's business, the same
for every backend).

Verdicts: **passed through** — the probe's exact bytes are there;
**rewritten** — not exactly, but the same message or mode in another
spelling (shown); **dropped** — neither. Payload probes are searched for in
the whole stream (the tap's re-send trails the program); mode probes only
between their marker and the next.

## Baseline

<!-- fidelity:table -->
Backend: **tmux** (tmux 3.7c) · recorded 2026-11-07

At xterm.write — passed through: 6 · rewritten: 3 · dropped: 5

| Probe | Sent | Backend's client output | At xterm.write |
| --- | --- | --- | --- |
| OSC 9 message (iTerm2) | `\e]9;fid-osc9\a` | passed through — `\e]9;fid-osc9\a` | passed through — `\e]9;fid-osc9\a` |
| OSC 777 notify (urxvt) | `\e]777;notify;fid-title;fid-osc777\a` | passed through — `\e]777;notify;fid-title;fid-osc777\a` | passed through — `\e]777;notify;fid-title;fid-osc777\a` |
| OSC 99 notification (kitty) | `\e]99;i=fid:d=0;fid-kitty\e\` | passed through — `\e]99;i=fid:d=0;fid-kitty\e\` | passed through — `\e]99;i=fid:d=0;fid-kitty\e\` |
| OSC 9;4 progress (ConEmu) | `\e]9;4;1;42\a` | rewritten — `\e]9;4;1;42\e\` | rewritten — `\e]9;4;1;42\e\` |
| OSC 7501 program status | `\e]7501;blocked;fid-osc7501\a` | dropped | dropped |
| OSC 8 hyperlink | `\e]8;;https://example.com/fid-osc8\e\` | rewritten — `\e]8;id=tmux1;https://example.com/fid-osc8\e\` | rewritten — `\e]8;id=tmux1;https://example.com/fid-osc8\e\` |
| OSC 52 clipboard write | `\e]52;c;ZmlkLWNsaXA=\a` | passed through — `\e]52;c;ZmlkLWNsaXA=\a` | passed through — `\e]52;c;ZmlkLWNsaXA=\a` |
| kitty keyboard enable (CSI > 1 u) | `\e[>1u` | dropped | dropped |
| kitty keyboard query (CSI ? u) | `\e[?u` | dropped | dropped |
| SGR mouse enable (?1000 + ?1006) | `\e[?1000h\e[?1006h` | rewritten — `\e[?1006h` | rewritten — `\e[?1006h` |
| synchronized output (?2026) | `\e[?2026h` | dropped | dropped |
| alt screen enter (?1049h) | `\e[?1049h` | rewritten — `\e]0;⟨ALT_MARK⟩fid-pane\a` | passed through — `\e[?1049h` |
| alt screen leave (?1049l) | `\e[?1049l` | rewritten — `\e]0;fid-pane\a` | passed through — `\e[?1049l` |
| 300-line burst (native scrollback) | `fid-line-001\x0afid-line-002\x0afid-line-003\x0afid-line-004…` | dropped — `121 of 300 lines` | dropped — `101 of 300 lines, 5 skipped-lines marks (OSC 7769)` |
<!-- /fidelity:table -->

## Reading it

- **OSC 9 / 777 / 99** pass only because of `osc_tap`: tmux drops all three,
  and the tap re-sends each wrapped in passthrough a moment after the
  program printed it, so they reach xterm after a round trip rather than
  inline with the output around them; holders should pass them inline.
- **OSC 9;4** is tmux's own re-emission (`progressbar` terminal feature), not
  the program's bytes.
- **OSC 7501** is dropped outright — the tap doesn't know it.
- **OSC 8** gains a tmux link id (`id=tmux1`); the link works, the program's
  own id (if any) is lost.
- **OSC 52** reaches xterm (`set-clipboard on`).
- **kitty keyboard** push and query never reach xterm: tmux consumes both
  (it negotiates keys with the outer terminal itself, `extended-keys`).
- **Mouse**: tmux re-requests the mouse modes it wants for the pane, not the
  program's sequence.
- **Synchronized output (?2026)** is swallowed by tmux.
- **Alt screen** never reaches the client as a mode (`smcup@:rmcup@`): tmux
  flags the title with `ALT_MARK`, and tmuxStream turns that back into
  `?1049h` / `?1049l` — so the write boundary passes, through a rewrite.
- **The burst** loses lines on screen: tmux scrolls the outer terminal at
  most a screenful per batch, and tmuxStream marks the hole (OSC 7769) so
  terminals.js can fetch the exact text from tmux's history. The count varies
  from run to run (82–201 of 300 reached xterm's buffer over six runs); the
  verdict doesn't.
