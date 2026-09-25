//! Shared harness for the integration suites that drive the real app:
//! isolated `term-hut web` daemons (`daemon`), two of them paired over the
//! real peer link (`peer`), and the hut-server install fixture (`install`).
//!
//! Each suite is its own test crate and uses only part of the harness, so
//! the parts one suite leaves alone are not dead code.

#![allow(dead_code)]

pub mod daemon;
pub mod install;
pub mod peer;
