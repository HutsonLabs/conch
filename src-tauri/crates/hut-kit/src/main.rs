//! `kit`: the dispatcher.
//!
//! The command (or `hook <name>`) picks a module from the registry (the `group!` tables in each
//! group's mod.rs). A command kit lacks may be a file of
//! the repo's or the user's (commands.rs). An unknown command or hook prints kit's usage on stderr and exits 2;
//! arguments that aren't UTF-8 are refused the same way.

use std::ffi::OsString;

use hut_kit::{commands, help, Outcome};

fn main() {
    let argv: Vec<OsString> = std::env::args_os().skip(1).collect();
    std::process::exit(dispatch(&argv));
}

fn unknown(what: &str) -> i32 {
    eprintln!("{}\nkit: {what}", help::usage().trim_end());
    2
}

fn dispatch(argv: &[OsString]) -> i32 {
    let Some(args) = argv.iter().map(|a| a.to_str().map(str::to_owned)).collect::<Option<Vec<String>>>() else {
        return unknown("arguments must be UTF-8");
    };
    let outcome = match args.first().map(String::as_str) {
        None | Some("-h" | "--help" | "help") => {
            help::print(help::usage());
            let more = commands::names();
            if !more.is_empty() {
                help::print(&format!("Added here (.kit/commands, ~/.config/devkit/commands): {}", more.join(", ")));
            }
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
                None => return unknown(&format!("unknown hook {name:?}")),
            }
        }
        Some(cmd) => match hut_kit::command(cmd) {
            Some(run) => run(cmd, &args[1..]),
            None => match commands::run(cmd, &args[1..]) {
                Some(code) => Outcome::Exit(code),
                None => return unknown(&format!("unknown command {cmd:?}")),
            },
        },
    };
    let Outcome::Exit(code) = outcome;
    code
}
