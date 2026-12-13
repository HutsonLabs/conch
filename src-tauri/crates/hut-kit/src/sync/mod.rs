//! Values, copies, splices, derives and checks (.devkit.toml), and small helpers.
//!
//! One line per module: the names it answers to (none: a helper module, not
//! dispatched). Porting a command touches only its module's file.

crate::group! {
    sync => ["sync"],
    verify => ["verify"],
    check => [],
    merge_driver => ["merge-driver"],
    copy_ignored => ["copy-ignored"],
    port => ["port"],
    run => ["run"],
}
