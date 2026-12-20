//! HTTP for kit, through curl: one transport for every command that talks to a server (the
//! Spaces and Jira APIs in kit spaces and kit epic, Homebrew's livecheck, the GitHub probe and
//! downloads in kit brew, the Spaces API in kit spaces-migrate). No TLS stack in kit: curl is on
//! every Mac and every Linux kit supports, and Homebrew requires it.
//!
//! [`request`] keeps the URL and the headers (a token) off curl's argv: they go in a config on its
//! stdin; a body goes in a 0600 file in a private temp dir. [`curl`] runs curl with arguments
//! (brew's redirects and downloads). A refused connection or a timeout is worded as Python's
//! urllib words it ([`error`]); other failures carry curl's own text. Headers are never logged.

use std::process::Command;

use super::sys::{run, run_capture, strerror, text, Ran, TempDir};

/// A response: status, headers (names lowercased; the last of repeated ones) and body.
#[derive(Debug, Clone, Default)]
pub struct Resp {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Resp {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().rev().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
}

/// `curl -sS --proto =http,https <args>`. A curl that can't start is exit 127 with the reason.
pub fn curl(args: &[&str]) -> Ran {
    let mut argv = vec!["curl", "-sS", "--proto", "=http,https"];
    argv.extend_from_slice(args);
    run(&argv, None, &[]).unwrap_or_else(|e| Ran { code: 127, stdout: String::new(), stderr: format!("curl: {}", strerror(&e)) })
}

/// What a failed curl means, in urllib's words where the two share a failure: a refused
/// connection (exit 7) is `[Errno 61] Connection refused`, a timeout (exit 28) `timed out`;
/// otherwise curl's own line without its `curl: (N) ` prefix. curl words a refusal three ways
/// across versions (the errno's text in older ones, "Couldn't connect to server" in macOS 26's
/// 8.7, "Could not connect to server" in newer ones), so all three count.
pub fn error(code: i32, stderr: &str) -> String {
    let msg = stderr.trim();
    let refused = ["Connection refused", "Couldn't connect", "Could not connect"];
    if code == 7 && refused.iter().any(|r| msg.contains(r)) {
        let e = std::io::Error::from_raw_os_error(libc::ECONNREFUSED);
        return format!("[Errno {}] {}", libc::ECONNREFUSED, strerror(&e));
    }
    if code == 28 {
        return "timed out".into();
    }
    let msg = match msg.strip_prefix("curl: (") {
        Some(rest) => rest.split_once(") ").map_or(msg, |(_, m)| m),
        None => msg,
    };
    if msg.is_empty() {
        format!("curl exit {code}")
    } else {
        msg.to_string()
    }
}

/// A curl config string.
pub fn curl_quote(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', "\\n").replace('\r', "\\r"))
}

/// `METHOD url` with these headers and body, `timeout` seconds at most: the response (any
/// status), or Err `METHOD url: <reason>` when there is none.
pub fn request(method: &str, url: &str, headers: &[(&str, String)], body: Option<&[u8]>, timeout: u64) -> Result<Resp, String> {
    let fail = |e: String| format!("{method} {url}: {e}");
    let td = TempDir::new("kit-http-").map_err(|e| fail(e.to_string()))?;
    let hdr = td.0.join("headers");
    let out = td.0.join("body");
    let mut cfg = vec![
        "silent".to_string(),
        "show-error".into(),
        "proto = \"=http,https\"".into(),
        format!("max-time = {}", timeout.max(1)),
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
        use std::os::unix::fs::OpenOptionsExt;
        let data = td.0.join("data");
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&data).map_err(|e| fail(e.to_string()))?;
        std::io::Write::write_all(&mut f, b).map_err(|e| fail(e.to_string()))?;
        cfg.push(format!("data-binary = {}", curl_quote(&format!("@{}", data.display()))));
    }
    let mut c = Command::new("curl");
    c.args(["-K", "-"]);
    let input = cfg.join("\n") + "\n";
    let o = match run_capture(c, Some(input.as_bytes()), None) {
        Ok(Some(o)) => o,
        Ok(None) => return Err(fail("timed out".into())),
        Err(e) => return Err(fail(format!("curl: {}", strerror(&e)))),
    };
    if !o.status.success() {
        return Err(fail(error(o.status.code().unwrap_or(1), &text(&o.stderr))));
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
    Ok(Resp { status, headers: hs, body: std::fs::read(&out).unwrap_or_default() })
}

// --- encodings ---------------------------------------------------------------------------------

/// Standard base64 with padding (`base64.b64encode`).
pub fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (b[0] as u32) << 16 | (b[1] as u32) << 8 | b[2] as u32;
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(T[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// `urllib.parse.quote(s, safe)`.
pub fn quote(s: &str, safe: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"_.-~".contains(&b) || safe.as_bytes().contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// `urllib.parse.urlencode(pairs)` (quote_plus on keys and values).
pub fn urlencode(pairs: &[(&str, &str)]) -> String {
    let qp = |s: &str| quote(s, " ").replace(' ', "+");
    pairs
        .iter()
        .map(|(k, v)| format!("{}={}", qp(k), qp(v)))
        .collect::<Vec<_>>()
        .join("&")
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
    fn requests_keep_the_token_off_argv_and_return_any_status() {
        let srv = serve(|r| {
            assert_eq!(r.header("Authorization"), Some("token sekrit"));
            json(200, &format!("{{\"m\": \"{}\", \"n\": {}}}", r.method, r.body.len()))
        });
        let url = format!("{}/api/v1/x", srv.base);
        let h = [("Authorization", "token sekrit".to_string())];
        let a = request("PATCH", &url, &h, Some(b"{}"), 10).unwrap();
        assert_eq!((a.status, text(&a.body)), (200, "{\"m\": \"PATCH\", \"n\": 2}".into()));
        assert_eq!(a.header("content-type"), Some("application/json"));
        let srv = serve(|_| json(404, "{\"message\": \"no\"}"));
        assert_eq!(request("GET", &format!("{}/x", srv.base), &[], None, 5).unwrap().status, 404);
    }

    #[test]
    fn a_refusal_is_worded_as_urllib_words_it() {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        drop(l);
        let url = format!("http://127.0.0.1:{port}/");
        let e = request("GET", &url, &[], None, 5).unwrap_err();
        let refused = format!("[Errno {}] {}", libc::ECONNREFUSED, strerror(&std::io::Error::from_raw_os_error(libc::ECONNREFUSED)));
        assert_eq!(e, format!("GET {url}: {refused}"));
        // Every curl's wording of a refusal, not only the installed one's: older curls name the
        // errno, 8.7 says "Couldn't", newer ones (CI's macOS 27) "Could not".
        for line in [
            "curl: (7) Failed to connect to 127.0.0.1 port 9 after 0 ms: Connection refused",
            "curl: (7) Failed to connect to 127.0.0.1 port 9 after 0 ms: Couldn't connect to server",
            "curl: (7) Failed to connect to 127.0.0.1 port 9 after 0 ms: Could not connect to server",
        ] {
            assert_eq!(error(7, line), refused, "{line}");
        }
        // An exit 7 that is not a refusal keeps curl's words.
        assert_eq!(error(7, "curl: (7) Failed to connect to 10.0.0.1 port 9 after 3 ms: Network is unreachable"), "Failed to connect to 10.0.0.1 port 9 after 3 ms: Network is unreachable");
        assert_eq!(error(28, "curl: (28) Operation timed out"), "timed out");
        assert_eq!(error(6, "curl: (6) Could not resolve host: x"), "Could not resolve host: x");
        assert_eq!(error(3, ""), "curl exit 3");
    }

    #[test]
    fn curl_quote_escapes() {
        assert_eq!(curl_quote("a\"b\\c\nd"), "\"a\\\"b\\\\c\\nd\"");
    }

    #[test]
    fn encodings() {
        assert_eq!(base64(b"user:tok"), "dXNlcjp0b2s=");
        assert_eq!(quote("a b/c", "/"), "a%20b/c");
        assert_eq!(urlencode(&[("q", "a b&c")]), "q=a+b%26c");
    }
}
