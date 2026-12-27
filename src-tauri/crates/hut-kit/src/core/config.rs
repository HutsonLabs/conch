//! `.devkit.toml`, the manifest a repo describes itself in, as typed structs.
//!
//! Python: kit/bin/kit `load` (and the `cfg.get(...)` reads across kit/bin/*.py). The README's
//! "A repo opts in with `.devkit.toml`" section is the reference for the keys.
//!
//! Every table and key is optional, and unknown keys are ignored (kit's Python reads a dict and
//! takes what it knows). [`Manifest::raw`] keeps the whole parsed table for a key this doesn't
//! type yet. A key of the wrong type is an error naming it, where Python would fail when the key is
//! used.
//!
//! ```toml
//! main = "main"          # integration branch      squash = true   # kit merge squashes
//! flow = "main"          # or "epic" (bin/epic.py)
//! [[value]] [[copy]] [[splice]] [[derive]] [[check]] [[merge]] [land] [release] [trace] [[device]]
//! ```

use std::path::Path;

use serde::Deserialize;

use super::pyjson::Py;
use super::repo::MANIFEST;

/// A string or a list of strings (`outputs = "a"` or `outputs = ["a", "b"]`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(untagged)]
pub enum OneOrMany {
    One(String),
    Many(Vec<String>),
    #[default]
    #[serde(skip)]
    None,
}

impl OneOrMany {
    /// The strings, one or many (none when absent).
    pub fn list(&self) -> Vec<String> {
        match self {
            OneOrMany::One(s) => vec![s.clone()],
            OneOrMany::Many(v) => v.clone(),
            OneOrMany::None => Vec::new(),
        }
    }
    pub fn is_none(&self) -> bool {
        matches!(self, OneOrMany::None)
    }
}

/// The whole manifest.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Manifest {
    /// The integration branch (`kit main`'s source ".devkit.toml").
    pub main: Option<String>,
    /// kit merge squashes a branch to one commit (default true).
    pub squash: Option<bool>,
    /// "main" (kit lands and pushes main) or "epic" (main moves only by PR).
    pub flow: Option<String>,
    pub value: Vec<ValueRule>,
    pub copy: Vec<CopyRule>,
    pub splice: Vec<SpliceRule>,
    pub derive: Vec<DeriveRule>,
    pub check: Vec<CheckRule>,
    pub merge: Vec<MergeRule>,
    pub land: Option<Land>,
    pub release: Option<Release>,
    pub trace: Option<Trace>,
    pub device: Vec<Device>,
    /// Everything, as parsed (typed or not).
    #[serde(skip)]
    pub raw: toml::Table,
}

/// `[[value]]`: one source, pins rewritten from it.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct ValueRule {
    pub name: String,
    pub source: ValueSource,
    pub pins: Vec<Pin>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct ValueSource {
    pub file: String,
    /// A regex; group 1 is the value.
    pub pattern: String,
}

/// One pin of a value: a file (or tracked files matching globs) and the regex whose group 1 is
/// rewritten. `required = false`: a file without a match isn't drift.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Pin {
    pub file: Option<String>,
    pub files: Option<Vec<String>>,
    pub pattern: String,
    pub required: Option<bool>,
}

/// `[[copy]]`: a whole file copied.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct CopyRule {
    pub from: String,
    pub to: String,
}

/// `[[splice]]`: a region copied between markers.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct SpliceRule {
    pub from: String,
    pub from_start: String,
    pub from_end: String,
    pub to: String,
    pub to_start: String,
    pub to_end: String,
}

/// `[[derive]]`: a command regenerating (gitignored) outputs when inputs change.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct DeriveRule {
    pub name: String,
    /// Globs ('*' crosses '/'); absent means every file.
    pub inputs: Option<Vec<String>>,
    pub outputs: OneOrMany,
    pub run: String,
    /// The command for `kit sync --check`, if any.
    pub check: Option<String>,
}

/// `[[check]]`: a slow check run on main after it lands.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct CheckRule {
    pub name: String,
    pub inputs: Option<Vec<String>>,
    pub run: String,
}

/// `[[merge]]`: how kit-regen regenerates a committed generated file.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct MergeRule {
    /// A glob or globs.
    pub path: OneOrMany,
    pub run: Option<String>,
}

/// `[land]`: kit land's gate, enqueue command and deferral ledger.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Land {
    pub gate: Option<String>,
    pub enqueue: Option<String>,
    pub ledger: Option<String>,
    /// Commands that must pass on the exact tree about to land before `kit merge`, the stop hooks or
    /// `kit push` let the integration branch move (ws/land_check.rs). Off by default.
    pub check: OneOrMany,
    /// Seconds all of `check` may take together (default 60).
    pub check_timeout: Option<u64>,
    /// `pr = true`: `kit merge` and the stop hooks push a worktree's branch to origin and open a
    /// draft PR into the integration branch, instead of landing it there (core/integration.rs
    /// `lands_by_pr`). Off by default.
    pub pr: Option<bool>,
    /// kit issues land leaves issues with these labels out (Python's default: ["deferred:human"]).
    pub skip_labels: Option<Vec<String>>,
}

/// `[release]`: kit release.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Release {
    pub run: Option<String>,
    pub version: Option<String>,
    pub spaces: Option<bool>,
    pub devices: Option<Vec<String>>,
    pub tag: Option<String>,
    pub wait: Option<i64>,
}

/// `[trace]`: kit trace's server.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Trace {
    pub root: OneOrMany,
    pub proxy: Option<String>,
    pub mounts: Option<toml::Table>,
    pub routes: Option<String>,
    pub port: Option<i64>,
    pub host: Option<String>,
}

/// `[[device]]`: a deploy target for kit deploy / kit release.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct Device {
    pub name: Option<String>,
    pub kind: Option<String>,
    pub run: Option<String>,
    pub build: Option<String>,
    pub app: Option<String>,
    pub host: Option<String>,
    pub dest: Option<String>,
    pub device: Option<String>,
    pub bundle_id: Option<String>,
    pub launch: Option<bool>,
    pub relaunch: Option<bool>,
}

impl Manifest {
    /// Parse a manifest's text. The error is the TOML parser's (or the mistyped key's) words.
    pub fn parse(text: &str) -> Result<Manifest, String> {
        let raw: toml::Table = toml::from_str(text).map_err(|e| e.to_string())?;
        let mut m: Manifest = toml::Value::Table(raw.clone()).try_into().map_err(|e: toml::de::Error| e.to_string())?;
        m.raw = raw;
        Ok(m)
    }

    /// `squash`, defaulting to true.
    pub fn squash(&self) -> bool {
        self.squash.unwrap_or(true)
    }

    /// `[land].ledger`, else `deferred.toml`.
    pub fn ledger(&self) -> String {
        self.land.as_ref().and_then(|l| l.ledger.clone()).filter(|l| !l.is_empty()).unwrap_or_else(|| "deferred.toml".into())
    }
}

/// `<top>/.devkit.toml`, parsed: None when there is none; Err when it doesn't parse.
pub fn load(top: &Path) -> Result<Option<Manifest>, String> {
    let f = top.join(MANIFEST);
    if !f.is_file() {
        return Ok(None);
    }
    let text = std::fs::read_to_string(&f).map_err(|e| format!("{}: {e}", f.display()))?;
    Manifest::parse(&text).map(Some)
}

/// [`load`], a broken or missing manifest read as empty (Python's `load(root) or {}` under
/// `quietly`, and land.py's `config`).
pub fn load_or_default(top: &Path) -> Manifest {
    load(top).ok().flatten().unwrap_or_default()
}

/// kit's `match`: the paths matching any glob, sorted; `*` crosses `/` (fnmatch).
pub fn match_globs(paths: &[String], globs: &[String]) -> Vec<String> {
    let mut out: Vec<String> = paths.iter().filter(|p| globs.iter().any(|g| fnmatch(p, g))).cloned().collect();
    out.sort();
    out
}

/// Python's `fnmatch.fnmatchcase`: `*` any run (including `/`), `?` one char, `[seq]`/`[!seq]`.
pub fn fnmatch(name: &str, pat: &str) -> bool {
    let n: Vec<char> = name.chars().collect();
    let p: Vec<char> = pat.chars().collect();
    fn go(n: &[char], p: &[char]) -> bool {
        let (mut ni, mut pi) = (0usize, 0usize);
        let mut star: Option<(usize, usize)> = None;
        while ni < n.len() {
            if pi < p.len() {
                match p[pi] {
                    '*' => {
                        star = Some((pi, ni));
                        pi += 1;
                        continue;
                    }
                    '?' => {
                        ni += 1;
                        pi += 1;
                        continue;
                    }
                    '[' => {
                        if let Some((matched, len)) = class(&p[pi..], n[ni]) {
                            if matched {
                                ni += 1;
                                pi += len;
                                continue;
                            }
                        } else if n[ni] == '[' {
                            ni += 1;
                            pi += 1;
                            continue;
                        }
                    }
                    c if c == n[ni] => {
                        ni += 1;
                        pi += 1;
                        continue;
                    }
                    _ => {}
                }
            }
            match star {
                Some((sp, sn)) => {
                    pi = sp + 1;
                    ni = sn + 1;
                    star = Some((sp, sn + 1));
                }
                None => return false,
            }
        }
        p[pi..].iter().all(|c| *c == '*')
    }
    /// A `[...]` class at the start of `p`: (whether c matches, its length); None if unclosed.
    fn class(p: &[char], c: char) -> Option<(bool, usize)> {
        let mut i = 1;
        let neg = p.get(1) == Some(&'!');
        if neg {
            i += 1;
        }
        let start = i;
        let mut hit = false;
        while i < p.len() && (p[i] != ']' || i == start) {
            if i + 2 < p.len() && p[i + 1] == '-' && p[i + 2] != ']' {
                if p[i] <= c && c <= p[i + 2] {
                    hit = true;
                }
                i += 3;
            } else {
                if p[i] == c {
                    hit = true;
                }
                i += 1;
            }
        }
        (i < p.len()).then_some((hit != neg, i + 1))
    }
    go(&n, &p)
}

// --- TOML as values (the files kit reads that aren't a manifest) -------------------------------

/// A TOML value as a [`Py`]: tables in file order (hut-kit builds `toml` with `preserve_order`,
/// as tomllib's dicts keep it), datetimes as their text.
pub fn toml_value(v: toml::Value) -> Py {
    match v {
        toml::Value::String(s) => Py::Str(s),
        toml::Value::Integer(i) => Py::Int(i),
        toml::Value::Float(f) => Py::Float(f),
        toml::Value::Boolean(b) => Py::Bool(b),
        toml::Value::Datetime(d) => Py::Str(d.to_string()),
        toml::Value::Array(a) => Py::List(a.into_iter().map(toml_value).collect()),
        toml::Value::Table(t) => Py::Obj(t.into_iter().map(|(k, v)| (k, toml_value(v))).collect()),
    }
}

/// TOML text as a [`Py`] object (`tomllib.loads`). The error is one line, with tomllib's
/// `(at line L, column C)`.
pub fn parse_toml(text: &str) -> Result<Py, String> {
    match toml::from_str::<toml::Table>(text) {
        Ok(t) => Ok(toml_value(toml::Value::Table(t))),
        Err(e) => {
            let msg = e.message().trim_end().to_string();
            Err(match e.span() {
                Some(span) => {
                    let before = &text[..span.start.min(text.len())];
                    let line = before.matches('\n').count() + 1;
                    let col = before.rsplit('\n').next().map_or(0, |l| l.chars().count()) + 1;
                    format!("{msg} (at line {line}, column {col})")
                }
                None => msg,
            })
        }
    }
}

/// A TOML file as a [`Py`] object; Ok(None) when it can't be read (missing), Err naming the file
/// when it doesn't parse.
pub fn load_toml(path: &Path) -> Result<Option<Py>, String> {
    let Ok(text) = std::fs::read_to_string(path) else { return Ok(None) };
    parse_toml(&text).map(Some).map_err(|e| format!("{}: {e}", path.display()))
}

/// The checkout's .devkit.toml as a [`Py`] object (`kit.load` as a dict), None without one.
pub fn load_manifest(top: &Path) -> Result<Option<Py>, String> {
    let m = top.join(MANIFEST);
    if !m.is_file() {
        return Ok(None);
    }
    load_toml(&m)
}

/// ~/.config/devkit/<name> as a [`Py`] object; `{}` when missing or broken (`user_config`;
/// [`super::state::user_config`] is the same file as a `toml::Table`).
pub fn user_toml(name: &str) -> Py {
    load_toml(&super::state::config_home().join("devkit").join(name)).ok().flatten().unwrap_or_else(Py::obj)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_every_table_and_ignores_unknown_keys() {
        let m = Manifest::parse(
            r#"
main = "dev"
squash = false
mystery = 3
[[value]]
name = "version"
source = { file = "Cargo.toml", pattern = 'version = "([^"]+)"' }
pins = [{ file = "a.json", pattern = '"v": "([^"]+)"' }, { files = ["s/*.sh"], pattern = 'x', required = false }]
[[copy]]
from = "a"
to = "b"
[[splice]]
from = "a"
from_start = "<"
from_end = ">"
to = "b"
to_start = "<"
to_end = ">"
[[derive]]
name = "site"
inputs = ["design/*"]
outputs = "index.html"
run = "build"
[[check]]
name = "tests"
run = "cargo test"
[[merge]]
path = ["Cargo.lock", "x/*.lock"]
run = "cargo update -w --offline"
[land]
gate = "scripts/gate"
pr = true
other = true
[release]
run = "scripts/release.sh {version}"
devices = ["mac"]
[trace]
root = ["site", "static"]
port = 12049
[[device]]
name = "mac"
kind = "mac"
relaunch = false
"#,
        )
        .unwrap();
        assert_eq!(m.main.as_deref(), Some("dev"));
        assert!(!m.squash());
        assert_eq!(m.value[0].pins[1].files.as_deref(), Some(&["s/*.sh".to_string()][..]));
        assert_eq!(m.value[0].pins[1].required, Some(false));
        assert_eq!(m.derive[0].outputs.list(), vec!["index.html"]);
        assert_eq!(m.merge[0].path.list().len(), 2);
        assert_eq!(m.land.as_ref().unwrap().gate.as_deref(), Some("scripts/gate"));
        assert_eq!(m.land.as_ref().unwrap().pr, Some(true));
        assert_eq!(m.ledger(), "deferred.toml");
        assert_eq!(m.trace.as_ref().unwrap().root.list(), vec!["site", "static"]);
        assert_eq!(m.device[0].relaunch, Some(false));
        assert_eq!(m.raw.get("mystery").and_then(|v| v.as_integer()), Some(3));
        assert!(Manifest::parse("").unwrap().squash());
        assert!(Manifest::parse("main = [").is_err());
    }

    #[test]
    fn fnmatch_like_python() {
        assert!(fnmatch("src/a/b.rs", "src/*"));
        assert!(fnmatch("Cargo.lock", "Cargo.*"));
        assert!(fnmatch("a", "?"));
        assert!(!fnmatch("ab", "?"));
        assert!(fnmatch("x1", "x[0-9]"));
        assert!(!fnmatch("xa", "x[0-9]"));
        assert!(fnmatch("xa", "x[!0-9]"));
        assert!(fnmatch("a[", "a["));
        assert!(fnmatch("", "*"));
        assert!(!fnmatch("abc", "a*d"));
        assert_eq!(match_globs(&["b".into(), "a".into(), "c/d".into()], &["*".into()]), vec!["a", "b", "c/d"]);
    }
}
