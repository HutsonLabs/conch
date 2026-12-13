//! `kit`: the dispatcher, kit/bin/kit's `main()` in Rust.
//!
//! The command (or `hook <name>`) picks a module from the registry (the
//! `group!` tables in each group's mod.rs). Whatever the module doesn't handle
//! yet (`Outcome::Unported`), an unknown command, or arguments that aren't
//! UTF-8 go to the Python kit unchanged (hut_kit::shim), which also gives
//! unknown commands Python's usage error.

use std::ffi::OsString;

use hut_kit::{help, shim, Outcome};

fn main() {
    let argv: Vec<OsString> = std::env::args_os().skip(1).collect();
    std::process::exit(dispatch(&argv));
}

fn dispatch(argv: &[OsString]) -> i32 {
    let Some(args) = argv
        .iter()
        .map(|a| a.to_str().map(str::to_owned))
        .collect::<Option<Vec<String>>>()
    else {
        return shim::exec(argv);
    };
    let outcome = match args.first().map(String::as_str) {
        None | Some("-h" | "--help" | "help") => {
            help::print(help::usage());
            Outcome::Exit(0)
        }
        Some("--version" | "-V") => {
            help::print(&help::version());
            Outcome::Exit(0)
        }
        // kit hook <name>: the hook's module reads its JSON from stdin.
        Some("hook") => {
            let name = args.get(1).map_or("", String::as_str);
            match hut_kit::hook(name) {
                Some(run) => run(name, args.get(2..).unwrap_or(&[])),
                None => Outcome::Unported,
            }
        }
        Some(cmd) => match hut_kit::command(cmd) {
            Some(run) => run(cmd, &args[1..]),
            None => Outcome::Unported,
        },
    };
    match outcome {
        Outcome::Exit(code) => code,
        Outcome::Unported => shim::exec(argv),
    }
}
