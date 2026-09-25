# sshd test host, Debian flavour: the glibc/GNU-userland remote that the
# hut-server conformance suite and install tests run against (see
# docs/plans/remote-server.md, T0.2). Built and run by scripts/sshd-fixture.sh;
# nothing here is secret — the login key is generated on the test machine at
# fixture start and handed in through HUT_FIXTURE_PUBKEY, and the host keys
# are minted fresh on every container start.
#
# curl, wget, git, tmux and iptables are all present so that every "tool is
# missing" case is a runtime switch (entrypoint.sh) rather than another image.
FROM debian:bookworm-slim

RUN apt-get update -qq \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      openssh-server git curl wget ca-certificates iptables procps tmux gzip coreutils \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --uid 1000 --create-home --home-dir /home/hut --shell /bin/bash hut \
 && mkdir -p /run/sshd

COPY sshd_config /etc/ssh/sshd_config
COPY entrypoint.sh seed-repo.sh /opt/fixture/
RUN chmod 0755 /opt/fixture/*.sh

EXPOSE 22
ENTRYPOINT ["/opt/fixture/entrypoint.sh"]
