# Peer pairing, v2: devices, not workspaces

## What changed

v1 made pairing a *property of an SSH workspace*: you could only pair from a
workspace's connection dialog, the pairing remembered the SSH anchor it was
bootstrapped over, and every peer failure silently re-routed the command back
over SSH. That inverted the feature. Pairing is between **devices**, and the
whole point is to run commands on the other device *without* SSH.

v2, stated as requirements:

1. **Pairing is device-to-device.** No workspace in hand, no anchor recorded.
2. **SSH is not the bootstrap.** The first exchange happens on the LAN.
3. **SSH is not a fallback.** A peer that cannot be reached is offline. It does
   not quietly become an SSH session.
4. **Paired devices appear on their own**, in a device list, each carrying a
   `remote` chip — you do not add them per workspace.
5. **Workspaces come from the device.** Browse the paired device's filesystem,
   add a directory, and it opens as a workspace whose commands execute there.
6. **LAN, VPN and Tailscale.** Discovery is mDNS on the local subnet; a device
   reachable only over a VPN/tailnet is added by address instead. Nothing in
   the trust model depends on which of those carried the packets.

## Trust model

The v1 argument for SSH was that pairing needs a pre-authenticated channel to
carry two fingerprints. That argument is wrong, and the code already contains
the reason it is wrong: the **short authenticator string**. Six words derived
from *both* fingerprints plus a session nonce, compared by a human on two
screens, is itself the authentication. It does not need a secure channel to ride
on — it needs a channel whose endpoints are bound into the words, which is
exactly what makes a machine-in-the-middle show up as a mismatch.

So v2 pairs over a plain TLS connection with **no pinning in either direction**,
and derives the SAS from the SPKI fingerprints *observed on that TLS session* —
never from anything either side types into a JSON field. An attacker who
terminates the connection presents their own key to at least one side, which
moves that side's words. The users compare, see a mismatch, and decline.

Two further constraints keep this from being a standing invitation:

* **The responder must arm.** The pairing listener does not exist until a user
  opens the pairing pane and asks for it, and it goes away on close, on pair,
  or after `ARM_TTL`. An un-armed device cannot be made to show a pairing
  prompt by anything on the network.
* **Both sides approve.** Mutual approval, each on its own screen, over the
  same nonce. Either side declining ends it, and an offer is consumed by the
  first answer of any kind.

## Transport after pairing (unchanged, and now the only path)

`peer/route.rs` already forwards whole dispatch frames over pinned mTLS, which
is what "emulate commands on the remote device" means in this codebase: the
peer runs the frame through its own `dispatch()` with `conn: null`, so every
command gains peer support with no per-command work. That stays. What goes is
the degradation path: `Degradation::SshFallback` becomes `Unavailable`, and the
callers that used to rewrite a degraded frame onto an SSH connection
(`web/dispatch.rs`, `fleet.rs`, `new_agent.rs`) now report the device as
offline or version-skewed. Upgrading two machines is no longer non-atomic — a
proto mismatch is an error with a fix, not a silent downgrade to a different
security model.

SSH workspaces remain a feature in their own right. They are simply no longer
entangled with pairing in either direction.

## Discovery

`workspace.rs` already advertises `_termhut._tcp.local.` with the device
fingerprint (`fp`) and RPC port (`peerport`) in TXT, and keeps a live map of
what it has seen. `peer_discovered` filters that map down to devices that are
neither this machine nor already paired, which is what the pane lists.

The armed window is deliberately *not* advertised. A device could publish "I am
accepting pairing" in TXT so the other side's list could grey out the ones that
are not ready — but that broadcasts, to the whole subnet, the one moment when a
machine is most worth talking to. Dialing an unarmed device costs a refused
connection and a clear sentence ("not accepting pairing right now"), which is a
better trade than telling everyone when the window is open.

For a tailnet or VPN, where multicast does not travel, the same handshake is
reached by typing the address. The trust model is identical because it never
depended on discovery being trustworthy — an mDNS TXT record is unauthenticated,
so a discovered address is exactly as much of a claim as a typed one, and the
words settle it either way.

## The GUI's dispatch bridge

One thing had to change outside the pairing code. `web::dispatch` is where a
`conn: {kind:"peer"}` frame is intercepted and forwarded — but `invoke` in a
Tauri webview calls a registered command *directly*, skipping dispatch entirely.
So peer routing worked from a `hut web` browser client and nowhere else, and
every command taking a `conn` would have tried to read a peer conn as an
`SshConn`. `peer_invoke` (main.rs) is a one-command bridge, and ui/src/tauri.js
routes exactly the peer-shaped calls through it. That is what makes a workspace
whose `connection` is a pairing actually run its file tree, terminals, git and
search on the other machine.

## Syncing the workspace list

Two paired devices show each other's workspaces. The rule is one owner per
folder: a device publishes only the folders that are *local to it*, and the
other side stores those as ordinary anchors whose `connection` is the pairing,
stamped `origin: <peerId>`. Opening one runs its tree, terminals, git and
search over there, because that is what a peer connection already means.

What does not cross, and why:

* **Its SSH workspaces.** They name a host this machine may have no route to.
  A mirrored one would be a chip that cannot open.
* **Its own mirrors.** Somebody else's news, twice removed. Excluded for free,
  since a mirror has a connection and only local folders are published — which
  is also what makes the whole thing loop-free.
* **Its worktree children.** Re-derived here from the repo.

Reconciliation is by path: anchor ids are minted per-document and mean nothing
in another one. A folder the owner stops listing loses its mirror; unpairing
drops every mirror from that device, while workspaces the user opened there by
hand stay, because deleting those would turn "I revoked a key" into "I lost my
workspaces". The rules are pure and live in `anchorsSync.mirrorOps`.

Adding a folder on a paired device from here creates it in *that device's*
list and lets it arrive back as a mirror, rather than minting a peer anchor
only this machine knows about. Same act as walking over and adding it there, so
the two lists cannot disagree about a folder they can both open.

Delivery is a push plus a poll. The push is the owner's own `anchors://changed`
crossing the link; the poll (every 30s, and at launch) is the backstop, because
a device only pushes to peers that currently hold a connection to it and a
connection is only opened when something is forwarded. A failed poll changes
nothing: a device that is asleep is the ordinary case, and dropping its
workspaces would make an offline laptop look like an unpaired one.

### The event relay is a security boundary

Making the push work meant looking at how peer events reach the local bus, and
finding that they all did, verbatim. An event bus is a machine describing
*itself*, and most of those sentences are false when repeated by someone else —
sharpest for `anchors://changed`, which carries a whole workspace document that
the frontend's adopter keys on rev+epoch. A live peer connection could
therefore have replaced the user's workspace list with the peer's.

`peer::route::relay_target` is now an allowlist, because a denylist means every
event added later leaks by default. Four families cross verbatim — `pty://`,
`lsp://`, `fs://`, `git://` — all keyed by an id or path the *asking* side
minted, so a foreign one is ignored rather than misread. `anchors://changed`
crosses re-labelled as `peer://anchors` and tagged with the device it describes,
which is what keeps it from being mistaken for our own. Everything else stops.
