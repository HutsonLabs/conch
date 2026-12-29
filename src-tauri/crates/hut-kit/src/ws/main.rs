//! `kit main [BRANCH | --unset]`: show the integration branch and where it comes from; pin it for
//! this clone.
//!
//! Python: kit/bin/kit:main (arg parsing), `pin_main`.

use std::path::Path;

use crate::core::integration::integration_source;
use crate::core::pyrepr;
use crate::core::repo::{rev, root_of, toplevel_here};
use crate::core::run::run_git;
use crate::Outcome;

/// `kit main`: unpin (`unset`), or pin `branch` (which must exist locally), then print
/// `<branch>  (<source>)`. The exit code.
pub fn pin_main(top: &Path, branch: Option<&str>, unset: bool) -> i32 {
    let root = root_of(top).unwrap_or_else(|| top.to_path_buf());
    if unset {
        run_git(&root, &["config", "--unset", "devkit.mainPinned"]);
    } else if let Some(b) = branch.filter(|b| !b.is_empty()) {
        if rev(&root, &format!("refs/heads/{b}")).is_none() {
            eprintln!("kit main: no local branch {}", pyrepr(b));
            return 2;
        }
        let r = run_git(&root, &["config", "devkit.mainPinned", b]);
        if !r.ok() {
            // Python's git(..., check=True) raised here.
            eprintln!("kit main: git config devkit.mainPinned {b}: {}", r.stderr.trim());
            return 1;
        }
    }
    if unset || branch.is_some_and(|b| !b.is_empty()) {
        crate::ws::jj::follow(&root);
    }
    let (name, source) = integration_source(&root);
    println!("{name}  ({source})");
    0
}

pub fn run(_cmd: &str, rest: &[String]) -> Outcome {
    let Some(top) = toplevel_here() else {
        eprintln!("kit: not in a git checkout");
        return Outcome::Exit(2);
    };
    let name = rest.iter().find(|a| !a.starts_with('-')).map(String::as_str);
    Outcome::Exit(pin_main(&top, name, rest.iter().any(|a| a == "--unset")))
}
