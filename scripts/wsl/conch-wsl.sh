#!/usr/bin/env bash
# Conch on WSL: install the Linux package and run the web server (`conch web`)
# inside a WSL distro, so a Windows machine gets Conch in its browser -- or,
# with WSLg, as a real window.
#
#   conch-wsl install     install or update the package (+ dbus, Xvfb, tmux, git)
#   conch-wsl serve       run the web server in the foreground
#   conch-wsl start       run the web server in the background
#   conch-wsl stop        stop it
#   conch-wsl url         print the browser URL (exit 1 if not running)
#   conch-wsl open        open a Conch window via WSLg
#   conch-wsl has-gui     exit 0 if WSLg is available
#
# Normally driven from Windows by conch-wsl.ps1, which keeps `serve` alive in
# a hidden wsl.exe (a WSL distro shuts down once no Windows process holds it,
# taking any background daemon with it). From a WSL shell, `start` is enough
# for as long as that shell stays open.
#
# The package is the distro's own (deb, rpm or pacman), installed by the
# release's conch-install.sh, so WSL installs exactly what Linux does. Through
# 261229.2221.363 this installed a Flatpak, which no release after 26.10.14
# published: every install failed with a 404.
#
# Environment (each also read by its name before the rename, TERMHUT_*):
#   CONCH_VERSION   install this version instead of the latest (e.g. 26.9.14)
#   CONCH_WEB_ARGS  extra `conch web` flags for serve/start (e.g. "--port 7000")
#
# Keep this file ASCII: conch-wsl.ps1 may hand it through Windows tooling.
set -euo pipefail

# The Flatpak older releases installed; `install` replaces it.
FLATPAK_ID=com.hutsonlabs.termhut
SITE=https://hutsonlabs.com/conch
WEB_DIR="$HOME/.hutsonlabs/conch/web"
WSL_DIR="$HOME/.hutsonlabs/conch/wsl"
# Releases through 26.12.15 used ~/.hutsonlabs/term.hut. This script's own
# dir moves once (the old path left a link to it); the server's web dir is the
# app's to move, so until a newer app has (a CONCH_VERSION from before the
# rename), its state is read where that app keeps it.
OLD_ROOT="$HOME/.hutsonlabs/term.hut"
if [[ -d "$OLD_ROOT/wsl" && ! -L "$OLD_ROOT/wsl" && ! -e "$WSL_DIR" ]]; then
  mkdir -p "${WSL_DIR%/*}" && mv "$OLD_ROOT/wsl" "$WSL_DIR" && ln -s ../conch/wsl "$OLD_ROOT/wsl" || true
fi
if [[ ! -e "$WEB_DIR" && -d "$OLD_ROOT/web" ]]; then
  WEB_DIR="$OLD_ROOT/web"
fi
STATE_FILE="$WEB_DIR/state.json"
TOKEN_FILE="$WEB_DIR/token"
LOG="$WSL_DIR/serve.log"
export LC_ALL=C

say() { printf '==> %s\n' "$*"; }
die() { printf 'conch-wsl: %s\n' "$*" >&2; exit 1; }

sudo_() { if [[ $(id -u) -eq 0 ]]; then "$@"; else sudo "$@"; fi; }

# --- environment ----------------------------------------------------------

has_gui() {
  # WSLg mounts /mnt/wslg and exports DISPLAY into every WSL process.
  [[ -d /mnt/wslg && -n "${DISPLAY:-}" ]] &&
    { [[ -S /mnt/wslg/.X11-unix/X0 ]] || [[ -S /tmp/.X11-unix/X0 ]]; }
}

# The app needs a session bus: the single-instance handoff (a GUI launch
# opening a window in the running server) goes over it, so every launch here
# must share the SAME bus.
# systemd distros already have one per user; otherwise start one and keep its
# address for later launches.
setup_bus() {
  local uid; uid=$(id -u)
  if [[ -z "${XDG_RUNTIME_DIR:-}" || ! -d "${XDG_RUNTIME_DIR:-/nonexistent}" ]]; then
    if [[ -d /run/user/$uid && -w /run/user/$uid ]]; then
      export XDG_RUNTIME_DIR=/run/user/$uid
    else
      export XDG_RUNTIME_DIR="$WSL_DIR/runtime"
      mkdir -p "$XDG_RUNTIME_DIR"; chmod 700 "$XDG_RUNTIME_DIR"
    fi
  fi
  if [[ -S /run/user/$uid/bus ]]; then
    export DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$uid/bus
    return
  fi
  local saved="$WSL_DIR/bus"
  if [[ -f $saved ]]; then
    DBUS_SESSION_BUS_ADDRESS=$(cat "$saved"); export DBUS_SESSION_BUS_ADDRESS
    dbus-send --session --dest=org.freedesktop.DBus --print-reply \
      /org/freedesktop/DBus org.freedesktop.DBus.GetId >/dev/null 2>&1 && return
  fi
  mkdir -p "$WSL_DIR"
  DBUS_SESSION_BUS_ADDRESS=$(dbus-daemon --session --fork --print-address=1 | head -n1)
  export DBUS_SESSION_BUS_ADDRESS
  printf '%s\n' "$DBUS_SESSION_BUS_ADDRESS" > "$saved"
}

# X11 on purpose, even under WSLg: the X socket is in /tmp/.X11-unix (fixed up
# by `install` where systemd hides WSLg's), while the Wayland socket lives in a
# runtime dir that WSLg and systemd disagree about.
# Without WSLg the server still needs *a* display -- GTK won't init without
# one -- so it gets a private Xvfb, exactly like the container image.
XVFB_PID=
setup_display() {
  unset WAYLAND_DISPLAY
  if has_gui; then
    export DISPLAY=${DISPLAY:-:0}
    return
  fi
  local n=99
  export DISPLAY=:$n
  [[ -S /tmp/.X11-unix/X$n ]] && return
  command -v Xvfb >/dev/null || die "no display: install Xvfb (conch-wsl install) or enable WSLg"
  rm -f /tmp/.X$n-lock
  Xvfb ":$n" -screen 0 1280x800x24 -nolisten tcp >/dev/null 2>&1 &
  XVFB_PID=$!
  for _ in $(seq 1 100); do
    [[ -S /tmp/.X11-unix/X$n ]] && return
    kill -0 "$XVFB_PID" 2>/dev/null || die "Xvfb exited during startup"
    sleep 0.1
  done
  die "Xvfb did not come up within 10s"
}

# WebKitGTK's DMA-BUF renderer paints a blank window when there's no real GPU
# device, which is the case in WSL (/dev/dxg, not /dev/dri).
export WEBKIT_DISABLE_DMABUF_RENDERER=1

# --- state ------------------------------------------------------------------

# state.json is one line of compact JSON written by the server; every field
# read here is a number, bool or hex string, so no JSON parser is needed.
state_get() {
  [[ -f $STATE_FILE ]] || return 1
  sed -n "s/.*\"$1\":\"\{0,1\}\([^\",}]*\).*/\1/p" "$STATE_FILE"
}

server_up() {
  local port; port=$(state_get port 2>/dev/null) || return 1
  [[ -n $port && $port != 0 ]] || return 1
  local code
  code=$(curl -s -o /dev/null -m 2 -w '%{http_code}' "http://127.0.0.1:$port/" || true)
  [[ -n $code && $code != 000 ]]
}

print_url() {
  server_up || return 1
  local port scheme=http token=
  port=$(state_get port)
  [[ $(state_get tls) == true ]] && scheme=https
  [[ $(state_get noToken) == true ]] || token=$(cat "$TOKEN_FILE" 2>/dev/null || true)
  # WSL forwards localhost to Windows, so this URL works in a Windows browser.
  if [[ -n $token ]]; then
    printf '%s://localhost:%s/?tkn=%s\n' "$scheme" "$port" "$token"
  else
    printf '%s://localhost:%s/\n' "$scheme" "$port"
  fi
}

# --- install ----------------------------------------------------------------

need_packages() {
  local missing=()
  command -v dbus-daemon >/dev/null || missing+=(dbus-daemon)
  command -v dbus-send  >/dev/null || missing+=(dbus-send)
  command -v curl       >/dev/null || missing+=(curl)
  command -v Xvfb       >/dev/null || missing+=(Xvfb)
  command -v tmux       >/dev/null || missing+=(tmux)
  command -v git        >/dev/null || missing+=(git)
  [[ ${#missing[@]} -eq 0 ]] && return
  say "installing ${missing[*]} (sudo)"
  if command -v apt-get >/dev/null; then
    sudo_ apt-get update -qq
    sudo_ env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
      dbus dbus-bin curl ca-certificates xvfb tmux git >/dev/null ||
    sudo_ env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq \
      dbus curl ca-certificates xvfb tmux git >/dev/null
  elif command -v dnf >/dev/null; then
    sudo_ dnf install -y -q dbus-daemon dbus-tools curl xorg-x11-server-Xvfb tmux git
  elif command -v pacman >/dev/null; then
    sudo_ pacman -S --needed --noconfirm dbus curl xorg-server-xvfb tmux git
  elif command -v zypper >/dev/null; then
    sudo_ zypper --non-interactive install dbus-1 curl xvfb-run tmux git
  else
    die "unknown package manager; install: ${missing[*]}"
  fi
}

# Under systemd, /tmp is a fresh tmpfs that hides WSLg's X socket, and X
# clients only look for it in /tmp/.X11-unix. Link it back, now and at every boot.
fix_wslg_x11() {
  [[ -S /mnt/wslg/.X11-unix/X0 && ! -S /tmp/.X11-unix/X0 ]] || return 0
  say "linking the WSLg X socket into /tmp/.X11-unix (sudo)"
  sudo_ mkdir -p /tmp/.X11-unix
  sudo_ chmod 1777 /tmp/.X11-unix
  sudo_ ln -sfn /mnt/wslg/.X11-unix/X0 /tmp/.X11-unix/X0
  if [[ -d /etc/tmpfiles.d ]]; then
    printf 'L+ /tmp/.X11-unix/X0 - - - - /mnt/wslg/.X11-unix/X0\n' |
      sudo_ tee /etc/tmpfiles.d/conch-wslg-x11.conf >/dev/null
  fi
}

latest_version() {
  # The redirect target of releases/latest names the tag; no API rate limit.
  local url
  url=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$SITE/releases/latest") ||
    die "can't reach hutsonlabs.com"
  url=${url##*/}
  printf '%s\n' "${url#v}"
}

# The installed package's version, asked of the same package manager
# conch-install.sh picks (pacman, apt, then rpm); nothing if there is none.
installed_version() {
  if command -v pacman >/dev/null; then
    pacman -Q conch-bin 2>/dev/null | sed 's/^[^ ]* //; s/-[0-9]*$//'
  elif command -v apt-get >/dev/null; then
    dpkg-query -W -f='${db:Status-Abbrev} ${Version}\n' conch 2>/dev/null | sed -n 's/^ii  *//p'
  elif command -v rpm >/dev/null; then
    rpm -q --qf '%{VERSION}\n' conch 2>/dev/null | grep -v 'not installed'
  fi
}

has_flatpak() {
  command -v flatpak >/dev/null && flatpak info --user "$FLATPAK_ID" >/dev/null 2>&1
}

cmd_install() {
  need_packages
  fix_wslg_x11

  local want have
  want=${CONCH_VERSION:-${TERMHUT_VERSION:-}}
  [[ -n $want ]] || want=$(latest_version)
  have=$(installed_version || true)
  if [[ $have == "$want" ]] && ! has_flatpak; then
    say "Conch $want is already installed"
    return
  fi

  # The wanted release's own installer; before the rename, by its old name.
  local tmp from="$SITE/releases/download/v$want"
  tmp=$(mktemp -d)
  curl -fsSL -o "$tmp/install.sh" "$from/conch-install.sh" 2>/dev/null ||
    curl -fsSL -o "$tmp/install.sh" "$from/termhut-install.sh" ||
    { rm -rf "$tmp"; die "no installer for $want on the release mirror"; }

  # A running server would keep serving the old build.
  if server_up; then
    say "stopping the running server for the update"
    cmd_stop
  fi

  local rc=0
  CONCH_VERSION=$want TERMHUT_VERSION=$want sh "$tmp/install.sh" || rc=$?
  rm -rf "$tmp"
  [[ $rc -eq 0 ]] || die "installing Conch $want failed (see above)"

  # Only once the package is in: the Flatpak an older release installed. Its
  # settings stay in ~/.var/app.
  if has_flatpak; then
    say "removing the Flatpak this package replaces"
    flatpak uninstall --user --noninteractive -y "$FLATPAK_ID" ||
      say "couldn't remove it; run: flatpak uninstall --user $FLATPAK_ID"
  fi
}

# --- run --------------------------------------------------------------------

# The package's binary, by path: another `conch` (Twisted's) may be on PATH.
# /usr/bin/term-hut is its name in a version from before the rename.
APP=
check_installed() {
  for APP in /usr/bin/conch /usr/bin/term-hut; do
    [[ -x $APP ]] && return
  done
  die "Conch isn't installed; run: conch-wsl install"
}

cmd_serve() {
  check_installed
  if server_up; then
    say "already running: $(print_url)"
    return
  fi
  mkdir -p "$WSL_DIR"
  # Run hidden from Windows there's no one to read stdout; keep it for later.
  [[ -t 1 ]] || exec >>"$LOG" 2>&1
  setup_bus
  setup_display
  # CONCH_WEB_ARGS is deliberately word-split into flags.
  # shellcheck disable=SC2086
  "$APP" web ${CONCH_WEB_ARGS:-${TERMHUT_WEB_ARGS:-}} &
  local app=$!
  trap 'kill "$app" 2>/dev/null; wait "$app" 2>/dev/null' INT TERM HUP
  local rc=0
  wait "$app" || rc=$?
  [[ -n $XVFB_PID ]] && kill "$XVFB_PID" 2>/dev/null
  return "$rc"
}

cmd_start() {
  check_installed
  if server_up; then print_url; return; fi
  mkdir -p "$WSL_DIR"
  # Through bash and by absolute path: run as `bash conch-wsl.sh start`, $0
  # is a bare relative name that setsid would look up on PATH, and the file
  # need not be executable.
  setsid -f bash "$(readlink -f "$0")" serve >>"$LOG" 2>&1 </dev/null
  wait_up
}

wait_up() {
  for _ in $(seq 1 120); do
    if print_url 2>/dev/null; then return; fi
    sleep 0.5
  done
  echo "conch-wsl: server didn't come up within 60s; last lines of $LOG:" >&2
  tail -n 20 "$LOG" >&2 || true
  exit 1
}

cmd_stop() {
  if ! server_up; then
    echo "not running"
    return
  fi
  local port ctl
  port=$(state_get port)
  ctl=$(state_get controlToken || true)
  # Graceful first: the server tears down its clients and state.json itself.
  curl -s -o /dev/null -m 5 -X POST "http://127.0.0.1:$port/__hut/stop?ctl=$ctl" || true
  for _ in $(seq 1 30); do
    server_up || { echo "stopped"; return; }
    sleep 0.2
  done
  local pid; pid=$(state_get pid || true)
  [[ $pid =~ ^[0-9]+$ && $(tr '\0' ' ' 2>/dev/null </proc/"$pid"/cmdline) == *" web"* ]] &&
    kill -9 "$pid" 2>/dev/null || true
  # One still running from the Flatpak: its pid is the sandbox's, not ours.
  command -v flatpak >/dev/null && flatpak kill "$FLATPAK_ID" 2>/dev/null || true
  rm -f "$STATE_FILE"
  echo "stopped (killed)"
}

cmd_open() {
  check_installed
  has_gui || die "no WSLg display here; open $(print_url || echo 'the web URL') in a browser"
  setup_bus
  setup_display
  mkdir -p "$WSL_DIR"
  # With the server up, this launch hands off to it and exits: the window
  # opens in the server process, on the display the server was started on.
  setsid -f "$APP" >>"$LOG" 2>&1 </dev/null
}

case ${1:-} in
  install) cmd_install ;;
  serve)   cmd_serve ;;
  start)   cmd_start ;;
  stop)    cmd_stop ;;
  url)     print_url ;;
  open)    cmd_open ;;
  has-gui) has_gui ;;
  *) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 2 ;;
esac
