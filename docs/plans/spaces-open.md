# Open in term.hut (desktop)

On a repository page, **Open in term.hut** (to the right of **Upload files**)
opens the term.hut desktop app, which connects to the user's *space* (a
per-user container that Spaces starts) like any remote server, sets up SSH
keys if needed, clones the repository there and opens it. In term.hut the
space shows the Spaces mark instead of the server icon.

Two repositories implement it: Spaces (`HutsonLabs/spaces`, branch
`termhut-desktop`) and term.hut (`HutsonLabs/term.hut`, branch
`spaces-open`). This file is the contract between them. A copy lives in
term.hut at `docs/plans/spaces-open.md`.

## Flow

1. The user clicks **Open in term.hut**. The SPA calls
   `POST /api/space/v1/termhut/launch` with `"client": "desktop"`. Spaces
   starts the space if needed (the existing `START_COMMAND`) and mints a
   one-time ticket.
2. The response `url` is `termhut://open?forge=<root_url>&ticket=<ticket>`.
   The SPA navigates to it and the OS hands it to term.hut.
3. term.hut makes sure `~/.ssh/id_ed25519` exists (it already has
   `ssh_keygen`), then calls `POST <forge>api/space/v1/termhut/desktop/redeem`
   with the ticket and the public key. While the space is starting, the answer
   is `202` and term.hut retries.
4. Spaces adds the key to the user's SSH keys (so `git push` over Spaces SSH
   works from the Mac too), rewrites the space's `authorized_keys`, and returns
   the space's SSH address, its host key and the launch.
5. term.hut pins the host key in `~/.ssh/known_hosts`, saves the space as a
   server of kind `space`, connects (hut-server installs as for any server),
   clones into `workdir` if it isn't there, and opens the folder (and the file
   at `path:line` for `edit_file`).

## Spaces

### Configuration (`[space.termhut]`)

| Key | Default | Meaning |
| --- | --- | --- |
| `SSH_HOST` | host of `ROOT_URL` | Host term.hut connects to |
| `SSH_PORT_BASE` | `0` | A user's space listens on `SSH_PORT_BASE + user id`. `0` turns desktop launches off |
| `SSH_USER` | `space` | Login inside the container |

New placeholders for `START_COMMAND`, `STOP_COMMAND` and `STATUS_COMMAND`,
next to `{user}`, `{uid}` and `{secret_file}`:

- `{ssh_port}`: `SSH_PORT_BASE + uid`.
- `{space_dir}`: `<APP_DATA_PATH>/termhut/space/<uid>`, which the container
  mounts read-only at `/etc/space`. Spaces keeps these files there:
  - `authorized_keys`: every SSH key of the user, one per line, rewritten on
    start and whenever the user adds or deletes a key (including through
    desktop redeem). Written in place, mode 0644.
  - `ssh_host_ed25519_key` and `.pub`: the space's host key, generated once
    and kept across stops, so term.hut can pin it.
  - `gitconfig`: `user.name`, `user.email`, and
    `credential.helper = store --file /etc/space/git-credentials`.
  - `git-credentials`: `https://<login>:<workspace token>@<host>`, written on
    start (the token `start` already creates) and removed on stop. Mode 0600.

### Instance

`termhut` in `/api/space/v1/instance` gains `"desktop": true` when term.hut is
enabled and `SSH_PORT_BASE` is set.

### Launch

`POST /api/space/v1/termhut/launch` accepts `"client": "web" | "desktop"`
(default `web`, which keeps today's behaviour). With `desktop`:

- `422` `code: termhut_desktop_unavailable` when `SSH_PORT_BASE` is 0.
- The ticket stores `client: "desktop"`. Web redemption refuses desktop
  tickets and desktop redemption refuses web tickets (`404 ticket_invalid`).
- `url` is `termhut://open?forge=<percent-encoded ROOT_URL>&ticket=<ticket>`.
  Status codes, `expires_at` and `workspace` are unchanged.

### Desktop redeem

`POST /api/space/v1/termhut/desktop/redeem`, with no credentials (the ticket
is the credential). Like `/instance`, it is exempt from `REQUIRE_SIGNIN_VIEW`.

Request: `{"ticket": "...", "public_key": "ssh-ed25519 AAAA... comment", "device": "Hutson's MacBook"}`.
`public_key` and `device` are optional.

- Unknown, used, expired or web ticket: `404` `code: ticket_invalid`.
- Space still starting: `202 {"state": "starting"}`. The ticket is not used
  up; its TTL starts when the space is running, as today.
- Space failed or stopped: `409` `code: termhut_space_unavailable` with
  `last_error`.
- A malformed `public_key`: `422` `field: public_key`.
- Otherwise the ticket is used up and the answer is `200`:

```json
{
  "user":   {"id": 1, "login": "homelab", "full_name": "", "email": "..."},
  "launch": {"action": "open", "clone_url": "https://spaces.hutson.cloud/HutsonLabs/spaces.git",
             "ref": "main", "path": null, "line": null, "fetch": null, "worktree": null, "cmd": null},
  "space":  {"name": "homelab's space", "host": "spaces.hutson.cloud", "port": 22001, "user": "space",
             "host_key": "ssh-ed25519 AAAA...", "workdir": "~/code/HutsonLabs/spaces"},
  "key":    {"id": 7, "fingerprint": "SHA256:...", "added": true},
  "forge":  {"name": "Spaces", "root_url": "https://spaces.hutson.cloud/",
             "api_url": "https://spaces.hutson.cloud/api/v1/",
             "icon_url": "https://spaces.hutson.cloud/assets/logo.svg"}
}
```

`key` is `null` without `public_key`. `added` is false when the user already
had a key with that fingerprint. A new key is titled `term.hut (<device>)`, or
`term.hut` without a device.

### SPA

On the repository home and the empty-repository page, **Open in term.hut** (a
`btn` with the Spaces mark) sits to the right of **Upload files**. It appears
when the user is signed in and `instance.termhut.desktop` is true. A click
posts the launch with `client: "desktop"` (ref = the ref being browsed) and
sets `location.href` to the returned `url`. The toast says "Opening
term.hut…". If the page still has focus after 2 s, the toast changes to
"term.hut didn't open. Is it installed?" with a link to the term.hut releases.
Errors use the existing toast.

### The space container

`docker/space/Dockerfile` is Alpine with `openssh`, `git`, `tmux`, `curl`,
`bash` and `ca-certificates`, and a user `space` (uid 1000, home
`/home/space`). Its entrypoint copies `/etc/space/ssh_host_ed25519_key` into
place and runs `sshd -D -e` on port 22 with:

- `AuthorizedKeysFile /etc/space/authorized_keys`
- `PasswordAuthentication no`
- `PermitRootLogin no`
- `AllowTcpForwarding yes` (hut-server tunnels its socket)
- `GIT_CONFIG_GLOBAL=/etc/space/gitconfig`, set for the `space` user

`scripts/space-workspace.sh start|stop|status <login> <uid> <ssh_port>
<space_dir>` drives the Docker Engine API over `/var/run/docker.sock` with
`curl` (no docker CLI in the server image):

- Container `space-<login>`, image `${SPACE_IMAGE:-spaces-space:latest}`.
- Named volume `space-home-<login>` at `/home/space`.
- `<space_dir>` mapped through `HOST_DATA_PATH`: the server's `/data` prefix
  is replaced, because the bind is resolved on the host.
- Published `<ssh_port>:22`.
- `status` prints `running` or `stopped`.

Wire it with `START_COMMAND = /usr/local/bin/space-workspace.sh start {user}
{uid} {ssh_port} {space_dir}`, and the same for stop and status.

## term.hut

- **Deep link.** `tauri-plugin-deep-link` with scheme `termhut`, registered
  in `tauri.conf.json` so macOS gets `CFBundleURLTypes`. `single-instance`
  gets the `deep-link` feature so a second launch forwards the URL. Handle
  both cold start (`get_current`) and `on_open_url`.
- **Link.** `termhut://open?forge=<url>&ticket=<t>`. `forge` must be `https`,
  or `http` to `localhost`/`127.0.0.1` for development. Anything else is
  dropped with a toast. The first link from a forge asks once: "Open
  repositories from Spaces at <host>?" (Open / Cancel). Trusted forges are
  remembered with the servers.
- **Progress.** One small panel, "Opening HutsonLabs/spaces from Spaces", with
  steps: Setting up your key, Starting your space, Connecting, Cloning,
  Opening. A failed step shows the server's message and Retry. A 409 shows
  `last_error`.
- **Key.** Without `~/.ssh/id_ed25519.pub`, run the existing `ssh_keygen`.
  Send that public key and the computer name as `device`.
- **Redeem.** In Rust, retry `202` every 2 s for up to 3 minutes.
- **Host key.** Add `[host]:port <host_key>` to `~/.ssh/known_hosts` unless
  it's already there, using the existing known_hosts code, so the connect
  doesn't prompt. A different key already pinned for that address is an
  error ("the space's host key changed"), not a silent replace.
- **Server record.** The saved server gains optional `kind: "space"`,
  `forge` (root URL), `label` (`space.name`) and `icon_url`. Upsert by
  host + port + user. `SshConn` (the pool key) stays as it is.
- **Open.** Connect, `ssh_realpath(workdir)`. If there's no `.git` there,
  `git clone <clone_url> <workdir>` (create parent directories). If the tree
  is clean and `ref` is given, `git fetch origin && git checkout <ref>`; if
  it's dirty, leave it alone. Then `anchorRemote(conn, path)`, and for
  `edit_file` open `path` at `line`. Other actions open the repository.
- **Icon.** For servers with `kind: "space"`, `serverMark()` draws the
  Spaces mark (the three-face Reuleaux triangle from Spaces'
  `web/assets/logo.svg`, built in, not fetched) with the same status badge,
  in the titlebar, server menu and folder picker. The titlebar shows `label`
  instead of the host.
