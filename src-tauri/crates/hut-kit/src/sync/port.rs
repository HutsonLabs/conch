//! `kit port [BRANCH]`: a stable port in 10000-19999 for a branch (the current one by default),
//! the same on every machine.
//!
//! Python: kit/bin/kit `port`, and main's `port` branch.

use sha2::{Digest, Sha256};

use crate::core::repo::{current_branch, toplevel_here};
use crate::Outcome;

/// `10000 + int(sha256(branch).hexdigest(), 16) % 10000`.
pub fn port(branch: &str) -> u32 {
    let digest = Sha256::digest(branch.as_bytes());
    10000 + digest.iter().fold(0u32, |r, b| (r * 256 + *b as u32) % 10000)
}

pub fn run(_cmd: &str, rest: &[String]) -> Outcome {
    let branch = match rest.first().filter(|b| !b.is_empty()) {
        Some(b) => Some(b.clone()),
        None => toplevel_here().and_then(|top| current_branch(&top)),
    };
    let Some(branch) = branch else {
        eprintln!("kit port: name a branch (not on one here)");
        return Outcome::Exit(2);
    };
    println!("{}", port(&branch));
    Outcome::Exit(0)
}

#[cfg(test)]
mod tests {
    use super::port;

    #[test]
    fn matches_pythons_sha256_mod() {
        // python3 -c 'import hashlib; print(10000 + int(hashlib.sha256(b"feat").hexdigest(), 16) % 10000)'
        assert_eq!((port("feat"), port("main"), port("é")), (18141, 19093, 10588));
        for b in ["a", "main", &"worktree-x".repeat(20)] {
            assert!((10000..=19999).contains(&port(b)));
        }
    }
}
