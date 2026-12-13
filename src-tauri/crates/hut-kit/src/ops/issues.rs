//! `kit issues`: pack a milestone for /land-issues.
//!
//! Python: kit/bin/issues.py:main.

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
