# term.hut

A local, agent-aware terminal for macOS. Tauri v2 shell, Rust PTY backend
(`portable-pty`), xterm.js frontend — plus a built-in Claude Code chat panel.

## Claude chat panel

Toggle in the titlebar: **Terminal / Split / Claude**. The terminal session
stays alive in every view.

The panel drives the user's installed `claude` CLI over its public headless
protocol — the same mechanism the official VS Code extension uses:

```
claude -p --input-format stream-json --output-format stream-json \
       --include-partial-messages --verbose --permission-mode <mode>
```

- Rust (`src-tauri/src/claude.rs`) spawns the CLI, keeps stdin open for
  multi-turn NDJSON, and relays each stdout line to the webview
  (`claude://message` / `claude://stderr` / `claude://exit`).
- The panel (`ui/src/claude.js`, vanilla JS) renders token-level streaming
  (`stream_event` text/thinking/tool_use deltas), tool-call chips, subagent
  activity, and per-turn cost/duration from `result` messages.
- **Auth is inherited**: the spawned CLI reads its own keychain /
  `~/.claude` credentials, so term.hut has zero Anthropic auth code.
- **Sessions outlive the app.** The CLI isn't a child process — it runs
  `nohup`'d behind a FIFO in `~/.term-hut/agents/<id>/` on whichever host it
  belongs to, appending its stream to `out.ndjson`. Closing term.hut *detaches*;
  reopening (or another device over ssh) *re-attaches*, replaying the stream and
  then following it. (The detached-agents design doc was retired in the
  `e4df9d8` docs cleanup — recover it with
  `git show e4df9d8^:docs/detached-agents.md`.)
- **Conversation tabs can be renamed** (right-click or double-click a chat tab).
  The name goes through the CLI's own `/rename`, which appends a `custom-title`
  record to the session transcript — so it survives a restart, and `claude
  --resume` in a plain terminal shows the same name. Terminal and editor tabs
  deliberately can't be renamed: the shell owns one title (OSC 0/2) and the
  filesystem the other.
- Permission mode is selectable per session (accept edits / default / plan /
  bypass). Interactive per-tool approval uses the CLI's control protocol,
  which is officially undocumented — deliberately not hand-rolled here;
  use permission modes + `~/.claude/settings.json` allow/deny rules or
  `PreToolUse` hooks for finer gating.
- **`/btw <question>` asks a side question** — a one-off, tool-less answer from
  the live conversation's context that costs the turn nothing and can be asked
  *while* a turn runs. It answers in its own panel over the composer and never
  enters the transcript. Same `side_question` control request (and the same
  command name) the CLI's own TUI uses; see
  [docs/claude-2.1.237-protocol-notes.md](docs/claude-2.1.237-protocol-notes.md)
  (earlier per-release notes, including the 2.1.228 set that introduced
  side questions, live at `git show e4df9d8^:docs/claude-2.1.228-protocol-notes.md`).
  The panel is resizable by its top edge (persisted; double-click to reset).

## Unattended agents (cron)

Detached agents make the scheduling story almost embarrassingly small: the
whole scheduler is cron on the host calling the spawn entrypoint.

```
30 5 * * *  hut agent run --cwd ~/work/term.hut \
              --prompt-file ~/.term-hut/prompts/nightly-triage.md \
              --permission-mode acceptEdits --label "nightly triage"
```

The app never runs. `hut agent run` spawns the agent `nohup`'d behind its
FIFO, prints where it lives, and exits:

```
ag_m1kv38q2h4 · spawned · pid 4821 · ~/.term-hut/agents/ag_m1kv38q2h4/
✓ detached — attach from any device with ⌘⇧A
```

The agent dir it writes is what any device discovers — open term.hut the next
morning (on that machine, or another one over ssh) and the run is in ⌘⇧A and
the bell menu like any other agent, because it *is* any other agent, with its
meta recording that cron started it and when.

Unattended runs want `--permission-mode acceptEdits` so no permission prompt
stalls them overnight — there is nobody attached to answer one. An agent that
stalls anyway shows as **waiting on you** in ⌘⇧A. For finer gating than a
mode, use `~/.claude/settings.json` allow/deny rules or `PreToolUse` hooks;
they apply to spawned agents like any other `claude` session.

## Drawings (`.excalidraw`)

An `.excalidraw` file opens in the editor pane **as the drawing**, with the
header's toggle flipping to its JSON the same way a notebook or an SVG does.
Pan by dragging, zoom with ⌘-scroll or the bar, ⌘0 to fit.

It's a viewer, not an editor: what's portable about Excalidraw is the *format*,
and the format is JSON drawn with [Rough.js](https://roughjs.com) plus
perfect-freehand for pencil strokes. Both are framework-free and vendored — 32 KB
together — so term.hut renders scenes with the same primitives that wrote them,
seed for seed, and a file looks the same here as it does in Excalidraw.
`@excalidraw/excalidraw` itself is a React application: React + ReactDOM, ~19
unbundled bare specifiers, a build step this frontend doesn't have, and ~3.9 MB.

The point is agent-facing. Claude writes `.excalidraw` JSON perfectly well, so a
diagram it draws or edits renders in a tab instead of being an opaque blob — the
anchored-workspace model applied to pictures. To *redraw* one by hand, edit the
JSON or open it in Excalidraw.

## Why xterm.js (not libghostty)

- Tauri's UI **is a webview** — xterm.js renders natively in it. libghostty
  would need its own native (Metal) surface composited outside the webview,
  which fights Tauri's architecture.
- As of mid-2026, libghostty's C API is still **alpha / unstable** (only
  `libghostty-vt`, the parser, is public — no renderer, no PTY management).
- xterm.js is battle-tested (VS Code, Hyper) with the addon ecosystem
  (fit, webgl, search, serialize) and easy programmatic access to the
  buffer/parser — which is what agent-awareness actually needs.

Revisit libghostty if this ever moves to a fully native (non-webview) shell.

## Layout

- `src-tauri/` — Rust app: PTY spawn/read/write/resize, events to the webview
  (`pty://output` as raw bytes, `pty://exit`).
- `ui/` — no-build static frontend: `index.html` + `src/*.js` + `vendor/`
  (xterm.js and its addons, a prebuilt CodeMirror 6 bundle, the Catppuccin icon
  set, and Rough.js + perfect-freehand for the drawing view — each with its own
  README naming the version and the refresh command).
  No package manager, no bundler, no node_modules — Tauri's API comes in via
  `withGlobalTauri` (`window.__TAURI__`). To upgrade xterm, replace the files
  in `ui/vendor/xterm/` with the `lib/*.js` + `css/xterm.css` from the new
  packages. OSC 133 shell-integration markers are parsed and re-emitted as
  `shell-integration` DOM events (the agent hook).

## Why not a Rust (WASM) frontend

The frontend *is* xterm.js — a Leptos/Dioxus shell would still wrap it through
JS interop while adding trunk + wasm-bindgen to the toolchain. Strictly more
dependencies, zero fewer. The lean move is no toolchain at all (above).

## Opening files from outside the app

term.hut registers as a handler for every text and source file — by UTI
conformance rather than an extension list, so a `.md`, a `.rs` and a language
nobody has taught macOS about are all covered — plus, as a listed-but-never-
default viewer, for any file at all. See the commentary in
[`src-tauri/Info.plist`](src-tauri/Info.plist) for why it takes three document
types to say that.

Three ways in, one destination:

```sh
open -a term.hut src/main.rs   # or Finder: double-click / Open With
hut src/main.rs                # a shell; `hut .` anchors a folder
```

Each opens the file in the editor pane *and* anchors its workspace — the
nearest enclosing git repo, or the containing folder outside one — so the tree,
chat and LSP are pointed at the same project.

Nothing is grabbed on install: every type is registered as `Alternate` (or
`None`), so term.hut appears in Open With but stays out of the way until you
pick it in Get Info → Change All. macOS only learns about the types when it
sees the new bundle — for a fresh build that hasn't been in `/Applications`
yet, `lsregister -f <path>.app` (under
`/System/Library/Frameworks/CoreServices.framework/…/LaunchServices.framework/Support/`)
forces the scan.

## Run

```sh
cargo install tauri-cli --locked   # once
cd src-tauri && cargo tauri dev
```

### Container (web mode)

The `hut web` image is public on ghcr — no login needed. The startup log
prints the token URL to open in a browser:

```sh
docker run -d --init -p 6767:6767 ghcr.io/hutsonlabs/term.hut:latest
docker logs -f <container>
```

Or `docker compose up -d` from `docker/`, which also persists `/home/hut`.
Tags: `:latest` and `:<version>`, one per release.

## Build a .app / .dmg

Generate icons once (`cargo tauri icon path/to/icon.png`), then:

```sh
cd src-tauri && cargo tauri build
```

## Agent-awareness roadmap

- Enable shell integration (zsh emits OSC 133 with Ghostty/iTerm-style
  integration scripts) so prompts and command boundaries are machine-readable.
- Capture per-command output spans in Rust (mirror the byte stream) and expose
  them to an agent via a command like `get_last_command_output`.
- OSC 633 (VS Code-style, carries the command line itself) is worth adopting.

## License

term.hut is source-available under the [PolyForm Noncommercial License
1.0.0](LICENSE). You may use, modify, and share it for personal, research,
educational, nonprofit, and other noncommercial purposes. **Commercial use —
including use inside or on behalf of a for-profit business — requires a
separate commercial license** from Hutson Labs; open an issue to ask. The
container image and release binaries ship under the same terms.
