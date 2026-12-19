# term.hut demo server

The SSH host that App Store **Beta App Review** signs in to. The iPhone app
does nothing without a server, so the review notes give the reviewer this
host's address, the user `demo` and its password. It's also useful for anyone
trying the app who has no server of their own.

What the reviewer gets: one unprivileged user (no sudo), a sample git project
at `~/projects/hello-hut` with an uncommitted change, and tmux, git, curl and
python3. The app uses the password once to install its own key, then signs in
with that key. conch-server is downloaded from GitHub on first connect, so the
host needs outbound HTTPS.

## Run

```sh
docker build -t termhut-demo-server docker/demo-server

# A fresh password of at least 12 characters, kept out of shell history and the image.
openssl rand -base64 18 > ~/.termhut-demo-password && chmod 600 ~/.termhut-demo-password

docker run -d --name termhut-demo --restart unless-stopped \
  -p 2222:22 \
  -v termhut-demo-hostkeys:/etc/ssh/hostkeys \
  -v ~/.termhut-demo-password:/run/secrets/demo-password:ro \
  -e DEMO_PASSWORD_FILE=/run/secrets/demo-password \
  --cap-drop ALL --cap-add CHOWN --cap-add SETUID --cap-add SETGID \
  --cap-add SYS_CHROOT --cap-add DAC_OVERRIDE --cap-add FOWNER \
  --cap-add KILL --cap-add AUDIT_WRITE \
  --pids-limit 256 --memory 512m --cpus 1 \
  termhut-demo-server

docker logs termhut-demo        # host key fingerprint, then every sign-in
```

To reach it from the internet, put it on a small VPS, or forward a port on
your router to it (pick a non-22 port). Don't run it on a machine that holds
anything else of value. The container is the whole blast radius.

## Locked down

- Only `demo` can sign in. There's no root login and no sudo, and an account
  gets 3 auth tries per connection.
- Forwarding is local-only and limited to the host's own loopback, which is
  what the app's port preview needs. There are no remote forwards, agent, X11,
  unix sockets or tunnels, so the host can't be used as a proxy.
- Host keys live in the `termhut-demo-hostkeys` volume, so rebuilding or
  restarting doesn't trip the app's changed-host-key refusal.
- To wipe what a reviewer did, run `docker rm -f termhut-demo` and run it
  again. The sample project is re-seeded on first start, and the host keys
  stay the same.

## Review notes (App Store Connect → TestFlight → Test Information)

> term.hut is a terminal for your own servers. To review it, add this demo server:
> tap **Add server**, host `<public host>`, port `<port>`, user `demo`. On first
> connect, confirm the host key (SHA256 fingerprint `<from docker logs>`). Then
> enter the password `<password>` once and tap **Install key and connect**.
> Open the `hello-hut` project to see the file tree, the editor, the git changes
> view and a terminal (try `python3 src/greet.py`).
