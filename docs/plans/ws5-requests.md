# Workstream 5 (command surface) — decisions, and what it needs from others

Workstream 5 owns `src-tauri/src/peer/commands.rs`, the `hut peer …`
subcommands in `cli.rs`, and the `generate_handler!` entry in `main.rs`.
Everything below is either a contract decision the other workstreams have to
know about, or a change in a file we do not own.

## 1. Decided: timestamps are Unix **seconds**

`peer_list` returns `pairedAt` / `lastSeen` as integer Unix seconds — the unit
`store.rs` already persists (`Pairing.paired_at: u64`), so nothing converts and
there is one representation on disk, on the wire, and in the UI.

`settingsModal.js::lastSeenLabel` already reads this correctly (it multiplies a
number below `1e11` by 1000). **One line needs fixing** in the same file:

```js
// settingsModal.js:515 — pairedAt is seconds, so Date() reads it as 1970
(p.pairedAt ? `\nPaired ${new Date(p.pairedAt * 1000).toLocaleString()}` : "")
```

## 2. Decided: `peer_confirm` returns `{ paired, id }`

Per ws4 request 2. `id` is read back out of the `PairingStore` after the
pairing is written, so it is the same string `peer_list` reports and the same
one `conn: {"kind":"peer","id":…}` resolves against — not a second derivation
that could drift. `id` is `null` on a decline or a non-completion.

`peer_begin.remoteFingerprint` and `peer_list.fingerprint` are also
byte-identical (both are `Pairing::new`'s normalised lowercase hex), so
`anchors.js::bindAnchorPeer` keeps working either way.

## 3. `peer://changed` is emitted

Via `web::emit_all`, so serve-web browsers get it on the same footing as the
GUI webview. Payload is the `peer_list` array itself (the UI ignores it and
re-fetches; it is there so a future consumer need not).

Fired on: pair (`peer_confirm`), unpair (`peer_unpair`), and any change to a
peer's `online` / `degraded` state, which a poller in `commands.rs` detects
within 10s and emits only on an actual diff. The poller starts lazily on the
first `peer_list` call.

**Optional improvement for workstream 3:** `route.rs::degrade()` and the mDNS
expiry path both know the instant a peer's state changes.
`crate::peer::commands::announce_change(&app)` is public for exactly that — one
call from either site makes the chip update immediately instead of within the
poll interval. Not required; the poll is the safety net either way.

## 4. `anchors.rs` needed **no** change for `peerId`

Checked rather than assumed: `apply_ops` treats an anchor as an opaque
`serde_json::Value`, `upsert` stores the object verbatim and `patch` copies
arbitrary keys (`a[k] = v.clone()`). Nothing in the backend types the anchor
schema, so `peerId` round-trips through apply-and-broadcast and through
`anchors.json` untouched. ws4 request 3 is satisfied as-is.

## 5. For the coordinator: the version gate

`bootstrap.rs::MIN_REMOTE_BUILD` is `26.8.38`; `Cargo.toml` is currently
`26.8.37`. `hut peer identity` reports `env!("CARGO_PKG_VERSION")`, so until
the version is bumped **every pairing attempt is refused as too old**, even
between two machines running this branch. Either these subcommands first ship
in 26.8.38, or `MIN_REMOTE_BUILD` moves. We own neither file.

## 6. Known gap: the responder has no approval UI

The CLI contract in ws2-requests.md §4 has the *initiator* drive both sides:
`hut peer offer` records the offer and `hut peer approve` commits it, both
invoked over SSH. The responder's consent is therefore the SSH access itself
plus the SAS, and its user's only view of the six words is the stderr line
`hut peer offer` prints — which nobody sees when it runs under `ssh host cmd`.

Closing this needs a surface we do not own: `hut peer offer` runs in a
short-lived process, so the daemon would have to watch
`~/.term.hut/peer/offers.json` (the pending-offer table is a file precisely
because the two ends are different processes) and raise a dialog, and
`hut peer approve` would have to block on that answer. That is a design change
to §4, not an implementation detail — flagging it rather than inventing it.

## 7. `port: 0` is real

`hut peer identity` TCP-probes `127.0.0.1:web::PEER_PORT` and reports `0` when
nothing answers, rather than echoing the constant. A daemon with no listener is
contracted to be unpairable, and asserting a port that is not open only moves
the failure to a mid-pairing timeout.
