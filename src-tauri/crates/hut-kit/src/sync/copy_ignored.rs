//! `kit copy-ignored [--from DIR] [DIR]`: clone a checkout's gitignored caches (what
//! `.worktreeinclude` selects; only `.env` without one) into a worktree, copy-on-write where the
//! filesystem has it (`cp -c` on APFS, `--reflink=auto` on Linux), mtimes kept.
//!
//! Python: kit/bin/kit main's `copy-ignored` branch; the copy is ws/setup_worktree.rs's
//! (`copy_ignored`, `ignored_to_copy`, `clone_cmd`), which worktree-create's background half
//! shares.

use std::path::Path;

use crate::core::repo::{cwd, root_of, toplevel};
use crate::ws::setup_worktree::copy_ignored;
use crate::Outcome;

pub fn run(_cmd: &str, rest: &[String]) -> Outcome {
    let mut rest = rest.to_vec();
    let mut src = None;
    if let Some(i) = rest.iter().position(|a| a == "--from") {
        let Some(s) = rest.get(i + 1).cloned() else {
            return crate::help::usage_error("kit copy-ignored", "kit copy-ignored [--from DIR] [DIR]", "--from needs a directory");
        };
        src = Some(s);
        rest.drain(i..i + 2);
    }
    let here = cwd();
    let Some(dst) = toplevel(rest.first().map_or(here.as_path(), |a| Path::new(a.as_str()))) else {
        eprintln!("kit: not in a git checkout");
        return Outcome::Exit(2);
    };
    let src = match src.filter(|s| !s.is_empty()) {
        Some(s) => toplevel(Path::new(&s)),
        None => root_of(&dst),
    };
    let Some(src) = src else {
        eprintln!("kit copy-ignored: no source checkout (--from DIR names one)");
        return Outcome::Exit(1);
    };
    if src == dst {
        eprintln!("kit copy-ignored: source and destination are the same checkout");
        return Outcome::Exit(2);
    }
    for rel in copy_ignored(&src, &dst, &mut std::io::stderr()) {
        println!("cloned {rel}");
    }
    Outcome::Exit(0)
}
