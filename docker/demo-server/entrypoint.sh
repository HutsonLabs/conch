#!/bin/bash
# term.hut demo host entrypoint: set the demo password, seed the sample
# project on first start, then run sshd in the foreground (logs to stderr,
# so `docker logs` shows sign-ins).
#
#   DEMO_PASSWORD       the `demo` user's password (required, unless
#   DEMO_PASSWORD_FILE  names a file holding it, e.g. a docker secret)
set -euo pipefail

log() { echo "demo: $*" >&2; }

if [ -n "${DEMO_PASSWORD_FILE:-}" ]; then
  DEMO_PASSWORD="$(cat "$DEMO_PASSWORD_FILE")"
fi
: "${DEMO_PASSWORD:?set DEMO_PASSWORD or DEMO_PASSWORD_FILE}"
[ "${#DEMO_PASSWORD}" -ge 12 ] || { log "DEMO_PASSWORD must be at least 12 characters"; exit 1; }
printf 'demo:%s\n' "$DEMO_PASSWORD" | chpasswd
unset DEMO_PASSWORD

install -d -o demo -g demo -m 0700 /home/demo/.ssh
touch /home/demo/.ssh/authorized_keys
chown demo:demo /home/demo/.ssh/authorized_keys
chmod 0600 /home/demo/.ssh/authorized_keys

if [ ! -e /home/demo/projects ]; then
  su demo -s /bin/bash -c "HOME=/home/demo /opt/demo/seed.sh /home/demo/projects"
  log "seeded ~/projects"
fi

# Host keys live in a volume: minted once, so the app's trust-on-first-use
# pin keeps matching across container restarts and image rebuilds.
for t in ed25519 rsa; do
  k=/etc/ssh/hostkeys/ssh_host_${t}_key
  [ -f "$k" ] || ssh-keygen -q -t "$t" -N '' -f "$k"
done
log "host key $(ssh-keygen -lf /etc/ssh/hostkeys/ssh_host_ed25519_key.pub)"

/usr/sbin/sshd -t
log "ready"
exec /usr/sbin/sshd -D -e
