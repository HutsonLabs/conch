// How the daemon tells one proxy's three connections from another's.
//
// A proxy connects stdin, stdout and stderr in turn, and nothing in a Unix
// socket connection says which proxy made it. Pairing them by arrival order
// (the oldest waiting connection on each socket) cross-wires every proxy
// after one orphan: a proxy that died between its connects, a stdout accept
// that failed after stdin's succeeded, a stderr that came after the pair
// wait. The next proxy then gets the orphan's stdin, sees EOF at once and
// exits, and its own stdin becomes the next orphan, for as long as the
// client's attempts come closer together than the pair wait.
//
// So each proxy picks a random token and writes the same preamble (`MAGIC`,
// then the token) first on each of its three connections, and the daemon
// serves only three connections that carry the same token. One that has no
// partners within `PAIR_WAIT`, or that sends no preamble, is dropped on its
// own and can never be handed to anyone else. The magic makes a proxy and a
// daemon of different builds fail at once instead of misreading each
// other's bytes: a daemon that doesn't pair reads it as a bad frame, and
// this one refuses a preamble without it.
//
// The preamble also carries the client's attempt generation (`proxy
// --generation`): the client numbers its proxy starts in order, and the
// daemon refuses a proxy whose generation is below the one it last accepted
// (`take_newest` in `daemon`). Arrival order can't say which attempt is the
// client's latest: an attempt it abandoned (its connect timed out) may start
// its proxy on the host only after the next attempt's proxy is attached, and
// would otherwise displace it as "newest" (#15). A refused proxy is told so
// with `SUPERSEDED` on its stdin connection, the one socket the daemon
// otherwise never writes to, and exits `ProxyExit::Superseded`.
//
// The pairing is internal to hut-server: the proxy and the daemon are always
// the same binary (the proxy only ever runs the daemon it ships with), so
// the client never sees any of this.

use std::io::Read;

/// What every preamble starts with: "hut" and the pairing scheme's version
/// (2: the generation follows the token).
pub const MAGIC: [u8; 4] = *b"hut\x02";

/// Random bytes per proxy.
pub const TOKEN_LEN: usize = 16;

/// The generation's bytes (a little-endian `u64`).
pub const GENERATION_LEN: usize = 8;

/// Bytes a proxy writes first on each of its connections.
pub const PREAMBLE_LEN: usize = MAGIC.len() + TOKEN_LEN + GENERATION_LEN;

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

/// The preamble carrying `token` and the attempt's `generation`.
pub fn preamble(token: &Token, generation: u64) -> [u8; PREAMBLE_LEN] {
    let mut out = [0u8; PREAMBLE_LEN];
    out[..MAGIC.len()].copy_from_slice(&MAGIC);
    out[MAGIC.len()..MAGIC.len() + TOKEN_LEN].copy_from_slice(token);
    out[MAGIC.len() + TOKEN_LEN..].copy_from_slice(&generation.to_le_bytes());
    out
}

/// The token and generation in a complete preamble, or `None` if it isn't
/// one.
pub fn parse(bytes: &[u8; PREAMBLE_LEN]) -> Option<(Token, u64)> {
    if bytes[..MAGIC.len()] != MAGIC {
        return None;
    }
    let mut token = [0u8; TOKEN_LEN];
    token.copy_from_slice(&bytes[MAGIC.len()..MAGIC.len() + TOKEN_LEN]);
    let mut generation = [0u8; GENERATION_LEN];
    generation.copy_from_slice(&bytes[MAGIC.len() + TOKEN_LEN..]);
    Some((token, u64::from_le_bytes(generation)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_preamble_round_trips_its_token_and_generation() {
        let token = new_token();
        assert_eq!(parse(&preamble(&token, 0)), Some((token, 0)));
        assert_eq!(parse(&preamble(&token, u64::MAX - 1)), Some((token, u64::MAX - 1)));
    }

    #[test]
    fn the_previous_scheme_is_refused() {
        let mut old = preamble(&new_token(), 7);
        old[3] = 1;
        assert_eq!(parse(&old), None);
    }
}
