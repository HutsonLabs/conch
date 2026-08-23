> **Superseded by [peer-pairing-v2.md](peer-pairing-v2.md).** This document
> describes the SSH-bootstrapped design: pairing offered from a workspace's
> connection dialog, and SSH kept as the permanent fallback. Both are gone.
> Kept for the parts v2 did not change — the SAS derivation, the pinned-mTLS
> transport, and the keystone decision that peers forward whole dispatch
> frames.

# Encrypted LAN peer pairing + versioned remote RPC

Branch: `peer-pairing`. Worktree: `.claude/worktrees/peer-pairing`.

## Why this is smaller than it looks

Three pieces already exist and are the reason this is wiring, not new infrastructure.

1. **Discovery exists.** `workspace.rs` already advertises and browses
   `_termhut._tcp.local.` via `mdns-sd`, keeping a `Peer { name, ip, port, ws,
   last_seen }` map and exposing subscribe/unsubscribe commands.
2. **A command protocol exists.** `web/dispatch.rs` is a string-keyed router
   (`match cmd { "fs_list" => …, "pty_spawn" => … }`) over one WebSocket per
   client, already used by `hut web` browsers.
3. **Local/remote routing exists.** Every fs/process command already takes
   `conn: Option<SshConn>` — `None` means local, `Some` routes to russh.

`workspace.rs:18-31` also states the two defects we are fixing, in its own words:
transport is *"a plain WebSocket"*, and cross-machine auth expects you to
*"copy `~/.term.hut/web/token` between machines"*. Unencrypted, and no mutual
consent.

## The keystone decision

**Peer routing happens at the dispatch layer, not in the type system.**

The tempting refactor is `Conn::Local | Conn::Ssh | Conn::Peer`, which would
touch 30+ command signatures across `main.rs` and collide with everything.
Instead: when `dispatch()` sees `conn: {"kind":"peer","id":…}`, it forwards the
*entire invoke frame* to the paired daemon, which executes it with `conn: null`
— i.e. locally, on the machine that owns the files.

Consequences: every existing command (`fs_list`, `pty_spawn`, `sessions_list`,
`content_search`, `lsp_*`) gains peer support with no per-command work, and the
diff is one interception point instead of a repo-wide refactor.

## Trust model

- Each daemon holds a long-lived **device keypair**; the cert is self-signed and
  identity is the pinned SPKI fingerprint. No CA, no cloud.
- **SSH is the bootstrap channel and the permanent fallback.** Pairing is only
  offered on an anchor whose SSH connection currently succeeds. `ssh.rs` has
  already verified the host via `check_known_hosts` and authenticated via
  agent/key, so it is a pre-authenticated tunnel — good enough to exchange
  fingerprints, and it means we invent no new trust root.
- **Mutual approval via short authenticator string.** Both sides derive six
  words from a hash over *both* fingerprints plus a session nonce, display them,
  and each user clicks Approve. Identical strings on both screens; a MITM cannot
  make them match. This is what upgrades TOFU to verified.
- Steady state is **mTLS with both certs pinned**. The bearer token stays as a
  second factor but is no longer the only thing between a LAN attacker and a
  workspace.

## Why the SSH fallback is load-bearing beyond redundancy

The peer speaks our `dispatch` protocol, so a version-skewed daemon pair breaks
in ways SSH never would. Both sides exchange `{proto, build, caps[]}` on connect;
on mismatch we log once and silently degrade to the SSH path. That is what makes
upgrading two machines non-atomic — otherwise a `brew upgrade` on one box breaks
the fleet until the other catches up.

## Workstreams

Strict file ownership; `Cargo.toml` and `main.rs` are owned by the coordinator
so no worker touches them.

| # | Workstream | Owns |
|---|---|---|
| 1 | Device identity, mTLS, pairings store, SAS | `peer/mod.rs`, `peer/identity.rs`, `peer/tls.rs`, `peer/store.rs` |
| 2 | SSH bootstrap + version/capability handshake + degradation (#4) | `peer/bootstrap.rs`, `peer/caps.rs`, additive-only in `ssh.rs` |
| 3 | Dispatch peer-forwarding + mDNS TXT fingerprint | `web/dispatch.rs`, `web/mod.rs`, `workspace.rs` |
| 4 | UI: pairing wizard, SAS approval, peer status | `ui/src/peerPair.js` (new), `sshModal.js`, `settingsModal.js`, `anchors.js` |
| 5 | Integration, tests, docs | `ui/test/*`, `src-tauri/src/peer/tests.rs`, this doc |

## Non-goals

- No WAN/relay. LAN-only (mDNS scope) for this pass.
- No Anthropic Bridge API. Undocumented, `environment_secret`-gated, and its own
  analysis expects Anthropic to restrict third-party connections.
- No merge to `main` without review.
