//! `kit deploy`: install builds on devices ([[device]] in .devkit.toml).
//!
//! Python: kit/bin/ship.py:cmd_deploy (the shared parts are in ship.rs).

use crate::Outcome;

pub fn run(cmd: &str, args: &[String]) -> Outcome {
    super::ship::main(cmd, args)
}
