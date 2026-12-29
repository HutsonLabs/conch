//! kit, the devkit CLI, in Rust (it was Python: the names in "Python:" comments are its).
//!
//! Every command kit has, and every `kit hook <name>`, maps to one module under
//! a group directory (hooks/, ws/, sync/, install/, ops/). A group's mod.rs
//! lists its modules and the names each answers to, through [`group!`]; that
//! line is the registry entry. A module's `run` handles the command and
//! returns [`Outcome::Exit`].
//!
//! Adding a command adds its module file and one line in its group's mod.rs. One that only scripts other tools
//! needs no Rust: a TypeScript file in a commands folder ([`commands`]).

/// What a command's module did with the command.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// Handled: exit with this code.
    Exit(i32),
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

pub mod commands;
pub mod core;
pub mod help;
pub mod hooks;
pub mod install;
pub mod ops;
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

    /// The commands and hooks kit has: what the Python kit dispatched (kit/bin/kit's main(),
    /// MODULES, WORKTREE_HOOKS and HOOK_FUNCS) when the port finished, so none is dropped, and
    /// those added since (jobs).
    #[test]
    fn registry_is_complete() {
        let commands = "agents brew ci copy-ignored deploy epic host hosts install issues jj jobs land list main merge \
            merge-driver port prune push reap release repo-standard run secret setup-worktree sign spaces \
            spaces-migrate ssh status statusline sync tidy trace uninstall verify";
        let want: BTreeSet<&str> = commands.split_whitespace().collect();
        assert_eq!(all_commands().into_iter().collect::<BTreeSet<_>>(), want);
        let hooks = "context guard post-tool prompt session-end stop subagent-start subagent-stop worktree-create worktree-remove";
        assert_eq!(names(hooks::COMMANDS).into_iter().collect::<BTreeSet<_>>(), hooks.split_whitespace().collect());
    }

    #[test]
    fn lookups() {
        assert!(command("merge").is_some() && hook("worktree-create").is_some());
        assert!(command("hook").is_none() && command("nope").is_none() && hook("merge").is_none());
    }
}
