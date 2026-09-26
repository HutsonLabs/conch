#!/bin/bash
# sshd test fixture entrypoint (see scripts/sshd-fixture.sh, which is the only
# supported way to start these containers). Runs as root, applies the fault
# switches, seeds the `hut` user's home, then execs sshd in the foreground.
#
# Everything is driven by environment variables so one image covers every
# failure-matrix row in docs/plans/remote-server.md:
#
#   HUT_FIXTURE_PUBKEY      (required) authorized_keys line for user `hut`
#   HUT_FIXTURE_HOME        home directory for `hut` (default /home/hut); the
#                           long-$HOME switch points this at a ~200-char path
#   HUT_FIXTURE_NO_CURL=1   remove curl
#   HUT_FIXTURE_NO_WGET=1   remove wget (GNU wget, or busybox's applet link)
#   HUT_FIXTURE_NO_EGRESS=1 drop all outbound traffic except loopback, replies
#                           to inbound connections (ssh), and the fixture
#                           network HUT_FIXTURE_FIXTURE_NET, where the
#                           release-asset server lives. Needs --cap-add NET_ADMIN.
#   HUT_FIXTURE_FIXTURE_NET the fixture network's subnet (CIDR). The whole
#                           subnet is allowed, not the asset server's address:
#                           that address changes whenever the asset container is
#                           recreated, and this container may outlive it.
#   HUT_FIXTURE_FILL_HOME=1 after seeding, fill $HOME's filesystem to 100%
#                           (pair with a small --tmpfs over $HOME: disk full)
#   HUT_FIXTURE_SEED=0      skip seeding ~/repo
#   HUT_FIXTURE_UNAME="OS ARCH"
#                           make `uname` report this OS and machine, so the
#                           installer's probe sees a host outside the
#                           supported targets (a wrapper ahead of the real one
#                           on PATH; every other flag passes through)
#   HUT_FIXTURE_NO_SFTP=1   no sftp subsystem, so uploads must fall back to scp
#
# The noexec-home and small-home switches are mounts, so they are applied by
# `docker run --tmpfs` in sshd-fixture.sh; this script only makes the fresh
# tmpfs usable (ownership, mode) before seeding it.
set -euo pipefail

: "${HUT_FIXTURE_PUBKEY:?HUT_FIXTURE_PUBKEY is required}"
HOME_DIR="${HUT_FIXTURE_HOME:-/home/hut}"

log() { echo "fixture: $*" >&2; }

# --- account ----------------------------------------------------------------
# Both distros create the account locked ("!" in shadow). With UsePAM off,
# sshd refuses every login to a locked account, keys included, so unlock it
# with a no-password marker.
sed -i 's/^hut:![^:]*:/hut:*:/' /etc/shadow

if [ "$HOME_DIR" != /home/hut ]; then
  # Rewrite the passwd home field directly: usermod is not in Alpine's base.
  sed -i "s#^\(hut:[^:]*:[^:]*:[^:]*:[^:]*:\)[^:]*:#\1${HOME_DIR}:#" /etc/passwd
  log "home is $HOME_DIR (${#HOME_DIR} chars)"
fi
mkdir -p "$HOME_DIR"
chown hut:hut "$HOME_DIR"
chmod 0755 "$HOME_DIR"

install -d -o hut -g hut -m 0700 "$HOME_DIR/.ssh"
printf '%s\n' "$HUT_FIXTURE_PUBKEY" > "$HOME_DIR/.ssh/authorized_keys"
chown hut:hut "$HOME_DIR/.ssh/authorized_keys"
chmod 0600 "$HOME_DIR/.ssh/authorized_keys"

# --- tool removal -------------------------------------------------------------
remove_tool() {
  local name="$1" p
  while p="$(command -v "$name" 2>/dev/null)" && [ -n "$p" ]; do
    rm -f "$p"
    hash -r
    log "removed $p"
  done
}
[ "${HUT_FIXTURE_NO_CURL:-0}" = 1 ] && remove_tool curl
[ "${HUT_FIXTURE_NO_WGET:-0}" = 1 ] && remove_tool wget

# --- uname ------------------------------------------------------------------
# /usr/local/bin comes before /usr/bin and /bin on both distros' default PATH,
# for login and non-login ssh commands alike. The value is baked into the
# wrapper, because sshd doesn't pass this container's environment on.
if [ -n "${HUT_FIXTURE_UNAME:-}" ]; then
  real_uname="$(command -v uname)"
  fake_os="${HUT_FIXTURE_UNAME%% *}"
  fake_arch="${HUT_FIXTURE_UNAME#* }"
  cat > /usr/local/bin/uname <<EOF
#!/bin/sh
case "\$*" in
  -s) echo '$fake_os' ;;
  -m) echo '$fake_arch' ;;
  -sm|-ms|"-s -m"|"-m -s") echo '$fake_os $fake_arch' ;;
  *) exec $real_uname "\$@" ;;
esac
EOF
  chmod 0755 /usr/local/bin/uname
  log "uname reports '$fake_os $fake_arch'"
fi

# --- sftp ---------------------------------------------------------------------
if [ "${HUT_FIXTURE_NO_SFTP:-0}" = 1 ]; then
  sed -i 's/^Subsystem[[:space:]].*/# sftp disabled by HUT_FIXTURE_NO_SFTP/' /etc/ssh/sshd_config
  log "sftp subsystem disabled"
fi

# --- seeding -----------------------------------------------------------------
if [ "${HUT_FIXTURE_SEED:-1}" = 1 ]; then
  su hut -s /bin/sh -c "HOME='$HOME_DIR' /opt/fixture/seed-repo.sh '$HOME_DIR/repo'"
fi

if [ "${HUT_FIXTURE_FILL_HOME:-0}" = 1 ]; then
  # dd stops with ENOSPC once the filesystem is full; that is the point.
  su hut -s /bin/sh -c "dd if=/dev/zero of='$HOME_DIR/.fill' bs=64k 2>/dev/null || true"
  log "filled $HOME_DIR: $(df -h "$HOME_DIR" | tail -1)"
fi

# --- egress -------------------------------------------------------------------
if [ "${HUT_FIXTURE_NO_EGRESS:-0}" = 1 ]; then
  iptables -P OUTPUT DROP
  iptables -A OUTPUT -o lo -j ACCEPT
  iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
  if [ -n "${HUT_FIXTURE_FIXTURE_NET:-}" ]; then
    iptables -A OUTPUT -d "$HUT_FIXTURE_FIXTURE_NET" -j ACCEPT
    log "egress allowed only to the fixture network ($HUT_FIXTURE_FIXTURE_NET)"
  fi
  # Docker's embedded DNS answers on 127.0.0.11 (loopback, allowed above), so
  # names still resolve; only the connections that follow are dropped.
fi

# --- sshd -----------------------------------------------------------------------
ssh-keygen -A >/dev/null
log "ready"
exec /usr/sbin/sshd -D -e
