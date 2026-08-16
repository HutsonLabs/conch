# Workstream 1 — requests for the coordinator

## Required in `main.rs`

Add the module declaration (alphabetical, between `nav` and `shells`):

```rust
mod peer;
```

No Tauri commands are registered from workstream 1 — `peer/` is a library layer
only. The commands that surface pairing to the UI belong to workstream 2/3.

## Required in `Cargo.toml`

Nothing. The four files build against dependencies that are already present:
`rcgen`, `sha2`, `serde`, `serde_json`, `base64`, `rustls-pki-types`,
`tokio-rustls`.

Two notes on what was *not* needed:

- **`x509-parser` is not a direct dependency** (it appears in `Cargo.lock` only
  transitively) and does not need to become one. Only one certificate field is
  read — the SPKI element of the TBSCertificate — and RFC 5280 fixes its
  position, so `peer::identity::spki_fingerprint` walks the DER TLVs directly
  in about a dozen lines rather than adding an X.509 parser to the tree.
- **`rustls` is not a direct dependency** either. `peer/tls.rs` reaches it via
  `tokio_rustls::rustls`, which guarantees we compile against exactly the
  rustls that `tokio-rustls` and `axum-server` use. Please do not add a
  separate `rustls` entry — it risks two rustls versions with incompatible
  `CertificateDer`/`ServerConfig` types.

## Blocker owned by someone else

`src/web/dispatch.rs:91` calls `crate::peer::route::forward(&app, &peer_id,
&cmd, args)`. There is no `peer/route.rs` and it is not in workstream 1's file
list, so the tree does not compile until whoever owns dispatch forwarding
supplies it. Expected signature, inferred from the call site (sync, invoked
inside `spawn_blocking`):

```rust
pub fn forward(
    app: &tauri::AppHandle,
    peer_id: &str,
    cmd: &str,
    args: serde_json::Value,
) -> Result<serde_json::Value, String>;
```

Workstream 1's own files were verified with a throwaway stub of that function,
which has been removed.

## Crypto provider note (affects `web/mod.rs`, not owned by ws1)

This build links **both** rustls backends: `aws-lc-rs` (via `tokio-rustls`) and
`ring` (via `reqwest`/`tauri-plugin-updater`). rustls 0.23 only auto-selects a
process default when exactly one is compiled in, so any bare
`ClientConfig::builder()` / `ServerConfig::builder()` **panics at runtime**.

`peer::tls::crypto_provider()` sidesteps this by using
`builder_with_provider(...)`, preferring an already-installed process default
and otherwise constructing `aws_lc_rs::default_provider()`.

`web/mod.rs:640` uses `axum_server::tls_rustls::RustlsConfig::from_pem_file`,
which builds a `ServerConfig` the bare way. If `hut web --tls` is exercised on
this branch it will likely panic. The clean fix is one line early in `main()`:

```rust
let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
```

Flagging rather than doing it — `main.rs` is coordinator-owned, and it is
pre-existing behaviour, not something this workstream introduced.

## Warnings the coordinator will see until consumers land

`PairingStore::load` and `PairingStore::find` are reported dead until
workstream 2/3 call them. They are part of the agreed API; no `#[allow]` was
added so the warning disappears naturally on first use.
