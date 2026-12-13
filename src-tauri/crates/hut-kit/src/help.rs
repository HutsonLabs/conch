//! `kit`, `kit -h`/`--help`/`help` and `kit --version`, and the argparse-style usage errors
//! every command prints (`usage: ...`, `kit X: error: ...`, exit 2).

use std::io::Write;

use crate::Outcome;

/// kit's usage (src/usage.txt; it was kit/bin/kit's docstring).
pub fn usage() -> &'static str {
    include_str!("usage.txt")
}

/// A usage error as argparse reports it: `usage: <usage>` and `<prog>: error: <msg>` on
/// stderr, exit 2.
pub fn usage_error(prog: &str, usage: &str, msg: &str) -> Outcome {
    let usage = usage.trim_end();
    let usage = usage.strip_prefix("usage: ").unwrap_or(usage);
    eprintln!("usage: {usage}\n{prog}: error: {msg}");
    Outcome::Exit(2)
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
    fn usage_names_every_command() {
        let u = usage();
        assert!(u.starts_with("kit: one source for every value"), "{u:.60}");
        assert!(u.contains("kit brew status|sync"));
        for e in crate::GROUPS.iter().flat_map(|g| g.iter()) {
            // setup-worktree is the worktree-create hook's own helper.
            assert!(u.contains(&format!("kit {}", e.name)) || e.name == "setup-worktree", "usage lacks {}", e.name);
        }
    }

    #[test]
    fn version_is_the_crate_version() {
        assert_eq!(version(), concat!("kit ", env!("CARGO_PKG_VERSION")));
    }
}
