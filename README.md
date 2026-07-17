# term.hut

A local, agent-aware terminal for macOS. Tauri v2 shell, Rust PTY backend
(`portable-pty`), xterm.js frontend.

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
- `ui/` — Vite + xterm.js frontend. OSC 133 shell-integration markers are
  parsed and re-emitted as `shell-integration` DOM events (the agent hook).

## Run

```sh
cd ui && bun install
cargo install tauri-cli --locked   # once
cd ../src-tauri && cargo tauri dev
```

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
