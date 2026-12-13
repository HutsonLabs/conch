//! HTTP for kit spaces and kit epic (Spaces and Jira): spaces.py's `http()`.
//!
//! A blocking request through ureq (rustls; no async runtime). When it can't
//! connect at all (no route, or the macOS Local Network privacy refusal a
//! sandboxed or Background session gets), and curl is on PATH, this and every
//! later request go through curl instead, with the URL and headers (the token)
//! in a config on curl's stdin, never on its argv. `KIT_SPACES_TRANSPORT`
//! (`urllib` or `curl`) fixes the choice. Headers are never logged.

use std::io::Read;
use std::process::Command;
use std::sync::Mutex;
use std::time::Duration;

use super::util::{run_capture, text, which, TempDir};

/// A response: status, headers (names lowercased; the last of repeated ones)
/// and body.
#[derive(Debug, Clone, Default)]
pub struct Resp {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Resp {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .rev()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }
}

/// None: decide on first use; Some("urllib") (in-process) or Some("curl").
static TRANSPORT: Mutex<Option<String>> = Mutex::new(None);
static INIT: std::sync::Once = std::sync::Once::new();

fn transport() -> Option<String> {
    INIT.call_once(|| {
        let env = std::env::var("KIT_SPACES_TRANSPORT")
            .ok()
            .filter(|v| !v.is_empty());
        *TRANSPORT.lock().unwrap() = env;
    });
    TRANSPORT.lock().unwrap().clone()
}

fn set_transport(t: &str) {
    *TRANSPORT.lock().unwrap() = Some(t.to_string());
}

/// What failed when the in-process client couldn't get a response.
pub struct Failure {
    /// Python's `e.reason`, e.g. "[Errno 61] Connection refused".
    pub reason: String,
    /// It never connected: no route, or the sandbox refused the socket.
    pub unreachable: bool,
}

/// `http(method, url, headers, body, timeout)`: Err is the ConnectionError text.
pub fn http(
    method: &str,
    url: &str,
    headers: &[(&str, String)],
    body: Option<&[u8]>,
    timeout: u64,
) -> Result<Resp, String> {
    let mut t = transport();
    let r = choose(
        &mut t,
        method,
        url,
        || native(method, url, headers, body, timeout),
        || curl_request(method, url, headers, body, timeout),
        || which("curl").is_some(),
    );
    if let Some(t) = t {
        set_transport(&t);
    }
    r
}

/// The transport choice: in-process unless it couldn't connect at all and
/// curl is there; `t` is the sticky choice (None: undecided).
fn choose(
    t: &mut Option<String>,
    method: &str,
    url: &str,
    native: impl FnOnce() -> Result<Resp, Failure>,
    curl: impl FnOnce() -> Result<Resp, String>,
    have_curl: impl FnOnce() -> bool,
) -> Result<Resp, String> {
    if t.as_deref() != Some("curl") {
        match native() {
            Ok(r) => {
                *t = Some("urllib".into());
                return Ok(r);
            }
            Err(f) => {
                if t.as_deref() == Some("urllib") || !f.unreachable || !have_curl() {
                    return Err(format!("{method} {url}: {}", f.reason));
                }
                *t = Some("curl".into());
            }
        }
    }
    curl()
}

/// The in-process request (urllib's part).
pub fn native(
    method: &str,
    url: &str,
    headers: &[(&str, String)],
    body: Option<&[u8]>,
    timeout: u64,
) -> Result<Resp, Failure> {
    let t = Duration::from_secs(timeout.max(1));
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(t)
        .timeout_read(t)
        .timeout_write(t)
        .try_proxy_from_env(true)
        .build();
    let mut req = agent.request(method, url);
    for (k, v) in headers {
        req = req.set(k, v);
    }
    let res = match body {
        Some(b) => req.send_bytes(b),
        None => req.call(),
    };
    let r = match res {
        Ok(r) => r,
        Err(ureq::Error::Status(_, r)) => r,
        Err(ureq::Error::Transport(e)) => return Err(failure(&e)),
    };
    let status = r.status();
    let mut hs = Vec::new();
    for name in r.headers_names() {
        if let Some(v) = r.all(&name).last() {
            hs.push((name.to_lowercase(), v.to_string()));
        }
    }
    let mut out = Vec::new();
    if method != "HEAD" {
        r.into_reader().read_to_end(&mut out).map_err(|e| Failure {
            reason: io_reason(&e),
            unreachable: false,
        })?;
    }
    Ok(Resp {
        status,
        headers: hs,
        body: out,
    })
}

fn io_reason(e: &std::io::Error) -> String {
    match e.raw_os_error() {
        Some(n) => {
            let s = e.to_string();
            let s = s.split(" (os error").next().unwrap_or(&s).to_string();
            format!("[Errno {n}] {s}")
        }
        None if e.kind() == std::io::ErrorKind::TimedOut
            || e.kind() == std::io::ErrorKind::WouldBlock =>
        {
            "timed out".into()
        }
        None => e.to_string(),
    }
}

fn failure(e: &ureq::Transport) -> Failure {
    let mut src: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(e);
    while let Some(s) = src {
        if let Some(io) = s.downcast_ref::<std::io::Error>() {
            use std::io::ErrorKind as K;
            let unreachable = matches!(
                io.kind(),
                K::HostUnreachable | K::NetworkUnreachable | K::PermissionDenied
            ) || io.to_string().contains("No route to host");
            return Failure {
                reason: io_reason(io),
                unreachable,
            };
        }
        src = s.source();
    }
    let msg = e
        .message()
        .map(str::to_string)
        .unwrap_or_else(|| e.kind().to_string());
    Failure {
        unreachable: msg.contains("No route to host"),
        reason: msg,
    }
}

/// A curl config string.
pub fn curl_quote(s: &str) -> String {
    format!(
        "\"{}\"",
        s.replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('\n', "\\n")
            .replace('\r', "\\r")
    )
}

/// (status, headers, body) via curl. The headers (the token) and the URL go in
/// a config on its stdin; a body goes in a 0600 file in a private temp dir.
pub fn curl_request(
    method: &str,
    url: &str,
    headers: &[(&str, String)],
    body: Option<&[u8]>,
    timeout: u64,
) -> Result<Resp, String> {
    let td = TempDir::new("kit-spaces-").map_err(|e| format!("curl {method} {url}: {e}"))?;
    let hdr = td.0.join("headers");
    let out = td.0.join("body");
    let mut cfg = vec![
        "silent".to_string(),
        "show-error".into(),
        format!("max-time = {timeout}"),
        format!("url = {}", curl_quote(url)),
        format!("dump-header = {}", curl_quote(&hdr.to_string_lossy())),
        format!("output = {}", curl_quote(&out.to_string_lossy())),
        "write-out = \"%{http_code}\"".into(),
    ];
    if method == "HEAD" {
        cfg.push("head".into());
    } else {
        cfg.push(format!("request = {}", curl_quote(method)));
    }
    for (k, v) in headers {
        cfg.push(format!("header = {}", curl_quote(&format!("{k}: {v}"))));
    }
    if let Some(b) = body {
        let data = td.0.join("data");
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600);
        }
        let mut f = o
            .open(&data)
            .map_err(|e| format!("curl {method} {url}: {e}"))?;
        std::io::Write::write_all(&mut f, b).map_err(|e| format!("curl {method} {url}: {e}"))?;
        cfg.push(format!(
            "data-binary = {}",
            curl_quote(&format!("@{}", data.display()))
        ));
    }
    let mut c = Command::new("curl");
    c.args(["-K", "-"]);
    let input = cfg.join("\n") + "\n";
    let o = run_capture(c, Some(input.as_bytes()), None)
        .map_err(|e| format!("curl {method} {url}: {e}"))?
        .ok_or_else(|| format!("curl {method} {url}: timed out"))?;
    if !o.status.success() {
        let e = text(&o.stderr).trim().to_string();
        let e = if e.is_empty() {
            format!("exit {}", o.status.code().unwrap_or(1))
        } else {
            e
        };
        return Err(format!("curl {method} {url}: {e}"));
    }
    let status = text(&o.stdout).trim().parse().unwrap_or(0);
    let mut hs: Vec<(String, String)> = Vec::new();
    if let Ok(h) = std::fs::read(&hdr) {
        for line in text(&h).lines() {
            if line.starts_with("HTTP/") {
                hs.clear();
            } else if let Some((k, v)) = line.split_once(':') {
                let k = k.trim().to_lowercase();
                hs.retain(|(x, _)| *x != k);
                hs.push((k, v.trim().to_string()));
            }
        }
    }
    Ok(Resp {
        status,
        headers: hs,
        body: std::fs::read(&out).unwrap_or_default(),
    })
}

#[cfg(test)]
pub mod testserver {
    //! A local HTTP server for unit tests: one thread, a handler per request,
    //! every request recorded. Never a real host.
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    #[derive(Debug, Clone)]
    pub struct Req {
        pub method: String,
        pub path: String,
        pub headers: Vec<(String, String)>,
        pub body: Vec<u8>,
    }

    impl Req {
        pub fn header(&self, name: &str) -> Option<&str> {
            self.headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.as_str())
        }
    }

    pub type Reply = (u16, Vec<(String, String)>, Vec<u8>);

    pub struct Server {
        pub base: String,
        pub requests: Arc<Mutex<Vec<Req>>>,
    }

    pub fn serve<F>(handler: F) -> Server
    where
        F: Fn(&Req) -> Reply + Send + 'static,
    {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        let requests = Arc::new(Mutex::new(Vec::new()));
        let log = requests.clone();
        std::thread::spawn(move || {
            for s in l.incoming() {
                let Ok(mut s) = s else { continue };
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut line = String::new();
                if r.read_line(&mut line).unwrap_or(0) == 0 {
                    continue;
                }
                let mut parts = line.split_whitespace();
                let method = parts.next().unwrap_or("").to_string();
                let path = parts.next().unwrap_or("").to_string();
                let mut headers = Vec::new();
                loop {
                    let mut h = String::new();
                    if r.read_line(&mut h).unwrap_or(0) == 0 || h.trim().is_empty() {
                        break;
                    }
                    if let Some((k, v)) = h.split_once(':') {
                        headers.push((k.trim().to_string(), v.trim().to_string()));
                    }
                }
                let n: usize = headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("content-length"))
                    .and_then(|(_, v)| v.parse().ok())
                    .unwrap_or(0);
                let mut body = vec![0; n];
                let _ = r.read_exact(&mut body);
                let req = Req {
                    method,
                    path,
                    headers,
                    body,
                };
                let (code, hs, out) = handler(&req);
                log.lock().unwrap().push(req.clone());
                let mut resp = format!("HTTP/1.1 {code} X\r\nConnection: close\r\n");
                for (k, v) in &hs {
                    resp.push_str(&format!("{k}: {v}\r\n"));
                }
                resp.push_str(&format!("Content-Length: {}\r\n\r\n", out.len()));
                let _ = s.write_all(resp.as_bytes());
                if req.method != "HEAD" {
                    let _ = s.write_all(&out);
                }
            }
        });
        Server { base, requests }
    }

    pub fn json(code: u16, body: &str) -> Reply {
        (
            code,
            vec![("Content-Type".into(), "application/json".into())],
            body.as_bytes().to_vec(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::testserver::*;
    use super::*;

    #[test]
    fn native_and_curl_agree_and_keep_the_token_off_argv() {
        let srv = serve(|r| {
            assert_eq!(r.header("Authorization"), Some("token sekrit"));
            json(
                200,
                &format!("{{\"m\": \"{}\", \"n\": {}}}", r.method, r.body.len()),
            )
        });
        let url = format!("{}/api/v1/x", srv.base);
        let h = [("Authorization", "token sekrit".to_string())];
        let a = native("PATCH", &url, &h, Some(b"{}"), 10).ok().unwrap();
        assert_eq!(
            (a.status, text(&a.body)),
            (200, "{\"m\": \"PATCH\", \"n\": 2}".into())
        );
        assert_eq!(a.header("content-type"), Some("application/json"));
        if which("curl").is_some() {
            let b = curl_request("PATCH", &url, &h, Some(b"{}"), 10).unwrap();
            assert_eq!((b.status, &b.body), (a.status, &a.body));
            assert_eq!(b.header("content-type"), Some("application/json"));
        }
    }

    #[test]
    fn errors_are_statuses_and_refusals_reachable() {
        let srv = serve(|_| json(404, "{\"message\": \"no\"}"));
        let r = native("GET", &format!("{}/x", srv.base), &[], None, 5)
            .ok()
            .unwrap();
        assert_eq!(r.status, 404);
        // a closed port is a refusal, not unreachable: no curl fallback
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        drop(l);
        let f = native("GET", &format!("http://127.0.0.1:{port}/"), &[], None, 5)
            .err()
            .unwrap();
        assert!(!f.unreachable && f.reason.contains("Errno"), "{}", f.reason);
    }

    #[test]
    fn unreachable_switches_to_curl_for_good() {
        let unreachable = || {
            Err(Failure {
                reason: "[Errno 65] No route to host".into(),
                unreachable: true,
            })
        };
        let curl_ok = || {
            Ok(Resp {
                status: 200,
                ..Default::default()
            })
        };
        let mut t = None;
        assert_eq!(
            choose(&mut t, "GET", "u", unreachable, curl_ok, || true)
                .unwrap()
                .status,
            200
        );
        assert_eq!(t.as_deref(), Some("curl"));
        // sticky: the next request goes straight to curl
        let never = || -> Result<Resp, Failure> { panic!("in-process again") };
        assert!(choose(&mut t, "GET", "u", never, curl_ok, || true).is_ok());
        // a refusal (or no curl, or a transport already proven) is an error, not a switch
        let refused = || {
            Err(Failure {
                reason: "[Errno 61] Connection refused".into(),
                unreachable: false,
            })
        };
        let mut t = None;
        assert_eq!(
            choose(&mut t, "GET", "u", refused, curl_ok, || true).unwrap_err(),
            "GET u: [Errno 61] Connection refused"
        );
        assert!(choose(&mut None, "GET", "u", unreachable, curl_ok, || false).is_err());
        assert!(choose(
            &mut Some("urllib".into()),
            "GET",
            "u",
            unreachable,
            curl_ok,
            || true
        )
        .is_err());
    }

    #[test]
    fn curl_quote_escapes() {
        assert_eq!(curl_quote("a\"b\\c\nd"), "\"a\\\"b\\\\c\\nd\"");
    }
}
