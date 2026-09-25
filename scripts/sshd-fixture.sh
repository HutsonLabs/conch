#!/usr/bin/env bash
# sshd test fixtures for the hut-server work (docs/plans/remote-server.md,
# T0.2): throwaway Debian/Alpine sshd containers plus a release-asset HTTP
# server laid out like GitHub releases, all on one private docker network.
# Full docs: docker/sshd-test/README.md.
#
#   scripts/sshd-fixture.sh up [options]     start (or reuse) an sshd container
#   scripts/sshd-fixture.sh env [--name N]   print its KEY=VALUE test env
#   scripts/sshd-fixture.sh port [--name N]  print its host ssh port
#   scripts/sshd-fixture.sh ssh [--name N] [cmd...]
#                                            run a command on it as `hut`
#   scripts/sshd-fixture.sh fault MODE [N]   set the asset server's fault
#   scripts/sshd-fixture.sh down [--name N | --all [--assets]]
#   scripts/sshd-fixture.sh gc [--hours N] [--ns NS]
#                                            remove fixture containers and
#                                            networks older than N hours
#                                            (default 24), of every
#                                            namespace or only NS
#
# `up` options:
#   --distro debian|alpine   image flavour (default debian)
#   --name NAME              container name (default hut-sshd-<distro>)
#   --no-curl --no-wget      remove the tool from the image at start
#   --no-egress              drop all outbound traffic except to the asset server
#   --noexec-home            $HOME is a tmpfs mounted noexec
#   --small-home[=SIZE]      $HOME is a tmpfs of SIZE (default 4m)
#   --full-home              --small-home, then filled to 100% after seeding
#   --long-home              $HOME is a ~200-character path
#   --uname "OS ARCH"        `uname -s`/`-m` report OS and ARCH (an unsupported host)
#   --no-sftp                no sftp subsystem (uploads must use scp)
#   --rebuild                rebuild the images first
#
# An `up` with the same name and options reuses the running container; with
# different options it replaces it. The login key is generated on first use
# into the state dir ($HUT_FIXTURE_STATE, default
# ~/.cache/hut-sshd-fixture/<worktree hash>) and never leaves this machine;
# host keys are minted per container start and pinned into a per-container
# known_hosts file. `down --all` removes every container of this namespace and
# its per-container state, but keeps the login key and the asset tree (fake
# releases a test published) unless `--assets` is given.
#
# Namespaces: every docker object the script makes (network, asset server,
# sshd containers) carries a suffix derived from the state dir and
# $HUT_FIXTURE_SCOPE, so worktrees, and scopes within one, never replace each
# other's containers. `--name` stays the logical name; the env names the
# docker one. `up` and `down` hold a lock on the state dir, so parallel calls
# queue instead of racing to create the same objects.
#
# Owners: an `up` with $HUT_FIXTURE_OWNER set to a pid (the test suites pass
# their own) holds the namespace for that process. Once the last live owner
# has exited, however it exited, a watcher the first `up` of each owner left
# behind runs `down --all` for the namespace, so a finished test binary
# leaves no containers or network behind (leaked networks use up docker's
# address pools). An `up` without an owner is held until `down` or `gc`.
# `gc` is the sweep for whatever an older script, a crash of the watcher or
# a manual `up` left: it removes containers and networks labelled
# `hut.fixture.ns` (never anything by name alone) that are older than the
# cutoff.
#
# Images are built for $DOCKER_DEFAULT_PLATFORM, or the docker host's own
# architecture, and tagged with it, so amd64 and arm64 hosts can be run side
# by side from one machine.
set -euo pipefail

# The owner watcher (`_release`, below) first closes whatever descriptors
# its caller leaked into `up`: a test binary spawning from several threads
# can leak another command's output pipe, whose reader would otherwise wait
# on the watcher for as long as it lives (until the test binary exits:
# a deadlock).
if [ "${1:-}" = _release ]; then
  for fd in $(ls /dev/fd 2>/dev/null); do
    case "$fd" in
      0|1|2|255) ;;
      *) eval "exec $fd>&-" 2>/dev/null || true ;;
    esac
  done
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CTX="$ROOT/docker/sshd-test"
# Under $HOME, not $TMPDIR: the asset tree is bind-mounted into a container,
# and colima (and Docker Desktop's defaults) only share the home directory
# with the VM. A mount of an unshared path silently yields an empty directory.
# One default state dir per worktree, so two checkouts never share
# per-container state.
short_hash() { shasum | cut -c1-"$1"; }
DEFAULT_STATE_ROOT="${XDG_CACHE_HOME:-$HOME/.cache}/hut-sshd-fixture"
STATE="${HUT_FIXTURE_STATE:-$DEFAULT_STATE_ROOT/$(printf '%s' "$ROOT" | short_hash 12)}"
ASSETS_HOST=assets.hut.test
# Canonical (symlink-free) path, for the same reason: the VM shares the
# real path, not whatever alias the caller used to reach it. Only the default
# state dir is created and locked down here: a user-supplied HUT_FIXTURE_STATE
# is theirs, so its root is never chmodded or removed (see cmd_down).
if [ -z "${HUT_FIXTURE_STATE:-}" ]; then
  mkdir -p "$STATE"
  chmod 0700 "$DEFAULT_STATE_ROOT" "$STATE"
fi
[ -d "$STATE" ] || { echo "sshd-fixture: HUT_FIXTURE_STATE $STATE is not a directory" >&2; exit 1; }
STATE="$(cd "$STATE" && pwd -P)"
KEY="$STATE/id_ed25519"
LOCK="$STATE/.lock"

SCOPE="${HUT_FIXTURE_SCOPE:-}"
[[ -z "$SCOPE" || "$SCOPE" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] \
  || { echo "sshd-fixture: bad HUT_FIXTURE_SCOPE '$SCOPE' (letters, digits, _ . - only)" >&2; exit 1; }
# The namespace suffix on every docker name, and the label `down --all` goes by.
NS="$(printf '%s\n%s' "$STATE" "$SCOPE" | short_hash 10)"
NET="hut-fixture-$NS"
ASSETS_NAME="hut-fixture-assets-$NS"
# Owner/repo the asset tree is laid out under, matching the real release repo.
ASSET_REPO="HutsonLabs/term.hut"
LONG_HOME="/home/hut/$(printf 'long-home-%.0s' $(seq 1 18))end"

die() { echo "sshd-fixture: $*" >&2; exit 1; }
command -v docker >/dev/null || die "docker is not installed"
docker info >/dev/null 2>&1 || die "docker daemon is not reachable"

# The platform images are built for and containers run as: linux/<arch>, from
# DOCKER_DEFAULT_PLATFORM when set (any variant, like arm64/v8, is dropped),
# else the docker host's own.
platform() {
  local arch
  if [ -n "${DOCKER_DEFAULT_PLATFORM:-}" ]; then
    arch="$(echo "$DOCKER_DEFAULT_PLATFORM" | cut -d/ -f2)"
  else
    arch="$(docker info -f '{{.Architecture}}')"
  fi
  case "$arch" in
    x86_64|amd64) echo linux/amd64 ;;
    aarch64|arm64) echo linux/arm64 ;;
    *) die "unsupported architecture '$arch'" ;;
  esac
}
PLATFORM="$(platform)"
ARCH="${PLATFORM#linux/}"

# Serialize `up` and `down` per state dir: `mkdir` is atomic, and the lock
# holds the owner's pid so one left behind by a killed run is taken over.
# Waits up to ten minutes, since the holder may be building images.
lock() {
  local holder _
  for _ in $(seq 1 6000); do
    if mkdir "$LOCK" 2>/dev/null; then
      echo $$ > "$LOCK/pid"
      trap 'rm -rf "$LOCK"' EXIT
      return 0
    fi
    holder="$(cat "$LOCK/pid" 2>/dev/null || true)"
    if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null \
       && [ "$(cat "$LOCK/pid" 2>/dev/null || true)" = "$holder" ]; then
      rm -rf "$LOCK"
      continue
    fi
    sleep 0.1
  done
  die "timed out waiting for $LOCK (held by pid ${holder:-unknown}); remove it if that process is gone"
}

# Image tags carry a hash of their build context, so a changed Dockerfile,
# entrypoint or stub is picked up on the next `up` without --rebuild, and
# worktrees on different revisions never run each other's images.
# The sshd context skips assets/, which is the asset server's own image, and
# the docs, which no image contains.
context_hash() {
  (cd "$1" && find . -path ./assets -prune -o -type f ! -name '*.md' -print \
    | LC_ALL=C sort | xargs shasum | shasum | cut -c1-12)
}
SSHD_HASH="$(context_hash "$CTX")"
ASSETS_IMAGE="hut-fixture-assets:$ARCH-$(context_hash "$CTX/assets")"

image_for() { echo "hut-sshd-test:$1-$ARCH-$SSHD_HASH"; }

# The docker name of the container `--name` calls NAME.
container() { echo "$1-$NS"; }

# A container name doubles as a directory under $STATE, so it must be one plain
# path component: no `..`, no slashes, and not the shared `assets` tree.
check_name() {
  case "$1" in
    assets) die "--name assets is reserved for the asset tree" ;;
  esac
  [[ "$1" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || die "bad --name '$1' (letters, digits, _ . - only)"
}

build_images() {
  local force="$1" distro
  for distro in debian alpine; do
    if [ "$force" = 1 ] || ! docker image inspect "$(image_for $distro)" >/dev/null 2>&1; then
      echo "sshd-fixture: building $(image_for $distro)" >&2
      docker build -q --platform "$PLATFORM" -t "$(image_for $distro)" -f "$CTX/$distro.Dockerfile" "$CTX" >/dev/null
    fi
  done
  if [ "$force" = 1 ] || ! docker image inspect "$ASSETS_IMAGE" >/dev/null 2>&1; then
    echo "sshd-fixture: building $ASSETS_IMAGE" >&2
    docker build -q --platform "$PLATFORM" -t "$ASSETS_IMAGE" "$CTX/assets" >/dev/null
  fi
}

ensure_key() {
  [ -f "$KEY" ] || ssh-keygen -q -t ed25519 -N '' -C hut-sshd-fixture -f "$KEY"
}

# Tolerates losing a create race to a caller that doesn't hold the lock: what
# matters is that the network exists afterwards.
ensure_network() {
  docker network inspect "$NET" >/dev/null 2>&1 \
    || docker network create --label "hut.fixture.ns=$NS" "$NET" >/dev/null 2>&1 \
    || docker network inspect "$NET" >/dev/null 2>&1 \
    || die "cannot create network $NET"
}

# The fixture network's subnet: what --no-egress still allows, so the asset
# server stays reachable at whatever address it gets when it is recreated.
network_subnet() {
  docker network inspect -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' "$NET" | awk '{print $1}'
}

running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = true ]; }

host_port() { docker port "$1" "$2/tcp" | head -1 | sed 's/.*://'; }

ensure_assets() {
  mkdir -p "$STATE/assets/$ASSET_REPO/releases/download"
  # Replaced when stopped, or when it runs an older server.py.
  if ! running "$ASSETS_NAME" \
     || [ "$(docker inspect -f '{{.Config.Image}}' "$ASSETS_NAME")" != "$ASSETS_IMAGE" ]; then
    docker rm -f "$ASSETS_NAME" >/dev/null 2>&1 || true
    docker run -d --name "$ASSETS_NAME" --platform "$PLATFORM" --label "hut.fixture.ns=$NS" \
      --network "$NET" --network-alias "$ASSETS_HOST" \
      -p 127.0.0.1::8080 -v "$STATE/assets:/srv/releases" "$ASSETS_IMAGE" >/dev/null 2>&1 \
      || running "$ASSETS_NAME" || die "cannot start $ASSETS_NAME"
  fi
  # A fresh container takes a moment to start python; `up` returns only once
  # the server answers, so a test's first download is never refused.
  local url="http://127.0.0.1:$(host_port "$ASSETS_NAME" 8080)/_fault" _
  for _ in $(seq 1 100); do
    curl -fsS -o /dev/null "$url" 2>/dev/null && return 0
    sleep 0.1
  done
  docker logs "$ASSETS_NAME" >&2
  die "asset server never answered on $url"
}

# Wait for sshd to answer, then pin its freshly minted host keys.
wait_and_pin() {
  local name="$1" port="$2" kh="$STATE/$1/known_hosts" ctr
  ctr="$(container "$name")"
  mkdir -p "$STATE/$name"
  for _ in $(seq 1 100); do
    if ssh-keyscan -T 2 -p "$port" 127.0.0.1 2>/dev/null | grep -v '^#' > "$kh.tmp" && [ -s "$kh.tmp" ]; then
      mv "$kh.tmp" "$kh"
      return 0
    fi
    running "$ctr" || { docker logs "$ctr" >&2; die "$ctr exited during start"; }
    sleep 0.2
  done
  docker logs "$ctr" >&2
  die "$ctr: sshd never answered on port $port"
}

write_env() {
  local name="$1" distro="$2" home="$3" port assets_port
  port="$(host_port "$(container "$name")" 22)"
  assets_port="$(host_port "$ASSETS_NAME" 8080)"
  cat > "$STATE/$name/env" <<EOF
HUT_SSH_IT_NAME=$name
HUT_SSH_IT_CONTAINER=$(container "$name")
HUT_SSH_IT_NS=$NS
HUT_SSH_IT_PLATFORM=$PLATFORM
HUT_SSH_IT_ASSET_CONTAINER=$ASSETS_NAME
HUT_SSH_IT_DISTRO=$distro
HUT_SSH_IT_HOST=127.0.0.1
HUT_SSH_IT_PORT=$port
HUT_SSH_IT_USER=hut
HUT_SSH_IT_HOME=$home
HUT_SSH_IT_KEY=$KEY
HUT_SSH_IT_KNOWN_HOSTS=$STATE/$name/known_hosts
HUT_SSH_IT_ASSET_URL=http://127.0.0.1:$assets_port
HUT_SSH_IT_ASSET_URL_REMOTE=http://$ASSETS_HOST:8080
HUT_SSH_IT_ASSET_DIR=$STATE/assets
HUT_SSH_IT_ASSET_REPO=$ASSET_REPO
EOF
}

# The live owners' lease files of this namespace.
LEASES="$STATE/leases/$NS"

# Hold the namespace for $HUT_FIXTURE_OWNER (under the lock): record its
# lease, and on its first `up` leave a watcher that releases it once the
# process is gone.
hold_for_owner() {
  local owner="${HUT_FIXTURE_OWNER:-}"
  [ -n "$owner" ] || return 0
  [[ "$owner" =~ ^[1-9][0-9]*$ ]] || die "bad HUT_FIXTURE_OWNER '$owner' (a pid)"
  mkdir -p "$LEASES"
  [ -e "$LEASES/$owner" ] && return 0
  : > "$LEASES/$owner"
  # Detached, and off the caller's pipes, so the caller's read of `up`'s
  # output ends when `up` does.
  HUT_FIXTURE_OWNER= nohup "$0" _release "$owner" </dev/null >/dev/null 2>&1 &
}

# Wait for `owner` to exit, then drop its lease, and tear the namespace
# down unless another live owner still holds it.
cmd_release() {
  local owner="${1:?}" l p
  while kill -0 "$owner" 2>/dev/null; do sleep 1; done
  lock
  rm -f "$LEASES/$owner"
  for l in "$LEASES"/*; do
    [ -e "$l" ] || continue
    p="$(basename "$l")"
    if kill -0 "$p" 2>/dev/null; then
      return 0
    fi
    rm -f "$l"
  done
  down_all 0
}

cmd_up() {
  local distro=debian name="" rebuild=0 home=/home/hut
  local -a envs=() mounts=()
  local tmpfs_opts="" noexec=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --distro) distro="$2"; shift ;;
      --distro=*) distro="${1#*=}" ;;
      --name) name="$2"; shift ;;
      --name=*) name="${1#*=}" ;;
      --no-curl) envs+=(-e HUT_FIXTURE_NO_CURL=1) ;;
      --no-wget) envs+=(-e HUT_FIXTURE_NO_WGET=1) ;;
      --no-egress) envs+=(-e HUT_FIXTURE_NO_EGRESS=1) ;;
      --noexec-home) noexec=1; tmpfs_opts="${tmpfs_opts:+$tmpfs_opts,}size=64m" ;;
      --small-home) tmpfs_opts="${tmpfs_opts:+$tmpfs_opts,}size=4m" ;;
      --small-home=*) tmpfs_opts="${tmpfs_opts:+$tmpfs_opts,}size=${1#*=}" ;;
      --full-home) tmpfs_opts="${tmpfs_opts:+$tmpfs_opts,}size=4m"; envs+=(-e HUT_FIXTURE_FILL_HOME=1) ;;
      --long-home) home="$LONG_HOME" ;;
      --uname) envs+=(-e "HUT_FIXTURE_UNAME=$2"); shift ;;
      --uname=*) envs+=(-e "HUT_FIXTURE_UNAME=${1#*=}") ;;
      --no-sftp) envs+=(-e HUT_FIXTURE_NO_SFTP=1) ;;
      --rebuild) rebuild=1 ;;
      *) die "up: unknown option $1" ;;
    esac
    shift
  done
  case "$distro" in debian|alpine) ;; *) die "up: --distro must be debian or alpine" ;; esac
  name="${name:-hut-sshd-$distro}"
  check_name "$name"
  # docker's --tmpfs defaults to noexec, so every tmpfs home says which it is.
  if [ -n "$tmpfs_opts" ]; then
    if [ "$noexec" = 1 ]; then
      mounts+=(--tmpfs "$home:rw,noexec,nosuid,$tmpfs_opts")
    else
      mounts+=(--tmpfs "$home:rw,exec,$tmpfs_opts")
    fi
  fi

  lock
  build_images "$rebuild"
  ensure_key
  ensure_network
  ensure_assets

  # Reuse only an identical, running container: the options are recorded as
  # a label so a changed switch set replaces it instead of silently reusing.
  local spec ctr
  ctr="$(container "$name")"
  spec="$(printf '%s ' "$(image_for "$distro")" "$home" "${envs[@]+"${envs[@]}"}" "${mounts[@]+"${mounts[@]}"}" | shasum | cut -c1-12)"
  hold_for_owner
  if running "$ctr" && [ "$(docker inspect -f '{{index .Config.Labels "hut.fixture.spec"}}' "$ctr")" = "$spec" ] \
     && [ "$rebuild" = 0 ] && [ -f "$STATE/$name/env" ]; then
    cat "$STATE/$name/env"
    return 0
  fi
  docker rm -f "$ctr" >/dev/null 2>&1 || true
  remove_state "$name"
  # NET_ADMIN is for the no-egress switch and the chaos tests (iptables/tc
  # inside the container); the container can't touch the host's network.
  docker run -d --name "$ctr" --hostname "$name" --network "$NET" --platform "$PLATFORM" \
    --label "hut.fixture.spec=$spec" --label "hut.fixture.ns=$NS" --cap-add NET_ADMIN \
    -p 127.0.0.1::22 \
    -e "HUT_FIXTURE_PUBKEY=$(cat "$KEY.pub")" \
    -e "HUT_FIXTURE_HOME=$home" \
    -e "HUT_FIXTURE_FIXTURE_NET=$(network_subnet)" \
    "${envs[@]+"${envs[@]}"}" "${mounts[@]+"${mounts[@]}"}" \
    "$(image_for "$distro")" >/dev/null
  wait_and_pin "$name" "$(host_port "$ctr" 22)"
  write_env "$name" "$distro" "$home"
  cat "$STATE/$name/env"
}

name_arg() {
  local name=hut-sshd-debian
  while [ $# -gt 0 ]; do
    case "$1" in
      --name) name="$2"; shift ;;
      --name=*) name="${1#*=}" ;;
      *) break ;;
    esac
    shift
  done
  check_name "$name"
  echo "$name"
}

cmd_env() {
  local name; name="$(name_arg "$@")"
  if ! [ -f "$STATE/$name/env" ] || ! running "$(container "$name")"; then
    die "$name is not up (scripts/sshd-fixture.sh up)"
  fi
  cat "$STATE/$name/env"
}

cmd_port() {
  local name; name="$(name_arg "$@")"
  running "$(container "$name")" || die "$name is not up"
  host_port "$(container "$name")" 22
}

cmd_ssh() {
  local name=hut-sshd-debian
  if [ "${1:-}" = --name ]; then name="$2"; shift 2; fi
  check_name "$name"
  running "$(container "$name")" || die "$name is not up"
  exec ssh -F /dev/null -i "$KEY" -p "$(host_port "$(container "$name")" 22)" -o IdentitiesOnly=yes -o BatchMode=yes \
    -o UserKnownHostsFile="$STATE/$name/known_hosts" -o StrictHostKeyChecking=yes \
    hut@127.0.0.1 "$@"
}

cmd_fault() {
  local mode="${1:?usage: fault MODE [COUNT]}" count="${2:-}"
  running "$ASSETS_NAME" || die "asset server is not up"
  curl -fsS -X POST "http://127.0.0.1:$(host_port "$ASSETS_NAME" 8080)/_fault?mode=$mode${count:+&count=$count}"
}

# Remove one container's state: only a directory that `up` created (it holds
# the pinned known_hosts), never anything else a user keeps under $STATE.
remove_state() {
  local dir="$STATE/$1"
  if [ -d "$dir" ] && { [ -f "$dir/known_hosts" ] || [ -f "$dir/env" ]; }; then
    rm -rf "${dir:?}"
  fi
}

# `--all` stays inside this namespace: its containers, its network, and the
# per-container state whose env names it. Other worktrees and scopes are left
# running.
# This namespace's containers, network and per-container state; the asset
# tree too when $1 is 1. The caller holds the lock.
down_all() {
  local assets="$1" d
  docker ps -aq --filter "label=hut.fixture.ns=$NS" | xargs docker rm -f >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  for d in "$STATE"/*/; do
    d="$(basename "$d")"
    [ "$d" = assets ] || [ "$d" = leases ] || ! [[ "$d" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] \
      || ! grep -qx "HUT_SSH_IT_NS=$NS" "$STATE/$d/env" 2>/dev/null || remove_state "$d"
  done
  if [ "$assets" = 1 ]; then rm -rf "${STATE:?}/assets"; fi
}

cmd_down() {
  lock
  if [ "${1:-}" = --all ]; then
    local assets=0
    [ "${2:-}" = --assets ] && assets=1
    down_all "$assets"
    return 0
  fi
  local name; name="$(name_arg "$@")"
  docker rm -f "$(container "$name")" >/dev/null 2>&1 || true
  remove_state "$name"
}

# Seconds since the epoch of a container's `Created` (RFC 3339, UTC; a
# network's is a time, whose `.Unix` says it directly).
epoch_of() {
  local t="${1:0:19}"
  date -u -j -f '%Y-%m-%dT%H:%M:%S' "$t" +%s 2>/dev/null || date -u -d "${t}Z" +%s
}

# Remove fixture containers, then networks, labelled `hut.fixture.ns` (of
# namespace NS only, with --ns) and created more than N hours ago. A
# network something younger still uses is left for the next sweep.
cmd_gc() {
  local hours=24 ns="" filter now cutoff id created
  while [ $# -gt 0 ]; do
    case "$1" in
      --hours) hours="$2"; shift ;;
      --hours=*) hours="${1#*=}" ;;
      --ns) ns="$2"; shift ;;
      --ns=*) ns="${1#*=}" ;;
      *) die "gc: unknown option $1" ;;
    esac
    shift
  done
  [[ "$hours" =~ ^[0-9]+$ ]] || die "gc: --hours must be a whole number"
  [ -z "$ns" ] || [[ "$ns" =~ ^[A-Za-z0-9]+$ ]] || die "gc: bad --ns '$ns'"
  filter="label=hut.fixture.ns${ns:+=$ns}"
  now="$(date -u +%s)"
  cutoff=$((now - hours * 3600))
  for id in $(docker ps -aq --filter "$filter"); do
    created="$(epoch_of "$(docker inspect -f '{{.Created}}' "$id")")" || continue
    if [ "$created" -le "$cutoff" ]; then
      docker rm -f "$id" >/dev/null 2>&1 || true
    fi
  done
  for id in $(docker network ls -q --filter "$filter"); do
    created="$(docker network inspect -f '{{.Created.Unix}}' "$id")" || continue
    if [ "$created" -le "$cutoff" ]; then
      docker network rm "$id" >/dev/null 2>&1 || true
    fi
  done
}

sub="${1:-}"
[ $# -gt 0 ] && shift
case "$sub" in
  up) cmd_up "$@" ;;
  env) cmd_env "$@" ;;
  port) cmd_port "$@" ;;
  ssh) cmd_ssh "$@" ;;
  fault) cmd_fault "$@" ;;
  down) cmd_down "$@" ;;
  gc) cmd_gc "$@" ;;
  _release) cmd_release "$@" ;;
  *) awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"; exit 2 ;;
esac
