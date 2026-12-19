// The server's environment variables: `CONCH_SERVER_*`, read with the name
// releases through 26.12.15 used, `HUT_SERVER_*`, as the fallback (conch
// rename, "read old, write new"). Every read of one goes through `var_os`,
// so the fallback lives in one place and the cleanup release (D12 sunset)
// removes it here.
//
// The new name wins when both are set. An empty value is a value: callers
// that treat empty as unset filter it themselves, as they did before.

use std::ffi::OsString;

/// What every server variable's name starts with.
pub const PREFIX: &str = "CONCH_SERVER_";

/// What it started with through 26.12.15; still read.
pub const LEGACY_PREFIX: &str = "HUT_SERVER_";

/// `CONCH_SERVER_X` → `HUT_SERVER_X`; `None` for a name without the prefix.
pub fn legacy_name(name: &str) -> Option<String> {
    name.strip_prefix(PREFIX).map(|rest| format!("{LEGACY_PREFIX}{rest}"))
}

/// Both names of `name` (a `CONCH_SERVER_*` constant), new first: what a
/// caller scrubbing or forwarding the variable handles.
pub fn names(name: &str) -> Vec<String> {
    std::iter::once(name.to_string()).chain(legacy_name(name)).collect()
}

/// `name`'s value, or its legacy name's when `name` is unset.
pub fn var_os(name: &str) -> Option<OsString> {
    lookup(name, |n| std::env::var_os(n))
}

/// [`var_os`] as UTF-8; a value that isn't is unset, as `std::env::var(..).ok()`.
pub fn var(name: &str) -> Option<String> {
    var_os(name).and_then(|v| v.into_string().ok())
}

/// [`var_os`] against any environment (`get` reads one variable), for tests
/// and for callers holding an environment of their own.
pub fn lookup(name: &str, get: impl Fn(&str) -> Option<OsString>) -> Option<OsString> {
    get(name).or_else(|| get(&legacy_name(name)?))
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
        assert_eq!(lookup("CONCH_SERVER_IDLE_MS", env(&[("CONCH_SERVER_IDLE_MS", "5")])), Some("5".into()));
    }

    #[test]
    fn the_old_name_is_the_fallback() {
        assert_eq!(lookup("CONCH_SERVER_IDLE_MS", env(&[("HUT_SERVER_IDLE_MS", "7")])), Some("7".into()));
    }

    #[test]
    fn the_new_name_wins_over_the_old() {
        let both = env(&[("CONCH_SERVER_FAULT", "panic@a"), ("HUT_SERVER_FAULT", "panic@b")]);
        assert_eq!(lookup("CONCH_SERVER_FAULT", both), Some("panic@a".into()));
    }

    #[test]
    fn an_empty_new_value_still_wins() {
        let both = env(&[("CONCH_SERVER_TAILSCALED", ""), ("HUT_SERVER_TAILSCALED", "/old.sock")]);
        assert_eq!(lookup("CONCH_SERVER_TAILSCALED", both), Some("".into()));
    }

    #[test]
    fn neither_is_unset() {
        assert_eq!(lookup("CONCH_SERVER_IDLE_MS", env(&[("TERM_HUT_LOG", "1")])), None);
    }

    #[test]
    fn names_are_new_then_old() {
        assert_eq!(names("CONCH_SERVER_FAULT"), vec!["CONCH_SERVER_FAULT", "HUT_SERVER_FAULT"]);
        assert_eq!(legacy_name("CONCH_SERVER_MANIFEST").as_deref(), Some("HUT_SERVER_MANIFEST"));
        assert_eq!(legacy_name("HUT_PANE"), None);
        assert_eq!(names("HUT_PANE"), vec!["HUT_PANE"]);
    }
}
