//! Shared harness for the integration suites that drive the real app:
//! isolated `term-hut web` daemons (`daemon`), the conch-server install fixture
//! (`install`), SSH workspaces served by conch-server end to end (`route`), and
//! the `conch-server` binary for workspaces served on this machine (`server`).
//!
//! Each suite is its own test crate and uses only part of the harness, so
//! the parts one suite leaves alone are not dead code.

#![allow(dead_code)]

pub mod daemon;
pub mod install;
pub mod route;
pub mod server;
