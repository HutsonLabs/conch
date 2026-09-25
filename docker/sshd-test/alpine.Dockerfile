# sshd test host, Alpine flavour: the musl/busybox remote. Same contract as
# debian.Dockerfile — see that file and scripts/sshd-fixture.sh — but with
# busybox's `wget`, `grep`, `find` and `sh`, which is exactly the userland the
# legacy remote commands and the hut-server installer must survive.
# bash is installed only because entrypoint.sh is shared with the Debian image;
# the login shell stays busybox ash.
FROM alpine:3.20

RUN apk add --no-cache openssh-server git curl ca-certificates iptables procps tmux bash \
 && adduser -D -u 1000 -h /home/hut -s /bin/sh hut \
 && mkdir -p /run/sshd

COPY sshd_config /etc/ssh/sshd_config
COPY entrypoint.sh seed-repo.sh /opt/fixture/
RUN chmod 0755 /opt/fixture/*.sh

EXPOSE 22
ENTRYPOINT ["/opt/fixture/entrypoint.sh"]
