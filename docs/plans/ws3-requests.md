# Workstream 3 → coordinator: wiring requests

Workstream 3 owns `web/dispatch.rs`, `web/mod.rs`, `workspace.rs`,
`peer/route.rs`.

## Already satisfied (nothing to do)

- `main.rs` declares `mod peer;` — the coordinator landed it.
- `peer/mod.rs` declares `pub mod route;` — workstream 1 landed it.
- `Cargo.toml` already carries everything workstream 3 needs: `tokio-rustls`,
  `rustls-pki-types`, `tokio-tungstenite`, `axum`, `axum-server` with
  `tls-rustls`, `futures-util`. `peer/route.rs` builds its WebSocket on top of a
  `tokio_rustls::client::TlsStream` via `tokio_tungstenite::client_async`, so
  tokio-tungstenite needs no TLS feature of its own.

No command signature and no `generate_handler!` entry moves: peer routing is
intercepted inside `web::dispatch`, which is the keystone.

## Open: `--peer-port` on `WebOpts` (cli.rs, unowned) — optional

The peer RPC listener uses the fixed `web::PEER_PORT` (6769, one past
`--sync-port`'s 6768). The port is advertised in the mDNS TXT record
(`peerport`) and peers read it from there rather than assuming the constant, so
a flag is a small follow-up, not a blocker.

## Open: bind the claimed fingerprint to the presented client cert

`web::peer_loop` learns *which* peer it is talking to from the fingerprint in
the hello frame, cross-checked against the pairings store. The transport already
guarantees the caller is *a* paired device (`PinnedVerifier` rejects any client
cert outside the store), but nothing binds the claimed fingerprint to the cert
actually presented — so paired peer A could label itself paired peer B and
disturb B's terminal claims. Closing it needs the negotiated client cert to
reach the handler, e.g.

```rust
peer::tls::fingerprint_of(certs: &[CertificateDer]) -> Option<String>
```

plus an `axum_server::accept::Accept` wrapper that stashes it in the request
extensions (that layer needs a `tower` dependency we do not currently have
directly).

This is a mutually-trusted-devices-only exposure — both ends already execute
arbitrary commands for each other — which is why it is filed rather than fixed.
The same reasoning covers the sync port's paired tier in `workspace.rs`.
