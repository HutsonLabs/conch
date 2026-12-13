//! The Rust port of kit, the devkit CLI (kit/bin/kit and kit/bin/*.py).
//!
//! Every command kit has, and every `kit hook <name>`, maps to one module under
//! a group directory (hooks/, ws/, sync/, install/, ops/). A group's mod.rs
//! lists its modules and the names each answers to, through [`group!`]; that
//! line is the registry entry. A module's `run` either handles the command
//! ([`Outcome::Exit`]) or returns [`Outcome::Unported`], and then the binary
//! execs the Python kit with the same argv, stdin and env ([`shim`]).
//!
//! Porting a command touches only its module's file; adding one adds the file
//! and one line in its group's mod.rs. kit/PORT.md tracks what is ported.

/// What a command's module did with the command.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// Handled: exit with this code.
    Exit(i32),
    /// Not ported yet: the Python kit runs it instead. A module returning this
    /// must not have read stdin or written any output.
    Unported,
}

/// A command's entry point: the name it was invoked as (a module may answer to
/// several, e.g. `hosts`/`host`/`ssh`) and the arguments after it. For a hook,
/// the name is the hook's (`worktree-create`) and its JSON is on stdin.
pub type Run = fn(cmd: &str, args: &[String]) -> Outcome;

/// One registry row: a command (or hook) name and the module that runs it.
#[derive(Debug, Clone, Copy)]
pub struct Entry {
    pub name: &'static str,
    pub run: Run,
}

/// Declares a group's modules and their registry rows:
/// `group! { tidy => ["tidy", "push"], rewrite => [] }` declares `pub mod tidy;`
/// and `pub mod rewrite;` and a `COMMANDS` table routing `tidy` and `push` to
/// `tidy::run`. A module with no names is a helper the others share.
macro_rules! group {
    ($($module:ident => [$($name:literal),* $(,)?]),* $(,)?) => {
        $(
            #[allow(clippy::module_inception)]
            pub mod $module;
        )*
        /// This group's registry rows.
        pub const COMMANDS: &[$crate::Entry] = &[
            $($($crate::Entry { name: $name, run: $module::run },)*)*
        ];
    };
}
pub(crate) use group;

pub mod core;
pub mod help;
pub mod hooks;
pub mod install;
pub mod ops;
pub mod shim;
pub mod sync;
pub mod ws;

/// Top-level command groups, searched in order (`hook` is the dispatcher's own).
pub const GROUPS: &[&[Entry]] = &[
    ws::COMMANDS,
    sync::COMMANDS,
    install::COMMANDS,
    ops::COMMANDS,
];

/// The module that runs top-level command `name`, if kit has it.
pub fn command(name: &str) -> Option<Run> {
    GROUPS
        .iter()
        .flat_map(|g| g.iter())
        .find(|e| e.name == name)
        .map(|e| e.run)
}

/// The module that runs `kit hook <name>`, if kit has that hook.
pub fn hook(name: &str) -> Option<Run> {
    hooks::COMMANDS
        .iter()
        .find(|e| e.name == name)
        .map(|e| e.run)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    const KIT_PY: &str = include_str!("../../../../kit/bin/kit");

    fn names(table: &[Entry]) -> Vec<&'static str> {
        table.iter().map(|e| e.name).collect()
    }

    fn all_commands() -> Vec<&'static str> {
        GROUPS.iter().flat_map(|g| names(g)).collect()
    }

    #[test]
    fn names_are_unique() {
        for list in [all_commands(), names(hooks::COMMANDS)] {
            let set: BTreeSet<_> = list.iter().collect();
            assert_eq!(set.len(), list.len(), "duplicate registry name in {list:?}");
        }
    }

    /// Every command kit/bin/kit's main() dispatches has a module here, and
    /// nothing is registered that kit doesn't have.
    #[test]
    fn registry_matches_python_dispatch() {
        let main = &KIT_PY[KIT_PY.find("\ndef main(argv):").expect("main()")..];
        let mut python: BTreeSet<String> = BTreeSet::new();
        let cmd = regex::Regex::new(r#"cmd == "([a-z-]+)""#).unwrap();
        python.extend(cmd.captures_iter(main).map(|c| c[1].to_string()));
        let tuple = regex::Regex::new(r#"cmd in \(([^)]*)\)"#).unwrap();
        let word = regex::Regex::new(r#""([a-z-]+)""#).unwrap();
        for t in tuple.captures_iter(main) {
            python.extend(word.captures_iter(&t[1]).map(|c| c[1].to_string()));
        }
        let modules = &KIT_PY[KIT_PY.find("\nMODULES = {").expect("MODULES")..];
        let modules = &modules[..modules.find('}').unwrap()];
        let key = regex::Regex::new(r#""([a-z-]+)": ""#).unwrap();
        python.extend(key.captures_iter(modules).map(|c| c[1].to_string()));
        python.remove("hook");
        let rust: BTreeSet<String> = all_commands().into_iter().map(String::from).collect();
        assert_eq!(rust, python);
    }

    #[test]
    fn hooks_match_python() {
        let mut python: BTreeSet<String> = BTreeSet::new();
        let key = regex::Regex::new(r#""([a-z-]+)": hook_"#).unwrap();
        for table in ["\nWORKTREE_HOOKS = {", "\nHOOK_FUNCS = {"] {
            let t = &KIT_PY[KIT_PY.find(table).expect(table)..];
            let t = &t[..t.find('}').unwrap()];
            python.extend(key.captures_iter(t).map(|c| c[1].to_string()));
        }
        let rust: BTreeSet<String> = names(hooks::COMMANDS)
            .into_iter()
            .map(String::from)
            .collect();
        assert_eq!(rust, python);
    }

    #[test]
    fn lookups() {
        assert!(command("merge").is_some() && hook("worktree-create").is_some());
        assert!(command("hook").is_none() && command("nope").is_none() && hook("merge").is_none());
    }
}
