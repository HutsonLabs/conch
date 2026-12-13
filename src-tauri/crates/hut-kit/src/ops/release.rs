//! `kit release`: cut a release, wait for it, deploy.
//!
//! Python: kit/bin/ship.py:cmd_release (the shared parts are in ship.rs).

use crate::Outcome;

pub fn run(cmd: &str, args: &[String]) -> Outcome {
    super::ship::main(cmd, args)
}
