//! `kit secret`: secrets in the OS keychain, never in argv, committed files or output.
//!
//! Python: kit/bin/secret.py (its docstring is the help text, read at build
//! time). macOS keeps values in the login keychain through /usr/bin/security
//! (the value goes in on its stdin, hex-encoded); Linux in the Secret Service
//! through secret-tool; the file store ($XDG_CONFIG_HOME/devkit/secrets/NAME,
//! 0600 in 0700) is the fallback and the only backend with
//! KIT_SECRET_BACKEND=file. Nothing here prints a value except `get`, and no
//! error message carries one.
//!
//! Arguments are parsed as argparse did (unique `--opt` abbreviations included); what it
//! refused is refused with its message and exit 2.

use std::fs;
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use super::util2::{self, Json};
use crate::help::ArgError;
use crate::Outcome;

const HELP: &str = include_str!("help/secret.txt");
pub const SERVICE: &str = "devkit";
pub const SECURITY: &str = "/usr/bin/security";
/// name: (path under HOME, note), in secret.py's order.
pub const KNOWN: &[(&str, &str, &str)] = &[
    ("spaces", "code/.spaces-tok", "Spaces (spaces.hutson.cloud) API token"),
    ("site", "code/.site-tok", "site deploy token"),
    ("hearth-admin", "code/hearth/admin-key", "Hearth admin login"),
    ("hardcover", "code/hearth/hardcover-api-key", "Hardcover API key"),
];

fn known(name: &str) -> Option<(&'static str, &'static str)> {
    KNOWN
        .iter()
        .find(|(n, _, _)| *n == name)
        .map(|(_, rel, note)| (*rel, *note))
}

/// Why an operation didn't give a value. `Exit` is Python's SystemExit(msg):
/// the message on stderr, exit 1.
#[derive(Debug, Clone, PartialEq)]
pub enum Error {
    Missing(String),
    Unavailable(String),
    Runtime(String),
    Exit(String),
}

impl Error {
    pub fn message(&self) -> &str {
        match self {
            Error::Missing(m) | Error::Unavailable(m) | Error::Runtime(m) | Error::Exit(m) => m,
        }
    }
}

type Res<T> = Result<T, Error>;

/// Python's `repr(str)`.
pub fn py_repr(s: &str) -> String {
    let q = if s.contains('\'') && !s.contains('"') { '"' } else { '\'' };
    let mut out = String::new();
    out.push(q);
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c == q => {
                out.push('\\');
                out.push(c);
            }
            c if (c as u32) < 0x20 || c as u32 == 0x7f => out.push_str(&format!("\\x{:02x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push(q);
    out
}

fn name_ok(name: &str) -> bool {
    !name.is_empty() && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
}

pub fn check_name(name: &str) -> Res<()> {
    if name_ok(name) {
        Ok(())
    } else {
        Err(Error::Exit(format!(
            "kit secret: bad name {} (letters, digits, - and _ only)",
            py_repr(name)
        )))
    }
}

/// Values are stored without trailing whitespace.
pub fn clean(v: &str) -> String {
    v.trim_end().to_string()
}

// ---------------------------------------------------------------- context

/// Which backend values go to.
#[derive(Debug, Clone, PartialEq)]
pub enum Kind {
    File,
    Keychain(PathBuf),
    SecretTool,
}

/// Where things are: from the environment in the CLI, explicit in tests.
#[derive(Debug, Clone)]
pub struct Ctx {
    pub config: PathBuf,
    pub home: PathBuf,
    pub kind: Kind,
}

impl Ctx {
    /// The environment's: KIT_SECRET_BACKEND (file|keychain|secret-tool), else the platform's.
    pub fn from_env() -> Res<Ctx> {
        let forced = std::env::var("KIT_SECRET_BACKEND").unwrap_or_default();
        let kind = match forced.trim() {
            "file" => Kind::File,
            "keychain" => Kind::Keychain(SECURITY.into()),
            "secret-tool" => Kind::SecretTool,
            "" => {
                if cfg!(target_os = "macos") && util2::access_x(Path::new(SECURITY)) {
                    Kind::Keychain(SECURITY.into())
                } else if util2::which("secret-tool").is_some() {
                    Kind::SecretTool
                } else {
                    Kind::File
                }
            }
            f => {
                return Err(Error::Exit(format!(
                    "kit secret: KIT_SECRET_BACKEND={f}: use file, keychain or secret-tool"
                )))
            }
        };
        Ok(Ctx {
            config: util2::xdg_config().join("devkit"),
            home: util2::home(),
            kind,
        })
    }

    pub fn index_path(&self) -> PathBuf {
        self.config.join("secrets.toml")
    }

    fn file_dir(&self) -> PathBuf {
        self.config.join("secrets")
    }

    fn stores(&self) -> Vec<Store> {
        let file = Store::File(self.file_dir());
        match &self.kind {
            Kind::File => vec![file],
            Kind::Keychain(bin) => vec![Store::Keychain(bin.clone()), file],
            Kind::SecretTool => vec![Store::SecretTool, file],
        }
    }
}

// ---------------------------------------------------------------- index

/// name → its table (note, legacy, ...), in file order.
pub fn read_index(ctx: &Ctx) -> Res<Vec<(String, Json)>> {
    let p = ctx.index_path();
    let text = match fs::read(&p) {
        Ok(b) => String::from_utf8_lossy(&b).into_owned(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(Error::Runtime(e.to_string())),
    };
    let data = util2::parse_toml(&text)
        .map_err(|e| Error::Exit(format!("kit secret: {}: {e}", p.display())))?;
    let mut out = Vec::new();
    if let Some(Json::Obj(kv)) = data.get("secret") {
        for (k, v) in kv {
            if matches!(v, Json::Obj(_)) {
                out.push((k.clone(), v.clone()));
            }
        }
    }
    Ok(out)
}

/// secret.py's toml_str.
pub fn toml_str(s: &str) -> String {
    let mut out = String::from("\"");
    for ch in s.chars() {
        match ch {
            '"' | '\\' => {
                out.push('\\');
                out.push(ch);
            }
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 || c as u32 == 0x7f => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Python's str() of a TOML value, for the index's note/legacy.
fn py_str(v: &Json) -> String {
    match v {
        Json::Str(s) => s.clone(),
        Json::Bool(b) => if *b { "True" } else { "False" }.into(),
        Json::Int(i) => i.to_string(),
        other => util2::py_dumps(other, None),
    }
}

pub fn write_index(ctx: &Ctx, entries: &[(String, Json)]) -> Res<()> {
    let mut lines = vec![
        "# kit secret: names and notes only; values are in the keychain or file store (kit secret get NAME).".to_string(),
        String::new(),
    ];
    let mut sorted: Vec<&(String, Json)> = entries.iter().collect();
    sorted.sort_by(|a, b| a.0.cmp(&b.0));
    for (name, e) in sorted {
        lines.push(format!("[secret.{name}]"));
        for key in ["note", "legacy"] {
            if let Some(v) = e.get(key).filter(|v| v.truthy()) {
                lines.push(format!("{key} = {}", toml_str(&py_str(v))));
            }
        }
        let mut rest: Vec<&(String, Json)> = e.as_obj().map(|o| o.iter().collect()).unwrap_or_default();
        rest.sort_by(|a, b| a.0.cmp(&b.0));
        for (k, v) in rest {
            if k != "note" && k != "legacy" {
                if let Json::Str(s) = v {
                    lines.push(format!("{k} = {}", toml_str(s)));
                }
            }
        }
        lines.push(String::new());
    }
    let p = ctx.index_path();
    let io = |e: std::io::Error| Error::Runtime(e.to_string());
    fs::create_dir_all(p.parent().unwrap()).map_err(io)?;
    let tmp = p.with_file_name("secrets.toml.tmp");
    fs::write(&tmp, lines.join("\n")).map_err(io)?;
    fs::rename(&tmp, &p).map_err(io)
}

pub fn update_index(
    ctx: &Ctx,
    name: &str,
    note: Option<&str>,
    legacy: Option<&str>,
    remove: bool,
) -> Res<()> {
    let mut entries = read_index(ctx)?;
    if remove {
        let Some(i) = entries.iter().position(|(k, _)| k == name) else {
            return Ok(());
        };
        entries.remove(i);
    } else {
        let i = match entries.iter().position(|(k, _)| k == name) {
            Some(i) => i,
            None => {
                entries.push((name.to_string(), Json::obj()));
                entries.len() - 1
            }
        };
        let e = &mut entries[i].1;
        match note.filter(|n| !n.is_empty()) {
            Some(n) => e.set("note", Json::str(n)),
            None => {
                if !e.get("note").is_some_and(Json::truthy) {
                    if let Some((_, k)) = known(name) {
                        e.set("note", Json::str(k));
                    }
                }
            }
        }
        if let Some(l) = legacy.filter(|l| !l.is_empty()) {
            e.set("legacy", Json::str(l));
        }
    }
    write_index(ctx, &entries)
}

pub fn legacy_path(ctx: &Ctx, name: &str) -> Res<Option<PathBuf>> {
    let idx = read_index(ctx)?;
    if let Some((_, e)) = idx.iter().find(|(k, _)| k == name) {
        if let Some(l) = e.get("legacy").filter(|v| v.truthy()) {
            return Ok(Some(util2::expanduser(&py_str(l))));
        }
    }
    Ok(known(name).map(|(rel, _)| ctx.home.join(rel)))
}

// ---------------------------------------------------------------- backends

enum Store {
    File(PathBuf),
    Keychain(PathBuf),
    SecretTool,
}

const NOT_FOUND: i32 = 44; // errSecItemNotFound as security's exit status

fn ran(argv: &[&str], input: Option<&str>) -> Res<util2::Ran> {
    util2::run(argv, input, &[])
        .map_err(|e| Error::Runtime(format!("{}: {}", argv[0], util2::strerror(&e))))
}

/// The value from `find-generic-password -g`'s stderr: `password: "text"` or `password: 0xHEX  "..."`.
pub fn parse_security(stderr: &str) -> Option<String> {
    for line in stderr.lines() {
        let Some(rest) = line.strip_prefix("password:") else {
            continue;
        };
        let rest = rest.trim();
        if rest.is_empty() {
            return Some(String::new());
        }
        if let Some(hex) = rest.strip_prefix("0x") {
            let hex = hex.split_whitespace().next().unwrap_or("");
            let bytes: Vec<u8> = (0..hex.len() / 2)
                .filter_map(|i| u8::from_str_radix(hex.get(2 * i..2 * i + 2)?, 16).ok())
                .collect();
            return Some(String::from_utf8_lossy(&bytes).into_owned());
        }
        if rest.len() >= 2 && rest.starts_with('"') && rest.ends_with('"') {
            return Some(rest[1..rest.len() - 1].to_string());
        }
        return Some(rest.to_string());
    }
    None
}

fn keychain_fail(r: &util2::Ran, what: &str) -> Error {
    let msg = if r.stderr.is_empty() { &r.stdout } else { &r.stderr }.trim().to_string();
    if msg.contains("User interaction is not allowed") || msg.contains("-25308") || msg.contains("-25293") {
        return Error::Unavailable(
            "the login keychain can't be opened from this session (a launchd Background session, or the keychain is locked)".into(),
        );
    }
    let msg = if msg.is_empty() { format!("exit {}", r.code) } else { msg };
    Error::Runtime(format!("security {what}: {msg}"))
}

fn secret_tool_fail(r: &util2::Ran, what: &str) -> Error {
    let msg = if r.stderr.is_empty() { &r.stdout } else { &r.stderr }.trim().to_string();
    let msg = if msg.is_empty() { format!("exit {}", r.code) } else { msg };
    Error::Unavailable(format!("secret-tool {what}: {msg}"))
}

fn hex(s: &str) -> String {
    s.bytes().map(|b| format!("{b:02x}")).collect()
}

impl Store {
    fn name(&self) -> &'static str {
        match self {
            Store::File(_) => "file",
            Store::Keychain(_) => "keychain",
            Store::SecretTool => "secret-tool",
        }
    }

    fn get(&self, name: &str) -> Res<String> {
        match self {
            Store::File(d) => match fs::read(d.join(name)) {
                Ok(b) => Ok(String::from_utf8_lossy(&b).into_owned()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Err(Error::Missing(name.into())),
                Err(e) => Err(Error::Runtime(e.to_string())),
            },
            Store::Keychain(bin) => {
                let r = ran(
                    &[&bin.to_string_lossy(), "find-generic-password", "-s", SERVICE, "-a", name, "-g"],
                    None,
                )?;
                if r.code == NOT_FOUND {
                    return Err(Error::Missing(name.into()));
                }
                if r.code != 0 {
                    return Err(keychain_fail(&r, "find-generic-password"));
                }
                parse_security(&r.stderr).ok_or_else(|| {
                    Error::Runtime("security find-generic-password: no password in its output".into())
                })
            }
            Store::SecretTool => {
                let r = ran(&["secret-tool", "lookup", "service", SERVICE, "account", name], None)?;
                if r.code == 0 {
                    return Ok(r.stdout);
                }
                if !r.stderr.trim().is_empty() {
                    return Err(secret_tool_fail(&r, "lookup"));
                }
                Err(Error::Missing(name.into()))
            }
        }
    }

    fn has(&self, name: &str) -> Res<bool> {
        match self {
            Store::File(d) => Ok(d.join(name).is_file()),
            Store::Keychain(bin) => {
                let r = ran(
                    &[&bin.to_string_lossy(), "find-generic-password", "-s", SERVICE, "-a", name],
                    None,
                )?;
                if r.code == NOT_FOUND {
                    return Ok(false);
                }
                if r.code != 0 {
                    return Err(keychain_fail(&r, "find-generic-password"));
                }
                Ok(true)
            }
            Store::SecretTool => match self.get(name) {
                Ok(_) => Ok(true),
                Err(Error::Missing(_)) => Ok(false),
                Err(e) => Err(e),
            },
        }
    }

    fn set(&self, name: &str, value: &str) -> Res<()> {
        match self {
            Store::File(d) => {
                let io = |e: std::io::Error| Error::Runtime(e.to_string());
                fs::create_dir_all(d).map_err(io)?;
                fs::set_permissions(d, fs::Permissions::from_mode(0o700)).map_err(io)?;
                let tmp = d.join(format!(".{name}.tmp"));
                let mut f = fs::OpenOptions::new()
                    .write(true)
                    .create(true)
                    .truncate(true)
                    .mode(0o600)
                    .open(&tmp)
                    .map_err(io)?;
                f.write_all(value.as_bytes()).map_err(io)?;
                drop(f);
                fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600)).map_err(io)?;
                fs::rename(&tmp, d.join(name)).map_err(io)
            }
            Store::Keychain(bin) => {
                // One command line on stdin: the name is [A-Za-z0-9_-] and the value hex, so no quoting.
                let line = format!(
                    "add-generic-password -U -s {SERVICE} -a {name} -l devkit-{name} -X {}\n",
                    hex(value)
                );
                let r = ran(&[&bin.to_string_lossy(), "-i"], Some(&line))?;
                if r.code != 0 || r.stderr.contains("returned") {
                    return Err(keychain_fail(&r, "add-generic-password"));
                }
                Ok(())
            }
            Store::SecretTool => {
                let label = format!("--label=devkit {name}");
                let r = ran(
                    &["secret-tool", "store", &label, "service", SERVICE, "account", name],
                    Some(value),
                )?;
                if r.code != 0 {
                    return Err(secret_tool_fail(&r, "store"));
                }
                Ok(())
            }
        }
    }

    fn rm(&self, name: &str) -> Res<bool> {
        match self {
            Store::File(d) => match fs::remove_file(d.join(name)) {
                Ok(()) => Ok(true),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
                Err(e) => Err(Error::Runtime(e.to_string())),
            },
            Store::Keychain(bin) => {
                let r = ran(
                    &[&bin.to_string_lossy(), "delete-generic-password", "-s", SERVICE, "-a", name],
                    None,
                )?;
                if r.code == NOT_FOUND {
                    return Ok(false);
                }
                if r.code != 0 {
                    return Err(keychain_fail(&r, "delete-generic-password"));
                }
                Ok(true)
            }
            Store::SecretTool => {
                let had = self.has(name)?;
                let r = ran(&["secret-tool", "clear", "service", SERVICE, "account", name], None)?;
                if r.code != 0 && !r.stderr.trim().is_empty() {
                    return Err(secret_tool_fail(&r, "clear"));
                }
                Ok(had)
            }
        }
    }
}

// ---------------------------------------------------------------- the API (sign uses it)

/// (value, where) or Missing. where is the backend's name, or the legacy file's path.
pub fn lookup(ctx: &Ctx, name: &str) -> Res<(String, String)> {
    check_name(name)?;
    let mut unavailable = None;
    for s in ctx.stores() {
        match s.get(name) {
            Ok(v) => return Ok((clean(&v), s.name().to_string())),
            Err(Error::Missing(_)) => {}
            Err(Error::Unavailable(m)) => unavailable = Some(m),
            Err(e) => return Err(e),
        }
    }
    if let Some(lp) = legacy_path(ctx, name)? {
        if lp.is_file() {
            let text = fs::read(&lp).map_err(|e| Error::Runtime(e.to_string()))?;
            return Ok((
                clean(&String::from_utf8_lossy(&text)),
                lp.to_string_lossy().into_owned(),
            ));
        }
    }
    let mut msg = format!("no secret {}", py_repr(name));
    if let Some(u) = unavailable {
        msg.push_str(&format!(" ({u})"));
    }
    Err(Error::Missing(msg))
}

pub fn get(ctx: &Ctx, name: &str) -> Res<String> {
    lookup(ctx, name).map(|(v, _)| v)
}

/// Stores value under name; where it went (None if every store was unavailable).
pub fn put(
    ctx: &Ctx,
    name: &str,
    value: &str,
    note: Option<&str>,
    legacy: Option<&str>,
) -> Res<Option<&'static str>> {
    check_name(name)?;
    let value = clean(value);
    if value.is_empty() {
        return Err(Error::Exit(format!(
            "kit secret: refusing to store an empty value for {name}"
        )));
    }
    let mut stored = None;
    for s in ctx.stores() {
        match s.set(name, &value) {
            Ok(()) => {
                stored = Some(s.name());
                break;
            }
            Err(Error::Unavailable(m)) => util2::eprintln(&format!(
                "kit secret: {m}; storing {name} in the file store instead"
            )),
            Err(e) => return Err(e),
        }
    }
    // A stale copy elsewhere would shadow or outlive the new value.
    for s in ctx.stores() {
        if Some(s.name()) != stored {
            let _ = s.rm(name);
        }
    }
    update_index(ctx, name, note, legacy, false)?;
    Ok(stored)
}

pub fn remove(ctx: &Ctx, name: &str) -> Res<bool> {
    check_name(name)?;
    let mut gone = false;
    for s in ctx.stores() {
        match s.rm(name) {
            Ok(g) => gone = g || gone,
            Err(Error::Unavailable(m)) => util2::eprintln(&format!("kit secret: {m}")),
            Err(e) => return Err(e),
        }
    }
    let had = read_index(ctx)?.iter().any(|(k, _)| k == name);
    update_index(ctx, name, None, None, true)?;
    Ok(gone || had)
}

/// Which backend holds name: "keychain", "file", "legacy file", or None.
pub fn where_(ctx: &Ctx, name: &str) -> Res<Option<String>> {
    for s in ctx.stores() {
        if let Ok(true) = s.has(name) {
            return Ok(Some(s.name().to_string()));
        }
    }
    if let Some(lp) = legacy_path(ctx, name)? {
        if lp.is_file() {
            return Ok(Some("legacy file".into()));
        }
    }
    Ok(None)
}

/// [{name, note, legacy, stored}] for every indexed, stored or known-legacy secret.
pub fn entries(ctx: &Ctx) -> Res<Vec<Json>> {
    let idx = read_index(ctx)?;
    let mut names: std::collections::BTreeSet<String> = idx.iter().map(|(k, _)| k.clone()).collect();
    if let Ok(rd) = fs::read_dir(ctx.file_dir()) {
        for e in rd.flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            if name_ok(&n) {
                names.insert(n);
            }
        }
    }
    for (n, rel, _) in KNOWN {
        if ctx.home.join(rel).is_file() {
            names.insert(n.to_string());
        }
    }
    let mut out = Vec::new();
    for n in names {
        let e = idx.iter().find(|(k, _)| *k == n).map(|(_, v)| v.clone()).unwrap_or(Json::obj());
        let note = e
            .get("note")
            .filter(|v| v.truthy())
            .cloned()
            .unwrap_or_else(|| Json::str(known(&n).map_or("", |(_, k)| k)));
        let legacy = e.get("legacy").filter(|v| v.truthy()).cloned().unwrap_or(Json::str(""));
        let stored = where_(ctx, &n)?.map_or(Json::Null, Json::Str);
        out.push(Json::Obj(vec![
            ("name".into(), Json::Str(n)),
            ("note".into(), note),
            ("legacy".into(), legacy),
            ("stored".into(), stored),
        ]));
    }
    Ok(out)
}

// ---------------------------------------------------------------- the CLI

fn cmd_get(ctx: &Ctx, name: &str) -> Res<i32> {
    match get(ctx, name) {
        Ok(v) => {
            util2::out(&v);
            Ok(0)
        }
        Err(Error::Missing(m)) => {
            util2::eprintln(&format!(
                "kit secret: {m}. Store it with: kit secret set {name} < FILE"
            ));
            Ok(1)
        }
        Err(e) => Err(e),
    }
}

/// Python's str(OSError) for a failed read of path.
fn os_error(e: &std::io::Error, path: &str) -> String {
    match e.raw_os_error() {
        Some(n) => format!("[Errno {n}] {}: {}", util2::strerror(e), py_repr(path)),
        None => e.to_string(),
    }
}

fn cmd_set(ctx: &Ctx, name: &str, source: Option<&str>, note: Option<&str>) -> Res<i32> {
    let value = match source {
        Some(src) => {
            let p = util2::expanduser(src);
            match fs::read(&p) {
                Ok(b) => String::from_utf8_lossy(&b).into_owned(),
                Err(e) => {
                    return Err(Error::Exit(format!(
                        "kit secret: {}",
                        os_error(&e, &p.to_string_lossy())
                    )))
                }
            }
        }
        None => {
            if util2::stdin_isatty() {
                util2::eprintln(&format!("Value for {name} (end with Ctrl-D):"));
            }
            util2::read_stdin()
        }
    };
    let w = put(ctx, name, &value, note, None)?;
    util2::eprintln(&format!("kit secret: stored {name} ({})", w.unwrap_or("None")));
    Ok(0)
}

fn cmd_list(ctx: &Ctx, json: bool) -> Res<i32> {
    let rows = entries(ctx)?;
    if json {
        util2::println(&util2::py_dumps(&Json::Arr(rows), Some(2)));
        return Ok(0);
    }
    if rows.is_empty() {
        util2::println("no secrets (kit secret import, or kit secret set NAME < FILE)");
        return Ok(0);
    }
    let field = |r: &Json, k: &str| r.get(k).map(py_str).unwrap_or_default();
    let w = rows.iter().map(|r| field(r, "name").chars().count()).max().unwrap_or(0);
    for r in &rows {
        let stored = match r.get("stored") {
            Some(Json::Str(s)) if !s.is_empty() => s.clone(),
            _ => "missing".into(),
        };
        util2::println(&format!(
            "{}  {}  {}",
            pad(&field(r, "name"), w),
            pad(&stored, 11),
            field(r, "note")
        ));
    }
    Ok(0)
}

/// Python's `f"{s:<{w}}"`.
fn pad(s: &str, w: usize) -> String {
    let n = s.chars().count();
    if n >= w {
        s.to_string()
    } else {
        format!("{s}{}", " ".repeat(w - n))
    }
}

fn cmd_rm(ctx: &Ctx, name: &str) -> Res<i32> {
    if remove(ctx, name)? {
        util2::eprintln(&format!("kit secret: removed {name}"));
        return Ok(0);
    }
    util2::eprintln(&format!("kit secret: no secret {}", py_repr(name)));
    Ok(1)
}

fn import_one(ctx: &Ctx, name: &str, path: &Path) -> Res<String> {
    let path = util2::expanduser(&path.to_string_lossy());
    let path = if path.is_absolute() {
        path
    } else {
        std::env::current_dir().unwrap_or_default().join(path)
    };
    if !path.is_file() {
        return Ok("absent".into());
    }
    let value = match fs::read(&path) {
        Ok(b) => match String::from_utf8(b) {
            Ok(s) => clean(&s),
            Err(_) => return Ok("unreadable (UnicodeDecodeError)".into()),
        },
        Err(e) => {
            let class = match e.kind() {
                std::io::ErrorKind::PermissionDenied => "PermissionError",
                std::io::ErrorKind::NotFound => "FileNotFoundError",
                _ => "OSError",
            };
            return Ok(format!("unreadable ({class})"));
        }
    };
    if value.is_empty() {
        return Ok("empty".into());
    }
    let mut stored = None;
    for s in ctx.stores() {
        match s.get(name) {
            Ok(v) => {
                stored = Some(clean(&v));
                break;
            }
            Err(Error::Missing(_) | Error::Unavailable(_)) => {}
            Err(e) => return Err(e),
        }
    }
    let p = path.to_string_lossy().into_owned();
    if stored.as_deref() == Some(value.as_str()) {
        update_index(ctx, name, None, Some(&p), false)?;
        return Ok("unchanged".into());
    }
    let w = put(ctx, name, &value, None, Some(&p))?;
    Ok(format!(
        "{} ({})",
        if stored.is_some() { "updated" } else { "imported" },
        w.unwrap_or("None")
    ))
}

fn cmd_import(ctx: &Ctx, name: Option<&str>, file: Option<&str>) -> Res<i32> {
    if let Some(name) = name {
        let Some(file) = file else {
            return Err(Error::Exit("usage: kit secret import NAME FILE".into()));
        };
        check_name(name)?;
        let status = import_one(ctx, name, Path::new(file))?;
        util2::println(&format!("{name}: {status} from {file}"));
        let bad = status == "absent" || status == "empty" || status.starts_with("unreadable");
        return Ok(i32::from(bad));
    }
    for (name, rel, _) in KNOWN {
        let path = ctx.home.join(rel);
        let status = import_one(ctx, name, &path)?;
        util2::println(&format!("{name}: {status}  {}", path.display()));
    }
    util2::println("The files stay where they are; delete them once nothing reads them.");
    Ok(0)
}

fn cmd_run(ctx: &Ctx, rest: &[String]) -> Res<i32> {
    let i = rest.iter().position(|a| a == "--").unwrap_or(rest.len());
    let pairs = &rest[..i];
    let mut cmd: &[String] = rest.get(i + 1..).unwrap_or(&[]);
    if cmd.first().is_some_and(|c| c == "--") {
        cmd = &cmd[1..];
    }
    if pairs.is_empty() || cmd.is_empty() {
        return Err(Error::Exit(
            "usage: kit secret run NAME[=ENVVAR]... -- CMD [ARG...]".into(),
        ));
    }
    let mut env: Vec<(String, String)> = Vec::new();
    for p in pairs {
        let (name, var) = p.split_once('=').unwrap_or((p, ""));
        let var = if var.is_empty() {
            name.to_uppercase().replace('-', "_")
        } else {
            var.to_string()
        };
        match get(ctx, name) {
            Ok(v) => env.push((var, v)),
            Err(Error::Missing(m)) => {
                util2::eprintln(&format!("kit secret: {m}"));
                return Ok(1);
            }
            Err(e) => return Err(e),
        }
    }
    let e = util2::exec(cmd, Some(&env));
    util2::eprintln(&format!("kit secret: {}: {}", cmd[0], util2::strerror(&e)));
    Ok(127)
}

/// What argv asks for, when it's a form this port parses; None: let argparse handle it.
#[derive(Debug, PartialEq)]
enum Cli {
    Help,
    Run(Vec<String>),
    Get(String),
    Set {
        name: String,
        source: Option<String>,
        note: Option<String>,
    },
    List(bool),
    Rm(String),
    Import(Option<String>, Option<String>),
}

/// Positionals, and (option, value) pairs.
type Split = (Vec<String>, Vec<(String, String)>);

/// Positionals and the values of `opts` (each taking one value) or `flags`;
/// None for anything else that starts with `-` (argparse decides those).
const USAGE: &str = "kit secret [-h] {get,set,list,rm,import,run} ...";
const SUBS: &[&str] = &["get", "set", "list", "rm", "import", "run"];

fn sub_usage(sub: &str) -> String {
    match sub {
        "set" => "kit secret set [-h] [--from FILE] [--note NOTE] name".into(),
        "list" => "kit secret list [-h] [--json]".into(),
        "import" => "kit secret import [-h] [file] [service]".into(),
        _ => format!("kit secret {sub} [-h] name"),
    }
}

/// Positionals and `--opt value`/`--flag` pairs, as argparse splits them; Err is argparse's
/// message for an option it doesn't know or one missing its value.
fn split_args(sub: &str, args: &[String], opts: &[&str], flags: &[&str]) -> Result<Split, ArgError> {
    let mut pos = Vec::new();
    let mut vals = Vec::new();
    let mut extra = Vec::new();
    let mut i = 0;
    while i < args.len() {
        let a = &abbrev(&args[i], opts, flags);
        if !a.starts_with('-') || a == "-" {
            pos.push(a.clone());
        } else if flags.contains(&a.as_str()) {
            vals.push((a.clone(), String::new()));
        } else if let Some((k, v)) = a.split_once('=').filter(|(k, _)| opts.contains(k)) {
            vals.push((k.to_string(), v.to_string()));
        } else if opts.contains(&a.as_str()) {
            match args.get(i + 1).filter(|v| !v.starts_with('-')) {
                Some(v) => vals.push((a.clone(), v.clone())),
                None => {
                    let msg = format!("argument {a}: expected one argument");
                    return Err(ArgError::new(format!("kit secret {sub}"), sub_usage(sub), msg));
                }
            }
            i += 1;
        } else {
            extra.push(a.clone());
        }
        i += 1;
    }
    if !extra.is_empty() {
        return Err(ArgError::unrecognized("kit secret", USAGE, &extra));
    }
    Ok((pos, vals))
}

/// argparse's abbreviations: `--no` (or `--no=x`) is `--note` when no other option starts so.
fn abbrev(a: &str, opts: &[&str], flags: &[&str]) -> String {
    if !a.starts_with("--") {
        return a.to_string();
    }
    let (k, v) = a.split_once('=').map_or((a, None), |(k, v)| (k, Some(v)));
    let all: Vec<&str> = opts.iter().chain(flags).copied().collect();
    if all.contains(&k) {
        return a.to_string();
    }
    match all.iter().filter(|o| o.starts_with(k)).collect::<Vec<_>>().as_slice() {
        [one] => v.map_or(one.to_string(), |v| format!("{one}={v}")),
        _ => a.to_string(),
    }
}

/// Exactly one positional, `name`.
fn one_name(sub: &str, pos: &[String]) -> Result<String, ArgError> {
    match pos {
        [name] => Ok(name.clone()),
        [] => Err(ArgError::new(format!("kit secret {sub}"), sub_usage(sub), "the following arguments are required: name")),
        [_, extra @ ..] => Err(ArgError::unrecognized("kit secret", USAGE, extra)),
    }
}

fn parse(argv: &[String]) -> Result<Cli, ArgError> {
    let Some(first) = argv.first() else {
        return Err(ArgError::new("kit secret", USAGE, "the following arguments are required: cmd"));
    };
    if matches!(first.as_str(), "-h" | "--help" | "help") {
        return Ok(Cli::Help);
    }
    if first == "run" {
        return Ok(Cli::Run(argv[1..].to_vec()));
    }
    let rest = &argv[1..];
    if SUBS.contains(&first.as_str()) && rest.iter().any(|a| a == "-h" || a == "--help") {
        return Ok(Cli::Help);
    }
    let last = |vals: &[(String, String)], k: &str| {
        vals.iter().rev().find(|(kk, _)| kk == k).map(|(_, v)| v.clone())
    };
    match first.as_str() {
        "get" | "rm" => {
            let (pos, _) = split_args(first, rest, &[], &[])?;
            let name = one_name(first, &pos)?;
            Ok(if first == "get" { Cli::Get(name) } else { Cli::Rm(name) })
        }
        "set" => {
            let (pos, vals) = split_args(first, rest, &["--from", "--note"], &[])?;
            Ok(Cli::Set {
                name: one_name(first, &pos)?,
                source: last(&vals, "--from"),
                note: last(&vals, "--note"),
            })
        }
        "list" => {
            let (pos, vals) = split_args(first, rest, &[], &["--json"])?;
            if !pos.is_empty() {
                return Err(ArgError::unrecognized("kit secret", USAGE, &pos));
            }
            Ok(Cli::List(!vals.is_empty()))
        }
        "import" => {
            let (pos, _) = split_args(first, rest, &[], &[])?;
            if pos.len() > 2 {
                return Err(ArgError::unrecognized("kit secret", USAGE, &pos[2..]));
            }
            Ok(Cli::Import(pos.first().cloned(), pos.get(1).cloned()))
        }
        other => Err(ArgError::choice("kit secret", USAGE, "cmd", other, SUBS)),
    }
}

pub fn run(_cmd: &str, args: &[String]) -> Outcome {
    let cli = match parse(args) {
        Ok(cli) => cli,
        Err(e) => return e.report(),
    };
    if cli == Cli::Help {
        util2::println(HELP);
        return Outcome::Exit(0);
    }
    let result = Ctx::from_env().and_then(|ctx| match cli {
        Cli::Help => unreachable!(),
        Cli::Run(rest) => cmd_run(&ctx, &rest),
        Cli::Get(n) => cmd_get(&ctx, &n),
        Cli::Set { name, source, note } => cmd_set(&ctx, &name, source.as_deref(), note.as_deref()),
        Cli::List(json) => cmd_list(&ctx, json),
        Cli::Rm(n) => cmd_rm(&ctx, &n),
        Cli::Import(n, f) => cmd_import(&ctx, n.as_deref(), f.as_deref()),
    });
    Outcome::Exit(match result {
        Ok(code) => code,
        // SystemExit(msg) and the RuntimeError main() catches both print and exit 1.
        Err(Error::Runtime(m)) => {
            util2::eprintln(&format!("kit secret: {m}"));
            1
        }
        Err(e) => {
            util2::eprintln(e.message());
            1
        }
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn tempdir(tag: &str) -> PathBuf {
        let n = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let d = std::env::temp_dir().join(format!(
            "hut-kit-{tag}-{}-{n}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        fs::create_dir_all(&d).unwrap();
        fs::canonicalize(&d).unwrap()
    }

    pub(crate) fn ctx(tag: &str) -> Ctx {
        let d = tempdir(tag);
        fs::create_dir_all(d.join("home")).unwrap();
        Ctx {
            config: d.join("home/.config/devkit"),
            home: d.join("home"),
            kind: Kind::File,
        }
    }

    #[test]
    fn file_store_roundtrip_modes_and_index() {
        let c = ctx("secret-rt");
        assert_eq!(put(&c, "tok", "s3cret\n\n", Some("a token"), None), Ok(Some("file")));
        assert_eq!(get(&c, "tok").unwrap(), "s3cret");
        let f = c.config.join("secrets/tok");
        assert_eq!(fs::metadata(&f).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::metadata(f.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
        let idx = fs::read_to_string(c.index_path()).unwrap();
        assert!(!idx.contains("s3cret"));
        assert!(idx.contains("[secret.tok]\nnote = \"a token\"\n"));
        assert_eq!(remove(&c, "tok"), Ok(true));
        assert!(matches!(get(&c, "tok"), Err(Error::Missing(m)) if m == "no secret 'tok'"));
        assert_eq!(remove(&c, "tok"), Ok(false));
    }

    #[test]
    fn index_format_escapes() {
        let c = ctx("secret-idx");
        put(&c, "spaces", "v", Some("quote \" and \\ here"), None).unwrap();
        let t = util2::parse_toml(&fs::read_to_string(c.index_path()).unwrap()).unwrap();
        let e = t.get("secret").unwrap().get("spaces").unwrap();
        assert_eq!(e.get("note"), Some(&Json::str("quote \" and \\ here")));
        assert_eq!(e.as_obj().unwrap().len(), 1);
        assert_eq!(toml_str("a\u{1}\tb"), "\"a\\u0001\\tb\"");
    }

    #[test]
    fn bad_names_and_empty_values() {
        let c = ctx("secret-bad");
        assert!(matches!(put(&c, "../evil", "v", None, None), Err(Error::Exit(m)) if m.contains("bad name '../evil'")));
        assert!(matches!(put(&c, "x", "  \n", None, None), Err(Error::Exit(m)) if m.contains("empty value")));
        assert_eq!(py_repr("it's"), "\"it's\"");
    }

    #[test]
    fn legacy_fallback_and_import() {
        let c = ctx("secret-legacy");
        let tok = c.home.join("code/.spaces-tok");
        fs::create_dir_all(tok.parent().unwrap()).unwrap();
        fs::write(&tok, "legacy-token\n").unwrap();
        assert_eq!(
            lookup(&c, "spaces").unwrap(),
            ("legacy-token".into(), tok.to_string_lossy().into_owned())
        );
        assert_eq!(where_(&c, "spaces").unwrap().as_deref(), Some("legacy file"));
        assert_eq!(import_one(&c, "spaces", &tok).unwrap(), "imported (file)");
        assert_eq!(import_one(&c, "spaces", &tok).unwrap(), "unchanged");
        fs::write(&tok, "tok2\n").unwrap();
        assert_eq!(import_one(&c, "spaces", &tok).unwrap(), "updated (file)");
        assert_eq!(get(&c, "spaces").unwrap(), "tok2");
        assert_eq!(import_one(&c, "x", &c.home.join("absent")).unwrap(), "absent");
        let rows = entries(&c).unwrap();
        assert_eq!(rows[0].get("name"), Some(&Json::str("spaces")));
        assert_eq!(rows[0].get("stored"), Some(&Json::str("file")));
        assert_eq!(rows[0].get("legacy"), Some(&Json::str(tok.to_string_lossy())));
        assert!(rows[0].get("note").unwrap().truthy());
        // An index's legacy path answers once the store copy is gone.
        let custom = c.home.join("custom.key");
        fs::write(&custom, "k-value\n").unwrap();
        import_one(&c, "custom", &custom).unwrap();
        fs::remove_file(c.config.join("secrets/custom")).unwrap();
        assert_eq!(get(&c, "custom").unwrap(), "k-value");
    }

    #[test]
    fn parse_security_output() {
        assert_eq!(parse_security("keychain: \"x\"\npassword: \"simple-tok\"\n").as_deref(), Some("simple-tok"));
        assert_eq!(
            parse_security("password: 0x6C696E650A74776F  \"line\\012two\"\n").as_deref(),
            Some("line\ntwo")
        );
        assert_eq!(parse_security("password: \n").as_deref(), Some(""));
        assert_eq!(parse_security("nothing here"), None);
    }

    /// A fake security that logs argv and stdin; the value must reach it only on stdin.
    #[test]
    fn keychain_set_feeds_the_value_on_stdin() {
        let d = tempdir("secret-kc");
        let log = d.join("log");
        let fake = d.join("security");
        fs::write(
            &fake,
            format!(
                "#!/bin/sh\nprintf 'ARGV %s\\n' \"$*\" >> '{0}'\n[ \"$1\" = -i ] && cat >> '{0}'\n[ \"$1\" = find-generic-password ] && {{ echo 'User interaction is not allowed.' >&2; exit 36; }}\nexit 0\n",
                log.display()
            ),
        )
        .unwrap();
        fs::set_permissions(&fake, fs::Permissions::from_mode(0o755)).unwrap();
        let kc = Store::Keychain(fake.clone());
        kc.set("tok", "top secret\nline2").unwrap();
        let text = fs::read_to_string(&log).unwrap();
        assert!(text.starts_with("ARGV -i\n"), "{text}");
        assert!(!text.lines().next().unwrap().contains("top secret"));
        assert!(text.contains(&hex("top secret\nline2")));
        assert!(text.contains("-s devkit -a tok"));
        // A locked keychain is Unavailable, and lookup falls through to the file store.
        assert!(matches!(kc.get("tok"), Err(Error::Unavailable(_))));
        let c = Ctx {
            kind: Kind::Keychain(fake),
            ..ctx("secret-kc2")
        };
        Store::File(c.file_dir()).set("tok", "from-file").unwrap();
        assert_eq!(lookup(&c, "tok").unwrap(), ("from-file".into(), "file".into()));
        let missing = lookup(&c, "nope").unwrap_err();
        assert!(missing.message().starts_with("no secret 'nope' (the login keychain"), "{missing:?}");
    }

    #[test]
    fn cli_parsing() {
        let a = |s: &[&str]| parse(&s.iter().map(|x| x.to_string()).collect::<Vec<_>>());
        assert_eq!(a(&["get", "x"]), Ok(Cli::Get("x".into())));
        assert_eq!(a(&["set", "tok", "the-value"]).unwrap_err().msg, "unrecognized arguments: the-value");
        assert_eq!(
            a(&["set", "--note=n", "tok", "--from", "f"]),
            Ok(Cli::Set { name: "tok".into(), source: Some("f".into()), note: Some("n".into()) })
        );
        assert_eq!(
            a(&["set", "tok", "--no", "x"]),
            Ok(Cli::Set { name: "tok".into(), source: None, note: Some("x".into()) })
        );
        assert_eq!(a(&["set", "tok", "--from"]).unwrap_err().msg, "argument --from: expected one argument");
        assert_eq!(a(&["set"]).unwrap_err().msg, "the following arguments are required: name");
        assert_eq!(a(&["list", "--json"]), Ok(Cli::List(true)));
        assert_eq!(a(&["import"]), Ok(Cli::Import(None, None)));
        assert_eq!(a(&[]).unwrap_err().msg, "the following arguments are required: cmd");
        assert!(a(&["nope"]).unwrap_err().msg.starts_with("argument cmd: invalid choice: 'nope'"));
        assert_eq!(a(&["help"]), Ok(Cli::Help));
        assert!(HELP.starts_with("kit secret: secrets in the OS keychain"));
    }
}
