//! HutsonLabs operations: Spaces, secrets, signing, hosts, releases, CI, trace.
//!
//! One line per module: the names it answers to (none: a helper module, not
//! dispatched). Porting a command touches only its module's file.

crate::group! {
    spaces => ["spaces"],
    issues => ["issues"],
    epic => ["epic"],
    ship => [],
    secret => ["secret"],
    sign => ["sign"],
    brew => ["brew"],
    hosts => ["hosts", "host", "ssh"],
    ci => ["ci"],
    agents => ["agents"],
    release => ["release"],
    deploy => ["deploy"],
    repo_standard => ["repo-standard"],
    spaces_migrate => ["spaces-migrate"],
    trace => ["trace"],
    util2 => [],
}

// Helpers the ops commands share (not commands, so not in the registry).
pub(crate) mod hosts_lookup;
pub(crate) mod http;
pub(crate) mod pyjson;
pub(crate) mod util;
