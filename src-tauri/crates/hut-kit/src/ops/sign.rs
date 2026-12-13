//! `kit sign`: the shared apple-signing keychain, unlocked with a kit secret (macOS).
//!
//! Python: kit/bin/sign.py (its docstring is the help text). The keychain's
//! password is the kit secret apple-signing (read in-process through
//! [`super::secret`]) and reaches security on its stdin (`security -i`), never
//! its argv or any output. `identity KIND [--team ID]` prints the SHA-1 of the
//! one valid code-signing identity of that kind.

use std::path::{Path, PathBuf};

use regex::Regex;

use crate::Outcome;
use crate::core::sys::{self, Ran};
use crate::help::ArgError;
use super::secret;

const HELP: &str = include_str!("help/sign.txt");

/// KIND → the identity name's prefix, sorted by kind (argparse's choices).
const KINDS: &[(&str, &str)] = &[
    ("developer-id", "Developer ID Application:"),
    ("development", "Apple Development:"),
    ("distribution", "Apple Distribution:"),
];
const OU_OID: [u8; 5] = [0x06, 0x03, 0x55, 0x04, 0x0B]; // OID 2.5.4.11, organizationalUnitName

/// Why a command failed: printed as `kit sign: <msg>`; `Exit` is a
/// SystemExit from kit secret, printed as is.
#[derive(Debug, PartialEq)]
pub enum Fail {
    Msg(String),
    Exit(String),
}

impl From<secret::Error> for Fail {
    fn from(e: secret::Error) -> Fail {
        match e {
            secret::Error::Exit(m) => Fail::Exit(m),
            other => Fail::Msg(other.message().to_string()),
        }
    }
}

fn fail<T>(m: impl Into<String>) -> Result<T, Fail> {
    Err(Fail::Msg(m.into()))
}

/// Something that answers `security ARGS` (the real binary, or a test's fake).
pub trait Security {
    fn call(&self, args: &[&str], input: Option<&str>) -> Ran;
    fn bin(&self) -> String;
}

struct Binary(String);

impl Security for Binary {
    fn call(&self, args: &[&str], input: Option<&str>) -> Ran {
        let mut argv = vec![self.0.as_str()];
        argv.extend_from_slice(args);
        sys::run(&argv, input, &[]).unwrap_or_else(|e| Ran {
            code: 127,
            stdout: String::new(),
            stderr: format!("{}: {}", self.0, sys::strerror(&e)),
        })
    }
    fn bin(&self) -> String {
        self.0.clone()
    }
}

fn security_bin() -> String {
    std::env::var("KIT_SIGN_SECURITY")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "/usr/bin/security".into())
}

/// `Path(s)` as Python prints it: duplicate slashes and `.` parts dropped.
fn py_path(s: &str) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in Path::new(s).components() {
        if c != Component::CurDir {
            out.push(c.as_os_str());
        }
    }
    if out.as_os_str().is_empty() {
        out.push(".");
    }
    out
}

pub fn keychain_path() -> PathBuf {
    let raw = std::env::var("KIT_SIGN_KEYCHAIN")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "~/Library/Keychains/apple-signing.keychain-db".into());
    py_path(&sys::expanduser(&raw).to_string_lossy())
}

/// The secret holding the keychain's password: `$KIT_SIGN_SECRET`, else apple-signing.
pub fn secret_name() -> String {
    secret_name_in(std::env::var("KIT_SIGN_SECRET").ok())
}

fn secret_name_in(env: Option<String>) -> String {
    env.filter(|s| !s.is_empty()).unwrap_or_else(|| "apple-signing".into())
}

fn out_or_err(r: &Ran) -> String {
    let s = if r.stderr.is_empty() { &r.stdout } else { &r.stderr }.trim().to_string();
    if s.is_empty() {
        format!("exit {}", r.code)
    } else {
        s
    }
}

fn exists(p: &str) -> bool {
    Path::new(p).exists()
}

fn same(a: &str, b: &str) -> bool {
    sys::realpath(&sys::expanduser(a)) == sys::realpath(&sys::expanduser(b))
}

// ---------------------------------------------------------------- the user search list

pub fn search_list(sec: &dyn Security) -> Result<Vec<String>, Fail> {
    let r = sec.call(&["list-keychains", "-d", "user"], None);
    if r.code != 0 {
        return fail(format!("security list-keychains: {}", out_or_err(&r)));
    }
    let mut out = Vec::new();
    for line in r.stdout.lines() {
        let line = line.trim();
        if line.len() >= 2 && line.starts_with('"') && line.ends_with('"') {
            out.push(line[1..line.len() - 1].to_string());
        } else if !line.is_empty() {
            out.push(line.to_string());
        }
    }
    Ok(out)
}

/// An entry that is several existing paths joined by spaces, split; else [e].
pub fn split_entry(e: &str) -> Vec<String> {
    if !exists(e) && e.contains(' ') {
        let parts: Vec<String> = e.split(' ').map(String::from).collect();
        if parts.iter().all(|p| exists(p)) {
            return parts;
        }
    }
    vec![e.to_string()]
}

/// The search list with kc on it (first, unless it's there already), joined
/// paths split, gone /var/folders temp keychains and duplicates dropped.
pub fn repaired(entries: &[String], kc: &str) -> Vec<String> {
    let mut out: Vec<String> = if entries.iter().any(|e| same(e, kc)) {
        Vec::new()
    } else {
        vec![kc.to_string()]
    };
    for e in entries {
        for p in split_entry(e) {
            let real = sys::realpath(Path::new(&p));
            let real = real.to_string_lossy();
            if !exists(&p) && (real.starts_with("/var/folders/") || real.starts_with("/private/var/folders/")) {
                continue;
            }
            if out.iter().any(|q| same(&p, q)) {
                continue;
            }
            out.push(p);
        }
    }
    out
}

pub fn ensure_search_list(sec: &dyn Security, kc: &str) -> Result<bool, Fail> {
    let entries = search_list(sec)?;
    let new = repaired(&entries, kc);
    if new == entries {
        return Ok(false);
    }
    let mut args = vec!["list-keychains", "-d", "user", "-s"];
    args.extend(new.iter().map(String::as_str));
    let r = sec.call(&args, None);
    if r.code != 0 {
        return fail(format!("security list-keychains -s: {}", out_or_err(&r)));
    }
    Ok(true)
}

// ---------------------------------------------------------------- lock state and unlock

fn is_unlocked(sec: &dyn Security, kc: &str) -> bool {
    sec.call(&["show-keychain-info", kc], None).code == 0
}

/// A double-quoted word for `security -i`'s line parser.
pub fn quote(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
}

pub fn unlock(sec: &dyn Security, kc: &str, password: &str) -> Result<(), Fail> {
    if password.is_empty() || password.contains(['\n', '\r', '\0']) {
        return fail(format!(
            "the {} secret is empty or has a newline; security -i can't take it",
            secret_name()
        ));
    }
    let line = format!("unlock-keychain -p {} {}\n", quote(password), quote(kc));
    let r = sec.call(&["-i"], Some(&line));
    if r.code != 0 || r.stderr.contains("returned") {
        let raw = if r.stderr.is_empty() { &r.stdout } else { &r.stderr };
        let mut msg = raw.replace(password, "***").trim().to_string();
        if msg.contains("passphrase") || msg.contains("-25293") {
            msg = format!(
                "wrong password for {kc} in the {} secret ({})",
                secret_name(),
                msg.lines().next().unwrap_or("")
            );
        }
        let msg = if msg.is_empty() { format!("exit {}", r.code) } else { msg };
        return fail(format!("security unlock-keychain: {msg}"));
    }
    Ok(())
}

fn password(ctx: &secret::Ctx) -> Result<String, Fail> {
    password_from(ctx, &secret_name())
}

fn password_from(ctx: &secret::Ctx, name: &str) -> Result<String, Fail> {
    match secret::get(ctx, name) {
        Ok(v) => Ok(v),
        Err(secret::Error::Missing(m)) => fail(format!(
            "{m}. Store the keychain's password with: kit secret set {name} (KIT_SECRET_BACKEND=file on a CI host); see kit sign --help"
        )),
        Err(e) => Err(e.into()),
    }
}

fn require_keychain(kc: &Path) -> Result<(), Fail> {
    if !kc.is_file() {
        return fail(format!(
            "no keychain at {} (KIT_SIGN_KEYCHAIN overrides the path); see kit sign --help for the one-time setup",
            kc.display()
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------- identities

/// [(sha1, name)] of the valid code-signing identities in kc, in security's order.
pub fn identities(sec: &dyn Security, kc: &str) -> Result<Vec<(String, String)>, Fail> {
    let r = sec.call(&["find-identity", "-v", "-p", "codesigning", kc], None);
    if r.code != 0 {
        return fail(format!("security find-identity: {}", out_or_err(&r)));
    }
    let re = Regex::new(r#"^\s*\d+\)\s+([0-9A-Fa-f]{40})\s+"(.*)"\s*$"#).unwrap();
    let mut out: Vec<(String, String)> = Vec::new();
    for line in r.stdout.lines() {
        if let Some(m) = re.captures(line) {
            let h = m[1].to_uppercase();
            if !out.iter().any(|(x, _)| *x == h) {
                out.push((h, m[2].to_string()));
            }
        }
    }
    Ok(out)
}

pub fn ou_of(der: &[u8]) -> Option<String> {
    let i = der.windows(OU_OID.len()).position(|w| w == OU_OID)?;
    let j = i + OU_OID.len();
    if j + 2 > der.len() {
        return None;
    }
    let n = der[j + 1] as usize;
    if n >= 0x80 {
        return None;
    }
    let end = (j + 2 + n).min(der.len());
    Some(String::from_utf8_lossy(&der[j + 2..end]).into_owned())
}

fn unhex(h: &str) -> Vec<u8> {
    (0..h.len() / 2)
        .filter_map(|i| u8::from_str_radix(&h[2 * i..2 * i + 2], 16).ok())
        .collect()
}

/// sha1 → team ID, from each certificate's subject OU.
pub fn teams(sec: &dyn Security, kc: &str) -> Vec<(String, String)> {
    let r = sec.call(&["find-certificate", "-a", "-Z", kc], None);
    let re = Regex::new(r#"^\s*"subj"<blob>=0x([0-9A-Fa-f]+)"#).unwrap();
    let mut out: Vec<(String, String)> = Vec::new();
    let mut sha: Option<String> = None;
    for line in r.stdout.lines() {
        if let Some(rest) = line.strip_prefix("SHA-1 hash:") {
            sha = Some(rest.trim().to_uppercase());
        }
        if let (Some(m), Some(s)) = (re.captures(line), &sha) {
            if let Some(team) = ou_of(&unhex(&m[1])).filter(|t| !t.is_empty()) {
                out.retain(|(k, _)| k != s);
                out.push((s.clone(), team));
            }
        }
    }
    out
}

fn team_of<'a>(t: &'a [(String, String)], h: &str) -> Option<&'a str> {
    t.iter().find(|(k, _)| k == h).map(|(_, v)| v.as_str())
}

pub fn name_team(name: &str) -> Option<String> {
    Regex::new(r"\(([A-Z0-9]{10})\)\s*$")
        .unwrap()
        .captures(name)
        .map(|m| m[1].to_string())
}

pub fn pick(sec: &dyn Security, kc: &str, kind: &str, team: Option<&str>) -> Result<String, Fail> {
    let prefix = KINDS.iter().find(|(k, _)| *k == kind).map(|(_, p)| *p).unwrap();
    let what = &prefix[..prefix.len() - 1];
    let mut found: Vec<(String, String)> = identities(sec, kc)?
        .into_iter()
        .filter(|(_, n)| n.starts_with(prefix))
        .collect();
    if let Some(team) = team.filter(|t| !t.is_empty()) {
        if !found.is_empty() {
            let t = teams(sec, kc);
            found.retain(|(h, n)| team_of(&t, h) == Some(team) || name_team(n).as_deref() == Some(team));
        }
    }
    let team = team.filter(|t| !t.is_empty());
    if found.is_empty() {
        let for_team = team.map(|t| format!(" for team {t}")).unwrap_or_default();
        return fail(format!("no valid {what} identity{for_team} in {kc}"));
    }
    if found.len() > 1 {
        let names: Vec<String> = found.iter().map(|(h, n)| format!("{h} {n}")).collect();
        let hint = if team.is_some() { "" } else { " (pick one with --team TEAMID)" };
        return fail(format!(
            "{} {what} identities in {kc}{hint}: {}",
            found.len(),
            names.join("; ")
        ));
    }
    Ok(found.remove(0).0)
}

// ---------------------------------------------------------------- the CLI

fn cmd_unlock(sec: &dyn Security, ctx: &secret::Ctx, quiet: bool) -> Result<i32, Fail> {
    let kc = keychain_path();
    require_keychain(&kc)?;
    let kcs = kc.to_string_lossy();
    unlock(sec, &kcs, &password(ctx)?)?;
    let changed = ensure_search_list(sec, &kcs)?;
    if !quiet {
        sys::eprintln(&format!(
            "kit sign: unlocked {kcs}{}",
            if changed { "; updated the user search list" } else { "" }
        ));
    }
    Ok(0)
}

fn cmd_identity(sec: &dyn Security, kind: &str, team: Option<&str>) -> Result<i32, Fail> {
    let kc = keychain_path();
    require_keychain(&kc)?;
    sys::println(&pick(sec, &kc.to_string_lossy(), kind, team)?);
    Ok(0)
}

/// `kit sign status`'s lines and exit code.
pub fn status(sec: &dyn Security, ctx: &secret::Ctx, kc: &Path) -> Result<(Vec<String>, i32), Fail> {
    let mut out = Vec::new();
    let kcs = kc.to_string_lossy().into_owned();
    let exists = kc.is_file();
    out.push(format!("keychain:    {kcs}"));
    out.push(format!("exists:      {}", if exists { "yes" } else { "no" }));
    if exists {
        out.push(format!(
            "state:       {}",
            if is_unlocked(sec, &kcs) { "unlocked" } else { "locked" }
        ));
    }
    match search_list(sec) {
        Ok(entries) => {
            let on = entries.iter().any(|e| same(e, &kcs));
            out.push(format!(
                "search list: {}",
                if on { "yes" } else { "no (kit sign unlock adds it)" }
            ));
            for e in &entries {
                if split_entry(e).len() > 1 {
                    out.push(format!(
                        "             one entry is several paths joined (kit sign unlock splits it): {e}"
                    ));
                } else if !Path::new(e).exists() {
                    out.push(format!("             entry for a missing file: {e}"));
                }
            }
        }
        Err(Fail::Msg(m)) => out.push(format!("search list: unknown ({m})")),
        Err(e) => return Err(e),
    }
    let name = secret_name();
    let where_ = secret::where_(ctx, &name)?;
    out.push(match &where_ {
        Some(w) => format!("secret:      {name} ({w})"),
        None => format!("secret:      {name} missing (kit secret set {name})"),
    });
    if exists {
        let ids = match identities(sec, &kcs) {
            Ok(ids) => ids,
            Err(Fail::Msg(m)) => {
                out.push(format!("identities:  unknown ({m})"));
                return Ok((out, 1));
            }
            Err(e) => return Err(e),
        };
        let t = if ids.is_empty() { Vec::new() } else { teams(sec, &kcs) };
        out.push(format!(
            "identities:  {}",
            if ids.is_empty() { "none".to_string() } else { ids.len().to_string() }
        ));
        for (h, n) in &ids {
            let team = team_of(&t, h).filter(|team| name_team(n).as_deref() != Some(*team));
            out.push(format!(
                "  {h}  {n}{}",
                team.map(|t| format!("  [team {t}]")).unwrap_or_default()
            ));
        }
    }
    Ok((out, if exists && where_.is_some() { 0 } else { 1 }))
}

#[derive(Debug, PartialEq)]
enum Cli {
    Help,
    Unlock(bool),
    Identity(String, Option<String>),
    Status,
    Path,
}

const USAGE: &str = "kit sign [-h] {unlock,identity,status,path} ...";
const SUBS: &[&str] = &["unlock", "identity", "status", "path"];

fn parse(argv: &[String]) -> Result<Cli, ArgError> {
    let Some(first) = argv.first() else {
        return Ok(Cli::Help);
    };
    let rest = &argv[1..];
    let sub_usage = |s: &str| match s {
        "unlock" => "kit sign unlock [-h] [--quiet]",
        "identity" => "kit sign identity [-h] [--team TEAMID] {developer-id,development,distribution}",
        "status" => "kit sign status [-h]",
        _ => "kit sign path [-h]",
    };
    let unrecognized = |s: &str, extra: &[String]| ArgError::unrecognized("kit sign", sub_usage(s), extra);
    match first.as_str() {
        "-h" | "--help" | "help" => Ok(Cli::Help),
        s if SUBS.contains(&s) && rest.iter().any(|a| a == "-h" || a == "--help") => Ok(Cli::Help),
        "unlock" => {
            let extra: Vec<String> = rest.iter().filter(|a| *a != "--quiet" && *a != "-q").cloned().collect();
            if extra.is_empty() {
                Ok(Cli::Unlock(!rest.is_empty()))
            } else {
                Err(unrecognized("unlock", &extra))
            }
        }
        "identity" => {
            let prog = "kit sign identity";
            let usage = sub_usage("identity");
            let mut kind = None;
            let mut team = None;
            let mut extra = Vec::new();
            let mut i = 0;
            while i < rest.len() {
                let a = &rest[i];
                if a == "--team" {
                    let Some(v) = rest.get(i + 1).filter(|v| !v.starts_with('-')) else {
                        return Err(ArgError::new(prog, usage, "argument --team: expected one argument"));
                    };
                    team = Some(v.clone());
                    i += 1;
                } else if let Some(v) = a.strip_prefix("--team=") {
                    team = Some(v.to_string());
                } else if a.starts_with('-') || kind.is_some() {
                    extra.push(a.clone());
                } else {
                    kind = Some(a.clone());
                }
                i += 1;
            }
            let Some(kind) = kind else {
                return Err(ArgError::new(prog, usage, "the following arguments are required: kind"));
            };
            let names: Vec<&str> = KINDS.iter().map(|(n, _)| *n).collect();
            let mut sorted = names.clone();
            sorted.sort_unstable();
            if !names.contains(&kind.as_str()) {
                return Err(ArgError::choice(prog, usage, "kind", &kind, &sorted));
            }
            if !extra.is_empty() {
                return Err(ArgError::unrecognized("kit sign", usage, &extra));
            }
            Ok(Cli::Identity(kind, team))
        }
        "status" if rest.is_empty() => Ok(Cli::Status),
        "path" if rest.is_empty() => Ok(Cli::Path),
        s @ ("status" | "path") => Err(unrecognized(s, rest)),
        other => Err(ArgError::choice("kit sign", USAGE, "cmd", other, SUBS)),
    }
}

pub fn run(_cmd: &str, args: &[String]) -> Outcome {
    let cli = match parse(args) {
        Ok(cli) => cli,
        Err(e) => return e.report(),
    };
    if cli == Cli::Help {
        sys::println(HELP);
        return Outcome::Exit(0);
    }
    let sec = Binary(security_bin());
    if cli != Cli::Path && !sys::access_x(Path::new(&sec.bin())) {
        sys::eprintln(&format!("kit sign: needs macOS's {}", sec.bin()));
        return Outcome::Exit(1);
    }
    let result = (|| -> Result<i32, Fail> {
        match cli {
            Cli::Path => {
                sys::println(&keychain_path().to_string_lossy());
                Ok(0)
            }
            Cli::Unlock(quiet) => cmd_unlock(&sec, &secret::Ctx::from_env()?, quiet),
            Cli::Identity(kind, team) => cmd_identity(&sec, &kind, team.as_deref()),
            Cli::Status => {
                // Python prints each line as it goes: a SystemExit midway leaves the earlier ones.
                let ctx = secret::Ctx::from_env();
                let ctx = ctx?;
                let (lines, code) = status(&sec, &ctx, &keychain_path())?;
                for l in lines {
                    sys::println(&l);
                }
                Ok(code)
            }
            Cli::Help => unreachable!(),
        }
    })();
    Outcome::Exit(match result {
        Ok(c) => c,
        Err(Fail::Msg(m)) => {
            sys::eprintln(&format!("kit sign: {m}"));
            1
        }
        Err(Fail::Exit(m)) => {
            sys::eprintln(&m);
            1
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::secret::tests::{ctx, tempdir};
    use std::cell::RefCell;
    use std::fs;

    const DEV_ID: &str = "DABE738AA854E6CE4FA33E69C1F0AFC5830C8646";
    const DIST: &str = "732EB0D94375A915CFEDA49F2650594538D75E04";
    const DEVEL: &str = "EB5C48511D32091C8E119662941F51F3BF7ACDC8";
    const SUBJ: &str = "30818E311A3018060A0992268993F22C6401010C0A4D3958424C48374D44383136303406035504030C2D4170706C6520446576656C6F706D656E743A20416E6472657720487574736F6E202834564E364637533646372931133011060355040B0C0A4D395A334E325239374131163014060355040A0C0D416E6472657720487574736F6E310B3009060355040613025553";

    fn find_identity() -> String {
        format!(
            "  1) {DEV_ID} \"Developer ID Application: Andrew Hutson (M9Z3N2R97A)\"\n  2) {DEVEL} \"Apple Development: Andrew Hutson (4VN6F7S6F7)\"\n  3) {DIST} \"Apple Distribution: Andrew Hutson (M9Z3N2R97A)\"\n     3 valid identities found\n"
        )
    }

    /// test_sign.py's FakeSecurity: records every call, answers what kit sign asks.
    struct Fake {
        password: String,
        list: RefCell<Vec<String>>,
        locked: RefCell<bool>,
        identities: String,
        certs: String,
        calls: RefCell<Vec<(Vec<String>, Option<String>)>>,
    }

    impl Fake {
        fn new(list: Vec<String>) -> Fake {
            Fake {
                password: "pw".into(),
                list: RefCell::new(list),
                locked: RefCell::new(true),
                identities: find_identity(),
                certs: format!("SHA-1 hash: {DEVEL}\nkeychain: \"x\"\n    \"subj\"<blob>=0x{SUBJ}  \"...\"\n"),
                calls: RefCell::new(Vec::new()),
            }
        }
    }

    fn ok(out: &str, err: &str) -> Ran {
        Ran { code: 0, stdout: out.into(), stderr: err.into() }
    }

    impl Security for Fake {
        fn bin(&self) -> String {
            "/fake/security".into()
        }
        fn call(&self, args: &[&str], input: Option<&str>) -> Ran {
            self.calls
                .borrow_mut()
                .push((args.iter().map(|s| s.to_string()).collect(), input.map(String::from)));
            if args == ["-i"] {
                let line = input.unwrap();
                let rest = line.strip_prefix("unlock-keychain -p ").unwrap();
                let want = format!("{} ", quote(&self.password));
                if rest.starts_with(&want) {
                    *self.locked.borrow_mut() = false;
                    return ok("", "");
                }
                return ok("", "security: SecKeychainUnlock x: The user name or passphrase you entered is not correct.\nunlock-keychain: returned -25293\n");
            }
            if args.len() >= 3 && args[..3] == ["list-keychains", "-d", "user"] {
                if args.get(3) == Some(&"-s") {
                    *self.list.borrow_mut() = args[4..].iter().map(|s| s.to_string()).collect();
                    return ok("", "");
                }
                let out: String = self.list.borrow().iter().map(|e| format!("    \"{e}\"\n")).collect();
                return ok(&out, "");
            }
            match args[0] {
                "show-keychain-info" if *self.locked.borrow() => Ran {
                    code: 36,
                    stdout: String::new(),
                    stderr: "User interaction is not allowed.".into(),
                },
                "show-keychain-info" => ok("", ""),
                "find-identity" => ok(&self.identities, ""),
                "find-certificate" => ok(&self.certs, ""),
                other => panic!("unexpected security call {other}"),
            }
        }
    }

    struct Setup {
        kc: String,
        login: String,
        dir: PathBuf,
        fake: Fake,
        ctx: secret::Ctx,
    }

    fn setup() -> Setup {
        let dir = tempdir("sign");
        let kc = dir.join("apple-signing.keychain-db");
        let login = dir.join("login.keychain-db");
        fs::write(&kc, "kc").unwrap();
        fs::write(&login, "kc").unwrap();
        let login = login.to_string_lossy().into_owned();
        Setup {
            kc: kc.to_string_lossy().into_owned(),
            fake: Fake::new(vec![login.clone()]),
            login,
            dir,
            ctx: ctx("sign-secret"),
        }
    }

    fn unlock_with(s: &Setup, pw: &str) -> Result<bool, Fail> {
        unlock(&s.fake, &s.kc, pw)?;
        ensure_search_list(&s.fake, &s.kc)
    }

    #[test]
    fn kit_sign_secret_names_the_secret() {
        assert_eq!(secret_name_in(None), "apple-signing");
        assert_eq!(secret_name_in(Some(String::new())), "apple-signing");
        assert_eq!(secret_name_in(Some("ci-signing".into())), "ci-signing");
        let s = setup();
        secret::put(&s.ctx, "ci-signing", "pw", None, None).unwrap();
        assert_eq!(password_from(&s.ctx, "ci-signing"), Ok("pw".into()));
        let Err(Fail::Msg(m)) = password_from(&s.ctx, "apple-signing") else { panic!() };
        assert!(m.starts_with("no secret 'apple-signing'"), "{m}");
    }

    #[test]
    fn password_goes_on_stdin_never_argv() {
        let mut s = setup();
        s.fake.password = "a b\"c\\d $x".into();
        let pw = s.fake.password.clone();
        unlock_with(&s, &pw).unwrap();
        assert!(!*s.fake.locked.borrow());
        let calls = s.fake.calls.borrow();
        let unlocks: Vec<_> = calls.iter().filter(|(a, _)| a == &["-i"]).collect();
        assert_eq!(unlocks.len(), 1);
        assert!(unlocks[0].1.as_ref().unwrap().contains("-p \"a b\\\"c\\\\d $x\" "));
        assert!(calls.iter().all(|(a, _)| !a.join(" ").contains("$x")));
    }

    #[test]
    fn prepends_to_the_search_list_once() {
        let s = setup();
        assert_eq!(unlock_with(&s, "pw"), Ok(true));
        assert_eq!(*s.fake.list.borrow(), vec![s.kc.clone(), s.login.clone()]);
        let n = s.fake.calls.borrow().len();
        assert_eq!(unlock_with(&s, "pw"), Ok(false));
        assert!(s.fake.calls.borrow()[n..].iter().all(|(a, _)| a.get(3).map(String::as_str) != Some("-s")));
    }

    #[test]
    fn search_list_repairs_joined_and_drops_gone_temp_keychains() {
        let s = setup();
        let other = s.dir.join("iceberg.keychain-db");
        fs::write(&other, "kc").unwrap();
        let other = other.to_string_lossy().into_owned();
        *s.fake.list.borrow_mut() = vec![
            s.kc.clone(),
            format!("{other} {}", s.login),
            "/var/folders/xx/T/build-1234.keychain-db".into(),
        ];
        unlock_with(&s, "pw").unwrap();
        assert_eq!(*s.fake.list.borrow(), vec![s.kc.clone(), other, s.login.clone()]);
    }

    #[test]
    fn wrong_password_is_clear_and_not_echoed() {
        let s = setup();
        let Err(Fail::Msg(m)) = unlock(&s.fake, &s.kc, "not-the-password") else {
            panic!()
        };
        assert!(m.contains("wrong password"), "{m}");
        assert!(!m.contains("not-the-password"));
        let Err(Fail::Msg(m)) = unlock(&s.fake, &s.kc, "a\nb") else { panic!() };
        assert!(m.contains("newline"));
    }

    #[test]
    fn missing_secret_and_keychain() {
        let s = setup();
        let Err(Fail::Msg(m)) = password(&s.ctx) else { panic!() };
        assert!(m.starts_with("no secret 'apple-signing'. Store") && m.contains("kit secret set apple-signing"), "{m}");
        let Err(Fail::Msg(m)) = require_keychain(&s.dir.join("nope")) else { panic!() };
        assert!(m.starts_with("no keychain at"));
        secret::put(&s.ctx, "apple-signing", "pw", None, None).unwrap();
        assert_eq!(password(&s.ctx), Ok("pw".into()));
    }

    #[test]
    fn identity_per_kind_and_team() {
        let mut s = setup();
        assert_eq!(pick(&s.fake, &s.kc, "developer-id", None), Ok(DEV_ID.into()));
        assert_eq!(pick(&s.fake, &s.kc, "distribution", None), Ok(DIST.into()));
        assert_eq!(pick(&s.fake, &s.kc, "development", None), Ok(DEVEL.into()));
        // The Apple Development name shows the person's ID; the team is the certificate's OU.
        assert_eq!(pick(&s.fake, &s.kc, "development", Some("M9Z3N2R97A")), Ok(DEVEL.into()));
        let Err(Fail::Msg(m)) = pick(&s.fake, &s.kc, "development", Some("ZZZZZZZZZZ")) else { panic!() };
        assert!(m.contains("for team ZZZZZZZZZZ"));
        let other = "1111111111111111111111111111111111111111";
        s.fake.identities = find_identity()
            + &format!("  4) {other} \"Developer ID Application: Someone (ABCDE12345)\"\n");
        let Err(Fail::Msg(m)) = pick(&s.fake, &s.kc, "developer-id", None) else { panic!() };
        assert!(m.starts_with("2 Developer ID Application identities") && m.contains("--team"), "{m}");
        assert_eq!(pick(&s.fake, &s.kc, "developer-id", Some("ABCDE12345")), Ok(other.into()));
        assert_eq!(pick(&s.fake, &s.kc, "developer-id", Some("M9Z3N2R97A")), Ok(DEV_ID.into()));
        s.fake.identities = "     0 valid identities found\n".into();
        let Err(Fail::Msg(m)) = pick(&s.fake, &s.kc, "developer-id", None) else { panic!() };
        assert!(m.starts_with("no valid Developer ID Application identity in"));
    }

    #[test]
    fn ou_of_subject() {
        assert_eq!(ou_of(&unhex(SUBJ)).as_deref(), Some("M9Z3N2R97A"));
        assert_eq!(ou_of(&[0x30, 0x00]), None);
    }

    #[test]
    fn status_reports_without_secrets() {
        let s = setup();
        secret::put(&s.ctx, "apple-signing", "super-secret-pw", None, None).unwrap();
        let (lines, code) = status(&s.fake, &s.ctx, Path::new(&s.kc)).unwrap();
        let text = lines.join("\n");
        assert_eq!(code, 0);
        assert!(!text.contains("super-secret-pw"));
        for want in [&s.kc, "exists:      yes", "locked", "search list: no", "apple-signing (file)", DEV_ID, DIST, "[team M9Z3N2R97A]"] {
            assert!(text.contains(want), "{want} in {text}");
        }
    }

    #[test]
    fn cli_parsing() {
        let a = |s: &[&str]| parse(&s.iter().map(|x| x.to_string()).collect::<Vec<_>>());
        assert_eq!(a(&[]), Ok(Cli::Help));
        assert_eq!(a(&["unlock", "-q"]), Ok(Cli::Unlock(true)));
        assert_eq!(
            a(&["identity", "bogus"]).unwrap_err().msg,
            "argument kind: invalid choice: 'bogus' (choose from 'developer-id', 'development', 'distribution')"
        );
        assert_eq!(
            a(&["identity", "--team", "X", "distribution"]),
            Ok(Cli::Identity("distribution".into(), Some("X".into())))
        );
        assert_eq!(a(&["status", "x"]).unwrap_err().msg, "unrecognized arguments: x");
        assert_eq!(
            a(&["nope"]).unwrap_err().msg,
            "argument cmd: invalid choice: 'nope' (choose from 'unlock', 'identity', 'status', 'path')"
        );
        assert_eq!(py_path("/a//b/./c").to_string_lossy(), "/a/b/c");
    }
}
