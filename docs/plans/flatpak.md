# Shipping a Flatpak for Linux

Investigation + first implementation, 2026-08-23.

Original question: how do we start releasing a Flatpak instead of the `.deb`?

Answer: a Flatpak is worth adding and is now wired into the release, but it
cannot *replace* the deb — the deb is its build input, and the container image's
too. What changes is that the release grows two more assets.

## What is implemented

| Piece | Where |
| --- | --- |
| Manifest, desktop entry, AppStream template | `flatpak/` |
| Build → single-file `.flatpak` bundle | `scripts/build-flatpak.sh` |
| arm64 deb (new) + both Flatpak bundles in CI | `.github/workflows/release-linux.yml` |
| Host-command escape hatch | `src-tauri/src/hostspawn.rs` |
| Release body naming the new assets | `scripts/publish-release.sh` |

A tagged release now produces: the macOS dmg + updater pair (unchanged),
`term.hut_<v>_amd64.deb`, `term.hut_<v>_arm64.deb`,
`term.hut_<v>_x86_64.flatpak`, `term.hut_<v>_aarch64.flatpak`, and the ghcr
image.

## 1. Tauri has no flatpak bundle target

`tauri build --bundles` offers `deb`, `rpm`, `appimage` — no `flatpak`. The
[official Tauri v2 guide](https://v2.tauri.app/distribute/flatpak/) points a
`flatpak-builder` manifest at the released deb and unpacks it into `/app`, and
that is what `flatpak/com.hutsonlabs.termhut.yml` does. So the deb recipe in
`scripts/build-linux.sh` and the CI `deb` job are untouched; the Flatpak is a
second *packaging* of the same binary, not a second build. The bookworm glibc
floor therefore still governs it.

The runtime is `org.gnome.Platform`, not the freedesktop one, because the deb's
two `Depends` — `libwebkit2gtk-4.1-0` and `libgtk-3-0` — are both in it. Re-check
that the 4.1 ABI is still present (not only WebKitGTK 6.0) whenever the pinned
runtime version moves.

## 2. The deb has a second consumer

`docker/Dockerfile` installs the published amd64 deb to build the ghcr web-mode
image. That is another reason the deb stays: dropping it would mean rebuilding
that image from source, 25 minutes of cargo for bytes we already have.

## 3. The sandbox, and the escape hatch

term.hut runs the user's shell, their `git`, their `claude`, the language
servers `bunx` fetches, whatever `tmux` they installed through homebrew or nix or
mise. None of that exists inside a runtime and none of it can be shipped in one
— the point is that it is theirs. So the Flatpak holds
`--talk-name=org.freedesktop.Flatpak` and runs commands on the host via
`flatpak-spawn --host`, the same bargain Ptyxis, Konsole and VSCodium make. It
is a sandbox escape; Flathub labels such apps as not meaningfully sandboxed, and
the AppStream description says so in plain words.

`src-tauri/src/hostspawn.rs` is that boundary. It is inert outside a Flatpak
(`/.flatpak-info` absent) and `cfg`'d away entirely on macOS, so the deb and the
.app take exactly the path they always did.

### The part that nearly bit: PID namespaces

`flatpak-spawn --host` runs the command in a PID namespace **parallel** to the
sandbox's, not beneath it. Pids do not mean the same thing on the two sides, and
term.hut supervises pids heavily (`supervise_child`, the SIGHUP→SIGTERM→SIGKILL
hangup ladder, `killpg` on the foreground group).

- The pid we get back is `flatpak-spawn`'s, in our namespace — signalling it is
  still correct: it forwards catchable signals to the host process over the
  portal, and `--watch-bus` makes the host process exit when flatpak-spawn dies,
  which covers the SIGKILL it cannot forward. **The hangup ladder works
  unmodified.**
- `tcgetpgrp` on the pty master returns a **host** pgid, which in our namespace
  is a live pid belonging to something else. `killpg` on it would signal an
  unrelated process. `PtySession::hangup` now suppresses that arm under Flatpak
  and leans on the ladder above. This was a real latent bug, not a theoretical
  one.
- `env_remove` cannot cross the boundary (the portal takes variables to set, not
  to unset), so a host-session `TMUX` would survive into a tmux pane and the
  client would refuse to nest. The tmux paths unset it with `env -u` on the host
  side instead (`hostspawn::wrap_command`, and the client argv in pty_spawn).

### The controlling terminal: neither side can hold it

Found in the field on 2026-08-27, on the WebDesk host: every pane came up with

```
sh: cannot set terminal process group (-1): Inappropriate ioctl for device
sh: no job control in this shell
```

`wrap_session` was copying `get_controlling_tty()`, which portable_pty defaults
to `true`, so the in-sandbox `flatpak-spawn` called `setsid()`+`TIOCSCTTY` and
the pty's controlling session was a *sandbox* session. The shell, on the far
side of the portal, is in a different session, so `tcgetpgrp(0)` returned ENOTTY
and bash disabled job control -- no `^C`, no `^Z`, no `fg`.

The host cannot take the terminal back either: the slave belongs to the
sandbox's devpts instance and `TIOCSCTTY` from the host is EPERM, `setsid
--ctty` included. Measured four ways on AlmaLinux 10.2 / flatpak 1.16:

| sandbox claims tty | host wrapper | result |
| --- | --- | --- |
| yes | none | the two errors above, `monitor off` |
| yes | `setsid --ctty` | `failed to set the controlling terminal: EPERM` |
| no | `setsid --ctty` | same EPERM |
| **no** | **none** | **`monitor on`, clean** |

So neither side claims it, and the shell that is actually reading the terminal
sets the foreground group itself. `--watch-bus` already covers the hangup case
that a controlling terminal would otherwise have handled.

The same field report turned up the `sh:` in those messages: `$SHELL` inside the
sandbox is the runtime's `/bin/sh`, so the terminal was handing out a bare `sh`
to a user whose shell is zsh. `hostspawn::login_shell()` now asks the host's
passwd database instead -- passwd rather than the host's `$SHELL`, because under
a systemd unit the far side is not a login session and has no `$SHELL` worth
reading.

### Already fine, no change needed

`ensure_cli_symlink` and `cli_status` are gated on the exe living inside
`.app/Contents/MacOS`, so they are already no-ops on every Linux build. The
Flatpak CLI entry point is
`flatpak run --command=term-hut com.hutsonlabs.termhut`.

### Still reaching for the host outside the shim

`hostspawn::command()` exists for these and is not yet wired in. Each is a
degradation, not a crash, and each wants its own thought about whether host or
sandbox is right:

- ~~the login shell~~ — done, see above.
- ~~`shells.rs` tmux~~ — done (26.9.16). The probe looked in the sandbox, so an
  apt-installed tmux read as missing and the launch offer came back after every
  install. `tmux_path()` now asks the host's `sh`, every hut_core tmux call goes
  through `hostspawn::wrap_command` (removed env vars become `env -u` on the host
  side), and the pane's client is `env -u TMUX -u TMUX_PANE tmux …` so a host
  `$TMUX` no longer makes it refuse to nest.
- `lsp.rs` / `ui/src/lsp.js` — `bunx`-launched servers; the editor loses
  completions.
- `agents.rs`, `answers.rs`, `fleet.rs` — `/bin/sh` and `ps`. Under host-spawn
  the agent processes are host pids, so in-sandbox `ps` cannot see them: fleet
  liveness needs host-side `ps` to be correct at all.
- `worktrees.rs`, `housekeep.rs` — `git`. Sandbox git would ignore the user's
  `~/.gitconfig` includes and credential helpers.

## 4. arm64: the options

The deb was amd64-only. Flatpak users on aarch64 need a native binary — there is
no emulation anywhere in this pipeline — so arm64 had to be solved before the
Flatpak was worth publishing.

**Chosen: GitHub-hosted `ubuntu-24.04-arm`.** arm64 standard runners went GA for
public repos in Aug 2025 and reached private repos (free-tier eligible) in Jan
2026, which is what this repo needs — it is private. 4 vCPU, native, no
emulation, and the `rust:1-bookworm` container is multi-arch, so the matrix leg
is a copy of the amd64 one with the arch assertion flipped. Zero infrastructure.

**The m1mini (10.1.2.1) as a self-hosted arm64 builder — viable, deferred.**
Findings from probing it:

- 10.1.2.1 is an address on the mini itself (`Macmini9,1`, M1, 16 GB,
  `m1mini.hutson.local`). It already hosts the `[self-hosted, dmg]` nightly
  runner.
- It **cannot** build these artifacts natively: it is macOS. `flatpak-builder`
  does not run on macOS at all, and the deb needs a Linux toolchain. So this
  route means a Linux arm64 VM, and today the machine has no Docker, no colima,
  and no lima installed — `scripts/build-linux.sh`'s docker fallback cannot run
  here as things stand.
- Shape it would take: colima (or lima) hosting an arm64 Linux VM, with a
  self-hosted runner registered inside it as `[self-hosted, linux, ARM64]`. The
  deb build reuses `rust:1-bookworm`; flatpak-builder runs in the VM, where user
  namespaces work.
- Real upside: the cargo registry and `target/` persist on local disk between
  runs, and so does the ~1.5 GB GNOME runtime the hosted job re-downloads every
  time. A warm mini would finish in a fraction of the hosted job's time.
- Real cost: a VM to keep alive and patched, plus contention — the nightly
  already builds and notarizes the dmg on this machine, and an arm64 cargo build
  on the same 8-core M1 is not free.
- **Verdict:** start hosted, since it is already wired and costs nothing. Move
  to the mini if queue times or minutes start to hurt, or if the private-repo
  arm entitlement changes. Nothing in the workflow would need to change beyond
  the `runs-on:` value.

**Rejected:** cross-compiling the arm64 deb on amd64 (webkit sysroot pain, and
flatpak-builder cannot cross-build regardless), and QEMU emulation on an amd64
runner (a 25-minute cargo build becomes hours).

## 5. The window has no frame off macOS

Found by testing the flatpak on Linux Mint / GNOME, fixed in 26.9.10.

The `main` entry in `tauri.conf.json` describes macOS chrome and nothing else:
`titleBarStyle: "Overlay"`, `hiddenTitle`, `trafficLightPosition`. All three
keys are macOS-only. On Linux Tauri quietly ignored them and built a *decorated*
window, so GNOME drew its own titlebar above the app's — two bars — while the
app's bar went on holding the 5.375rem strip it reserves on the left for traffic
lights that do not exist there, and had no room on the right for the controls
GNOME actually puts there.

The fix keeps one design instead of forking two:

- `create_main_window` sets `decorations = false` off macOS, so the app's own
  titlebar *is* the titlebar, as on macOS. tao keeps an undecorated GTK window
  resizable by hit-testing a 5px border itself (`connect_button_press_event`),
  so dropping the frame costs no resize. Dragging and double-click-to-maximize
  come from the `data-tauri-drag-region` already on `#titlebar`.
- It also sets a window title there. macOS hides the title; on Linux it is what
  the window switcher and taskbar show, and empty meant a blank row.
- `restore_state` is called with `StateFlags::all() - DECORATIONS`. This is the
  part that would have silently undone the rest: the window-state plugin saved
  `decorated: true` from every Linux session before the change, and restoring it
  puts the desktop's titlebar straight back on the first launch after upgrading.
- `ui/index.html` adds `html.csd` before first paint when `__TAURI__` exists and
  the UA is not a Mac — that collapses `--titlebar-pad-l` and reveals
  `#win-controls`, our own minimize/maximize/close on the right, wired in
  `titlebar.js`. The row is hidden in fullscreen, like the traffic lights.
- `capabilities/default.json` had to grant `minimize`, `toggle-maximize` and
  `close`. `core:window:default` ships the *getters* plus
  `internal-toggle-maximize` (which is why double-clicking the drag region
  already maximized), but every command that actually moves the window is
  opt-in — without those three the buttons throw a permission error and do
  nothing at all.

Windows would land in the same `html.csd` branch if it were ever a target; it is
not, and nothing here assumes otherwise beyond "not macOS".

## 6. Known gaps

- **The Mac cannot build or run this.** flatpak-builder is Linux-only and this
  repo's release machine is a Mac, so the manifest, the build script and the CI
  job are only ever exercised by a tag push — and the result is only ever seen
  on a Linux machine. Chrome and packaging bugs here surface one release late by
  construction; budget for that.
- **`nightly.yml` does not build Flatpaks.** Its deb comes from the self-hosted
  `[self-hosted, web-container]` runner (10.1.2.41), which would need `flatpak`
  and `flatpak-builder` installed and an arm64 sibling before it could produce
  the same four Linux artifacts. Until then, nightlies ship debs only and the
  Flatpaks track hand-cut tags. Left alone deliberately: that runner could not
  be reached from here to verify.
- **`.flatpak` bundles are files, not a repo.** Users install with
  `flatpak install --user ./file.flatpak` and update by installing the next one
  — there is no background `flatpak update`. Getting that means Flathub, or
  hosting an ostree repo behind `termhut.hutsonlabs.com`.
- **Flathub is not started.** It needs: the manifest's local `path:` source
  swapped for `url:` + `sha256:` per arch, at least one publicly-hosted
  screenshot, a verified developer domain, and a review that will scrutinise the
  `org.freedesktop.Flatpak` permission. PolyForm Noncommercial 1.0.0 is not
  OSI-approved; Flathub accepts non-free apps but lists them as proprietary.
