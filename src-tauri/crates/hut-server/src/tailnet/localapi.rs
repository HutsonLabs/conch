// The host's tailscaled, asked through its LocalAPI: which tailnet addresses
// this host has and which login owns it (`/localapi/v0/status`), and who is
// on the other end of a connection (`/localapi/v0/whois?addr=<ip:port>`).
//
// The LocalAPI is HTTP on a local socket. Where it is depends on how
// tailscaled was installed, and we look where the tailscale CLI looks:
// - `CONCH_SERVER_TAILSCALED` (or `HUT_SERVER_TAILSCALED`), a Unix socket path, first (tests, and a
//   tailscaled started with its own `--socket`);
// - `/var/run/tailscale/tailscaled.sock` (Linux, and the open-source
//   tailscaled on macOS);
// - the macOS app's (standalone build): a loopback TCP port named by the
//   `/Library/Tailscale/ipnport` symlink, with a token in
//   `/Library/Tailscale/sameuserproof-<port>` that only the admin group can
//   read, sent as the HTTP basic-auth password.
// The Mac App Store build keeps its port and token inside its sandbox, where
// we don't reach; on such a host the listener finds no tailscaled and admits
// nobody.
//
// A request is one hand-rolled HTTP/1.0 GET, so the answer is never chunked
// and ends when tailscaled closes the connection: no HTTP crate in a binary
// that is downloaded to every host. Every answer is a refusal unless it
// positively names the owner: anything we can't reach, read or parse fails
// closed.

use std::io::{Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Deserialize;

/// Env var naming tailscaled's LocalAPI Unix socket, ahead of the usual
/// places.
pub const SOCKET_ENV: &str = "CONCH_SERVER_TAILSCALED";

/// tailscaled's socket on Linux (and the open-source build on macOS).
pub const DEFAULT_SOCKET: &str = "/var/run/tailscale/tailscaled.sock";

/// Where the macOS app (standalone build) says which port and token its
/// LocalAPI uses.
const MACOS_DIR: &str = "/Library/Tailscale";

/// The `Host` the tailscale CLI sends; tailscaled refuses other hosts
/// (a browser tricked into calling it would send its own).
const HOST: &str = "local-tailscaled.sock";

/// How long one LocalAPI call may take, connect to last byte.
const TIMEOUT: Duration = Duration::from_secs(5);

/// The most of an answer we read: a status lists every node in the tailnet.
const MAX_ANSWER: u64 = 16 * 1024 * 1024;

/// Where this host's tailscaled answers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalApi {
    /// A Unix socket.
    Unix(PathBuf),
    /// A loopback TCP port, with the token tailscaled wants as the basic-auth
    /// password (the macOS app).
    Loopback { port: u16, token: String },
}

/// This host's node, from its status.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostNode {
    /// The Tailscale user id that owns this node.
    pub user: i64,
    /// That user's login, if the status names it.
    pub login: Option<String>,
    /// A tagged node belongs to its tags, not to a login.
    pub tags: Vec<String>,
    /// Its tailnet addresses.
    pub ips: Vec<IpAddr>,
}

/// Whoever is on the other end of a connection, from WhoIs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Caller {
    /// The user id its node belongs to.
    pub node_user: i64,
    /// The user id and login of its profile.
    pub user: i64,
    pub login: String,
    pub tags: Vec<String>,
    /// The node's name, for the log.
    pub name: String,
}

impl LocalApi {
    /// Where tailscaled answers on this host, if anywhere (see the module
    /// comment).
    pub fn find() -> Option<LocalApi> {
        if let Some(path) = hut_proto::server_env::var_os(SOCKET_ENV).filter(|p| !p.is_empty()) {
            return Some(LocalApi::Unix(path.into()));
        }
        if Path::new(DEFAULT_SOCKET).exists() {
            return Some(LocalApi::Unix(DEFAULT_SOCKET.into()));
        }
        if cfg!(target_os = "macos") {
            return macos_app(Path::new(MACOS_DIR));
        }
        None
    }

    /// Where this is, for a refusal's reason.
    pub fn describe(&self) -> String {
        match self {
            LocalApi::Unix(path) => path.display().to_string(),
            LocalApi::Loopback { port, .. } => format!("localhost:{port}"),
        }
    }

    /// GET `path`: the body of a 200, or why there is none.
    pub fn get(&self, path: &str) -> Result<Vec<u8>, ApiError> {
        let unreachable = |e: std::io::Error| ApiError::Unreachable(format!("{}: tailscaled is not reachable ({e})", self.describe()));
        let mut request = format!("GET {path} HTTP/1.0\r\nHost: {HOST}\r\n");
        let answer = match self {
            LocalApi::Unix(socket) => {
                let stream = UnixStream::connect(socket).map_err(unreachable)?;
                stream.set_read_timeout(Some(TIMEOUT)).map_err(unreachable)?;
                stream.set_write_timeout(Some(TIMEOUT)).map_err(unreachable)?;
                exchange(stream, request)
            }
            LocalApi::Loopback { port, token } => {
                use base64::Engine;
                let addr = SocketAddr::from(([127, 0, 0, 1], *port));
                let stream = TcpStream::connect_timeout(&addr, TIMEOUT).map_err(unreachable)?;
                stream.set_read_timeout(Some(TIMEOUT)).map_err(unreachable)?;
                stream.set_write_timeout(Some(TIMEOUT)).map_err(unreachable)?;
                let auth = base64::engine::general_purpose::STANDARD.encode(format!(":{token}"));
                request.push_str(&format!("Authorization: Basic {auth}\r\n"));
                exchange(stream, request)
            }
        };
        let answer = answer.map_err(|e| ApiError::Failed(format!("reading tailscaled's answer: {e}")))?;
        let (status, body) = parse_answer(&answer).map_err(ApiError::Failed)?;
        if status != 200 {
            let text = String::from_utf8_lossy(&body);
            return Err(ApiError::Failed(format!("tailscaled answered {status}: {}", text.trim())));
        }
        Ok(body)
    }

    /// This host's node.
    pub fn status(&self) -> Result<HostNode, ApiError> {
        let body = self.get("/localapi/v0/status")?;
        parse_status(&body).map_err(ApiError::Failed)
    }

    /// Who is at `remote` (a connection's remote address).
    pub fn whois(&self, remote: SocketAddr) -> Result<Caller, ApiError> {
        let body = self.get(&format!("/localapi/v0/whois?addr={}", query_escape(&remote.to_string())))?;
        parse_whois(&body).map_err(ApiError::Failed)
    }
}

/// Why a LocalAPI call has no answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApiError {
    /// Nothing answers where tailscaled should.
    Unreachable(String),
    /// It answered, but not with what was asked: an error status, or a body
    /// we can't read.
    Failed(String),
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ApiError::Unreachable(why) | ApiError::Failed(why) => f.write_str(why),
        }
    }
}

/// The macOS app's LocalAPI, from `dir`'s `ipnport` symlink (its target is
/// the port) and `sameuserproof-<port>` token.
fn macos_app(dir: &Path) -> Option<LocalApi> {
    let port = std::fs::read_link(dir.join("ipnport")).ok()?;
    let port = port.to_str()?;
    let token = std::fs::read_to_string(dir.join(format!("sameuserproof-{port}"))).ok()?;
    Some(LocalApi::Loopback { port: port.parse().ok()?, token: token.trim().to_string() })
}

/// Write `request` (headers so far) and read the whole answer.
fn exchange(mut stream: impl Read + Write, mut request: String) -> std::io::Result<Vec<u8>> {
    request.push_str("Connection: close\r\n\r\n");
    stream.write_all(request.as_bytes())?;
    stream.flush()?;
    let mut answer = Vec::new();
    stream.take(MAX_ANSWER).read_to_end(&mut answer)?;
    Ok(answer)
}

/// An HTTP answer's status code and body. A chunked body is decoded,
/// though an HTTP/1.0 request should never get one.
fn parse_answer(answer: &[u8]) -> Result<(u16, Vec<u8>), String> {
    let split = answer.windows(4).position(|w| w == b"\r\n\r\n").ok_or("tailscaled's answer has no end of headers")?;
    let head = String::from_utf8_lossy(&answer[..split]);
    let body = &answer[split + 4..];
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or("");
    let status = status_line
        .strip_prefix("HTTP/1.")
        .and_then(|rest| rest.get(2..5))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or_else(|| format!("tailscaled's answer starts {status_line:?}"))?;
    let chunked = lines.any(|l| {
        l.split_once(':')
            .is_some_and(|(k, v)| k.trim().eq_ignore_ascii_case("transfer-encoding") && v.trim().eq_ignore_ascii_case("chunked"))
    });
    Ok((status, if chunked { dechunk(body)? } else { body.to_vec() }))
}

/// A chunked body, decoded.
fn dechunk(mut body: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let eol = body.windows(2).position(|w| w == b"\r\n").ok_or("a chunk size without its line end")?;
        let size = String::from_utf8_lossy(&body[..eol]);
        let size = size.split(';').next().unwrap_or("").trim();
        let n = usize::from_str_radix(size, 16).map_err(|_| format!("a bad chunk size {size:?}"))?;
        body = &body[eol + 2..];
        if n == 0 {
            return Ok(out);
        }
        out.extend_from_slice(body.get(..n).ok_or("a chunk cut short")?);
        body = body.get(n + 2..).ok_or("a chunk cut short")?;
    }
}

/// Percent-encode a query value as Go's `url.QueryEscape` would (enough
/// for an `ip:port` or `[ip6]:port`).
fn query_escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The parts of `/localapi/v0/status` we read.
#[derive(Deserialize)]
struct StatusJson {
    #[serde(rename = "Self")]
    this: Option<NodeJson>,
    #[serde(rename = "User", default)]
    users: Option<std::collections::HashMap<String, ProfileJson>>,
}

#[derive(Deserialize)]
struct NodeJson {
    #[serde(rename = "UserID")]
    user: i64,
    #[serde(rename = "TailscaleIPs", default)]
    ips: Option<Vec<String>>,
    #[serde(rename = "Tags", default)]
    tags: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct ProfileJson {
    #[serde(rename = "ID")]
    id: i64,
    #[serde(rename = "LoginName", default)]
    login: String,
}

/// The parts of `/localapi/v0/whois` we read.
#[derive(Deserialize)]
struct WhoisJson {
    #[serde(rename = "Node")]
    node: WhoisNode,
    #[serde(rename = "UserProfile")]
    profile: ProfileJson,
}

#[derive(Deserialize)]
struct WhoisNode {
    #[serde(rename = "User")]
    user: i64,
    #[serde(rename = "Tags", default)]
    tags: Option<Vec<String>>,
    #[serde(rename = "ComputedName", default)]
    name: String,
}

fn parse_status(body: &[u8]) -> Result<HostNode, String> {
    let status: StatusJson = serde_json::from_slice(body).map_err(|e| format!("tailscaled's status: {e}"))?;
    let node = status.this.ok_or("tailscaled's status has no Self (not logged in?)")?;
    let login = status.users.and_then(|users| users.get(&node.user.to_string()).map(|p| p.login.clone()));
    let ips = node.ips.unwrap_or_default().iter().filter_map(|ip| ip.parse().ok()).collect();
    Ok(HostNode { user: node.user, login, tags: node.tags.unwrap_or_default(), ips })
}

fn parse_whois(body: &[u8]) -> Result<Caller, String> {
    let w: WhoisJson = serde_json::from_slice(body).map_err(|e| format!("tailscaled's WhoIs: {e}"))?;
    Ok(Caller {
        node_user: w.node.user,
        user: w.profile.id,
        login: w.profile.login,
        tags: w.node.tags.unwrap_or_default(),
        name: w.node.name,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_answer_parses_plain_and_chunked() {
        let plain = b"HTTP/1.0 404 Not Found\r\nContent-Length: 21\r\n\r\nno match for IP:port\n";
        assert_eq!(parse_answer(plain).unwrap(), (404, b"no match for IP:port\n".to_vec()));
        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n3\r\n{\"a\r\n2\r\n\":\r\n2\r\n1}\r\n0\r\n\r\n";
        assert_eq!(parse_answer(chunked).unwrap(), (200, b"{\"a\":1}".to_vec()));
        assert!(parse_answer(b"garbage").is_err());
        assert!(parse_answer(b"SSH-2.0\r\n\r\n").is_err());
    }

    #[test]
    fn an_address_is_escaped_as_the_cli_does() {
        assert_eq!(query_escape("100.92.24.58:1234"), "100.92.24.58%3A1234");
        assert_eq!(query_escape("[fd7a:115c:a1e0::1]:7"), "%5Bfd7a%3A115c%3Aa1e0%3A%3A1%5D%3A7");
    }

    #[test]
    fn status_and_whois_read_the_real_shapes() {
        let status = br#"{"BackendState":"Running","Self":{"ID":"n","UserID":1420423027850566,"TailscaleIPs":["100.105.216.41","fd7a:115c:a1e0::a435:d82a"],"Tags":null},"User":{"1420423027850566":{"ID":1420423027850566,"LoginName":"a@b.c"}}}"#;
        let host = parse_status(status).unwrap();
        assert_eq!(host.user, 1420423027850566);
        assert_eq!(host.login.as_deref(), Some("a@b.c"));
        assert!(host.tags.is_empty());
        assert_eq!(host.ips.len(), 2);
        let whois = br#"{"Node":{"ID":8674759494985676,"User":1420423027850566,"Tags":null,"ComputedName":"ipad"},"UserProfile":{"ID":1420423027850566,"LoginName":"a@b.c","DisplayName":"A"},"CapMap":null}"#;
        let caller = parse_whois(whois).unwrap();
        assert_eq!((caller.user, caller.node_user, caller.login.as_str(), caller.name.as_str()), (1420423027850566, 1420423027850566, "a@b.c", "ipad"));
        assert!(parse_status(br#"{"BackendState":"NeedsLogin","Self":null}"#).is_err());
    }

    #[test]
    fn the_macos_app_is_found_by_its_port_link_and_token() {
        let dir = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink("54201", dir.path().join("ipnport")).unwrap();
        std::fs::write(dir.path().join("sameuserproof-54201"), "tok\n").unwrap();
        assert_eq!(macos_app(dir.path()), Some(LocalApi::Loopback { port: 54201, token: "tok".into() }));
        assert_eq!(macos_app(&dir.path().join("none")), None);
    }
}
