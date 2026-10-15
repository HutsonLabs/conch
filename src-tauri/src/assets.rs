// The `hutasset:` scheme: local files served to the HTML preview's sandboxed
// iframe, and nothing else.
//
// A page rendered from srcdoc has an opaque origin and no URL, so
// `<img src="logo.png">` has nothing to resolve against. preview.js injects a
// <base> pointing here, and this module decides what "here" is allowed to
// reach — which matters, because the alternative (serve any absolute path)
// would turn a preview of someone else's HTML file into a local-file read
// primitive the moment scripts are switched on.
//
// The rule is a grant list: opening a page grants that page's own directory,
// and a request is served only if it lands inside one of them. Subdirectories
// count (a site keeps its css/ and img/ below the page), `..` never does, and
// a directory is only ever added by the editor opening a file.
//
// A browser (`th web`) can't load a custom scheme, so the same grant is also
// handed out as a key: `/hutasset/<key>/<path>` on the web server reads
// `<path>` under the granted directory (web/mod.rs). The key is the whole
// credential — the sandboxed frame has an opaque origin, so its requests
// carry no login cookie — which is why it is 128 random bits, names exactly
// one directory, and is only ever sent over the authenticated websocket.
//
// A page on an SSH server (every page, on a phone) is granted the same way,
// under that server: the URL's host says which machine the path is on —
// `localhost` for this one, `r<n>` for the n-th server a grant named — so a
// grant on one machine never reads the same path on another.
use crate::ssh::SshConn;
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};

/// The machine a grant is on: this one (`None`), or `remotes()[n]`.
pub type Origin = Option<usize>;

fn granted() -> &'static Mutex<HashSet<(Origin, String)>> {
    static G: OnceLock<Mutex<HashSet<(Origin, String)>>> = OnceLock::new();
    G.get_or_init(|| Mutex::new(HashSet::new()))
}

/// The servers a grant has named, by index; an index is never reused, so a
/// URL keeps meaning the server it was made for.
fn remotes() -> &'static Mutex<Vec<SshConn>> {
    static R: OnceLock<Mutex<Vec<SshConn>>> = OnceLock::new();
    R.get_or_init(|| Mutex::new(Vec::new()))
}

/// Normalize to "/dir" with no trailing slash, so the prefix test below can
/// append one and never match a sibling ("/a/site" must not grant "/a/site2").
fn norm(dir: &str) -> Option<String> {
    if !dir.starts_with('/') || dir.contains("..") {
        return None;
    }
    let trimmed = dir.trim_end_matches('/');
    Some(if trimmed.is_empty() { String::new() } else { trimmed.to_string() })
}

/// Let the preview read files under `dir` on `conn` (this machine when
/// `None`). Called by the editor when an HTML tab opens a file. Answers the
/// URL host the page's <base> goes under, or `None` for a directory that
/// can't be granted.
pub fn grant(conn: Option<&SshConn>, dir: &str) -> Option<String> {
    let d = norm(dir)?;
    let origin = conn.map(|c| {
        let mut rs = remotes().lock().expect("assets remotes lock");
        rs.iter().position(|r| r == c).unwrap_or_else(|| {
            rs.push(c.clone());
            rs.len() - 1
        })
    });
    granted().lock().expect("assets grant lock").insert((origin, d));
    Some(host(origin))
}

/// Grant keys for browsers: key -> (origin, dir), and the reverse so the
/// same directory keeps one key however often its pages are opened.
fn keys() -> &'static Mutex<(HashMap<String, (Origin, String)>, HashMap<(Origin, String), String>)> {
    static K: OnceLock<Mutex<(HashMap<String, (Origin, String)>, HashMap<(Origin, String), String>)>> = OnceLock::new();
    K.get_or_init(|| Mutex::new((HashMap::new(), HashMap::new())))
}

/// [`grant`], for a browser: the key `/hutasset/<key>/` serves `dir` under.
/// `mint` makes a new key (128 random bits in the app; anything unique in a
/// test).
pub fn grant_key(conn: Option<&SshConn>, dir: &str, mint: impl FnOnce() -> Option<String>) -> Option<String> {
    let host = grant(conn, dir)?;
    let origin = origin_of(&host)?;
    let d = norm(dir)?;
    let mut k = keys().lock().expect("assets keys lock");
    if let Some(key) = k.1.get(&(origin, d.clone())) {
        return Some(key.clone());
    }
    let key = mint()?;
    k.0.insert(key.clone(), (origin, d.clone()));
    k.1.insert((origin, d), key.clone());
    Some(key)
}

/// The file a browser's `/hutasset/<key>/<rel>` names: the machine and the
/// absolute path, if the key is one we handed out and the path stays inside
/// its directory (the same [`is_granted`] test the scheme uses).
pub fn resolve_key(key: &str, rel: &str) -> Option<(Origin, String)> {
    let rel = rel.trim_start_matches('/');
    if rel.is_empty() {
        return None;
    }
    let (origin, dir) = keys().lock().expect("assets keys lock").0.get(key).cloned()?;
    let path = format!("{dir}/{rel}");
    is_granted(origin, &path).then_some((origin, path))
}

/// The URL host for `origin`.
fn host(origin: Origin) -> String {
    origin.map_or_else(|| "localhost".to_string(), |n| format!("r{n}"))
}

/// The machine a request's URL host names: `Some(None)` for this one,
/// `Some(Some(n))` for a server a grant named, `None` for anything else.
pub fn origin_of(host: &str) -> Option<Origin> {
    if host == "localhost" {
        return Some(None);
    }
    let n: usize = host.strip_prefix('r')?.parse().ok()?;
    (n < remotes().lock().expect("assets remotes lock").len()).then_some(Some(n))
}

/// The server `origin` reads from, `None` for this machine.
pub fn remote(origin: Origin) -> Option<SshConn> {
    origin.and_then(|n| remotes().lock().expect("assets remotes lock").get(n).cloned())
}

/// True when `path` on `origin` is inside a directory granted there.
/// Anything with a `..` component is refused outright rather than resolved
/// — this scheme never touches the filesystem to decide what it is allowed
/// to touch.
pub fn is_granted(origin: Origin, path: &str) -> bool {
    if !path.starts_with('/') || path.contains("..") {
        return false;
    }
    let dirs = granted().lock().expect("assets grant lock");
    dirs.iter().any(|(o, d)| *o == origin && path.starts_with(&format!("{d}/")))
}

/// Content types the preview actually asks for. Unknown extensions are served
/// as octet-stream, which a sandboxed frame will download-or-ignore rather
/// than execute.
pub fn mime_for(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_browser_key_serves_its_directory_and_nothing_else() {
        let mut n = 0;
        let mut mint = || {
            n += 1;
            Some(format!("k{n}"))
        };
        let key = grant_key(None, "/tmp/hutassets/keyed/", &mut mint).unwrap();
        // One key per directory, however often it's granted.
        assert_eq!(grant_key(None, "/tmp/hutassets/keyed", &mut mint).as_deref(), Some(key.as_str()));
        assert_eq!(resolve_key(&key, "shots/a.png"), Some((None, "/tmp/hutassets/keyed/shots/a.png".into())));
        assert_eq!(resolve_key(&key, "/index.html"), Some((None, "/tmp/hutassets/keyed/index.html".into())));
        assert_eq!(resolve_key(&key, "../secret.txt"), None);
        assert_eq!(resolve_key(&key, "a/../../x"), None);
        assert_eq!(resolve_key(&key, ""), None);
        assert_eq!(resolve_key("nope", "index.html"), None);
        assert_eq!(grant_key(None, "relative/dir", &mut mint), None);
    }

    #[test]
    fn a_granted_directory_serves_its_own_files_and_subdirectories() {
        grant(None, "/tmp/hutassets/site");
        assert!(is_granted(None, "/tmp/hutassets/site/index.html"));
        assert!(is_granted(None, "/tmp/hutassets/site/css/app.css"));
        assert!(is_granted(None, "/tmp/hutassets/site/img/deep/logo.png"));
    }

    #[test]
    fn nothing_outside_a_grant_is_served() {
        grant(None, "/tmp/hutassets/site");
        assert!(!is_granted(None, "/etc/passwd"));
        assert!(!is_granted(None, "/tmp/hutassets/other/x.png"));
        // The directory itself is not a file, and a sibling sharing its prefix
        // is a different directory entirely.
        assert!(!is_granted(None, "/tmp/hutassets/site"));
        assert!(!is_granted(None, "/tmp/hutassets/site2/x.png"));
    }

    #[test]
    fn traversal_is_refused_rather_than_resolved() {
        grant(None, "/tmp/hutassets/site");
        assert!(!is_granted(None, "/tmp/hutassets/site/../../../etc/passwd"));
        assert!(!is_granted(None, "/tmp/hutassets/site/css/../../../../etc/passwd"));
        // And a grant can't be laundered through one either.
        grant(None, "/tmp/hutassets/site/../../..");
        assert!(!is_granted(None, "/etc/passwd"));
    }

    #[test]
    fn relative_paths_are_never_granted() {
        grant(None, "relative/dir");
        assert!(!is_granted(None, "relative/dir/x.png"));
        assert!(!is_granted(None, "x.png"));
    }

    #[test]
    fn a_trailing_slash_grants_the_same_directory() {
        grant(None, "/tmp/hutassets/slash/");
        assert!(is_granted(None, "/tmp/hutassets/slash/a.png"));
    }

    #[test]
    fn a_server_grant_reads_that_server_and_only_that_server() {
        let a = SshConn { host: "assets-a".into(), user: None, port: None };
        let b = SshConn { host: "assets-b".into(), user: None, port: None };
        let host = grant(Some(&a), "/srv/site").unwrap();
        let origin = origin_of(&host).unwrap();
        assert_eq!(remote(origin), Some(a.clone()));
        assert!(is_granted(origin, "/srv/site/style.css"));
        // The same path is not granted on this machine or on another server.
        assert!(!is_granted(None, "/srv/site/style.css"));
        let other = origin_of(&grant(Some(&b), "/elsewhere").unwrap()).unwrap();
        assert_ne!(other, origin);
        assert!(!is_granted(other, "/srv/site/style.css"));
        // A server named twice keeps its host, so an open page's URLs hold.
        assert_eq!(grant(Some(&a), "/srv/other").unwrap(), host);
    }

    #[test]
    fn only_hosts_a_grant_made_are_origins() {
        assert_eq!(origin_of("localhost"), Some(None));
        assert_eq!(origin_of("example.com"), None);
        assert_eq!(origin_of("r999999"), None);
        assert_eq!(grant(None, "/tmp/hutassets/host").as_deref(), Some("localhost"));
        assert_eq!(grant(None, "relative"), None);
    }

    #[test]
    fn content_types_cover_what_a_page_loads() {
        assert_eq!(mime_for("/a/app.css"), "text/css; charset=utf-8");
        assert_eq!(mime_for("/a/LOGO.PNG"), "image/png");
        assert_eq!(mime_for("/a/f.woff2"), "font/woff2");
        assert_eq!(mime_for("/a/blob"), "application/octet-stream");
    }
}
