//! `kit`, `kit -h`/`--help`/`help` and `kit --version`.
//!
//! The usage text is kit/bin/kit's module docstring, read from the Python
//! source at build time, so there is one copy of it while both exist.

use std::io::Write;

const KIT_PY: &str = include_str!("../../../../kit/bin/kit");

/// kit/bin/kit's docstring: the text between the first pair of `"""`.
pub fn usage() -> &'static str {
    let start = KIT_PY.find("\"\"\"").map_or(0, |i| i + 3);
    let len = KIT_PY[start..].find("\"\"\"").unwrap_or(0);
    &KIT_PY[start..start + len]
}

/// `kit --version`: the crate version, in lockstep with the app's.
pub fn version() -> String {
    format!("kit {}", env!("CARGO_PKG_VERSION"))
}

/// Writes `text` and a newline to stdout (Python's `print`), ignoring a closed
/// pipe (`kit --help | head`) rather than panicking as `println!` would.
pub fn print(text: &str) {
    let mut out = std::io::stdout().lock();
    let _ = out
        .write_all(text.as_bytes())
        .and_then(|()| out.write_all(b"\n"));
    let _ = out.flush();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_is_the_docstring() {
        let u = usage();
        assert!(u.starts_with("kit: one source for every value"), "{u:.60}");
        assert!(u.trim_end().ends_with("kit trace needs Bun."), "{u}");
        assert!(u.contains("kit brew status|sync"));
    }

    #[test]
    fn version_is_the_crate_version() {
        assert_eq!(version(), concat!("kit ", env!("CARGO_PKG_VERSION")));
    }
}
