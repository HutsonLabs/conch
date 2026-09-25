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
#   --rebuild                rebuild the images first
#
# An `up` with the same name and options reuses the running container; with
# different options it replaces it. The login key is generated on first use
# into the state dir ($HUT_FIXTURE_STATE, default ~/.cache/hut-sshd-fixture) and
# never leaves this machine; host keys are minted per container start and
# pinned into a per-container known_hosts file. `down --all` removes every
# container and its per-container state, but keeps the login key and the asset
# tree (fake releases a test published) unless `--assets` is given.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CTX="$ROOT/docker/sshd-test"
# Under $HOME, not $TMPDIR: the asset tree is bind-mounted into a container,
# and colima (and Docker Desktop's defaults) only share the home directory
# with the VM. A mount of an unshared path silently yields an empty directory.
STATE="${HUT_FIXTURE_STATE:-${XDG_CACHE_HOME:-$HOME/.cache}/hut-sshd-fixture}"
NET=hut-fixture
ASSETS_NAME=hut-fixture-assets
ASSETS_HOST=assets.hut.test
# Canonical (symlink-free) path, for the same reason: the VM shares the
# real path, not whatever alias the caller used to reach it. Only the default
# state dir is created and locked down here: a user-supplied HUT_FIXTURE_STATE
# is theirs, so its root is never chmodded or removed (see cmd_down).
if [ -z "${HUT_FIXTURE_STATE:-}" ]; then
  mkdir -p "$STATE"
  chmod 0700 "$STATE"
fi
[ -d "$STATE" ] || { echo "sshd-fixture: HUT_FIXTURE_STATE $STATE is not a directory" >&2; exit 1; }
STATE="$(cd "$STATE" && pwd -P)"
KEY="$STATE/id_ed25519"
# Owner/repo the asset tree is laid out under, matching the real release repo.
ASSET_REPO="HutsonLabs/term.hut"
LONG_HOME="/home/hut/$(printf 'long-home-%.0s' $(seq 1 18))end"

die() { echo "sshd-fixture: $*" >&2; exit 1; }
command -v docker >/dev/null || die "docker is not installed"
docker info >/dev/null 2>&1 || die "docker daemon is not reachable"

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
ASSETS_IMAGE="hut-fixture-assets:$(context_hash "$CTX/assets")"

image_for() { echo "hut-sshd-test:$1-$SSHD_HASH"; }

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
      docker build -q -t "$(image_for $distro)" -f "$CTX/$distro.Dockerfile" "$CTX" >/dev/null
    fi
  done
  if [ "$force" = 1 ] || ! docker image inspect "$ASSETS_IMAGE" >/dev/null 2>&1; then
    echo "sshd-fixture: building $ASSETS_IMAGE" >&2
    docker build -q -t "$ASSETS_IMAGE" "$CTX/assets" >/dev/null
  fi
}

ensure_key() {
  [ -f "$KEY" ] || ssh-keygen -q -t ed25519 -N '' -C hut-sshd-fixture -f "$KEY"
}

ensure_network() {
  docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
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
    docker run -d --name "$ASSETS_NAME" --network "$NET" --network-alias "$ASSETS_HOST" \
      -p 127.0.0.1::8080 -v "$STATE/assets:/srv/releases" "$ASSETS_IMAGE" >/dev/null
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
  local name="$1" port="$2" kh="$STATE/$1/known_hosts"
  mkdir -p "$STATE/$name"
  for _ in $(seq 1 100); do
    if ssh-keyscan -T 2 -p "$port" 127.0.0.1 2>/dev/null | grep -v '^#' > "$kh.tmp" && [ -s "$kh.tmp" ]; then
      mv "$kh.tmp" "$kh"
      return 0
    fi
    running "$name" || { docker logs "$name" >&2; die "$name exited during start"; }
    sleep 0.2
  done
  docker logs "$name" >&2
  die "$name: sshd never answered on port $port"
}

write_env() {
  local name="$1" distro="$2" home="$3" port assets_port
  port="$(host_port "$name" 22)"
  assets_port="$(host_port "$ASSETS_NAME" 8080)"
  cat > "$STATE/$name/env" <<EOF
HUT_SSH_IT_NAME=$name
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

  build_images "$rebuild"
  ensure_key
  ensure_network
  ensure_assets

  # Reuse only an identical, running container: the options are recorded as
  # a label so a changed switch set replaces it instead of silently reusing.
  local spec
  spec="$(printf '%s ' "$(image_for "$distro")" "$home" "${envs[@]+"${envs[@]}"}" "${mounts[@]+"${mounts[@]}"}" | shasum | cut -c1-12)"
  if running "$name" && [ "$(docker inspect -f '{{index .Config.Labels "hut.fixture.spec"}}' "$name")" = "$spec" ] \
     && [ "$rebuild" = 0 ] && [ -f "$STATE/$name/env" ]; then
    cat "$STATE/$name/env"
    return 0
  fi
  docker rm -f "$name" >/dev/null 2>&1 || true
  remove_state "$name"
  # NET_ADMIN is for the no-egress switch and the chaos tests (iptables/tc
  # inside the container); the container can't touch the host's network.
  docker run -d --name "$name" --hostname "$name" --network "$NET" \
    --label "hut.fixture.spec=$spec" --cap-add NET_ADMIN \
    -p 127.0.0.1::22 \
    -e "HUT_FIXTURE_PUBKEY=$(cat "$KEY.pub")" \
    -e "HUT_FIXTURE_HOME=$home" \
    -e "HUT_FIXTURE_FIXTURE_NET=$(network_subnet)" \
    "${envs[@]+"${envs[@]}"}" "${mounts[@]+"${mounts[@]}"}" \
    "$(image_for "$distro")" >/dev/null
  wait_and_pin "$name" "$(host_port "$name" 22)"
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
  if ! [ -f "$STATE/$name/env" ] || ! running "$name"; then
    die "$name is not up (scripts/sshd-fixture.sh up)"
  fi
  cat "$STATE/$name/env"
}

cmd_port() {
  local name; name="$(name_arg "$@")"
  running "$name" || die "$name is not up"
  host_port "$name" 22
}

cmd_ssh() {
  local name=hut-sshd-debian
  if [ "${1:-}" = --name ]; then name="$2"; shift 2; fi
  check_name "$name"
  running "$name" || die "$name is not up"
  exec ssh -i "$KEY" -p "$(host_port "$name" 22)" -o IdentitiesOnly=yes -o BatchMode=yes \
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

cmd_down() {
  if [ "${1:-}" = --all ]; then
    local assets=0 d
    [ "${2:-}" = --assets ] && assets=1
    docker ps -aq --filter label=hut.fixture.spec | xargs docker rm -f >/dev/null 2>&1 || true
    docker rm -f "$ASSETS_NAME" >/dev/null 2>&1 || true
    docker network rm "$NET" >/dev/null 2>&1 || true
    for d in "$STATE"/*/; do
      d="$(basename "$d")"
      [ "$d" = assets ] || ! [[ "$d" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || remove_state "$d"
    done
    [ "$assets" = 1 ] && rm -rf "${STATE:?}/assets"
    return 0
  fi
  local name; name="$(name_arg "$@")"
  docker rm -f "$name" >/dev/null 2>&1 || true
  remove_state "$name"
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
  *) awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"; exit 2 ;;
esac
