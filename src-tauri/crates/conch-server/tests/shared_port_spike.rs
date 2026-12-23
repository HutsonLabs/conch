// Spike #2 (design/plans/conch-direct.html §5, R4): one listening port, many
// host accounts. TEST-ONLY prototype; no production code path uses this.
//
// The shape under test: a front listens on one TCP port. For each accepted
// connection it PEEKS the TLS ClientHello (nothing is consumed), reads the
// server_name (SNI) to pick the account, and passes the still-unread socket
// fd to that account's daemon over the daemon's unix socket (SCM_RIGHTS).
// The daemon then terminates TLS itself, so the front never sees plaintext
// and holds no keys. An account with no daemon gets a fatal TLS alert
// (unrecognized_name, 112) and the connection closes.
//
// Not covered here: TLS itself, admission, and the real systemd/LaunchDaemon
// wiring. Those are issues #9/#10, the spike is only about routing.

#![cfg(unix)]

use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::fd::{AsRawFd, FromRawFd, RawFd};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

/// TLS fatal alert, unrecognized_name (112): record type 21, TLS 1.2 version,
/// length 2, level fatal (2), description 112.
const NOT_INSTALLED_ALERT: [u8; 7] = [0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 112];

#[derive(Debug, PartialEq)]
enum Sni {
    NeedMore,
    Name(String),
    NoName,
    Malformed,
}

/// Read `n` bytes at `*i` from `b`, advancing `*i`.
fn take<'a>(b: &'a [u8], i: &mut usize, n: usize) -> Option<&'a [u8]> {
    let s = b.get(*i..*i + n)?;
    *i += n;
    Some(s)
}

/// Pull the host_name out of a ClientHello. `buf` is whatever has been
/// peeked so far; `NeedMore` until the whole first record is there.
fn parse_sni(buf: &[u8]) -> Sni {
    if buf.len() < 5 {
        return Sni::NeedMore;
    }
    if buf[0] != 0x16 || buf[1] != 0x03 {
        return Sni::Malformed;
    }
    let rec_len = u16::from_be_bytes([buf[3], buf[4]]) as usize;
    if rec_len > 16384 {
        return Sni::Malformed;
    }
    if buf.len() < 5 + rec_len {
        return Sni::NeedMore;
    }
    let rec = &buf[5..5 + rec_len];
    let mut i = 0;
    let Some(hs) = take(rec, &mut i, 4) else { return Sni::Malformed };
    if hs[0] != 0x01 {
        return Sni::Malformed;
    }
    let hs_len = ((hs[1] as usize) << 16) | ((hs[2] as usize) << 8) | hs[3] as usize;
    let Some(body) = rec.get(4..4 + hs_len) else { return Sni::Malformed };
    let mut i = 0;
    let mut walk = || -> Option<Option<String>> {
        take(body, &mut i, 2 + 32)?; // legacy_version + random
        let sid = take(body, &mut i, 1)?[0] as usize;
        take(body, &mut i, sid)?;
        let cs = u16::from_be_bytes(take(body, &mut i, 2)?.try_into().ok()?) as usize;
        take(body, &mut i, cs)?;
        let cm = take(body, &mut i, 1)?[0] as usize;
        take(body, &mut i, cm)?;
        if i == body.len() {
            return Some(None); // no extensions at all
        }
        let ext_len = u16::from_be_bytes(take(body, &mut i, 2)?.try_into().ok()?) as usize;
        let exts = take(body, &mut i, ext_len)?;
        let mut j = 0;
        while j < exts.len() {
            let ty = u16::from_be_bytes(take(exts, &mut j, 2)?.try_into().ok()?);
            let len = u16::from_be_bytes(take(exts, &mut j, 2)?.try_into().ok()?) as usize;
            let data = take(exts, &mut j, len)?;
            if ty == 0x0000 {
                // server_name: list_len(2), then name_type(1) name_len(2) name
                let mut k = 0;
                let list_len = u16::from_be_bytes(take(data, &mut k, 2)?.try_into().ok()?) as usize;
                let list = take(data, &mut k, list_len)?;
                let mut m = 0;
                let name_type = take(list, &mut m, 1)?[0];
                let name_len = u16::from_be_bytes(take(list, &mut m, 2)?.try_into().ok()?) as usize;
                let name = take(list, &mut m, name_len)?;
                if name_type != 0 {
                    return None;
                }
                return Some(Some(String::from_utf8(name.to_vec()).ok()?));
            }
        }
        Some(None)
    };
    match walk() {
        Some(Some(name)) => Sni::Name(name),
        Some(None) => Sni::NoName,
        None => Sni::Malformed,
    }
}

/// A minimal TLS 1.3-shaped ClientHello carrying `sni` (no key share: the
/// routing test does not need a real handshake, only the bytes a front sees).
fn client_hello(sni: &str) -> Vec<u8> {
    let name = sni.as_bytes();
    let mut sn = Vec::new();
    sn.extend_from_slice(&((name.len() + 3) as u16).to_be_bytes()); // list len
    sn.push(0); // host_name
    sn.extend_from_slice(&(name.len() as u16).to_be_bytes());
    sn.extend_from_slice(name);
    let mut exts = Vec::new();
    exts.extend_from_slice(&0u16.to_be_bytes()); // server_name
    exts.extend_from_slice(&(sn.len() as u16).to_be_bytes());
    exts.extend_from_slice(&sn);
    let mut body = Vec::new();
    body.extend_from_slice(&[0x03, 0x03]);
    body.extend_from_slice(&[7u8; 32]); // random
    body.push(0); // session id
    body.extend_from_slice(&[0x00, 0x02, 0x13, 0x01]); // one suite
    body.extend_from_slice(&[0x01, 0x00]); // null compression
    body.extend_from_slice(&(exts.len() as u16).to_be_bytes());
    body.extend_from_slice(&exts);
    let mut hs = vec![0x01];
    hs.extend_from_slice(&(body.len() as u32).to_be_bytes()[1..]);
    hs.extend_from_slice(&body);
    let mut rec = vec![0x16, 0x03, 0x01];
    rec.extend_from_slice(&(hs.len() as u16).to_be_bytes());
    rec.extend_from_slice(&hs);
    rec
}

/// Send `stream`'s fd to the daemon behind `sock` (SCM_RIGHTS, one byte of data).
fn pass_fd(sock: &UnixStream, fd: RawFd) -> io::Result<()> {
    let mut byte = [0u8; 1];
    let mut iov = libc::iovec { iov_base: byte.as_mut_ptr().cast(), iov_len: 1 };
    let space = unsafe { libc::CMSG_SPACE(std::mem::size_of::<RawFd>() as u32) } as usize;
    let mut ctl = vec![0u64; space / 8 + 1]; // u64 for cmsghdr alignment
    let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
    msg.msg_iov = &mut iov;
    msg.msg_iovlen = 1 as _;
    msg.msg_control = ctl.as_mut_ptr().cast();
    msg.msg_controllen = space as _;
    unsafe {
        let c = libc::CMSG_FIRSTHDR(&msg);
        (*c).cmsg_level = libc::SOL_SOCKET;
        (*c).cmsg_type = libc::SCM_RIGHTS;
        (*c).cmsg_len = libc::CMSG_LEN(std::mem::size_of::<RawFd>() as u32) as _;
        std::ptr::write_unaligned(libc::CMSG_DATA(c).cast::<RawFd>(), fd);
        if libc::sendmsg(sock.as_raw_fd(), &msg, 0) < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

/// The daemon's half of `pass_fd`: receive one TCP fd.
fn recv_fd(sock: &UnixStream) -> io::Result<TcpStream> {
    let mut byte = [0u8; 1];
    let mut iov = libc::iovec { iov_base: byte.as_mut_ptr().cast(), iov_len: 1 };
    let space = unsafe { libc::CMSG_SPACE(std::mem::size_of::<RawFd>() as u32) } as usize;
    let mut ctl = vec![0u64; space / 8 + 1];
    let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
    msg.msg_iov = &mut iov;
    msg.msg_iovlen = 1 as _;
    msg.msg_control = ctl.as_mut_ptr().cast();
    msg.msg_controllen = space as _;
    unsafe {
        if libc::recvmsg(sock.as_raw_fd(), &mut msg, 0) < 0 {
            return Err(io::Error::last_os_error());
        }
        let c = libc::CMSG_FIRSTHDR(&msg);
        if c.is_null() || (*c).cmsg_type != libc::SCM_RIGHTS {
            return Err(io::Error::other("no fd in message"));
        }
        let fd = std::ptr::read_unaligned(libc::CMSG_DATA(c).cast::<RawFd>());
        Ok(TcpStream::from_raw_fd(fd))
    }
}

/// The front: route one accepted connection. Peeks until the ClientHello is
/// complete, then hands the unread socket to the account's daemon.
fn route(s: TcpStream, routes: &HashMap<String, PathBuf>) {
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut buf = vec![0u8; 5 + 16384];
    loop {
        let n = match s.peek(&mut buf) {
            Ok(0) | Err(_) => return,
            Ok(n) => n,
        };
        match parse_sni(&buf[..n]) {
            Sni::NeedMore => {
                if Instant::now() > deadline {
                    return;
                }
                thread::sleep(Duration::from_millis(2));
            }
            Sni::Name(name) => {
                let up = routes.get(&name).and_then(|p| UnixStream::connect(p).ok());
                match up {
                    Some(mut u) => {
                        if pass_fd(&u, s.as_raw_fd()).is_ok() {
                            // Keep our copy of the socket open until the daemon
                            // confirms it holds the fd. Dropping it right after
                            // sendmsg let the daemon read EOF before the
                            // ClientHello (seen under parallel load on macOS).
                            let mut ack = [0u8; 1];
                            let _ = u.read_exact(&mut ack);
                        }
                    }
                    None => {
                        // Alert, FIN, then drain the ClientHello that is still
                        // unread: closing with unread data sends RST, which can
                        // discard the alert before the client reads it.
                        let mut s = s;
                        let _ = s.write_all(&NOT_INSTALLED_ALERT);
                        let _ = s.shutdown(std::net::Shutdown::Write);
                        let _ = s.set_read_timeout(Some(Duration::from_millis(200)));
                        let mut sink = [0u8; 4096];
                        while matches!(s.read(&mut sink), Ok(n) if n > 0) {}
                    }
                }
                return;
            }
            Sni::NoName | Sni::Malformed => return,
        }
    }
}

/// Start a front on 127.0.0.1:0 and return its port.
fn start_front(routes: HashMap<String, PathBuf>) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    thread::spawn(move || {
        for conn in listener.incoming().flatten() {
            let routes = routes.clone();
            thread::spawn(move || route(conn, &routes));
        }
    });
    port
}

/// A fake per-account daemon: takes fds from its unix socket, checks the
/// ClientHello it receives is intact and names this account, then answers.
fn start_daemon(account: &'static str, sock: &Path) {
    let listener = UnixListener::bind(sock).unwrap();
    thread::spawn(move || {
        for mut up in listener.incoming().flatten() {
            let Ok(mut tcp) = recv_fd(&up) else { continue };
            let _ = up.write_all(b"k"); // ack: the front may now drop its copy
            let reply = (|| -> io::Result<String> {
                let mut hdr = [0u8; 5];
                tcp.read_exact(&mut hdr)?;
                let len = u16::from_be_bytes([hdr[3], hdr[4]]) as usize;
                let mut all = hdr.to_vec();
                all.resize(5 + len, 0);
                tcp.read_exact(&mut all[5..])?;
                Ok(match parse_sni(&all) {
                    Sni::Name(n) if n == account => format!("hello from {account}"),
                    other => format!("bad hello: {other:?}"),
                })
            })()
            .unwrap_or_else(|e| format!("read error: {e}"));
            let _ = tcp.write_all(reply.as_bytes());
        }
    });
}

fn dial(port: u16, sni: &str, chunks: &[usize]) -> Vec<u8> {
    let hello = client_hello(sni);
    let mut c = TcpStream::connect(("127.0.0.1", port)).unwrap();
    let mut sent = 0;
    for &n in chunks {
        let end = (sent + n).min(hello.len());
        c.write_all(&hello[sent..end]).unwrap();
        c.flush().unwrap();
        sent = end;
        thread::sleep(Duration::from_millis(40));
    }
    c.write_all(&hello[sent..]).unwrap();
    let mut out = Vec::new();
    c.read_to_end(&mut out).unwrap();
    out
}

fn fixture() -> (tempfile::TempDir, HashMap<String, PathBuf>) {
    let dir = tempfile::Builder::new().prefix("sp").tempdir_in("/tmp").unwrap();
    let mut routes = HashMap::new();
    for (acct, name) in [("alice", "alice"), ("bob", "bob")] {
        let sock = dir.path().join(format!("{name}.sock"));
        start_daemon(acct, &sock);
        routes.insert(acct.to_string(), sock);
    }
    (dir, routes)
}

#[test]
fn parser_reads_sni_and_waits_for_full_record() {
    let hello = client_hello("alice");
    assert_eq!(parse_sni(&hello), Sni::Name("alice".into()));
    assert_eq!(parse_sni(&hello[..hello.len() - 1]), Sni::NeedMore);
    assert_eq!(parse_sni(&hello[..3]), Sni::NeedMore);
    assert_eq!(parse_sni(b"GET / HTTP/1.1\r\n"), Sni::Malformed);
}

#[test]
fn one_port_reaches_each_accounts_daemon() {
    let (_dir, routes) = fixture();
    let port = start_front(routes);
    assert_eq!(dial(port, "alice", &[]), b"hello from alice");
    assert_eq!(dial(port, "bob", &[]), b"hello from bob");
}

#[test]
fn fragmented_hello_is_still_routed_and_intact() {
    let (_dir, routes) = fixture();
    let port = start_front(routes);
    // Split inside the record header and inside the extensions.
    assert_eq!(dial(port, "bob", &[3, 60]), b"hello from bob");
}

#[test]
fn unknown_account_gets_not_installed_alert() {
    let (_dir, routes) = fixture();
    let port = start_front(routes);
    assert_eq!(dial(port, "carol", &[]), NOT_INSTALLED_ALERT);
}
