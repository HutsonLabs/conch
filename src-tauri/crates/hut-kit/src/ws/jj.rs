//! `kit jj`: `kit jj adopt|status`.
//!
//! Python: kit/bin/jjvcs.py:main.

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
