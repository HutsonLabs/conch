# Workstream 4 (UI) — what the frontend needs from the backend

The pairing UI is written against the five commands in the workstream brief.
This file records the assumptions it had to make on top of them, and the gaps
it can't close from the frontend. Nothing here blocks the UI shipping — every
item degrades to "no peer chrome" rather than to a broken screen.

## Coded against, verbatim

| Command | Args | Result the UI reads |
|---|---|---|
| `peer_can_pair` | `{ anchorId }` | truthy ⇒ gate opens. Anything else, including a rejected promise, blocks. |
| `peer_probe` | `{ anchorId }` | `{ fingerprint, port, version, hostname }` — all four optional to the UI; each is shown only if present. |
| `peer_begin` | `{ anchorId }` | `{ offerId, sas: [6 strings], localFingerprint, remoteFingerprint, remoteHostname }` |
| `peer_confirm` | `{ offerId, approved }` | `{ paired }`. Approved + `paired: false` renders as "the other machine did not complete", not as an error. |
| `peer_list` | none | `[{ id, displayName, fingerprint, pairedAt, lastSeen, online, degraded }]` |
| `peer_unpair` | `{ id }` | result ignored; a rejection is toasted. |

## Assumptions the UI is making

1. **`peer_can_pair` is cheap and safe to call twice.** It is asked once by the
   SSH modal (to decide whether the pairing button exists at all) and again by
   the wizard when it opens. The second call is deliberate — the button may be
   minutes old by the time it is clicked — so it must not itself start a
   connection or mutate anything.
2. **`peer_confirm({ approved: false })` is idempotent and always safe.** The
   wizard sends it on Escape, on a backdrop click, and on the reject button,
   because an offer left open holds a prompt on the other machine's screen. It
   may also arrive for an `offerId` the daemon has already expired.
3. **`sas` is exactly six short words.** The layout is a 3×2 grid at ~20px; it
   won't break with five or seven, but it stops looking like the thing the user
   was told to compare. Words should be lowercase ASCII and short enough not to
   wrap.
4. **`lastSeen` / `pairedAt` timestamps.** The settings list tolerates epoch
   seconds, epoch milliseconds, or an ISO-8601 string, because the format wasn't
   in the contract. Please pick one and say which — the tolerance is a guess,
   and a wrong-by-1000 reading renders as "2d ago" for something last seen a
   minute back, which reads as a dead pairing.
5. **`degraded` means "running over the SSH fallback because of a version or
   capability mismatch".** That is what both the badge tooltip and the settings
   hint tell the user, including "update the other machine". If `degraded` ever
   comes to mean anything else, this copy is wrong and has to change with it.

## Gaps — things the UI cannot do without backend support

1. **`peer://changed` event.** `anchors.js` subscribes to it and re-runs
   `peer_list` whenever it fires. Without it, chips only refresh at launch: a
   workstation that goes offline, degrades, or is unpaired from another client
   keeps its stale marker for the life of the window. Please emit it on pair,
   unpair, online/offline transitions, and on falling back to SSH.

2. **`peer_confirm` should return the peer id.** It currently answers
   `{ paired }` only, which does not say *which* pairing was created. To bind
   the new peer to the workspace it was paired from, the UI re-fetches
   `peer_list` and matches on `remoteFingerprint` from `peer_begin`. That works,
   but it is a second round trip and it breaks if `peer_list.fingerprint` is
   formatted differently from `peer_begin.remoteFingerprint` (e.g. one
   `SHA256:`-prefixed and one raw). Either return `{ paired, id }`, or guarantee
   the two fingerprint strings are byte-identical.

3. **`anchors.json` gains a `peerId` field.** After a successful pair the UI
   patches the anchor with `peerId: <peer id>` through the existing
   `anchors_apply` `patch` op, and clears it on unpair. It is what makes a
   workspace render as `peer` rather than `ssh`. The backend must preserve
   unknown/new anchor fields through the apply-and-broadcast path (if it
   round-trips a typed struct, `peerId` needs adding to it), and it is also the
   natural place for dispatch-layer routing to read which peer a workspace may
   be forwarded to.

4. **No "pair" entry point exists outside a verified SSH connection**, by
   design. The only two ways in are the SSH modal's success state and the
   workspace chip's "Connection & pairing…" context item, which reopens that
   same modal over an existing anchor. If a future surface needs one (a
   discovered-peer notification, say), it must still run through
   `peer_can_pair` — the wizard has no bypass and will not grow one.
