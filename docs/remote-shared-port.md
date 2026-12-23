# One port, several host accounts (spike #2)

Plan: `design/plans/conch-direct.html` §5 issue 2, risk R4. Prototype:
`src-tauri/crates/conch-server/tests/shared_port_spike.rs` (test-only).

## The question

A host can have several accounts, each with its own `conch-server` daemon (one
server per account, §4). Devices dial one port (`direct.port`, default 7488).
How does a connection on that port reach the right account's daemon?

## Options

**A. Root-owned front, one port (recommended).** A small front listens on the
port. For each connection it peeks the TLS ClientHello (no bytes consumed),
reads the SNI to pick the account, and passes the unread socket fd to that
account's daemon over its unix socket (SCM_RIGHTS). The daemon terminates TLS
itself. The front never decrypts anything and holds no keys.

**B. One port per account.** Each account's daemon binds its own port
(7488, 7489, ...).

## Recommendation: A

- **One firewall hole and one discovery entry per host.** B multiplies R5
  (firewall) by the account count. mDNS and the tailnet probe would need a
  port list per host, and the announce would carry more than the plan allows
  (D6: host, port, fingerprint).
- **Matches the plan's own text.** §4 already says "the listener on the shared
  port routes to that account's daemon", and an account with no daemon must
  answer "not installed for this account". With B, a closed port only gives an
  RST, and that message can't be shown.
- **No privilege needed for the port.** 7488 is above 1024. The root part is
  only the handoff into other users' sockets. Keep the front to a few hundred
  lines with no TLS, no keys and no account logic beyond the route table.

Costs of A, to pay in #9/#10:
- The front runs as root, and it parses untrusted bytes before auth. Keep the
  parser bounded (16 KiB record cap, 5 s deadline) and fuzz it.
- Routing by SNI is client-chosen, so it is not an access decision. Admission
  stays in each daemon. A wrong SNI only reaches the wrong daemon, which
  refuses the device.
- Each account's unix socket must be 0700 and owned by that account. The front
  connects as root regardless, so this only keeps other local users out.

Alternatives ruled out: systemd socket units can't split one port by account
(two units can't bind one port, and `ReusePort=` balances connections at
random). A LaunchDaemon has the same limit.

## What the prototype shows (4 tests, all pass, 5 repeat runs clean)

- One listening port reaches alice's and bob's daemons, each of which parses
  the intact ClientHello and names itself.
- A ClientHello split across writes is still routed.
- An unknown account gets a fatal TLS alert `unrecognized_name` (112). The
  client can map it to "not installed for this account" by alert code.
- Found while building it: closing the front's socket with ClientHello bytes
  still unread sends RST, which can discard the alert. The front must send the
  alert, send FIN, then drain. The prototype does this.

## Not covered

TLS and admission (#9–#12), the real systemd / LaunchDaemon wiring, and
whether the account-unreachable case should look like RST to probes (D10).
