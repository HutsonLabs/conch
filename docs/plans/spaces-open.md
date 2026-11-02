# Open in term.hut (local)

**Open in term.hut** on a repository, file, issue or pull request opens the
term.hut app on the user's own computer. term.hut asks where to put the
repository, clones it there with Spaces as `origin` (or opens the checkout
already in that folder), and opens it. Nothing runs on the Spaces host:
there is no per-user container, no hosted term.hut and no workspace token.

Two repositories implement it: Spaces (`HutsonLabs/spaces`) and term.hut
(`HutsonLabs/term.hut`). This file is the contract between them. A copy
lives in Spaces at `docs/termhut-local.md`.

## Flow

1. The user clicks **Open in term.hut**. The SPA calls
   `POST /api/space/v1/termhut/launch`. Spaces checks the repository and
   mints a one-time ticket.
2. The response `url` is `termhut://clone?forge=<root_url>&ticket=<ticket>`.
   The SPA navigates to it and the OS hands it to term.hut.
3. term.hut makes sure `~/.ssh/id_ed25519` exists (it already has
   `ssh_keygen`), then calls `POST <forge>api/space/v1/termhut/redeem` with
   the ticket, the public key and the computer's name.
4. Spaces adds the key to the user's SSH keys (so clone, fetch and push over
   Spaces SSH work from this computer), uses up the ticket and returns the
   repository, the launch and the user.
5. term.hut shows one sheet saying where the clone goes (this computer or
   one of the user's SSH servers, and a folder there), defaults already
   chosen, before step 3: the key it sends is that place's. It clones into
   the folder, or opens the checkout already there, and opens it.

## Spaces

### Configuration (`[space.termhut]`)

| Key | Default | Meaning |
| --- | --- | --- |
| `ENABLED` | `true` | Show **Open in term.hut** and answer the endpoints below |
| `ALLOWED_USERS` | empty (everyone) | Logins, or `org:<name>`, allowed to launch |
| `TICKET_TTL` | `60s` | How long a ticket can be redeemed |
| `REPO_OPT_IN` | `false` | Only repositories with the `term-hut` topic or a `.spaces` file |

### Instance

`/api/space/v1/instance` carries `"termhut": {"enabled": true}`.

### Launch

`POST /api/space/v1/termhut/launch`, a signed-in browser session only.

```json
{"owner": "HutsonLabs", "repo": "spaces", "action": "open", "ref": "main", "path": "README.md", "line": 3, "index": 12}
```

- `action` is `open`, `edit_file` (needs `path`), `checkout_pr` (needs
  `index`, a pull request) or `work_on_issue` (needs `index`, an issue).
- `ref` defaults to the default branch; `line` needs `path`.
- Errors: `404` when disabled or the repository, ref, path, issue or pull
  request isn't there; `403 termhut_not_allowed`;
  `403 termhut_repo_not_enabled`; `422` with `field` for bad input.
- `200 {"url": "termhut://clone?forge=<percent-encoded ROOT_URL>&ticket=<t>", "expires_at": "<RFC 3339>"}`.

### Redeem

`POST /api/space/v1/termhut/redeem`, with no credentials (the ticket is the
credential). Like `/instance`, it is exempt from `REQUIRE_SIGNIN_VIEW`.

Request: `{"ticket": "...", "public_key": "ssh-ed25519 AAAA... comment", "device": "Hutson's MacBook"}`.
`public_key` and `device` are optional.

- Unknown, used or expired ticket: `404` `code: ticket_invalid`.
- A malformed `public_key`, or one that belongs to someone else: `422`
  `field: public_key`.
- Otherwise the ticket is used up and the answer is `200`:

```json
{
  "user":   {"id": 1, "login": "homelab", "full_name": "Homelab", "email": "..."},
  "repo":   {"owner": "HutsonLabs", "name": "spaces", "full_name": "HutsonLabs/spaces",
             "html_url": "https://spaces.hutson.cloud/HutsonLabs/spaces",
             "clone_url": "https://spaces.hutson.cloud/HutsonLabs/spaces.git",
             "ssh_url": "ssh://git@spaces.hutson.cloud:2222/HutsonLabs/spaces.git"},
  "launch": {"action": "open", "ref": "main", "path": null, "line": null, "fetch": null, "branch": null},
  "key":    {"id": 7, "fingerprint": "SHA256:...", "added": true},
  "forge":  {"name": "Spaces", "root_url": "https://spaces.hutson.cloud/",
             "api_url": "https://spaces.hutson.cloud/api/v1/"}
}
```

- `repo.ssh_url` is `null` when the server's SSH is off (`DISABLE_SSH`).
- `key` is `null` without `public_key`. `added` is false when the user
  already had that key. A new key is titled `term.hut (<device>)`, or
  `term.hut` without a device, with ` 2`, ` 3`, ... when taken.
- `launch.fetch` is `refs/pull/<n>/head` and `launch.branch` is `pr-<n>`
  for `checkout_pr`; `launch.ref` is the base for `work_on_issue`, and
  `launch.branch` is `issue-<n>`.

### SPA

**Open in term.hut** (a `btn` with the term.hut mark) appears when the user is
signed in and `instance.termhut.enabled` is true: in the repository sidebar,
the Code bar next to **Clone**, the empty-repository page, a file
(**Edit in term.hut**, `edit_file` at the viewed line), an issue
(`work_on_issue`) and a pull request (`checkout_pr`). A click posts the
launch and sets `location.href` to the returned `url`; the toast says
"Opening term.hut…". If the page still has focus after 2 s, the toast changes
to "term.hut didn't open. Is it installed?" with a link to the term.hut
releases.

## term.hut

- **Deep link.** `tauri-plugin-deep-link`, scheme `termhut`, as today.
- **Link.** `termhut://clone?forge=<url>&ticket=<t>`. `forge` must be
  `https`, or `http` to `localhost`/`127.0.0.1` for development; anything
  else is dropped with a toast.
- **Sheet.** One sheet, "Open from Spaces": "Clone from <host> onto
  <place> in <folder>" with **Change…** and one button, **Clone**. The
  place is this computer ("This Mac"; only where there is one, never the
  iPad) or any saved SSH server: the one this forge's last clone went to,
  else the active project's, else the only server. The folder is the last
  one used for this forge on that place, else `~/code` (on a server, the
  first of the usual checkout roots its home has). **Change…** lists the
  places and the folder: the native picker on this computer, a typed path
  (`~` is its home) on a server. The repository isn't named yet: the
  ticket is redeemed only after the place is chosen, because the key sent
  is the place's. The first link from a forge folds the trust question in
  ("term.hut will add <place>'s key to your account at <host>.") and the
  button reads **Trust & Clone**. Trusted forges are remembered.
- **Progress.** The sheet becomes "Opening HutsonLabs/spaces from Spaces",
  with steps: Setting up your key, Choosing a folder (the sheet's choice,
  confirmed), Cloning, Opening. A failed step shows the server's message
  and Retry; Retry after the redeem never redeems again.
- **Key.** This computer: without `~/.ssh/id_ed25519.pub`, run the existing
  `ssh_keygen`, and send that public key and the computer name as `device`.
  A server: make `~/.ssh/id_ed25519` there if missing (`ssh-keygen -t
  ed25519 -N ''`), and send its public key and the server's host name.
- **Folder.** The repository goes in `<folder>/<name>`, unless the folder
  itself is a checkout of this repository. A server's folder is made if
  missing.
- **Clone.** On the chosen place: this computer, or the server over the
  app's own SSH connection to it (every argument shell-quoted). Use `repo.ssh_url` when it is
  set and a key was sent, else `repo.clone_url`. If the target has no `.git`,
  `git clone <url> <target>` with
  `GIT_SSH_COMMAND="ssh -o StrictHostKeyChecking=accept-new"`, so `origin`
  is the Spaces repository. If it has a `.git` whose `origin` is this
  repository (either URL), open it as it is; a different `origin` is an error
  ("<target> is a checkout of another repository"). Set `user.name` and
  `user.email` in the clone's config from `user` when the global config
  has none.
- **Launch.** `open` and `edit_file`: if the tree is clean,
  `git fetch origin && git checkout <ref>`; open `path` at `line` for
  `edit_file`. `checkout_pr`: `git fetch origin <fetch>:<branch>` and check
  it out when clean. `work_on_issue`: `git checkout -b <branch>
  origin/<ref>` when clean and the branch doesn't exist, else check it out.
  A dirty tree is left alone and opened with a toast.
- **Open.** Open the folder locally, as File › Open does, or as a project
  on the server, as "Add a project on <server>" does.
