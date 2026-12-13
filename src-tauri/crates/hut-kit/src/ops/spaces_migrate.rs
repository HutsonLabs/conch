//! (not dispatched): a separate executable today, not a kit command.
//!
//! Python: kit/bin/spaces-migrate.

use crate::Outcome;

pub fn run(_cmd: &str, _args: &[String]) -> Outcome {
    Outcome::Unported
}
