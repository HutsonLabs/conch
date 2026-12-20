# Conch

A local, agent-aware terminal for macOS and Linux, with an iPhone and iPad
app for your remote hosts. Tauri v2 shell, Rust PTY backend
(`portable-pty`), xterm.js frontend — plus detached agents that outlive the
app, on this machine or any host you use.

## Agents

Shells, files and agents share a panel's tab row; ⌘1…9 jump to the focused
panel's tabs. A terminal tab is one shell: ⌘D opens a new panel to the right
and ⌘⇧D one below, each with a fresh shell, and the dividers between panels
drag. The terminal session stays alive in every view.

- **Quitting flushes first.** ⌘Q, the Dock's Quit, logout and the updater's
  relaunch wait for every window to write pending editor autosaves and
  terminal snapshots, and ask about unsaved local edits (Save / Discard /
  Cancel) before the app goes (`src-tauri/src/quit.rs`).
- **Input reaches a pane in order.** Each pane, local or held, has one
  writer with a bounded queue, so a paste or a burst of keys never
  reorders, and a program that stops reading stdin parks only its own
  writer, never its output or other panes. Input it refuses (past 1 MiB
  queued, or behind a write stuck 5 s) is reported, not dropped silently.
- **Option as Meta** (Settings ▸ Terminal: both, left only, off). Left only
  keeps the right Option for typing `#`, `@`, `[`, `{` on UK, German and
  similar layouts.
- **Shell integration without dotfiles.** A zsh, bash or fish shell gets
  OSC 133 command marks and OSC 7 cwd reports on spawn (command blocks,
  exit chips, prompt jump); your rc files still run as usual. Held shells
  on a remote host get the same, installed by the host's conch-server
  (`conch-server hold --shell-integration`).
- **First run** opens on a welcome rather than a bare terminal: what a
  project is, then Open a folder as a project…, Connect to a server…, Start
  an agent (⌥⌘T) and Open terminal.
- **Accessibility** (Settings › Terminal › Accessibility): screen reader
  support (follows VoiceOver), a minimum text contrast for the terminal,
  stronger borders under Increase contrast, keyboard-resizable panel
  dividers, and agent state changes announced.
- **On the phone,** a terminal's long-press menu has **Select text**, and
  remote connections reconnect as soon as the network path changes (Wi-Fi
  to cellular), not only on return to the foreground.

An agent here is a long-running process in a directory doing work on a repo. It
is `claude` by default, and nothing past the default assumes so: the runtime is
recorded in the agent's `meta.jsonl` at spawn, so no reader of the directory
has to guess from its bytes.

- **Interactive work happens in the TUI.** ⌘⇧N launches an agent; to pick
  one up, run `claude --resume <session>` in a terminal tab in that agent's
  cwd. Conch used to render the headless stream
  itself, and the CLI's own TUI is simply better at it — while Conch already
  has an excellent pane for running programs. Persistence is the tier every
  other shell gets: each shell runs under its own shell holder
  (`conch-server hold`, run as Conch's own binary), so a restart reattaches
  the live TUI — nothing to install. That holds for remote anchors too, on
  the phone and iPad as well as the Mac: the host's conch-server (installed
  over SSH on first use, SHA-checked) holds its shells, so they and their
  jobs survive a restart, the holder simply being on the far side of the SSH
  connection; `conch-server attach <pane>` over a plain `ssh -t` joins one from
  any terminal and `conch-server holders` lists them. A host the server can't
  be installed on gets plain shells, with their scrollback replayed. Pane
  names carry the id of the Conch that minted them, so two machines
  sharing a host never reap each other's shells. Shells that were running in
  Conch's tmux server (`tmux -L hut`, the backend before holders) when it
  was upgraded run on there as legacy: Shell sessions marks them "legacy
  (tmux)", a tab still attaches to one (as plain output) and Stop ends it;
  when one ends, its pane's next shell is a holder. Closing
  the last tab ends its shell if it sits at a prompt
  (Settings › Terminal › Persistent shells); other shells — parked projects,
  agents — run on. **Shell sessions** (⌘⇧U, or the idle count on the
  sidebar's Sessions tab) lists every one still running, in every project
  and host, and stops them: one, a project's, or every shell and finished
  agent quiet past **Idle after** (Settings › Terminal › Idle sessions, which
  can also stop tab-less idle shells on its own). A Sessions card ends its
  agent from its menu (or ⌫); the ⋯ menu ends every finished or idle one —
  `conch sessions` and `conch sessions kill <name>|--project <p>` from a shell.
- **⌘⇧Y shows what the agent changed.** Review lists the active workspace's
  agent's edits, turn by turn, on whichever host the workspace lives — a
  detached agent's, or a Claude Code session's in a terminal tab, whose edits
  local history credits from its transcript. ⌥⌘T opens Claude Code in a new
  tab; the agents ⌘⇧N starts show in Sessions beside the ones in tabs. Nothing
  in the app stops or deletes an agent, and dead agents' directories are
  pruned after 14 days.
- **The notch shows every agent, from any app.** Settings ▸ Terminal ▸ Notch
  puts what your agents are doing — on this Mac and every connected server —
  under the MacBook notch (or the menu bar): a spinner while one works, a
  pulse when one waits on you, a check when one finishes. Hover or click it
  for the list; a session opens its terminal. With *Answer permission
  prompts* on, Claude Code's prompts come up there with Allow and Deny,
  through a `PermissionRequest` hook Conch keeps in each host's
  `~/.claude/settings.json` (the hook is `~/.term-hut/bin/hut-hook`, this
  app on the Mac and conch-server on a host). The terminal's own prompt stays
  up meanwhile, and whichever you answer first wins. Inspired by
  [Vibe Notch](https://github.com/farouqaldori/vibe-notch).
- **Auth is inherited**: the spawned CLI reads its own keychain /
  `~/.claude` credentials, so Conch has zero Anthropic auth code.
- **Sessions outlive the app.** The CLI isn't a child process — it runs
  `nohup`'d behind a FIFO in `~/.conch/agents/<id>/` on whichever host it
  belongs to, appending its stream to `out.ndjson`. Closing Conch leaves the
  agent running; the next time you open the app — on that machine or another one
  over ssh — its directory is still there, because the directory is the
  contract.
  (The detached-agents design doc was retired in the `e4df9d8` docs cleanup —
  recover it with `git show e4df9d8^:docs/detached-agents.md`.)
- Permission mode is selectable per agent at launch (accept edits / default /
  plan / bypass). An interactive session answers its own per-tool prompts in the
  TUI, or in the notch. An unattended agent's prompt reaches the notch too
  while Conch is running and the notch is on; otherwise nothing answers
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
30 5 * * *  conch agent run --cwd ~/work/term.hut \
              --prompt-file ~/.term-hut/prompts/nightly-triage.md \
              --permission-mode acceptEdits --label "nightly triage"
```

The CLI was `th` before 27.1, and still is: the app links `th` beside `conch`
(and a host's pane CLI answers to both), so a crontab that says `th agent run`
keeps working unchanged.

The app never runs. `conch agent run` spawns the agent `nohup`'d behind its
FIFO, prints where it lives, and exits:

```
ag_m1kv38q2h4 · spawned · pid 4821 · ~/.conch/agents/ag_m1kv38q2h4/
✓ detached — it keeps running after this shell exits
```

The agent dir it writes is the same one an agent started by hand writes — open
the project in Conch the next morning (on that machine, or another one over
ssh) and ⌘⇧Y reviews what it changed like any other agent's, because it *is*
any other agent, with its meta recording that cron started it and when.

`--resume <session-id>` picks up an earlier Claude Code session instead of
starting a new one (`claude --resume <id>`): the prompt is its next turn.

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

Both protocols work in persistent shells as in plain ones: a shell holder
passes the bytes through untouched. The saved scrollback that replays after
a restart is text only, and a holder's reattach repaints the screen as text,
so an image doesn't survive a restart.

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
- `src-tauri/frontend/` — what ships of `ui/`: tauri.conf.json's
  `frontendDist`, a directory of symlinks to each top-level entry of `ui/`
  except `test/` and `e2e/`, so the bun suites stay out of the binary. The
  page is embedded once; `conch web` serves those same embedded assets. A new
  top-level file or directory in `ui/` that should ship needs a link here
  (`tests/frontend_dist.rs` fails until it has one or is listed as left out).

## Why not a Rust (WASM) frontend

The frontend *is* xterm.js — a Leptos/Dioxus shell would still wrap it through
JS interop while adding trunk + wasm-bindgen to the toolchain. Strictly more
dependencies, zero fewer. The lean move is no toolchain at all (above).

## Opening files from outside the app

Conch registers as an editor for every text and source file — on macOS by
UTI conformance rather than an extension list, so a `.md`, a `.rs` and a
language nobody has taught macOS about are all covered — plus, as a
listed-but-never-default viewer, for any file at all. See the commentary in
[`src-tauri/Info.plist`](src-tauri/Info.plist) for why it takes three document
types to say that. Linux has no conformance matching, so the Flatpak's
[`.desktop`](flatpak/com.hutsonlabs.termhut.desktop) enumerates the same world
as an explicit `MimeType=` list.

Four ways in, one destination:

```sh
open -a Conch src/main.rs   # or Finder: double-click / Open With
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
`None`), so Conch appears in Open With but stays out of the way until you
pick it in Get Info → Change All. macOS only learns about the types when it
sees the new bundle — for a fresh build that hasn't been in `/Applications`
yet, `lsregister -f <path>.app` (under
`/System/Library/Frameworks/CoreServices.framework/…/LaunchServices.framework/Support/`)
forces the scan.

## Remote development

Connect a remote server once (server menu ▸ **+ Connect a server…**, which
opens **Connect to a remote server**; it connects over SSH using your `~/.ssh`
keys and config) and Conch runs `conch-server` there, a small resident server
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
  `~/.hutsonlabs/conch/server/conch-server-stable-<version>`, at exactly the app's version.
  The host downloads it from the Conch GitHub releases with `curl` or
  `wget`, and Conch checks its SHA-256 against a manifest built into the
  app before running it.
- **Hosts.** Linux (`x86_64-unknown-linux-musl`, `aarch64-unknown-linux-musl`,
  static, so any distro) and Apple Silicon macOS (`aarch64-apple-darwin`).
- **Settings.** `remote.upload_binary_over_ssh` downloads on your machine and
  uploads, for hosts with no internet access. `remote.server_dir` (Settings ▸
  General ▸ Remote) installs somewhere else when the home directory is mounted `noexec`.
- **Terminals don't need it.** SSH terminals use their own channel, never the
  server's daemon, so they still work when it is down. Use one to fix the
  host. The channel runs `conch-server attach <pane>`; over a plain `ssh -t`
  it joins the same shell from any terminal.
- **When it fails,** Conch retries on its own first, then shows one message
  per workspace with buttons (Retry, Reinstall server, Copy diagnostics, …).
  `conch remote doctor <host>` checks each stage of the connection from the
  command line.

See [docs/remote-server.md](docs/remote-server.md) for what each button does
and for troubleshooting.

## Open from Spaces

On a repository, file, issue or pull request page in
[Spaces](https://github.com/HutsonLabs/spaces), **Open in Conch** opens
the repository in the desktop app on your own computer, through a
`conch://clone` link (Conch still answers the `termhut://` links an older
Spaces sends). The first link from a Spaces site asks whether to
open from it. Then Conch makes `~/.ssh/id_ed25519` if you have none and
gives Spaces its public key (so clone, fetch and push over Spaces SSH work
from your machine), asks where the repository should go (starting in the
folder you chose last time), clones it there with Spaces as `origin` (or
opens the checkout already there), switches a clean tree to the branch, pull
request or issue branch you came from, and opens it as File › Open does. The
contract with Spaces was `docs/plans/spaces-open.md` (removed once it
shipped; [docs/README.md](docs/README.md) says how to read it from history).

## Run

```sh
cargo binstall tauri-cli          # once; prebuilt (brew install cargo-binstall)
cd src-tauri && cargo tauri dev
```

The dev window loads `src-tauri/frontend/`, which links into `ui/`, so an
edit under `ui/` is live: reload the page to pick it up.

Settings › Repo standards (kit) runs the `kit` the app ships (Contents/MacOS/kit
in the .app, /usr/lib/conch/kit in the Linux packages; `conch install-cli` links
it beside `conch`). A dev build uses `target/<profile>/kit`: `cargo build -p
hut-kit` once, or point `CONCH_KIT` at another.

### Linux

```sh
curl -fsSL https://hutsonlabs.com/conch/releases/latest/download/conch-install.sh | sh
```

[`conch-install.sh`](scripts/conch-install.sh) installs the release's
package with apt, dnf, zypper or pacman. Every release ships a deb
(`conch_<version>_<arch>.deb`; Debian 12+, Ubuntu 22.04+), an rpm
(`conch-<version>-1.<arch>.rpm`; Fedora, openSUSE Tumbleweed) and a Flatpak
bundle, for x86_64 and aarch64, and for Arch and Omarchy a pacman package for
both, `conch-bin`, which CI builds from the debs
([`packaging/aur/PKGBUILD`](packaging/aur/PKGBUILD)). The package is `conch`,
its binary `/usr/bin/conch` (`/usr/bin/term-hut` runs it too). All three
update themselves in place (the app asks for your password); an Arch install
older than 26.11.10 needs the installer run once more to get there.

Before the rename the packages were `term-hut` and `term-hut-bin`, the files
`term.hut_*` and the installer `termhut-install.sh`. The conch packages replace
them: an older deb or rpm install moves over at its next in-app update, and
`termhut-install.sh` is still published with every release (it is
`conch-install.sh` under that name). An Arch install from before the rename
fails its first in-app update with a `sudo pacman -U` to run once by hand
(pacman asks before replacing `term-hut-bin`), or run the installer.

### Container (web mode)

The `conch web` image is public on ghcr — no login needed. The startup log
prints the token URL to open in a browser:

```sh
docker run -d --init -p 6767:6767 ghcr.io/hutsonlabs/conch:latest
docker logs -f <container>
```

Or `docker compose up -d` from `docker/`, which also persists `/home/hut` in
the `termhut-home` volume. Tags: `:latest` and `:<version>`, one per release.
`ghcr.io/hutsonlabs/term.hut` is the same image under its old name; the
compose service was `termhut` before the rename, so coming from that file run
`docker compose up -d --remove-orphans` once.

### Always on (`conch web install-login`)

`conch web install-login [flags]` runs `conch web` as a daemon: it starts at login
and restarts if it dies, with the flags you give it. On macOS that's a
LaunchAgent (`com.hutsonlabs.conch.web`); on Linux (any package, or the Flatpak) a
systemd user unit (`conch-web.service`), bound to the desktop session when there is
one and running under `xvfb-run` when there isn't. One installed by a release
through 26.12.15 (`com.qflow.termhut.web`, `termhut-web.service`) is stopped and
removed first. `conch web uninstall-login` removes either.

### Windows (WSL 2)

[`scripts/wsl/conch-wsl.ps1`](scripts/wsl/conch-wsl.ps1) installs the Linux
Flatpak into a WSL 2 distro, starts `conch web` there in a hidden `wsl.exe`, and
opens it: as a window through WSLg if it's available, otherwise in the Windows
browser via WSL's localhost forwarding. Run it again to update or restart;
`-Stop` stops the server, `-Browser` skips WSLg, and `-Daemon` makes it start
at sign-in and restart if it dies (`-RemoveDaemon` undoes that), as the task
"Conch web (WSL)". Run on a machine set up by a release through 26.12.15, it
removes that release's "term.hut web (WSL)" task and `~/.local/bin/termhut-wsl`,
and puts its own task in place of the old one. Without a checkout:

```powershell
& ([scriptblock]::Create((irm https://hutsonlabs.com/conch/releases/latest/download/conch-wsl.ps1)))
```

The script is not Authenticode-signed, so a *downloaded* `conch-wsl.ps1` is
refused by the default execution policy. Run
[`conch-wsl.cmd`](scripts/wsl/conch-wsl.cmd) instead (double-click, or
`conch-wsl.cmd -Distro AlmaLinux-9 -Daemon`): it takes the same flags and
runs the `.ps1` with the policy lifted for that one process.

Inside WSL, [`conch-wsl.sh`](scripts/wsl/conch-wsl.sh) does the same work
on its own (`install`, `start`, `stop`, `url`, `open`). The three were
`termhut-wsl.*` before the rename; every release still publishes them under
those names too, so the old one-liners keep working.

## Build a .app / .dmg

The icons are committed (`scripts/render-app-icons.sh` redraws them from the
Conch `.icon` documents in `src-tauri/icons/conch`), so:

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
identity (or `APPLE_SIGNING_IDENTITY` from the environment or `.env`): it
unlocks the shared apple-signing keychain with devkit's `kit sign unlock`,
refuses to build if the identity isn't there, then notarizes.

The bundle is `Conch.app` (`productName`); an install updated in place from
before 27.1 keeps its `term.hut.app` folder, which is harmless. Its executable
stays `Contents/MacOS/term-hut` (`mainBinaryName` in
`src-tauri/tauri.macos.conf.json`), so an app updated in place keeps the CLI
links, login item and helper paths that point at it. The release assets are
`Conch_<version>.dmg` and `Conch_<version>.app.tar.gz` (+ `.sig`), the Linux
packages `conch_*`/`conch-*`; releases before the rename named them
`term.hut_*`, and those stay on their releases. Installed updaters take every
download URL from `latest.json`, so none of them fetches a new release's
assets by the old names.

A release's version is the release ID of the commit it builds,
`YYMMDD.HHMM.N` (`scripts/version.sh`: the commit's UTC date and time, then
its count among that month's commits; the same scheme as Tesser), e.g.
`261216.54.3`. It is the version everywhere: the app, conch-server, the updater,
the packages, and the tag, which keeps its `v` (`v261216.54.3`) so download
URLs keep their shape. It sorts above the `26.M.N` releases before it. The
iOS TestFlight build's number is the same ID; its marketing version is App
Store Connect's next (`27.1` in December 2026).

## Agent-awareness roadmap

- Expose the per-command output spans (the UI already delimits them by
  OSC 133 for command blocks) to an agent, via a command like
  `get_last_command_output`, which means mirroring them in Rust.
- OSC 633 (VS Code-style, carries the command line itself) is worth adopting.

## License

Conch is source-available under the [PolyForm Noncommercial License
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
