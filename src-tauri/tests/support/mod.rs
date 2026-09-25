//! Shared harness for the integration suites that drive the real app:
//! isolated `term-hut web` daemons (`daemon`), two of them paired over the
//! real peer link (`peer`), the hut-server install fixture (`install`), SSH
//! workspaces served by hut-server end to end (`route`), the
//! `hut-server` binary for workspaces served on this machine (`server`), its
//! release and a local asset server for paired devices to install it from
//! (`assets`), and a TCP relay that takes a peer link away (`relay`).
//!
//! Each suite is its own test crate and uses only part of the harness, so
//! the parts one suite leaves alone are not dead code.

#![allow(dead_code)]

pub mod assets;
pub mod daemon;
pub mod install;
pub mod peer;
pub mod relay;
pub mod route;
pub mod server;
