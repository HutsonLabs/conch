//! `kit ci`: where GitHub Actions time goes.
//!
//! Python: kit/bin/ci.py:main.

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
