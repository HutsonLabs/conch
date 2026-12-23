// How the daemon tells one proxy's three connections from another's.
//
// A proxy connects stdin, stdout and stderr in turn, and nothing in a Unix
// socket connection says which proxy made it. Matching them by arrival order
// (the oldest waiting connection on each socket) cross-wires every proxy
// after one orphan: a proxy that died between its connects, a stdout accept
// that failed after stdin's succeeded, a stderr that came after the pair
// wait. The next proxy then gets the orphan's stdin, sees EOF at once and
// exits, and its own stdin becomes the next orphan, for as long as the
// client's attempts come closer together than the pair wait.
//
// So each proxy picks a random token and writes the same opener (`MAGIC`,
// then the token) first on each of its three connections, and the daemon
// serves only three connections that carry the same token. One that has no
// partners within `PAIR_WAIT`, or that sends no opener, is dropped on its
// own and can never be handed to anyone else. The magic makes a proxy and a
// daemon of different builds fail at once instead of misreading each
// other's bytes: a daemon that doesn't match them reads it as a bad frame, and
// this one refuses an opener without it.
//
// The opener also carries the client's attempt generation (`proxy
// --generation`): the client numbers its proxy starts in order, and the
// daemon refuses a proxy whose generation is below the one it last accepted
// (`take_newest` in `daemon`). Arrival order can't say which attempt is the
// client's latest: an attempt it abandoned (its connect timed out) may start
// its proxy on the host only after the next attempt's proxy is attached, and
// would otherwise displace it as "newest" (#15). A refused proxy is told so
// with `SUPERSEDED` on its stdin connection, the one socket the daemon
// otherwise never writes to, and exits `ProxyExit::Superseded`. The opener
// carries the client's id (`proxy --client`) too, which the daemon records
// with the generation for fresh proxies to check (`attempt`), and whether
// the proxy is a fresh connect: one that attaches to a daemon shared with
// other clients (#54) starts a new session of its client there, where a
// `--reconnect` resumes the one it has.
//
// The opener is internal to conch-server: the proxy and the daemon are always
// the same binary (the proxy only ever runs the daemon it ships with), so
// the client never sees any of this.

use std::io::Read;

use crate::attempt::ClientId;

/// What every opener starts with: "hut" and the opener format's version
/// (4: the generation, the client's id and the fresh flag follow the token).
pub const MAGIC: [u8; 4] = *b"hut\x04";

/// Random bytes per proxy.
pub const TOKEN_LEN: usize = 16;

/// The generation's bytes (a little-endian `u64`).
pub const GENERATION_LEN: usize = 8;

/// The client id's bytes (a little-endian `u64`).
pub const CLIENT_LEN: usize = 8;

/// The fresh flag's byte (1 for a fresh connect, else 0).
pub const FRESH_LEN: usize = 1;

/// Bytes a proxy writes first on each of its connections.
pub const LEN: usize = MAGIC.len() + TOKEN_LEN + GENERATION_LEN + CLIENT_LEN + FRESH_LEN;

/// What the daemon writes on a refused proxy's stdin connection before
/// closing it: a newer attempt holds the daemon.
pub const SUPERSEDED: u8 = b'S';

/// One proxy's token.
pub type Token = [u8; TOKEN_LEN];

/// A fresh random token: `/dev/urandom`, or the pid and the clock if it
/// can't be read, which still differs between proxies on one host.
pub fn new_token() -> Token {
    let mut token = [0u8; TOKEN_LEN];
    let random = std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut token)).is_ok();
    if !random {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
        token[..4].copy_from_slice(&std::process::id().to_le_bytes());
        token[4..].copy_from_slice(&now.as_nanos().to_le_bytes()[..TOKEN_LEN - 4]);
    }
    token
}

/// What an opener says about the proxy besides its token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Attempt {
    /// The client's attempt generation (`proxy --generation`).
    pub generation: u64,
    /// The client's id (`proxy --client`), 0 if none was given.
    pub client: ClientId,
    /// A fresh connect (no `proxy --reconnect`): the client starts a new
    /// session, so the daemon drops whatever session it had for the client.
    pub fresh: bool,
}

/// Where the generation and the client id start.
const GENERATION_AT: usize = MAGIC.len() + TOKEN_LEN;
const CLIENT_AT: usize = GENERATION_AT + GENERATION_LEN;
const FRESH_AT: usize = CLIENT_AT + CLIENT_LEN;

/// The opener carrying `token` and `attempt`.
pub fn encode(token: &Token, attempt: Attempt) -> [u8; LEN] {
    let mut out = [0u8; LEN];
    out[..MAGIC.len()].copy_from_slice(&MAGIC);
    out[MAGIC.len()..GENERATION_AT].copy_from_slice(token);
    out[GENERATION_AT..CLIENT_AT].copy_from_slice(&attempt.generation.to_le_bytes());
    out[CLIENT_AT..FRESH_AT].copy_from_slice(&attempt.client.to_le_bytes());
    out[FRESH_AT] = u8::from(attempt.fresh);
    out
}

/// The token and attempt in a complete opener, or `None` if it isn't one.
pub fn parse(bytes: &[u8; LEN]) -> Option<(Token, Attempt)> {
    if bytes[..MAGIC.len()] != MAGIC {
        return None;
    }
    let mut token = [0u8; TOKEN_LEN];
    token.copy_from_slice(&bytes[MAGIC.len()..GENERATION_AT]);
    let u64_at = |at: usize| u64::from_le_bytes(bytes[at..at + 8].try_into().expect("8 bytes"));
    let fresh = match bytes[FRESH_AT] {
        0 => false,
        1 => true,
        _ => return None,
    };
    Some((token, Attempt { generation: u64_at(GENERATION_AT), client: u64_at(CLIENT_AT), fresh }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_opener_round_trips_its_token_and_attempt() {
        let token = new_token();
        for attempt in [
            Attempt { generation: 0, client: 0, fresh: false },
            Attempt { generation: u64::MAX - 1, client: 0xfeed_beef, fresh: true },
        ] {
            assert_eq!(parse(&encode(&token, attempt)), Some((token, attempt)));
        }
    }

    #[test]
    fn the_previous_scheme_is_refused() {
        let mut old = encode(&new_token(), Attempt { generation: 7, client: 1, fresh: false });
        old[3] = 3;
        assert_eq!(parse(&old), None);
    }
}
