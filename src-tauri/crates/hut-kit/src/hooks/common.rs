//! What every hook but the guard shares: reading the hook's JSON, kit/bin/kit's hook dispatch
//! (error semantics), Python's `data.get(k) or default`, and the str helpers the replies need.
//!
//! Python: kit/bin/kit:main's `cmd == "hook"` branch, `quietly`, `short`.
//!
//! Dispatch, as the Python's: the JSON on stdin is read first (empty: `{}`); unreadable JSON exits 1
//! before any handler runs. `worktree-create` and `worktree-remove` exit with their handler's code,
//! and an error is `kit hook NAME: <error>` and exit 1 (Claude Code acts on these). Every other hook
//! exits 0 whatever happens; an error is `kit hook NAME: <error>` on stderr.

use std::io::{Read, Write};
use std::path::PathBuf;

use crate::core::pyjson::{self, Py};
use crate::Outcome;

/// A handler's result: Err carries the error text printed after `kit hook NAME: `.
pub type R<T> = Result<T, String>;

/// The hook's input, or the exit code when it can't be read (Python: a traceback, exit 1).
fn input(name: &str) -> Result<Py, i32> {
    let mut buf = Vec::new();
    if let Err(e) = std::io::stdin().read_to_end(&mut buf) {
        eprintln!("kit hook {name}: {e}");
        return Err(1);
    }
    let Ok(text) = String::from_utf8(buf) else {
        eprintln!("kit hook {name}: UnicodeDecodeError: stdin is not UTF-8");
        return Err(1);
    };
    pyjson::loads(if text.is_empty() { "{}" } else { &text }).map_err(|e| {
        eprintln!("kit hook {name}: json.decoder.JSONDecodeError: {e}");
        1
    })
}

/// `data.get` on something that isn't a dict: Python's AttributeError text.
fn not_a_dict(data: &Py) -> Option<String> {
    let t = match data {
        Py::Obj(_) => return None,
        Py::Null => "NoneType",
        Py::Bool(_) => "bool",
        Py::Int(_) => "int",
        Py::Float(_) => "float",
        Py::Str(_) => "str",
        Py::List(_) => "list",
    };
    Some(format!("'{t}' object has no attribute 'get'"))
}

/// A hook that must never break the session: exit 0, errors to stderr (as `{e!r}`).
pub fn run_hook(name: &str, f: impl FnOnce(&Py) -> R<()>) -> Outcome {
    run_hook_as(name, false, f)
}

/// [`run_hook`] for a handler that starts with `{**data, ...}` (UserPromptSubmit), whose error on
/// input that isn't a dict is a TypeError rather than an AttributeError.
pub fn run_hook_spread(name: &str, f: impl FnOnce(&Py) -> R<()>) -> Outcome {
    run_hook_as(name, true, f)
}

fn run_hook_as(name: &str, spread: bool, f: impl FnOnce(&Py) -> R<()>) -> Outcome {
    let data = match input(name) {
        Ok(d) => d,
        Err(code) => return Outcome::Exit(code),
    };
    if let Some(e) = not_a_dict(&data) {
        if spread {
            let t = e.split('\'').nth(1).unwrap_or("");
            eprintln!("kit hook {name}: TypeError({})", crate::core::pyrepr(&format!("'{t}' object is not a mapping")));
        } else {
            eprintln!("kit hook {name}: AttributeError({})", crate::core::pyrepr(&e));
        }
        return Outcome::Exit(0);
    }
    if let Err(e) = f(&data) {
        eprintln!("kit hook {name}: {e}");
    }
    let _ = std::io::stdout().flush();
    Outcome::Exit(0)
}

/// A worktree hook: its handler's exit code; an error is exit 1 (as `{e}`).
pub fn run_worktree_hook(name: &str, f: impl FnOnce(&Py) -> R<i32>) -> Outcome {
    let data = match input(name) {
        Ok(d) => d,
        Err(code) => return Outcome::Exit(code),
    };
    if let Some(e) = not_a_dict(&data) {
        eprintln!("kit hook {name}: {e}");
        return Outcome::Exit(1);
    }
    let code = match f(&data) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("kit hook {name}: {e}");
            1
        }
    };
    let _ = std::io::stdout().flush();
    Outcome::Exit(code)
}

/// `data.get(key) or None` for a string field: a non-empty string, else None.
pub fn s(data: &Py, key: &str) -> Option<String> {
    match data.get(key) {
        Some(Py::Str(v)) if !v.is_empty() => Some(v.clone()),
        _ => None,
    }
}

/// `data.get(key) or ""`.
pub fn s_or_empty(data: &Py, key: &str) -> String {
    s(data, key).unwrap_or_default()
}

/// `bool(data.get(key))`.
pub fn flag(data: &Py, key: &str) -> bool {
    data.get(key).is_some_and(Py::truthy)
}

/// `data.get("cwd") or os.getcwd()`.
pub fn cwd(data: &Py) -> PathBuf {
    s(data, "cwd").map(PathBuf::from).unwrap_or_else(crate::core::repo::cwd)
}

/// Print a hook decision: `print(json.dumps(out))`.
pub fn emit(out: &Py) {
    println!("{}", pyjson::dumps(out));
}

/// `str.splitlines()`.
pub use crate::hooks::guard::py::splitlines;

/// Python's whitespace (`str.isspace`).
pub use crate::hooks::guard::py::is_space;

/// `s.strip()`.
pub fn strip(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// `s[:n]` (code points).
pub fn head(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// kit's `short(text, n)`: whitespace runs collapsed, cut to n characters with `…`.
pub fn short(text: &str, n: usize) -> String {
    let t = text.split(is_space).filter(|w| !w.is_empty()).collect::<Vec<_>>().join(" ");
    if t.chars().count() <= n {
        return t;
    }
    let cut: String = t.chars().take(n - 1).collect();
    format!("{}…", cut.trim_end_matches(is_space))
}

/// `str(v)` for a TOML value, as Python prints what tomllib gives.
pub use crate::hooks::guard::kit::py_str as toml_str;

/// Python truthiness of a TOML value.
pub fn toml_truthy(v: &toml::Value) -> bool {
    match v {
        toml::Value::Boolean(b) => *b,
        toml::Value::Integer(n) => *n != 0,
        toml::Value::Float(f) => *f != 0.0,
        toml::Value::String(s) => !s.is_empty(),
        toml::Value::Array(a) => !a.is_empty(),
        toml::Value::Table(t) => !t.is_empty(),
        toml::Value::Datetime(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_like_python() {
        assert_eq!(short("a  b\n c", 40), "a b c");
        assert_eq!(short("abcdef", 4), "abc…");
        assert_eq!(short("ab cdef", 4), "ab…");
    }

    #[test]
    fn fields_as_python_reads_them() {
        let d = pyjson::loads(r#"{"a": "", "b": "x", "c": 1, "f": false, "t": [1]}"#).unwrap();
        assert_eq!(s(&d, "a"), None);
        assert_eq!(s(&d, "b").as_deref(), Some("x"));
        assert_eq!(s(&d, "c"), None);
        assert!(!flag(&d, "f") && flag(&d, "t") && !flag(&d, "nope"));
        assert_eq!(not_a_dict(&Py::List(vec![])).unwrap(), "'list' object has no attribute 'get'");
    }
}
