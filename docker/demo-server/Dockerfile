# term.hut reviewer demo host: the SSH server App Store Beta App Review (and
# anyone trying the iPhone app without a server of their own) signs in to.
# One unprivileged user, `demo`; see README.md for how to run it.
#
# Nothing here is secret. The password is set at container start from
# DEMO_PASSWORD (or DEMO_PASSWORD_FILE), never baked into the image, and the
# host keys are kept in the hostkeys volume so a restart doesn't trip the
# app's changed-key refusal.
#
# The app needs: password auth once (it installs its own key with it), then
# key auth; an exec channel and a PTY; the sftp subsystem (conch-server upload
# fallback); curl + gzip (the host downloads conch-server from GitHub itself);
# tmux (every terminal is a `tmux -L hut` session); git (the changes view).
FROM debian:trixie-slim

RUN apt-get update -qq \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      openssh-server tmux git curl ca-certificates gzip procps less nano vim-tiny python3 \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 1000 --create-home --home-dir /home/demo --shell /bin/bash demo \
 && mkdir -p /run/sshd /etc/ssh/hostkeys \
 && rm -f /etc/ssh/ssh_host_*

COPY sshd_config /etc/ssh/sshd_config
COPY entrypoint.sh seed.sh /opt/demo/
RUN chmod 0755 /opt/demo/*.sh

EXPOSE 22
VOLUME ["/etc/ssh/hostkeys"]
ENTRYPOINT ["/opt/demo/entrypoint.sh"]
