# term.hut

A local, agent-aware terminal for macOS. Tauri v2 shell, Rust PTY backend
(`portable-pty`), xterm.js frontend — plus detached agents that outlive the
app, on this machine or any host you use.

## Agents

Shells, files and agents share a panel's tab row; ⌘1…9 jump to the focused
panel's tabs. The terminal session stays alive in every view.

An agent here is a long-running process in a directory doing work on a repo. It
is `claude` by default, and nothing past the default assumes so: the runtime is
recorded in the agent's `meta.jsonl` at spawn, so no reader of the directory
has to guess from its bytes.

- **Interactive work happens in the TUI.** ⌘⇧N launches an agent; to pick
  one up, run `claude --resume <session>` in a terminal tab in that agent's
  cwd. term.hut used to render the headless stream
  itself, and the CLI's own TUI is simply better at it — while term.hut already
  has an excellent pane for running programs. Persistence is the tier every
  other shell gets: each shell runs under its own shell holder
  (`hut-server hold`, the default), so a restart reattaches the live TUI —
  no tmux needed, and none is offered at launch. Under the `tmux` backend
  every project gets a tmux session named after its
  folder with a window per pane, on term.hut's own server — `tmux -L hut
  attach -t <project>` joins it from any terminal — styled to match the app
  and tuned for agents (true colour, extended keys, OSC passthrough, a 10 ms
  escape delay). That holds for remote anchors too — a host with `tmux` on it
  keeps its shells and their jobs across a restart, the server simply being on
  the far side of the SSH connection. Remote window names carry the id of the
  term.hut that minted them, so two machines sharing a host never reap each
  other's shells. `terminal.backend` (Settings ▸ Terminal ▸ Persistent
  shells ▸ Backend) picks what keeps them: `holder`, the default, which runs
  each shell under its own `hut-server hold` on the machine or host it lives
  on (no tmux needed; on a host, `hut-server attach <pane>` over a plain
  `ssh -t` joins one from any terminal and `hut-server holders` lists them),
  or `tmux`, kept for whoever chose it until holders replace it. A pane keeps
  the backend it was made in: shells already running in tmux when holders
  became the default run on there as legacy — Shell sessions marks them
  "legacy (tmux)" — until they end, and the next shell is a holder. On the
  phone and iPad persistent shells stay on tmux. Closing
  the last tab ends its shell if it sits at a prompt
  (Settings › Terminal › Persistent shells); other shells — parked projects,
  agents — run on. **Shell sessions** (⌘⇧U, or the idle count on the
  sidebar's Sessions tab) lists every one still running, in every project
  and host, and stops them: one, a project's, or every shell and finished
  agent quiet past **Idle after** (Settings › Terminal › Idle sessions, which
  can also stop tab-less idle shells on its own). A Sessions card ends its
  agent from its menu (or ⌫); the ⋯ menu ends every finished or idle one —
  `th sessions` and `th sessions kill <name>|--project <p>` from a shell.
- **⌘⇧Y shows what the agent changed.** Review lists the active workspace's
  agent's edits, turn by turn, on whichever host the workspace lives. Nothing
  in the app stops or deletes an agent, and dead agents' directories are
  pruned after 14 days.
- **The notch shows every agent, from any app.** Settings ▸ Terminal ▸ Notch
  puts what your agents are doing — on this Mac and every connected server —
  under the MacBook notch (or the menu bar): a spinner while one works, a
  pulse when one waits on you, a check when one finishes. Hover or click it
  for the list; a session opens its terminal. With *Answer permission
  prompts* on, Claude Code's prompts come up there with Allow and Deny,
  through a `PermissionRequest` hook term.hut keeps in each host's
  `~/.claude/settings.json` (the hook is `~/.term-hut/bin/hut-hook`, this
  app on the Mac and hut-server on a host). The terminal's own prompt stays
  up meanwhile, and whichever you answer first wins. Inspired by
  [Vibe Notch](https://github.com/farouqaldori/vibe-notch).
- **Auth is inherited**: the spawned CLI reads its own keychain /
  `~/.claude` credentials, so term.hut has zero Anthropic auth code.
- **Sessions outlive the app.** The CLI isn't a child process — it runs
  `nohup`'d behind a FIFO in `~/.term-hut/agents/<id>/` on whichever host it
  belongs to, appending its stream to `out.ndjson`. Closing term.hut leaves the
  agent running; the next time you open the app — on that machine or another one
  over ssh — its directory is still there, because the directory is the
  contract.
  (The detached-agents design doc was retired in the `e4df9d8` docs cleanup —
  recover it with `git show e4df9d8^:docs/detached-agents.md`.)
- Permission mode is selectable per agent at launch (accept edits / default /
  plan / bypass). An interactive session answers its own per-tool prompts in the
  TUI, or in the notch. An unattended agent's prompt reaches the notch too
  while term.hut is running and the notch is on; otherwise nothing answers
  it (resuming the session would start a second process and leave the
  stalled one waiting), so pick a permission mode that won't stall an agent
  nobody is watching. For finer gating, use
  permission modes + `~/.claude/settings.json` allow/deny rules or
  `PreToolUse` hooks.

If you used the in-app chat panel, what went with it: `/btw` side questions, the
turn rail, focus fold, the rewind UI, inline plan and permission cards for
interactive sessions, renaming a chat tab through `/rename`, and dragging
attachments onto a composer. The TUI has its own answers for most of them. No
agent was lost with the panel: the agent directory is untouched and `claude
--resume` still reaches it.

## Unattended agents (cron)

Detached agents make the scheduling story almost embarrassingly small: the
whole scheduler is cron on the host calling the spawn entrypoint.

```
30 5 * * *  th agent run --cwd ~/work/term.hut \
              --prompt-file ~/.term-hut/prompts/nightly-triage.md \
              --permission-mode acceptEdits --label "nightly triage"
```

The app never runs. `th agent run` spawns the agent `nohup`'d behind its
FIFO, prints where it lives, and exits:

```
ag_m1kv38q2h4 · spawned · pid 4821 · ~/.term-hut/agents/ag_m1kv38q2h4/
✓ detached — it keeps running after this shell exits
```

The agent dir it writes is the same one an agent started by hand writes — open
the project in term.hut the next morning (on that machine, or another one over
ssh) and ⌘⇧Y reviews what it changed like any other agent's, because it *is*
any other agent, with its meta recording that cron started it and when.

Unattended runs want `--permission-mode acceptEdits` so no permission prompt
stalls them overnight — there is nobody attached to answer one. An agent that
stalls anyway stays blocked until its process is ended (its pid is in the
agent dir). For finer gating than a
mode, use `~/.claude/settings.json` allow/deny rules or `PreToolUse` hooks;
they apply to spawned agents like any other `claude` session.

## Drawings (`.excalidraw`)

An `.excalidraw` file opens in the editor pane **as the drawing**, in
[excali-rust](https://github.com/HutsonLabs/excali-rust)'s `<excali-editor>`
(Excalidraw ported to Rust and WASM, vendored under `ui/vendor/excali`), with
the header's toggle flipping to its JSON the same way a notebook or an SVG
does.

A drawing saves like a text file: an edit puts the unsaved dot on the tab and
autosaves through `fs_write_text` (⌘S saves at once), leaving the tab saves
it, and the file is watched, so a change on disk reloads a clean drawing and
puts the code editor's conflict bar (reload, or keep mine) over unsaved edits.
Every save also checks the file against what was loaded, which is what catches
a change on a remote server, where files are not watched.

The file tree's right-click menu has **New drawing** beside New file and New
folder: the typed name gets `.excalidraw` if it lacks it, the file is created
(never over an existing one) as Excalidraw's own empty scene, and it opens in
the editor. Deleting a drawing is the tree's Delete, with the same confirm and
the same trash guard as any file.

The editor is the only drawing view: there is no read-only mode. If its module
can't load, the pane says why and the header's toggle still opens the JSON.

The editor follows the app's theme, light or dark: its toolbar, menus and
dialogs take the theme's colors (`ui/src/excali-theme.css`), a scene with the
default white background sits on the pane's own background, and a switch in
*Settings ▸ Appearance* repaints an open drawing. The drawing's own colors are
the file's; on a dark theme they go through Excalidraw's dark-mode transform,
as they do in Excalidraw.

The point is agent-facing. Claude writes `.excalidraw` JSON perfectly well, so a
diagram it draws or edits renders in a tab instead of being an opaque blob — the
anchored-workspace model applied to pictures — and a change it makes while the
drawing is open lands in front of you.

## Images in the terminal

A picture a program prints draws in the scrollback where it was printed:
sixel (`chafa -f sixel`, `img2sixel`, `timg -ps`, matplotlib's sixel
backends, yazi) and iTerm2's inline images (`imgcat`, OSC 1337 `File=`).
It's xterm.js's own `@xterm/addon-image`, vendored like the other addons
(79 KB, 25 KB gzipped). Each terminal keeps at most 32 MB of images, oldest
evicted first, and drops any single image over 2^23 pixels (8.4 MP, a
full-resolution 16" Retina screenshot), so a runaway `cat` of a huge PNG
can't bloat the webview. *Settings ▸ Terminal ▸ Inline images* turns it off.

Under tmux (persistent shells) what works depends on the protocol:

- **Sixel works properly** with a tmux built with sixel support (3.4+;
  Homebrew's is): tmux learns from the terminal's DA1 reply that it can draw
  sixel, keeps the image in the pane, and redraws it on a reattach. term.hut
  puts the pane's pixel size on the PTY from the spawn on, which tmux needs
  to draw the image at its real size — tmux reads it once, as it attaches.
  A tmux built without sixel shows nothing.
- **iTerm2 images only get through wrapped** in tmux's passthrough
  (`allow-passthrough` is on in term.hut's tmux config, 3.3+), which iTerm2's
  `imgcat` does by itself. tmux doesn't know the picture is there, so it is
  gone after the next redraw or reattach, and text tmux writes after it can
  land on top of it. Prefer sixel inside tmux.
- **Without tmux** both protocols simply work; the saved scrollback that
  replays after a restart is text only.

The Kitty graphics protocol isn't supported: the addon has no parser for it.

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
  (xterm.js and its addons, a prebuilt CodeMirror 6 bundle, bpmn-js, the
  Catppuccin icon set, and excali-rust's drawing editor — each with its own
  README or source record naming the version and the refresh command), and
  `themes/gogh.json`, Gogh's terminal themes (`node scripts/sync-gogh.mjs`).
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

term.hut registers as an editor for every text and source file — on macOS by
UTI conformance rather than an extension list, so a `.md`, a `.rs` and a
language nobody has taught macOS about are all covered — plus, as a
listed-but-never-default viewer, for any file at all. See the commentary in
[`src-tauri/Info.plist`](src-tauri/Info.plist) for why it takes three document
types to say that. Linux has no conformance matching, so the Flatpak's
[`.desktop`](flatpak/com.hutsonlabs.termhut.desktop) enumerates the same world
as an explicit `MimeType=` list.

Four ways in, one destination:

```sh
open -a term.hut src/main.rs   # or Finder: double-click / Open With
th open src/main.rs            # the explicit verb; takes several paths
th src/main.rs                 # the same thing, spelled short
th .                           # a folder anchors as the workspace
```

Each opens the file as a new tab in the editor pane *and* anchors its
workspace — the nearest enclosing git repo, or the containing folder outside
one — so the tree, editor and LSP are pointed at the same project. The editor
pane appears beside whatever is already open rather than replacing it: a
running shell keeps running, and its pane keeps its place.

Nothing is grabbed on install: every type is registered as `Alternate` (or
`None`), so term.hut appears in Open With but stays out of the way until you
pick it in Get Info → Change All. macOS only learns about the types when it
sees the new bundle — for a fresh build that hasn't been in `/Applications`
yet, `lsregister -f <path>.app` (under
`/System/Library/Frameworks/CoreServices.framework/…/LaunchServices.framework/Support/`)
forces the scan.

## Remote development

Connect a remote server once (server menu ▸ **+ Connect a server…**, which
opens **Connect to a remote server**; it connects over SSH using your `~/.ssh`
keys and config) and term.hut runs `hut-server` there, a small resident server
modeled on Zed's remote server. It serves files, git, search, file watching
and language servers. Because it outlives the connection, a laptop that
sleeps or changes networks reconnects to the same server, nothing in flight
is lost, and language servers stay warm.

The server button at the left of the titlebar names where you are: this
machine, or a server with a green or red badge for whether it's connected. Its
menu lists every location, this machine and each saved server, with the
selected one checked. Choosing one opens the project you used there last, or
its folder picker when you have none there yet. With a server selected, the
same menu has Open folder on {server}…, Reconnect, Connection… and Forget
server. The project menu beside it lists only the selected location's
projects. Its **+ Open folder on {server}…** opens another project there
without typing the host again: the picker lists the git repositories it finds
in your home folder (and one level into `~/code`, `~/src`, `~/projects` and
the like) and completes paths as you type. The titlebar reads server, folder,
branch, then ahead/behind and line changes.

- **Install.** The first connect installs the server to
  `~/.hut_server/hut-server-stable-<version>`, at exactly the app's version.
  The host downloads it from the term.hut GitHub releases with `curl` or
  `wget`, and term.hut checks its SHA-256 against a manifest built into the
  app before running it.
- **Hosts.** Linux (`x86_64-unknown-linux-musl`, `aarch64-unknown-linux-musl`,
  static, so any distro) and Apple Silicon macOS (`aarch64-apple-darwin`).
- **Settings.** `remote.upload_binary_over_ssh` downloads on your machine and
  uploads, for hosts with no internet access. `remote.server_dir` (Settings ▸
  General ▸ Remote) installs somewhere else when the home directory is mounted `noexec`.
- **Terminals don't need it.** SSH terminals use their own channel, never the
  server's daemon, so they still work when it is down. Use one to fix the
  host. With holders the channel runs `hut-server attach <pane>` (else tmux
  attach); over a plain `ssh -t` it joins the same shell from any terminal.
- **When it fails,** term.hut retries on its own first, then shows one message
  per workspace with buttons (Retry, Reinstall server, Copy diagnostics, …).
  `th remote doctor <host>` checks each stage of the connection from the
  command line.

See [docs/remote-server.md](docs/remote-server.md) for what each button does
and for troubleshooting.

## Open from Spaces

On a repository, file, issue or pull request page in
[Spaces](https://github.com/HutsonLabs/spaces), **Open in term.hut** opens
the repository in the desktop app on your own computer, through a
`termhut://clone` link. The first link from a Spaces site asks whether to
open from it. Then term.hut makes `~/.ssh/id_ed25519` if you have none and
gives Spaces its public key (so clone, fetch and push over Spaces SSH work
from your machine), asks where the repository should go (starting in the
folder you chose last time), clones it there with Spaces as `origin` (or
opens the checkout already there), switches a clean tree to the branch, pull
request or issue branch you came from, and opens it as File › Open does. The
contract with Spaces is
[docs/plans/spaces-open.md](docs/plans/spaces-open.md).

## Run

```sh
cargo binstall tauri-cli          # once; prebuilt (brew install cargo-binstall)
cd src-tauri && cargo tauri dev
```

### Linux

```sh
curl -fsSL https://termhut.hutsonlabs.com/releases/latest/download/termhut-install.sh | sh
```

[`termhut-install.sh`](scripts/termhut-install.sh) installs the release's
package with apt, dnf, zypper or pacman. Every release ships a deb (Debian 12+,
Ubuntu 22.04+), an rpm (Fedora, openSUSE Tumbleweed) and a Flatpak bundle, for
x86_64 and aarch64, and for Arch and Omarchy an x86_64 pacman package,
`term-hut-bin`, which CI builds from the deb
([`packaging/aur/PKGBUILD`](packaging/aur/PKGBUILD)). The deb and rpm update
themselves in place; on Arch, run the installer again.

### Container (web mode)

The `th web` image is public on ghcr — no login needed. The startup log
prints the token URL to open in a browser:

```sh
docker run -d --init -p 6767:6767 ghcr.io/hutsonlabs/term.hut:latest
docker logs -f <container>
```

Or `docker compose up -d` from `docker/`, which also persists `/home/hut`.
Tags: `:latest` and `:<version>`, one per release.

### Always on (`th web install-login`)

`th web install-login [flags]` runs `th web` as a daemon: it starts at login
and restarts if it dies, with the flags you give it. On macOS that's a
LaunchAgent; on Linux (any package, or the Flatpak) a systemd user unit, bound to the
desktop session when there is one and running under `xvfb-run` when there
isn't. `th web uninstall-login` removes it.

### Windows (WSL 2)

[`scripts/wsl/termhut-wsl.ps1`](scripts/wsl/termhut-wsl.ps1) installs the Linux
Flatpak into a WSL 2 distro, starts `th web` there in a hidden `wsl.exe`, and
opens it: as a window through WSLg if it's available, otherwise in the Windows
browser via WSL's localhost forwarding. Run it again to update or restart;
`-Stop` stops the server, `-Browser` skips WSLg, and `-Daemon` makes it start
at sign-in and restart if it dies (`-RemoveDaemon` undoes that). Without a
checkout:

```powershell
& ([scriptblock]::Create((irm https://termhut.hutsonlabs.com/releases/latest/download/termhut-wsl.ps1)))
```

The script is not Authenticode-signed, so a *downloaded* `termhut-wsl.ps1` is
refused by the default execution policy. Run
[`termhut-wsl.cmd`](scripts/wsl/termhut-wsl.cmd) instead (double-click, or
`termhut-wsl.cmd -Distro AlmaLinux-9 -Daemon`): it takes the same flags and
runs the `.ps1` with the policy lifted for that one process.

Inside WSL, [`termhut-wsl.sh`](scripts/wsl/termhut-wsl.sh) does the same work
on its own (`install`, `start`, `stop`, `url`, `open`).

## Build a .app / .dmg

Generate icons once (`cargo tauri icon path/to/icon.png`), then:

```sh
cd src-tauri && cargo tauri build
```

That is an unsigned dev build: `src-tauri/tauri.conf.json` does not pin a
signing identity. To sign with a Developer ID identity from your keychain
(`security find-identity -v -p codesigning` lists them), supply it at build
time:

```sh
cd src-tauri && cargo tauri build \
  --config '{"bundle":{"macOS":{"signingIdentity":"<SHA-1 or name>"}}}'
```

Releases go through `scripts/release.sh`, which does this with the release
identity (or `APPLE_SIGNING_IDENTITY` from the environment or `.env`), refuses
to build if the keychain doesn't hold it, then notarizes.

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

Third-party code and data keep their own licences, each beside it under
`ui/vendor/`. The terminal themes in `ui/themes/gogh.json` are
[Gogh](https://github.com/Gogh-Co/Gogh)'s, MIT (`ui/themes/LICENSE`), pinned to
a Gogh commit by `scripts/sync-gogh.mjs`; each theme's author is named on its
card in Settings › Appearance.
