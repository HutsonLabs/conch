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
// The same file says whom the daemon serves (#54): one daemon per host
// account × version is shared by every client of that version, so a fresh
// proxy that finds a live daemon whose record names any other client
// attaches to it instead of killing it (`others`), and only replaces a
// daemon no one but its own client holds a session in, as it always has
// (no file, an unreadable one, or one naming only this client).
//
// The file has a line per client the daemon holds a session for, `<client
// as 16 hex digits> <generation>`, its highest generation accepted. A
// client whose session the daemon has forgotten (detached for the idle
// timeout) loses its line, so it no longer holds the daemon. It is written
// to a temporary name and renamed into place so a reader never sees half
// of it.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// One client's id: random per `RemoteClient`, 0 for "none given".
pub type ClientId = u64;

/// The record beside `pid_file`.
pub fn file_for(pid_file: &Path) -> PathBuf {
    pid_file.with_file_name("attempt")
}

/// Record the highest generation accepted of each client the daemon holds
/// a session for.
pub fn write(path: &Path, accepted: &HashMap<ClientId, u64>) -> std::io::Result<()> {
    let staging = path.with_file_name(".attempt.tmp");
    let mut lines: Vec<String> = accepted.iter().map(|(client, generation)| format!("{client:016x} {generation}\n")).collect();
    lines.sort();
    std::fs::write(&staging, lines.concat())?;
    std::fs::rename(&staging, path)
}

/// The recorded clients and their generations, or `None` if there is no
/// readable record.
pub fn read(path: &Path) -> Option<Vec<(ClientId, u64)>> {
    let text = std::fs::read_to_string(path).ok()?;
    let lines: Option<Vec<_>> = text
        .lines()
        .map(|line| {
            let (client, generation) = line.trim().split_once(' ')?;
            Some((ClientId::from_str_radix(client, 16).ok()?, generation.parse().ok()?))
        })
        .collect();
    lines.filter(|l| !l.is_empty())
}

/// Whether a fresh proxy for `client`'s attempt `generation` is stale
/// against the record of a live daemon: same client, lower generation. A
/// proxy without a client id (0) is never stale.
pub fn superseded(record: Option<&[(ClientId, u64)]>, client: ClientId, generation: u64) -> bool {
    client != 0 && record.is_some_and(|r| r.iter().any(|&(c, g)| c == client && generation < g))
}

/// Whether the record of a live daemon names a client other than `client`:
/// someone else holds a session there, so a fresh connect attaches rather
/// than kill it.
pub fn others(record: Option<&[(ClientId, u64)]>, client: ClientId) -> bool {
    record.is_some_and(|r| r.iter().any(|&(c, _)| c != client))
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
        write(&path, &HashMap::from([(0xabc, 7), (0xdef, 2)])).unwrap();
        assert_eq!(read(&path), Some(vec![(0xabc, 7), (0xdef, 2)]));
        std::fs::write(&path, "nonsense").unwrap();
        assert_eq!(read(&path), None);
    }

    #[test]
    fn only_the_same_clients_older_attempt_is_stale() {
        let rec: &[(ClientId, u64)] = &[(5, 10), (7, 3)];
        let rec = Some(rec);
        assert!(superseded(rec, 5, 9));
        assert!(!superseded(rec, 5, 10), "an equal generation replaces");
        assert!(!superseded(rec, 5, 11));
        assert!(superseded(rec, 7, 2), "every client's line counts");
        assert!(!superseded(rec, 6, 1), "another client replaces");
        assert!(!superseded(rec, 0, 1), "no client id replaces");
        assert!(!superseded(None, 5, 1), "no record replaces");
    }

    #[test]
    fn any_other_client_in_the_record_holds_the_daemon() {
        let rec: &[(ClientId, u64)] = &[(5, 10), (7, 3)];
        assert!(others(Some(rec), 5));
        assert!(others(Some(rec), 9));
        assert!(!others(Some(&[(5, 10)]), 5), "only our own session");
        assert!(others(Some(&[(0, 1)]), 5), "a proxy without an id is someone too");
        assert!(!others(None, 5), "no record");
    }
}
