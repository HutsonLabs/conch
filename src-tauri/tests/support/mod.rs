//! Shared harness for the integration suites that drive the real app:
//! isolated `term-hut web` daemons (`daemon`) and two of them paired over
//! the real peer link (`peer`).

pub mod daemon;
pub mod peer;
