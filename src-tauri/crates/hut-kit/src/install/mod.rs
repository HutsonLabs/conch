//! Installing kit and machine hygiene.
//!
//! One line per module: the names it answers to (none: a helper module, not
//! dispatched). Porting a command touches only its module's file.

crate::group! {
    install => ["install"],
    uninstall => ["uninstall"],
    reap => ["reap"],
    statusline => ["statusline"],
    context => [],
}
