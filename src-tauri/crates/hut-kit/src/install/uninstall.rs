//! `kit uninstall`: undo what installed.json records.
//!
//! Python: kit/bin/kit:main (profile parsing), uninstall.

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
