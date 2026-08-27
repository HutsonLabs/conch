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
// a directory is only ever added by the editor opening a local file.
use std::collections::HashSet;
use std::sync::{Mutex, OnceLock};

fn granted() -> &'static Mutex<HashSet<String>> {
    static G: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    G.get_or_init(|| Mutex::new(HashSet::new()))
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

/// Let the preview read files under `dir`. Called by the editor when an HTML
/// tab opens a local file.
pub fn grant(dir: &str) {
    if let Some(d) = norm(dir) {
        granted().lock().expect("assets grant lock").insert(d);
    }
}

/// True when `path` is inside a granted directory. Anything with a `..`
/// component is refused outright rather than resolved — this scheme never
/// touches the filesystem to decide what it is allowed to touch.
pub fn is_granted(path: &str) -> bool {
    if !path.starts_with('/') || path.contains("..") {
        return false;
    }
    let dirs = granted().lock().expect("assets grant lock");
    dirs.iter().any(|d| path.starts_with(&format!("{d}/")))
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
    fn a_granted_directory_serves_its_own_files_and_subdirectories() {
        grant("/tmp/hutassets/site");
        assert!(is_granted("/tmp/hutassets/site/index.html"));
        assert!(is_granted("/tmp/hutassets/site/css/app.css"));
        assert!(is_granted("/tmp/hutassets/site/img/deep/logo.png"));
    }

    #[test]
    fn nothing_outside_a_grant_is_served() {
        grant("/tmp/hutassets/site");
        assert!(!is_granted("/etc/passwd"));
        assert!(!is_granted("/tmp/hutassets/other/x.png"));
        // The directory itself is not a file, and a sibling sharing its prefix
        // is a different directory entirely.
        assert!(!is_granted("/tmp/hutassets/site"));
        assert!(!is_granted("/tmp/hutassets/site2/x.png"));
    }

    #[test]
    fn traversal_is_refused_rather_than_resolved() {
        grant("/tmp/hutassets/site");
        assert!(!is_granted("/tmp/hutassets/site/../../../etc/passwd"));
        assert!(!is_granted("/tmp/hutassets/site/css/../../../../etc/passwd"));
        // And a grant can't be laundered through one either.
        grant("/tmp/hutassets/site/../../..");
        assert!(!is_granted("/etc/passwd"));
    }

    #[test]
    fn relative_paths_are_never_granted() {
        grant("relative/dir");
        assert!(!is_granted("relative/dir/x.png"));
        assert!(!is_granted("x.png"));
    }

    #[test]
    fn a_trailing_slash_grants_the_same_directory() {
        grant("/tmp/hutassets/slash/");
        assert!(is_granted("/tmp/hutassets/slash/a.png"));
    }

    #[test]
    fn content_types_cover_what_a_page_loads() {
        assert_eq!(mime_for("/a/app.css"), "text/css; charset=utf-8");
        assert_eq!(mime_for("/a/LOGO.PNG"), "image/png");
        assert_eq!(mime_for("/a/f.woff2"), "font/woff2");
        assert_eq!(mime_for("/a/blob"), "application/octet-stream");
    }
}
