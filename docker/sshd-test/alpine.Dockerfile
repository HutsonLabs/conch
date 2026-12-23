# sshd test host, Alpine flavour: the musl/busybox remote. Same contract as
# debian.Dockerfile — see that file and scripts/sshd-fixture.sh — but with
# busybox's `wget`, `grep`, `find` and `sh`, which is exactly the userland the
# legacy remote commands and the conch-server installer must survive.
# bash is installed only because entrypoint.sh is shared with the Debian image;
# the login shell stays busybox ash. python3 runs the stub language server, as
# on Debian, and iproute2 gives the chaos and perf suites `tc netem`.
FROM alpine:3.20

RUN apk add --no-cache openssh-server git curl ca-certificates iptables iproute2 procps tmux bash python3 \
 && adduser -D -u 1000 -h /home/hut -s /bin/sh hut \
 && mkdir -p /run/sshd

COPY sshd_config /etc/ssh/sshd_config
COPY entrypoint.sh seed-repo.sh /opt/fixture/
COPY stub-lsp.py /usr/local/bin/hut-stub-lsp
COPY stub-th.sh /usr/local/bin/th
COPY stub-conch.sh /usr/local/bin/conch
RUN chmod 0755 /opt/fixture/*.sh /usr/local/bin/hut-stub-lsp /usr/local/bin/th /usr/local/bin/conch

EXPOSE 22
ENTRYPOINT ["/opt/fixture/entrypoint.sh"]
