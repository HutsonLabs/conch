// Which client attempt the daemon last accepted, on disk, for fresh proxies.
//
// The daemon refuses a proxy below the highest generation it has accepted
// (`opener`), but a fresh proxy never gets that far: it kills the running
// daemon before it connects. So an attempt the client abandoned at its
// deadline whose fresh proxy starts late on the host would kill the daemon a
// newer attempt of the same client already reached, and the session with it
// (#15). The daemon therefore writes the client and generation of the
// attempts it accepts to a small file beside its pid file, and a fresh proxy
// reads it before killing: if the daemon is alive and the file names this
// proxy's own client with a higher generation, the proxy is a stale attempt
// and exits `ProxyExit::Superseded` instead, leaving the daemon alone.
//
// In every other case a fresh connect replaces the daemon as it always has:
// another client (a restarted app gets a new id, so it is never blocked), a
// proxy without a client id, no file or an unreadable one, or a dead daemon.
//
// The file is one line, `<client as 16 hex digits> <generation>`, written to
// a temporary name and renamed into place so a reader never sees half of it.

use std::path::{Path, PathBuf};

/// One client's id: random per `RemoteClient`, 0 for "none given".
pub type ClientId = u64;

/// The record beside `pid_file`.
pub fn file_for(pid_file: &Path) -> PathBuf {
    pid_file.with_file_name("attempt")
}

/// Record that `client`'s attempt `generation` is the newest accepted.
pub fn write(path: &Path, client: ClientId, generation: u64) -> std::io::Result<()> {
    let staging = path.with_file_name(".attempt.tmp");
    std::fs::write(&staging, format!("{client:016x} {generation}\n"))?;
    std::fs::rename(&staging, path)
}

/// The recorded client and generation, or `None` if there is no readable
/// record.
pub fn read(path: &Path) -> Option<(ClientId, u64)> {
    let text = std::fs::read_to_string(path).ok()?;
    let (client, generation) = text.trim().split_once(' ')?;
    Some((ClientId::from_str_radix(client, 16).ok()?, generation.parse().ok()?))
}

/// Whether a fresh proxy for `client`'s attempt `generation` is stale
/// against the record of a live daemon: same client, lower generation. A
/// proxy without a client id (0) is never stale.
pub fn superseded(record: Option<(ClientId, u64)>, client: ClientId, generation: u64) -> bool {
    client != 0 && record.is_some_and(|(c, g)| c == client && generation < g)
}

/// Parse `--client`: 1 to 16 hex digits.
pub fn parse_client(s: &str) -> Result<ClientId, String> {
    if s.is_empty() || s.len() > 16 {
        return Err(format!("expected up to 16 hex digits, got {s:?}"));
    }
    ClientId::from_str_radix(s, 16).map_err(|e| format!("{s:?}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_record_round_trips_and_garbage_reads_as_none() {
        let dir = tempfile::tempdir().unwrap();
        let path = file_for(&dir.path().join("server.pid"));
        assert_eq!(read(&path), None);
        write(&path, 0xabc, 7).unwrap();
        assert_eq!(read(&path), Some((0xabc, 7)));
        std::fs::write(&path, "nonsense").unwrap();
        assert_eq!(read(&path), None);
    }

    #[test]
    fn only_the_same_clients_older_attempt_is_stale() {
        let rec = Some((5, 10));
        assert!(superseded(rec, 5, 9));
        assert!(!superseded(rec, 5, 10), "an equal generation replaces");
        assert!(!superseded(rec, 5, 11));
        assert!(!superseded(rec, 6, 1), "another client replaces");
        assert!(!superseded(rec, 0, 1), "no client id replaces");
        assert!(!superseded(None, 5, 1), "no record replaces");
    }
}
