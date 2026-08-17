# Workstream 2 → coordinator / other workstreams

Workstream 2 owns `src-tauri/src/peer/bootstrap.rs`, `src-tauri/src/peer/caps.rs`,
and additive-only changes in `src-tauri/src/ssh.rs`. Everything below is in a
file we do not own.

## 1. `peer/mod.rs` (workstream 1) — declare our two modules

```rust
pub mod bootstrap;
pub mod caps;
```

Blocking: until this lands, `bootstrap.rs` and `caps.rs` are not compiled by
`cargo check` at all, and `ssh.rs::is_live` / `quote_arg` sit behind
`#[allow(dead_code)]`. Both files are verified out-of-tree meanwhile (see
"Testing").

## 2. `peer/route.rs` — one-line fix for the `Degradation` shape

`route.rs:140` constructs `Degradation::SshFallback` as a unit variant. Per the
plan the variant carries its cause, so a status surface can say *why* a peer
link is a tunnel today:

```rust
// route.rs:135-146
.insert(peer_id.to_string(), Degradation::SshFallback { reason: why.clone() })
```

Two things in `caps.rs` that may let `route.rs` shrink:

- `caps::log_once(fingerprint, &degradation)` already does the log-once
  bookkeeping (keyed by peer + reason, so a *different* cause on the same peer
  still gets said once).
- `Mismatch::reason()` produces the user-facing sentence — better than
  `format!("capability handshake failed ({d:?})")` at `route.rs:192`, which
  prints a Debug struct.

## 3. `main.rs` / `Cargo.toml` (coordinator) — nothing required

No new `#[tauri::command]`s and no new dependencies. Pairing is driven by
workstream 4's UI through whatever command surface workstream 1 exposes; if
those commands should live in `bootstrap.rs` instead, say so and we will add
them.

## 4. Remote CLI contract (whoever implements `hut peer …` in `cli.rs`)

Each replies with **one line** of JSON on stdout (we take the last non-empty
line, so shell banners are tolerated, but multi-line JSON is not).

| Command | Input | Output |
|---|---|---|
| `hut peer identity --json` | — | `{"fingerprint":…,"port":<u16>,"version":"26.8.38","hostname":…}` |
| `hut peer offer --json '<json>'` | `{"proto":1,"build":…,"caps":[…],"fingerprint":<ours>,"nonce":<hex>}` | `{"proto":1,"build":…,"caps":[…],"fingerprint":<theirs>,"nonce":<echo>}` |
| `hut peer approve --json '<json>'` | `{"nonce":<hex>,"fingerprint":<ours>,"approved":<bool>}` | `{"ok":true}` or `{"ok":false,"error":…}` |

- `offer` records a pending offer keyed by nonce and shows its SAS
  (`peer::sas_words(ours, theirs, nonce)`) to the remote user. It must echo the
  nonce verbatim, and its `fingerprint` must match what `identity` reported —
  we refuse the pairing on either mismatch.
- `approve` with `approved:false` is a decline: drop the pending offer. We
  treat its failure as non-fatal, since the offer expires anyway.
- On `approve` with `approved:true` the remote writes its own
  `PairingStore` entry; we write ours only after it reports `ok`.
- `port` must be non-zero. A daemon with no peer listener cannot be paired
  with, only fallen back to.
- We invoke all three with
  `PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"` prefixed,
  because a non-interactive `ssh host cmd` gets no login shell.

`MIN_REMOTE_BUILD` in `bootstrap.rs` is `26.8.38` — bump it if these
subcommands first ship in a different release.

## 5. Workstream 1 API we consume (already matches as of this writing)

```rust
crate::peer::DeviceIdentity::fingerprint(&self) -> &str
crate::peer::new_session_nonce() -> Result<String, String>
crate::peer::sas_words(&str, &str, &str) -> Vec<String>   // order-independent
crate::peer::normalize_fingerprint(&str) -> String
crate::peer::PairingStore::load() -> Result<Self, String>
crate::peer::PairingStore::add(&self, Pairing) -> Result<(), String>
crate::peer::Pairing::new(display_name, fingerprint, ssh_anchor_id)
```

`exchange()` takes an `ssh_anchor_id: Option<String>` purely so `Pairing::new`
can record which SSH link the pairing falls back to.

## Testing

`cargo test` in-tree does not reach these files until request 1 lands. They are
verified by compiling the real `peer/*.rs` against a stub for the one `ssh.rs`
surface they use:

```
/tmp/ws2check/   # cargo project; src/lib.rs stubs `ssh` + `cli`, #[path]s peer/
/tmp/ws2peer/    # symlinks to the real peer/*.rs + a mod.rs with the two extra
                 # `pub mod` lines request 1 asks for
```

20 workstream-2 tests pass (13 bootstrap, 7 caps). Delete both temp trees once
request 1 lands and `cargo test` picks the modules up directly.
