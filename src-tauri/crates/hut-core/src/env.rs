// The app's own environment variables: `CONCH_*`, each read with the name
// releases through 26.12.15 used as its fallback (conch rename, "read old,
// write new"; the server's `CONCH_SERVER_*` are hut_proto::server_env). Every
// read of one goes through `var_os`, so the fallback lives in one place and
// the cleanup release (D12 sunset) removes it here.
//
// The new name wins when both are set. An empty value is a value: callers
// that treat empty as unset filter it themselves, as they did before.

use std::ffi::OsString;

/// `CONCH_SHELL_INTEGRATION`: the shell-integration scripts' go-ahead.
pub const SHELL_INTEGRATION: &str = "CONCH_SHELL_INTEGRATION";
/// `CONCH_ZDOTDIR`: the user's own ZDOTDIR, for the zsh shim to put back.
pub const ZDOTDIR: &str = "CONCH_ZDOTDIR";
/// `CONCH_LOG`: the app log's filter override.
pub const LOG: &str = "CONCH_LOG";
/// `CONCH_KIT`: the kit binary to run instead of the bundled one.
pub const KIT: &str = "CONCH_KIT";
/// `CONCH_PANE_ID`: the pane a shell is in, for line links.
pub const PANE_ID: &str = "CONCH_PANE_ID";

/// Each variable with the name it had through 26.12.15.
const LEGACY: [(&str, &str); 5] = [
    (SHELL_INTEGRATION, "TERM_HUT_SHELL_INTEGRATION"),
    (ZDOTDIR, "TERM_HUT_ZDOTDIR"),
    (LOG, "TERM_HUT_LOG"),
    (KIT, "TERM_HUT_KIT"),
    (PANE_ID, "TERMHUT_PANE_ID"),
];

/// `name`'s old name, `None` for a name that never had one.
pub fn legacy_name(name: &str) -> Option<&'static str> {
    LEGACY.iter().find(|(new, _)| *new == name).map(|(_, old)| *old)
}

/// Both names of `name`, new first: what a caller exporting the variable
/// sets, while a reader of the old name (a script an older version wrote, a
/// user's dotfile) may still be about.
pub fn names(name: &str) -> Vec<&str> {
    std::iter::once(name).chain(legacy_name(name)).collect()
}

/// `name`'s value, or its legacy name's when `name` is unset.
pub fn var_os(name: &str) -> Option<OsString> {
    lookup(name, |n| std::env::var_os(n))
}

/// [`var_os`] as UTF-8; a value that isn't is unset.
pub fn var(name: &str) -> Option<String> {
    var_os(name).and_then(|v| v.into_string().ok())
}

/// [`var_os`] against any environment (`get` reads one variable).
pub fn lookup(name: &str, get: impl Fn(&str) -> Option<OsString>) -> Option<OsString> {
    get(name).or_else(|| get(legacy_name(name)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<OsString> {
        let map: HashMap<String, OsString> = pairs.iter().map(|(k, v)| (k.to_string(), OsString::from(v))).collect();
        move |k| map.get(k).cloned()
    }

    #[test]
    fn the_new_name_is_read() {
        assert_eq!(lookup(LOG, env(&[("CONCH_LOG", "debug")])), Some("debug".into()));
    }

    #[test]
    fn each_old_name_is_the_fallback() {
        for (new, old) in LEGACY {
            assert_eq!(lookup(new, env(&[(old, "v")])), Some("v".into()), "{new} ← {old}");
        }
    }

    #[test]
    fn the_new_name_wins_over_the_old() {
        let both = env(&[("CONCH_KIT", "/new/kit"), ("TERM_HUT_KIT", "/old/kit")]);
        assert_eq!(lookup(KIT, both), Some("/new/kit".into()));
        let both = env(&[("CONCH_LOG", ""), ("TERM_HUT_LOG", "debug")]);
        assert_eq!(lookup(LOG, both), Some("".into()), "an empty new value still wins");
    }

    #[test]
    fn neither_is_unset() {
        assert_eq!(lookup(LOG, env(&[("RUST_LOG", "1")])), None);
        assert_eq!(lookup("HUT_PANE", env(&[("HUT_PANE", "x")])), Some("x".into()), "a name with no old one reads as itself");
    }

    #[test]
    fn names_are_new_then_old() {
        assert_eq!(names(PANE_ID), ["CONCH_PANE_ID", "TERMHUT_PANE_ID"]);
        assert_eq!(names(SHELL_INTEGRATION), ["CONCH_SHELL_INTEGRATION", "TERM_HUT_SHELL_INTEGRATION"]);
        assert_eq!(names("HUT_PANE"), ["HUT_PANE"]);
    }
}
