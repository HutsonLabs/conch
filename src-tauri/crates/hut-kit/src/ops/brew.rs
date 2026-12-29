//! `kit brew status|sync`: keep the hutsonlabs/tap Homebrew casks current with each app's release.
//!
//! Python: kit/bin/brew.py (its docstring is the help text). The tap's source
//! of record is the Spaces repo; kit brew clones it into a temp dir under the
//! current repo's .scratch/ (or $TMPDIR outside a repo), works there and
//! pushes to Spaces' main. HTTPS (the livecheck redirect, the DMG, GitHub's
//! API) goes through core::http (curl, which Homebrew itself requires). Everything that touches the network or the Mac's verifiers is a
//! [`Deps`] member, so the tests inject fakes as test_brew.py does.
//!
//! Arguments argparse would reject get its message and exit 2.

use std::fs;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

use regex::{Regex, RegexBuilder};
use sha2::{Digest, Sha256};

use crate::Outcome;
use crate::core::{config, http, pyjson, sys};
use crate::core::pyjson::Py;
use crate::help::ArgError;

const HELP: &str = include_str!("help/brew.txt");
/// Where the tap is when nothing says ([`Tap::of`]).
const SPACES_REMOTE: &str = "ssh://git@repos.hutson.cloud:2222/HutsonLabs/homebrew-tap.git";
const GITHUB_REPO: &str = "github.com/HutsonLabs/homebrew-tap";
const UA: &str = "kit-brew";
const POLL: f64 = 15.0;

/// A failure, printed as `kit brew: <msg>` (or `kit brew: CASK: <msg>`).
/// `rejected`: a push Spaces refused because its main moved on.
#[derive(Debug, Clone, PartialEq)]
pub struct Fail {
    pub msg: String,
    pub rejected: bool,
}

fn fail<T>(msg: impl Into<String>) -> Result<T, Fail> {
    Err(Fail {
        msg: msg.into(),
        rejected: false,
    })
}

type Res<T> = Result<T, Fail>;

/// The environment kit brew reads (brew.py's `env`).
pub type Env = HashMap<String, String>;

fn env_get<'a>(env: &'a Env, k: &str) -> Option<&'a str> {
    env.get(k).map(String::as_str).filter(|v| !v.is_empty())
}

// ---------------------------------------------------------------- the cask file

#[derive(Debug, Clone)]
pub struct Cask {
    pub version: String,
    pub sha256: String,
    pub url: String,
    pub livecheck_url: String,
    pub regex: Regex,
}

fn re(p: &str) -> Regex {
    Regex::new(p).unwrap()
}

fn version_re() -> Regex {
    re(r#"(?m)^(\s*version\s+")([^"]*)(")"#)
}
fn sha_re() -> Regex {
    re(r#"(?m)^(\s*sha256\s+")([^"]*)(")"#)
}
fn url_re() -> Regex {
    re(r#"(?m)^\s*url\s+"([^"]+)""#)
}

/// The tap: its source of record, and its public mirror on GitHub.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tap {
    /// The git URL cloned from and pushed to.
    pub remote: String,
    /// `github.com/OWNER/REPO`.
    pub mirror: String,
}

impl Default for Tap {
    fn default() -> Tap {
        Tap { remote: SPACES_REMOTE.into(), mirror: GITHUB_REPO.into() }
    }
}

impl Tap {
    /// `tap` and `mirror`, each from the first of these that has it: `[brew]` in the repo's `.devkit.toml`,
    /// ~/.config/devkit/brew.toml (at its top level), the built-in tap.
    pub fn of(repo: &Py, user: &Py) -> Tap {
        let get = |k: &str| {
            [repo.at("brew").at(k), user.at(k)].into_iter().find_map(|v| v.as_str().filter(|s| !s.is_empty()).map(str::to_string))
        };
        let d = Tap::default();
        let mirror = get("mirror").map_or(d.mirror, |m| {
            m.trim_start_matches("https://").trim_end_matches('/').trim_end_matches(".git").to_string()
        });
        Tap { remote: get("tap").unwrap_or(d.remote), mirror }
    }

    fn mirror_url(&self) -> String {
        format!("https://{}.git", self.mirror)
    }

    fn mirror_api(&self) -> String {
        format!("https://api.github.com/repos/{}", self.mirror.trim_start_matches("github.com/"))
    }
}

/// Python's repr of a str (brew's messages quote patterns and values with it).
fn repr(s: &str) -> String {
    crate::core::pyrepr(s)
}

/// The regex(...) in a livecheck block: %r{…}flags or /…/flags.
pub fn ruby_regex(block: &str) -> Res<Regex> {
    let Some(m) = re(r"\bregex\(\s*").find(block) else {
        return fail("livecheck block has no regex(...)");
    };
    let s: Vec<char> = block.chars().collect();
    // Char index of the match end.
    let mut i = block[..m.end()].chars().count();
    let starts = |i: usize, p: &str| p.chars().enumerate().all(|(k, c)| s.get(i + k) == Some(&c));
    let (pattern, mut j);
    if starts(i, "%r") {
        i += 2;
        let Some(&opening) = s.get(i) else {
            return fail("unterminated %r regex in livecheck block");
        };
        let closing = match opening {
            '{' => '}',
            '(' => ')',
            '[' => ']',
            '<' => '>',
            c => c,
        };
        let mut depth = 1;
        j = i + 1;
        let mut body = String::new();
        let mut closed = false;
        while j < s.len() {
            let c = s[j];
            if c == '\\' && j + 1 < s.len() {
                body.push(c);
                body.push(s[j + 1]);
                j += 2;
                continue;
            }
            if c == opening && opening != closing {
                depth += 1;
            } else if c == closing {
                depth -= 1;
                if depth == 0 {
                    closed = true;
                    break;
                }
            }
            body.push(c);
            j += 1;
        }
        if !closed {
            return fail("unterminated %r regex in livecheck block");
        }
        pattern = body;
        j += 1;
    } else if starts(i, "/") {
        j = i + 1;
        let mut body = String::new();
        while j < s.len() && s[j] != '/' {
            if s[j] == '\\' && j + 1 < s.len() {
                body.push(s[j]);
                body.push(s[j + 1]);
                j += 2;
                continue;
            }
            body.push(s[j]);
            j += 1;
        }
        if j >= s.len() {
            return fail("unterminated /regex/ in livecheck block");
        }
        pattern = body;
        j += 1;
    } else {
        return fail("livecheck regex must be %r{…} or /…/");
    }
    let mut b = RegexBuilder::new(&pattern);
    while j < s.len() && s[j].is_alphabetic() {
        match s[j] {
            'i' => b.case_insensitive(true),
            'm' => b.dot_matches_new_line(true),
            'x' => b.ignore_whitespace(true),
            _ => &mut b,
        };
        j += 1;
    }
    b.build().or_else(|e| fail(format!("livecheck regex {}: {e}", repr(&pattern))))
}

pub fn parse_cask(text: &str) -> Res<Cask> {
    let lc = re(r"(?ms)^\s*livecheck\s+do\s*$(.*?)^\s*end\s*$");
    let Some(c) = lc.captures(text) else {
        return fail("no livecheck block");
    };
    let whole = c.get(0).unwrap();
    let block = c.get(1).unwrap().as_str();
    let outside = format!("{}{}", &text[..whole.start()], &text[whole.end()..]);
    let v = version_re().captures(&outside).map(|m| m[2].to_string());
    let sha = sha_re().captures(&outside).map(|m| m[2].to_string());
    let url = url_re().captures(&outside).map(|m| m[1].to_string());
    let lurl = url_re().captures(block).map(|m| m[1].to_string());
    for (what, m) in [("version", &v), ("sha256", &sha), ("url", &url), ("livecheck url", &lurl)] {
        if m.is_none() {
            return fail(format!("no {what} \"…\" line"));
        }
    }
    Ok(Cask {
        version: v.unwrap(),
        sha256: sha.unwrap(),
        url: url.unwrap(),
        livecheck_url: lurl.unwrap(),
        regex: ruby_regex(block)?,
    })
}

pub fn download_url(url: &str, version: &str) -> Res<String> {
    let out = url.replace("#{version}", version);
    if out.contains("#{") {
        return fail(format!("cask url has interpolation kit brew can't fill: {url}"));
    }
    Ok(out)
}

pub fn extract_version(location: &str, regex: &Regex) -> Option<String> {
    let m = regex.captures(location)?;
    if regex.captures_len() > 1 {
        m.get(1).map(|g| g.as_str().to_string())
    } else {
        Some(m[0].to_string())
    }
}

/// text with only the version and sha256 lines' values replaced.
pub fn rewrite(text: &str, version: &str, sha256: &str) -> Res<String> {
    if !re("^[0-9a-f]{64}$").is_match(sha256) {
        return fail(format!("not a sha256: {}", repr(sha256)));
    }
    let (vr, sr) = (version_re(), sha_re());
    if !vr.is_match(text) || !sr.is_match(text) {
        return fail("cask has no version or sha256 line to rewrite");
    }
    let text = vr.replacen(text, 1, |c: &regex::Captures| format!("{}{version}{}", &c[1], &c[3]));
    let text = sr.replacen(&text, 1, |c: &regex::Captures| format!("{}{sha256}{}", &c[1], &c[3]));
    Ok(text.into_owned())
}

// ---------------------------------------------------------------- the tap

pub fn spaces_remote(env: &Env, deps: &Deps) -> String {
    env_get(env, "KIT_BREW_REMOTE").unwrap_or(&deps.tap.remote).to_string()
}

fn git_cmd(args: &[&str], deps: &Deps) -> sys::Ran {
    let mut argv = vec!["git"];
    argv.extend_from_slice(args);
    let mut envs: Vec<(&str, &str)> = vec![("GIT_TERMINAL_PROMPT", "0")];
    envs.extend(deps.git_env.iter().map(|(k, v)| (k.as_str(), v.as_str())));
    sys::run(&argv, None, &envs).unwrap_or_else(|e| sys::Ran {
        code: 127,
        stdout: String::new(),
        stderr: sys::strerror(&e),
    })
}

fn either(r: &sys::Ran) -> String {
    if r.stderr.is_empty() { &r.stdout } else { &r.stderr }.trim().to_string()
}

fn git(tap: &Path, args: &[&str], deps: &Deps) -> Res<String> {
    let t = tap.to_string_lossy();
    let mut argv = vec!["-C", &t];
    argv.extend_from_slice(args);
    let r = git_cmd(&argv, deps);
    if r.code != 0 {
        return fail(format!("git {}: {}", args.join(" "), either(&r)));
    }
    Ok(r.stdout)
}

fn ensure_scratch(s: &Path) -> bool {
    if fs::create_dir(s).is_err() && !s.is_dir() {
        return false;
    }
    let gi = s.join(".gitignore");
    if !gi.exists() {
        let _ = fs::write(gi, "*\n");
    }
    true
}

/// The current git repo's .scratch/ (ignoring itself), or None outside a repo.
fn scratch_root(cwd: &Path, deps: &Deps) -> Option<PathBuf> {
    let c = cwd.to_string_lossy();
    let r = git_cmd(&["-C", &c, "rev-parse", "--show-toplevel"], deps);
    if r.code != 0 || r.stdout.trim().is_empty() {
        return None;
    }
    let s = Path::new(r.stdout.trim()).join(".scratch");
    ensure_scratch(&s).then_some(s)
}

/// `tempfile.mkdtemp(prefix=…, dir=…)`.
fn mkdtemp(prefix: &str, dir: &Path) -> Res<PathBuf> {
    let mut bytes = [0u8; 6];
    for _ in 0..100 {
        if let Ok(mut f) = fs::File::open("/dev/urandom") {
            use std::io::Read;
            let _ = f.read_exact(&mut bytes);
        }
        let suffix: String = bytes
            .iter()
            .map(|b| (b"abcdefghijklmnopqrstuvwxyz0123456789_"[*b as usize % 37]) as char)
            .collect();
        let p = dir.join(format!("{prefix}{suffix}"));
        match fs::create_dir(&p) {
            Ok(()) => {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&p, fs::Permissions::from_mode(0o700));
                return Ok(p);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return fail(format!("{}: {e}", dir.display())),
        }
    }
    fail(format!("{}: no free temp name", dir.display()))
}

/// Runs f on the tap: $KIT_BREW_TAP as is, else a fresh clone of the Spaces repo, deleted after.
fn with_tap<T>(env: &Env, cwd: &Path, deps: &Deps, f: impl FnOnce(&Path, bool) -> Res<T>) -> Res<T> {
    if let Some(t) = env_get(env, "KIT_BREW_TAP") {
        let p = sys::expanduser(t);
        if !p.is_dir() {
            return fail(format!("KIT_BREW_TAP={} is not a directory", p.display()));
        }
        return f(&p, false);
    }
    let remote = spaces_remote(env, deps);
    let dir = scratch_root(cwd, deps).unwrap_or_else(std::env::temp_dir);
    let tmp = mkdtemp("brew-tap-", &dir)?;
    let result = (|| {
        let t = tmp.to_string_lossy();
        let r = git_cmd(&["clone", "-q", "--branch", "main", &remote, &t], deps);
        if r.code != 0 {
            return fail(format!("git clone {remote}: {}", either(&r)));
        }
        f(&tmp, true)
    })();
    let _ = fs::remove_dir_all(&tmp);
    result
}

/// Pushes HEAD to remote's main; `rejected` if main moved on there.
fn push(tap: &Path, remote: &str, deps: &Deps) -> Res<()> {
    let t = tap.to_string_lossy();
    let r = git_cmd(&["-C", &t, "push", "-q", remote, "HEAD:main"], deps);
    if r.code != 0 {
        let msg = either(&r);
        if re(r"non-fast-forward|fetch first|\[rejected\]").is_match(&msg) {
            return Err(Fail {
                msg: format!("push to {remote} rejected: {msg}"),
                rejected: true,
            });
        }
        return fail(format!("git push {remote}: {msg}"));
    }
    Ok(())
}

/// The sha of url's main.
pub fn ls_remote(url: &str) -> Res<String> {
    let r = sys::run(
        &["git", "ls-remote", url, "refs/heads/main"],
        None,
        &[("GIT_TERMINAL_PROMPT", "0")],
    )
    .unwrap_or_default();
    let sha = (r.code == 0).then(|| r.stdout.split_whitespace().next()).flatten();
    match sha {
        Some(s) => Ok(s.to_string()),
        None => fail(format!(
            "git ls-remote {url}: {}",
            if r.stderr.is_empty() { "no main" } else { r.stderr.trim() }
        )),
    }
}

/// (name, path) for the named casks (all in Casks/ by default), in order.
pub fn casks(tap: &Path, names: &[String]) -> Res<Vec<(String, PathBuf)>> {
    let dir = tap.join("Casks");
    let mut found: Vec<(String, PathBuf)> = fs::read_dir(&dir)
        .map(|rd| {
            rd.flatten()
                .map(|e| e.path())
                .filter(|p| p.extension().is_some_and(|x| x == "rb"))
                .filter_map(|p| Some((p.file_stem()?.to_string_lossy().into_owned(), p)))
                .collect()
        })
        .unwrap_or_default();
    found.sort_by(|a, b| a.1.cmp(&b.1));
    if names.is_empty() {
        if found.is_empty() {
            return fail(format!("no casks in {}", dir.display()));
        }
        return Ok(found);
    }
    let missing: Vec<&str> = names
        .iter()
        .filter(|n| !found.iter().any(|(f, _)| f == *n))
        .map(String::as_str)
        .collect();
    if !missing.is_empty() {
        return fail(format!("no such cask in {}: {}", tap.display(), missing.join(", ")));
    }
    let mut out: Vec<(String, PathBuf)> = Vec::new();
    for n in names {
        if !out.iter().any(|(o, _)| o == n) {
            out.push(found.iter().find(|(f, _)| f == n).unwrap().clone());
        }
    }
    Ok(out)
}

pub fn team(tap: &Path) -> Res<String> {
    let cfg = tap.join(".devkit.toml");
    let t = if cfg.is_file() {
        let text = fs::read_to_string(&cfg).unwrap_or_default();
        config::parse_toml(&text)
            .map_err(|e| Fail { msg: format!("{}: {e}", cfg.display()), rejected: false })?
            .get("brew")
            .and_then(|b| b.get("team"))
            .filter(|t| t.truthy())
            .map(|t| t.as_str().map(String::from).unwrap_or_else(|| pyjson::dumps_with(t, None, false)))
    } else {
        None
    };
    t.map_or_else(
        || fail(format!("{} needs [brew] team = \"TEAMID\" to verify downloads", cfg.display())),
        Ok,
    )
}

// ---------------------------------------------------------------- network (curl) and verification

/// True if the GitHub mirror is public (unauthenticated API GET: 200, "private": false);
/// false if not (404 or private); Fail when it can't tell.
pub fn github_public(env: &Env, api: &str, timeout: u32) -> Res<bool> {
    let url = env_get(env, "KIT_BREW_GITHUB_API").unwrap_or(api).to_string();
    let t = timeout.to_string();
    let r = http::curl(&[
        "-L", "-m", &t, "-A", UA, "-H", "Accept: application/vnd.github+json", "-w", "\n%{http_code}", &url,
    ]);
    if r.code != 0 {
        return fail(format!("{url}: {}", http::error(r.code, &r.stderr)));
    }
    let (body, code) = r.stdout.rsplit_once('\n').unwrap_or(("", r.stdout.as_str()));
    let code: u32 = code.trim().parse().unwrap_or(0);
    if code == 404 {
        return Ok(false); // private repos are 404 to the anonymous
    }
    if !(200..400).contains(&code) {
        return fail(format!("{url}: HTTP {code}"));
    }
    match pyjson::loads(body) {
        Ok(data) => Ok(code == 200 && data.get("private") == Some(&Py::Bool(false))),
        Err(e) => fail(format!("{url}: {e}")),
    }
}

/// `urllib.parse.urljoin(base, loc)` for the forms a Location header takes.
fn urljoin(base: &str, loc: &str) -> String {
    if re(r"^[A-Za-z][A-Za-z0-9+.-]*:").is_match(loc) {
        return loc.to_string();
    }
    let (scheme, rest) = base.split_once("://").unwrap_or(("", base));
    let (host, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    if let Some(l) = loc.strip_prefix("//") {
        return format!("{scheme}://{l}");
    }
    if loc.starts_with('/') {
        return format!("{scheme}://{host}{loc}");
    }
    let path = path.split(['?', '#']).next().unwrap_or("/");
    let dir = &path[..path.rfind('/').map_or(0, |i| i + 1)];
    format!("{scheme}://{host}{dir}{loc}")
}

/// The Location header url answers with (HEAD, else GET), without following it.
pub fn fetch_location(url: &str) -> Res<String> {
    let mut last = String::new();
    for head in [true, false] {
        let mut args = vec!["-m", "30", "-A", UA, "-o", "/dev/null", "-D", "-"];
        if head {
            args.insert(0, "-I");
            args.retain(|a| *a != "-o" && *a != "/dev/null");
        }
        args.push(url);
        let r = http::curl(&args);
        if r.code != 0 {
            return fail(format!("{url}: {}", http::error(r.code, &r.stderr)));
        }
        // The headers of the (only) response: status line, then fields.
        let mut code = 0;
        let mut loc = None;
        for line in r.stdout.lines() {
            let line = line.trim_end_matches('\r');
            if line.starts_with("HTTP/") {
                code = line.split_whitespace().nth(1).and_then(|c| c.parse().ok()).unwrap_or(0);
                loc = None;
            } else if let Some((k, v)) = line.split_once(':') {
                if k.eq_ignore_ascii_case("location") {
                    loc = Some(v.trim().to_string());
                }
            }
        }
        last = if code >= 400 || (300..400).contains(&code) {
            format!("HTTP {code}")
        } else {
            format!("HTTP {code} without a redirect")
        };
        if let Some(l) = loc.filter(|l| !l.is_empty()) {
            return Ok(urljoin(url, &l));
        }
    }
    fail(format!("{url}: {last}, no Location"))
}

/// Saves url to dest; its sha256.
pub fn download(url: &str, dest: &Path) -> Res<String> {
    let d = dest.to_string_lossy();
    let r = http::curl(&[
        "-f", "-L", "--connect-timeout", "120", "-Y", "1", "-y", "120", "-A", UA, "-o", &d, url,
    ]);
    if r.code != 0 {
        return fail(format!("download {url}: {}", http::error(r.code, &r.stderr)));
    }
    let bytes = fs::read(dest).or_else(|e| fail(format!("download {url}: {e}")))?;
    Ok(Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect())
}

/// Fail unless spctl's assessment accepts a notarized Developer ID image from team_id.
pub fn check_spctl(output: &str, team_id: &str) -> Res<()> {
    if !re(r":\s*accepted\b").is_match(output) {
        return fail(format!("spctl rejected it: {}", output.trim()));
    }
    if !re(r"(?m)^source=Notarized Developer ID\s*$").is_match(output) {
        return fail(format!("spctl source is not Notarized Developer ID: {}", output.trim()));
    }
    if let Some(o) = re(r"(?m)^origin=(.*)$").captures(output) {
        if !o[1].trim_end().ends_with(&format!("({team_id})")) {
            return fail(format!("signed by {}, not team {team_id}", o[1].trim()));
        }
    }
    Ok(())
}

/// Stapled notarization ticket and a Gatekeeper-accepted Developer ID signature from team_id.
pub fn verify(dmg: &Path, team_id: &str) -> Res<()> {
    let d = dmg.to_string_lossy();
    let r = sys::run(&["xcrun", "stapler", "validate", &d], None, &[])
        .or_else(|e| fail(format!("stapler validate failed: {}", sys::strerror(&e))))?;
    if r.code != 0 {
        return fail(format!("stapler validate failed: {}", format!("{}{}", r.stdout, r.stderr).trim()));
    }
    let r = sys::run(
        &["spctl", "-a", "-t", "open", "--context", "context:primary-signature", "-v", &d],
        None,
        &[],
    )
    .or_else(|e| fail(format!("spctl rejected it: {}", sys::strerror(&e))))?;
    if r.code != 0 {
        return fail(format!("spctl rejected it: {}", format!("{}{}", r.stderr, r.stdout).trim()));
    }
    check_spctl(&format!("{}{}", r.stderr, r.stdout), team_id)
}

pub fn brew_style(path: &Path) -> Res<()> {
    if sys::which("brew").is_none() {
        return Ok(());
    }
    let p = path.to_string_lossy();
    let r = sys::run(&["brew", "style", &p], None, &[]).unwrap_or_default();
    if r.code != 0 {
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        return fail(format!("brew style {name}: {}", format!("{}{}", r.stdout, r.stderr).trim()));
    }
    Ok(())
}

// ---------------------------------------------------------------- commands

/// What kit brew does to the world, injectable (brew.py's keyword arguments).
pub struct Deps<'a> {
    pub fetch: &'a dyn Fn(&str) -> Res<String>,
    pub fetch_dmg: &'a dyn Fn(&str, &Path) -> Res<String>,
    pub check: &'a dyn Fn(&Path, &str) -> Res<()>,
    pub style: &'a dyn Fn(&Path) -> Res<()>,
    pub mac: bool,
    pub sleep: &'a dyn Fn(f64),
    pub clock: &'a dyn Fn() -> f64,
    pub out: &'a dyn Fn(&str),
    pub err: &'a dyn Fn(&str),
    pub probe: &'a dyn Fn() -> Res<bool>,
    pub ls: &'a dyn Fn(&str) -> Res<String>,
    pub tap: Tap,
    /// Extra environment for git (tests: an isolated identity and config).
    pub git_env: Vec<(String, String)>,
}

/// (live version, why not).
fn live(cask: &Cask, deps: &Deps) -> (Option<String>, String) {
    match (deps.fetch)(&cask.livecheck_url) {
        Err(e) => (None, e.msg),
        Ok(loc) => match extract_version(&loc, &cask.regex).filter(|v| !v.is_empty()) {
            Some(v) => (Some(v), String::new()),
            None => (None, format!("{loc} doesn't match the livecheck regex")),
        },
    }
}

pub fn status(tap: &Path, names: &[String], deps: &Deps) -> Res<i32> {
    let mut rc = 0;
    for (name, path) in casks(tap, names)? {
        let c = match parse_cask(&fs::read_to_string(&path).unwrap_or_default()) {
            Ok(c) => c,
            Err(e) => {
                (deps.out)(&format!("{name}: {}", e.msg));
                rc = 1;
                continue;
            }
        };
        let (v, why) = live(&c, deps);
        let state = match &v {
            None => "unreachable",
            Some(v) if *v == c.version => "current",
            Some(_) => "behind",
        };
        rc |= i32::from(state != "current");
        let why = if why.is_empty() { String::new() } else { format!("  ({why})") };
        (deps.out)(&format!(
            "{name}  spaces {}  live {}  {state}{why}",
            c.version,
            v.as_deref().unwrap_or("-")
        ));
    }
    Ok(rc)
}

/// One line on the GitHub mirror; 1 if it is public and its main isn't Spaces' main.
pub fn mirror_status(remote: &str, deps: &Deps) -> i32 {
    match (deps.probe)() {
        Err(e) => {
            (deps.out)(&format!("github mirror: unknown ({})", e.msg));
            return 0;
        }
        Ok(false) => {
            (deps.out)(&format!(
                "github mirror: private (unpublished); {} goes live when it is made public",
                deps.tap.mirror
            ));
            return 0;
        }
        Ok(true) => {}
    }
    let (spaces, gh) = match (deps.ls)(remote).and_then(|s| Ok((s, (deps.ls)(&deps.tap.mirror_url())?))) {
        Ok(x) => x,
        Err(e) => {
            (deps.out)(&format!("github mirror: public, can't compare mains ({})", e.msg));
            return 1;
        }
    };
    let short = |s: &str| s.chars().take(7).collect::<String>();
    if spaces == gh {
        (deps.out)(&format!("github mirror: public, main matches spaces ({})", short(&spaces)));
        return 0;
    }
    (deps.out)(&format!("github mirror: public, main {} lags spaces {}", short(&gh), short(&spaces)));
    1
}

fn scratch_dir(tap: &Path) -> Res<PathBuf> {
    let s = tap.join(".scratch");
    ensure_scratch(&s);
    mkdtemp("brew-", &s)
}

/// Python's str() of the --wait value: a float from the command line, the int default.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Wait {
    pub secs: f64,
    pub float: bool,
}

impl Wait {
    fn show(&self) -> String {
        if self.float {
            if self.secs.fract() == 0.0 && self.secs.abs() < 1e16 {
                format!("{:.1}", self.secs)
            } else {
                format!("{}", self.secs)
            }
        } else {
            format!("{}", self.secs as i64)
        }
    }
}

fn wait_for(cask: &Cask, expect: &str, wait: Wait, deps: &Deps) -> Res<String> {
    let deadline = (deps.clock)() + wait.secs;
    loop {
        let (v, why) = live(cask, deps);
        if v.as_deref() == Some(expect) {
            return Ok(expect.to_string());
        }
        if (deps.clock)() >= deadline {
            let why = if why.is_empty() { String::new() } else { format!(" ({why})") };
            return fail(format!(
                "live version is {}{why}, not {expect}, after {}s",
                v.as_deref().unwrap_or("unreachable"),
                wait.show()
            ));
        }
        (deps.sleep)(POLL.min((deadline - (deps.clock)()).max(0.0)));
    }
}

/// The last path segment of a URL's path (`Path(urlparse(url).path).name`).
fn url_file_name(url: &str) -> String {
    let rest = url.split_once("://").map_or(url, |(_, r)| r);
    let path = rest.find('/').map_or("", |i| &rest[i..]);
    let path = path.split(['?', '#']).next().unwrap_or("");
    let path = path.split(';').next().unwrap_or("");
    path.trim_end_matches('/').rsplit('/').next().unwrap_or("").to_string()
}

/// Brings one cask up to the live version. True if it committed.
#[allow(clippy::too_many_arguments)]
fn sync_one(tap: &Path, name: &str, path: &Path, expect: Option<&str>, wait: Wait, dry_run: bool, team_id: &str, deps: &Deps) -> Res<bool> {
    let text = fs::read_to_string(path).unwrap_or_default();
    let c = parse_cask(&text)?;
    let v = match expect {
        Some(e) => wait_for(&c, e, wait, deps)?,
        None => match live(&c, deps) {
            (Some(v), _) => v,
            (None, why) => return fail(format!("unreachable: {why}")),
        },
    };
    if v == c.version {
        (deps.out)(&format!("{name}: current at {v}"));
        return Ok(false);
    }
    let url = download_url(&c.url, &v)?;
    let tmp = scratch_dir(tap)?;
    let sha = (|| {
        let file = url_file_name(&url);
        let dmg = tmp.join(if file.is_empty() { format!("{name}.dmg") } else { file });
        let sha = (deps.fetch_dmg)(&url, &dmg)?;
        (deps.check)(&dmg, team_id)?;
        Ok(sha)
    })();
    let _ = fs::remove_dir_all(&tmp);
    let sha = sha?;
    if dry_run {
        (deps.out)(&format!("{name}: would update {} -> {v} (sha256 {sha}) from {url}", c.version));
        return Ok(false);
    }
    let new = rewrite(&text, &v, &sha)?;
    fs::write(path, new).or_else(|e| fail(e.to_string()))?;
    if let Err(e) = (deps.style)(path) {
        let _ = fs::write(path, &text);
        return Err(e);
    }
    let msg = format!("{name} {v}");
    let rel = path.strip_prefix(tap).unwrap_or(path).to_string_lossy().into_owned();
    git(tap, &["add", "--", &rel], deps)?;
    git(tap, &["commit", "-q", "-m", &msg, "--", &rel], deps)?;
    (deps.out)(&format!("{name}: {} -> {v} (sha256 {sha}), committed \"{msg}\"", c.version));
    Ok(true)
}

pub fn sync(tap: &Path, names: &[String], expect: Option<&str>, wait: Wait, push_to: Option<&str>, dry_run: bool, deps: &Deps) -> Res<i32> {
    if expect.is_some() && names.len() != 1 {
        return fail("--expect takes exactly one cask");
    }
    if !deps.mac {
        return fail("refusing to sync off macOS: casks are only cut on a Mac (downloads must pass stapler and spctl)");
    }
    let selected = casks(tap, names)?;
    if !dry_run && !git(tap, &["status", "--porcelain"], deps)?.trim().is_empty() {
        return fail(format!("{} has uncommitted changes; commit or discard them first", tap.display()));
    }
    let team_id = team(tap)?;
    let (mut rc, mut committed) = (0, 0);
    for (name, path) in &selected {
        match sync_one(tap, name, path, expect, wait, dry_run, &team_id, deps) {
            Ok(c) => committed += i32::from(c),
            Err(e) => {
                (deps.err)(&format!("kit brew: {name}: {}", e.msg));
                rc = 1;
            }
        }
    }
    if let Some(remote) = push_to {
        if committed > 0 && !dry_run {
            push(tap, remote, deps)?;
            (deps.out)(&format!("pushed to {remote} main"));
        }
    }
    Ok(rc)
}

/// For --if-tapped: true if the GitHub mirror is public, else warns once and returns false.
fn published(deps: &Deps) -> bool {
    match (deps.probe)() {
        Ok(true) => return true,
        Ok(false) => (deps.err)(&format!("kit brew: {} is not public yet; skipping", deps.tap.mirror)),
        Err(e) => (deps.err)(&format!(
            "kit brew: can't tell whether {} is public ({}); skipping",
            deps.tap.mirror, e.msg
        )),
    }
    false
}

/// A parsed command line.
#[derive(Debug, Clone, PartialEq)]
pub struct Args {
    pub sync: bool,
    pub casks: Vec<String>,
    pub if_tapped: bool,
    pub expect: Option<String>,
    pub wait: Wait,
    pub dry_run: bool,
}

/// argv in the forms argparse accepts plainly; None for anything argparse should judge.
const USAGE: &str = "kit brew [-h] {status,sync} ...";
const SYNC_USAGE: &str = "kit brew sync [-h] [--if-tapped] [--expect VERSION] [--wait SECONDS]\n                     [--push] [--dry-run]\n                     [CASK ...]";

/// `kit brew status|sync ...` as argparse parsed it (unique abbreviations of long options too);
/// Err is argparse's message.
pub fn parse_args(argv: &[String]) -> Result<Args, ArgError> {
    let sync = match argv.first().map(String::as_str) {
        Some("status") => false,
        Some("sync") => true,
        Some(other) => return Err(ArgError::choice("kit brew", USAGE, "cmd", other, &["status", "sync"])),
        None => return Err(ArgError::new("kit brew", USAGE, "the following arguments are required: cmd")),
    };
    let (prog, usage) = if sync { ("kit brew sync", SYNC_USAGE) } else { ("kit brew status", "kit brew status [-h] [--if-tapped] [CASK ...]") };
    let known: &[&str] = if sync { &["--if-tapped", "--expect", "--wait", "--push", "--dry-run"] } else { &["--if-tapped"] };
    let mut a = Args {
        sync,
        casks: Vec::new(),
        if_tapped: false,
        expect: None,
        wait: Wait { secs: 600.0, float: false },
        dry_run: false,
    };
    let mut extra: Vec<String> = Vec::new();
    let mut i = 1;
    let mut rest_positional = false;
    while i < argv.len() {
        let s = &argv[i];
        i += 1;
        if rest_positional || !s.starts_with('-') || s == "-" {
            a.casks.push(s.clone());
            continue;
        }
        if s == "--" {
            rest_positional = true;
            continue;
        }
        let (k, inline) = match s.split_once('=') {
            Some((k, v)) => (k, Some(v.to_string())),
            None => (s.as_str(), None),
        };
        let k = match known.iter().filter(|o| o.starts_with(k) && k.starts_with("--")).collect::<Vec<_>>().as_slice() {
            _ if known.contains(&k) => k,
            [one] => **one,
            _ => {
                extra.push(s.clone());
                continue;
            }
        };
        let mut value = || -> Result<String, ArgError> {
            if let Some(v) = inline.clone() {
                return Ok(v);
            }
            match argv.get(i) {
                Some(v) if !v.starts_with('-') || v.parse::<f64>().is_ok() => {
                    i += 1;
                    Ok(v.clone())
                }
                _ => Err(ArgError::new(prog, usage, format!("argument {k}: expected one argument"))),
            }
        };
        match k {
            "--expect" => a.expect = Some(value()?),
            "--wait" => {
                let v = value()?;
                let f = v.trim().parse::<f64>().ok().filter(|f| !v.trim().is_empty() && f.is_finite());
                let Some(f) = f else {
                    return Err(ArgError::new(prog, usage, format!("argument --wait: invalid float value: '{v}'")));
                };
                a.wait = Wait { secs: f, float: true };
            }
            _ if inline.is_some() => {
                return Err(ArgError::new(prog, usage, format!("argument {k}: ignored explicit argument '{}'", inline.unwrap_or_default())));
            }
            "--if-tapped" => a.if_tapped = true,
            "--dry-run" => a.dry_run = true,
            _ => {} // --push: the default
        }
    }
    if !extra.is_empty() {
        return Err(ArgError::unrecognized("kit brew", USAGE, &extra));
    }
    Ok(a)
}

pub fn main(args: &Args, env: &Env, cwd: &Path, deps: &Deps) -> i32 {
    if args.if_tapped && !published(deps) {
        return 0;
    }
    let remote = spaces_remote(env, deps);
    let result = (|| -> Res<i32> {
        if !args.sync {
            let rc = with_tap(env, cwd, deps, |tap, _| status(tap, &args.casks, deps))?;
            return Ok(rc | mirror_status(&remote, deps));
        }
        for attempt in [1, 2] {
            let r = with_tap(env, cwd, deps, |tap, cloned| {
                match sync(tap, &args.casks, args.expect.as_deref(), args.wait, Some(&remote), args.dry_run, deps) {
                    Err(e) if e.rejected && !cloned => fail(format!("{}\n(pull {} and rerun)", e.msg, tap.display())),
                    other => other,
                }
            });
            match r {
                Err(e) if e.rejected && attempt == 1 => {
                    (deps.err)("kit brew: Spaces main moved on (another release?); re-cloning and redoing once")
                }
                other => return other,
            }
        }
        unreachable!()
    })();
    match result {
        Ok(rc) => rc,
        Err(e) => {
            (deps.err)(&format!("kit brew: {}", e.msg));
            1
        }
    }
}

pub fn run(_cmd: &str, argv: &[String]) -> Outcome {
    if argv.is_empty() || matches!(argv[0].as_str(), "-h" | "--help" | "help") {
        sys::println(HELP);
        return Outcome::Exit(0);
    }
    let args = match parse_args(argv) {
        Ok(a) => a,
        Err(e) => return e.report(),
    };
    let env: Env = std::env::vars().collect();
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let start = std::time::Instant::now();
    let probe_env = env.clone();
    let repo = crate::core::repo::toplevel(&cwd).map(|t| t.join(".devkit.toml"));
    let repo = repo.and_then(|f| fs::read_to_string(f).ok()).and_then(|t| config::parse_toml(&t).ok()).unwrap_or_else(Py::obj);
    let tap = Tap::of(&repo, &config::user_toml("brew.toml"));
    let api = tap.mirror_api();
    let deps = Deps {
        fetch: &fetch_location,
        fetch_dmg: &download,
        check: &verify,
        style: &brew_style,
        mac: cfg!(target_os = "macos"),
        sleep: &|s| std::thread::sleep(std::time::Duration::from_secs_f64(s.max(0.0))),
        clock: &move || start.elapsed().as_secs_f64(),
        out: &sys::println,
        err: &sys::eprintln,
        probe: &move || github_public(&probe_env, &api, 15),
        ls: &ls_remote,
        tap,
        git_env: Vec::new(),
    };
    Outcome::Exit(main(&args, &env, &cwd, &deps))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops::secret::tests::tempdir;
    use std::cell::{Cell, RefCell};
    use std::rc::Rc;

    const OLD: &str = "26.12.430.b99ec8f";
    const NEW: &str = "26.12.431.abcdef0";

    fn sha_old() -> String {
        "1".repeat(64)
    }
    fn sha_new() -> String {
        "a".repeat(64)
    }

    fn bear() -> String {
        format!(
            "cask \"hl-bear\" do\n  version \"{OLD}\"\n  sha256 \"{}\"\n\n  url \"https://bear.hutsonlabs.com/download/bear-#{{version}}/Bear-#{{version}}.dmg\"\n  name \"Bear\"\n  homepage \"https://bear.hutsonlabs.com\"\n\n  livecheck do\n    url \"https://bear.hutsonlabs.com/download\"\n    strategy :header_match\n    regex(%r{{/Bear-(\\d+(?:\\.\\d+)+\\.[0-9a-f]{{7}})\\.dmg}}i)\n  end\n\n  app \"Bear.app\"\nend\n",
            sha_old()
        )
    }

    fn termhut() -> String {
        format!(
            "cask \"hl-termhut\" do\n  version \"26.12.10\"\n  sha256 \"{}\"\n\n  url \"https://hutsonlabs.com/conch/releases/download/v#{{version}}/term.hut_#{{version}}.dmg\"\n\n  livecheck do\n    url \"https://hutsonlabs.com/conch/download\"\n    strategy :header_match\n    regex(/term\\.hut_(\\d+(?:\\.\\d+)+)\\.dmg/i)\n  end\nend\n",
            "2".repeat(64)
        )
    }

    fn loc(v: &str) -> String {
        format!("https://bear.hutsonlabs.com/download/bear-{v}/Bear-{v}.dmg")
    }

    #[test]
    fn parse_and_extract() {
        let c = parse_cask(&bear()).unwrap();
        assert_eq!(c.version, OLD);
        assert_eq!(c.sha256, sha_old());
        assert_eq!(c.url, "https://bear.hutsonlabs.com/download/bear-#{version}/Bear-#{version}.dmg");
        assert_eq!(c.livecheck_url, "https://bear.hutsonlabs.com/download");
        assert_eq!(extract_version(&loc(NEW), &c.regex).as_deref(), Some(NEW));
        let upper = loc(NEW).to_uppercase().replace("BEAR-", "bear-");
        assert_eq!(extract_version(&upper, &c.regex), Some(NEW.to_uppercase()));
        assert_eq!(extract_version("https://bear.hutsonlabs.com/", &c.regex), None);
        let t = parse_cask(&termhut()).unwrap();
        assert_eq!(
            extract_version("https://hutsonlabs.com/conch/releases/download/v26.12.11/term.hut_26.12.11.dmg", &t.regex).as_deref(),
            Some("26.12.11")
        );
        let r = ruby_regex(r"regex(%r{/Editor_(\d+(?:\.\d+)+)_aarch64\.dmg}i)").unwrap();
        assert_eq!(
            extract_version("https://editor.hutsonlabs.com/download/v26.11.4/Editor_26.11.4_aarch64.dmg", &r).as_deref(),
            Some("26.11.4")
        );
        assert_eq!(download_url(&c.url, NEW).unwrap(), loc(NEW));
        assert!(download_url("https://x/#{version.csv.first}.dmg", NEW).is_err());
        let cut = bear().split("  livecheck").next().unwrap().to_string() + "end\n";
        assert_eq!(parse_cask(&cut).unwrap_err().msg, "no livecheck block");
    }

    #[test]
    fn rewrite_touches_only_version_and_sha() {
        let out = rewrite(&bear(), NEW, &sha_new()).unwrap();
        assert_eq!(out, bear().replacen(OLD, NEW, 1).replace(&sha_old(), &sha_new()));
        assert!(out.contains("#{version}"));
        assert_eq!(rewrite(&bear(), NEW, "nope").unwrap_err().msg, "not a sha256: 'nope'");
    }

    #[test]
    fn spctl() {
        let ok = "x.dmg: accepted\nsource=Notarized Developer ID\norigin=Developer ID Application: A H (M9Z3N2R97A)\n";
        check_spctl(ok, "M9Z3N2R97A").unwrap();
        check_spctl("x.dmg: accepted\nsource=Notarized Developer ID\n", "M9Z3N2R97A").unwrap();
        for bad in [ok.replace("M9Z3N2R97A", "ZZZZZZZZZZ"), ok.replace("Notarized ", ""), ok.replace("accepted", "rejected")] {
            assert!(check_spctl(&bad, "M9Z3N2R97A").is_err(), "{bad}");
        }
        assert_eq!(url_file_name(&loc(NEW)), format!("Bear-{NEW}.dmg"));
        assert_eq!(urljoin("https://a.b/x/y", "/z"), "https://a.b/z");
        assert_eq!(urljoin("https://a.b/x/y", "z"), "https://a.b/x/z");
    }

    #[test]
    fn args() {
        let p = |s: &[&str]| parse_args(&s.iter().map(|x| x.to_string()).collect::<Vec<_>>());
        let a = p(&["sync", "hl-bear", "--expect", NEW, "--push", "--if-tapped", "--wait=60"]).unwrap();
        assert_eq!((a.expect.as_deref(), a.if_tapped, a.wait.show()), (Some(NEW), true, "60.0".to_string()));
        assert_eq!(p(&["status", "--expect", "x"]).unwrap_err().msg, "unrecognized arguments: --expect");
        assert_eq!(p(&["sync", "--wait", "x"]).unwrap_err().msg, "argument --wait: invalid float value: 'x'");
        assert_eq!(p(&["sync", "--expect"]).unwrap_err().msg, "argument --expect: expected one argument");
        assert!(p(&["sync", "--dry"]).unwrap().dry_run);
        assert_eq!(p(&["sync", "--", "--x"]).unwrap().casks, ["--x"]);
        assert!(p(&["nope"]).unwrap_err().msg.starts_with("argument cmd: invalid choice: 'nope'"));
        assert_eq!(p(&["status"]).unwrap().wait.show(), "600");
    }

    // ---- a throwaway tap, and fakes for the world ----

    fn git_env(home: &Path) -> Vec<(String, String)> {
        let cfg = home.join(".gitconfig");
        fs::write(&cfg, "[user]\n\tname = kit test\n\temail = kit@test.invalid\n[init]\n\tdefaultBranch = main\n").unwrap();
        vec![
            ("GIT_CONFIG_GLOBAL".into(), cfg.to_string_lossy().into_owned()),
            ("GIT_CONFIG_NOSYSTEM".into(), "1".into()),
            ("HOME".into(), home.to_string_lossy().into_owned()),
            // a dir of the test's own that isn't a repo stays outside any repo, wherever TMPDIR is
            ("GIT_CEILING_DIRECTORIES".into(), home.parent().unwrap().to_string_lossy().into_owned()),
        ]
    }

    fn sh_git(dir: &Path, args: &[&str], env: &[(String, String)]) -> String {
        let mut c = std::process::Command::new("git");
        c.arg("-C").arg(dir).args(args);
        for (k, v) in env {
            c.env(k, v);
        }
        let o = c.output().unwrap();
        assert!(o.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&o.stderr));
        String::from_utf8_lossy(&o.stdout).trim().to_string()
    }

    struct World {
        root: PathBuf,
        tap: PathBuf,
        genv: Vec<(String, String)>,
        live: RefCell<HashMap<String, Res<String>>>,
        downloads: RefCell<Vec<(String, PathBuf)>>,
        verified: RefCell<Vec<(String, String)>>,
        lines: RefCell<Vec<String>>,
    }

    fn world() -> Rc<World> {
        let root = tempdir("brew");
        let home = root.join("home");
        fs::create_dir_all(&home).unwrap();
        let genv = git_env(&home);
        let tap = root.join("homebrew-tap");
        fs::create_dir_all(tap.join("Casks")).unwrap();
        fs::write(tap.join("Casks/hl-bear.rb"), bear()).unwrap();
        fs::write(tap.join("Casks/hl-termhut.rb"), termhut()).unwrap();
        fs::write(tap.join(".devkit.toml"), "[brew]\nteam = \"M9Z3N2R97A\"\n").unwrap();
        sh_git(&tap, &["init", "-q", "-b", "main"], &genv);
        sh_git(&tap, &["add", "-A"], &genv);
        sh_git(&tap, &["commit", "-q", "-m", "initial"], &genv);
        let mut live = HashMap::new();
        live.insert("https://bear.hutsonlabs.com/download".to_string(), Ok(loc(NEW)));
        live.insert(
            "https://hutsonlabs.com/conch/download".to_string(),
            Ok("https://hutsonlabs.com/conch/releases/download/v26.12.10/term.hut_26.12.10.dmg".to_string()),
        );
        Rc::new(World {
            root,
            tap,
            genv,
            live: RefCell::new(live),
            downloads: RefCell::new(Vec::new()),
            verified: RefCell::new(Vec::new()),
            lines: RefCell::new(Vec::new()),
        })
    }

    type CheckFn<'a> = Option<&'a dyn Fn(&Path, &str) -> Res<()>>;
    type StyleFn<'a> = Option<&'a dyn Fn(&Path) -> Res<()>>;
    type LsFn<'a> = Option<&'a dyn Fn(&str) -> Res<String>>;
    type Probe = Box<dyn Fn() -> Res<bool>>;

    /// Runs f with Deps wired to w's fakes; `check` and `style` overridable.
    #[allow(clippy::too_many_arguments)]
    fn with_deps<T>(
        w: &World,
        check: CheckFn,
        style: StyleFn,
        sleep: Option<&dyn Fn(f64)>,
        clock: Option<&dyn Fn() -> f64>,
        probe: Option<&dyn Fn() -> Res<bool>>,
        ls: LsFn,
        f: impl FnOnce(&Deps) -> T,
    ) -> T {
        let fetch = |u: &str| w.live.borrow()[u].clone();
        let fetch_dmg = |u: &str, dest: &Path| -> Res<String> {
            assert_eq!(dest.parent().unwrap().parent().unwrap().file_name().unwrap(), ".scratch");
            fs::write(dest, "dmg").unwrap();
            w.downloads.borrow_mut().push((u.to_string(), dest.to_path_buf()));
            Ok(sha_new())
        };
        let default_check = |dmg: &Path, team: &str| -> Res<()> {
            assert!(dmg.exists());
            w.verified.borrow_mut().push((dmg.file_name().unwrap().to_string_lossy().into_owned(), team.to_string()));
            Ok(())
        };
        let out = |s: &str| w.lines.borrow_mut().push(s.to_string());
        let deps = Deps {
            fetch: &fetch,
            fetch_dmg: &fetch_dmg,
            check: check.unwrap_or(&default_check),
            style: style.unwrap_or(&|_| Ok(())),
            mac: true,
            sleep: sleep.unwrap_or(&|_| {}),
            clock: clock.unwrap_or(&|| 0.0),
            out: &out,
            err: &out,
            probe: probe.unwrap_or(&|| Ok(true)),
            ls: ls.unwrap_or(&ls_remote),
            tap: Tap::default(),
            git_env: w.genv.clone(),
        };
        f(&deps)
    }

    fn default_wait() -> Wait {
        Wait { secs: 600.0, float: false }
    }

    fn names(n: &[&str]) -> Vec<String> {
        n.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn status_lines_and_codes() {
        let w = world();
        let rc = with_deps(&w, None, None, None, None, None, None, |d| status(&w.tap, &[], d)).unwrap();
        assert_eq!(rc, 1);
        let lines = w.lines.borrow().clone();
        assert!(lines.contains(&format!("hl-bear  spaces {OLD}  live {NEW}  behind")));
        assert!(lines.contains(&"hl-termhut  spaces 26.12.10  live 26.12.10  current".to_string()));
        let rc = with_deps(&w, None, None, None, None, None, None, |d| status(&w.tap, &names(&["hl-termhut"]), d)).unwrap();
        assert_eq!(rc, 0);
        w.live.borrow_mut().insert("https://hutsonlabs.com/conch/download".into(), fail("timed out"));
        let rc = with_deps(&w, None, None, None, None, None, None, |d| status(&w.tap, &names(&["hl-termhut"]), d)).unwrap();
        assert_eq!(rc, 1);
        assert_eq!(w.lines.borrow().last().unwrap(), "hl-termhut  spaces 26.12.10  live -  unreachable  (timed out)");
        assert!(with_deps(&w, None, None, None, None, None, None, |d| status(&w.tap, &names(&["hl-nope"]), d)).is_err());
    }

    #[test]
    fn sync_commits_only_behind_casks() {
        let w = world();
        let rc = with_deps(&w, None, None, None, None, None, None, |d| sync(&w.tap, &[], None, default_wait(), None, false, d));
        assert_eq!(rc, Ok(0), "{:?}", w.lines.borrow());
        assert_eq!(fs::read_to_string(w.tap.join("Casks/hl-bear.rb")).unwrap(), rewrite(&bear(), NEW, &sha_new()).unwrap());
        assert_eq!(sh_git(&w.tap, &["log", "-1", "--format=%s"], &w.genv), format!("hl-bear {NEW}"));
        assert_eq!(sh_git(&w.tap, &["status", "--porcelain"], &w.genv), "");
        assert_eq!(w.downloads.borrow().iter().map(|d| d.0.clone()).collect::<Vec<_>>(), vec![loc(NEW)]);
        assert_eq!(*w.verified.borrow(), vec![(format!("Bear-{NEW}.dmg"), "M9Z3N2R97A".to_string())]);
        let left: Vec<_> = fs::read_dir(w.tap.join(".scratch")).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().starts_with("brew-")).collect();
        assert!(left.is_empty());
        assert!(w.lines.borrow().iter().any(|l| l == "hl-termhut: current at 26.12.10"));
    }

    #[test]
    fn dry_run_writes_nothing() {
        let w = world();
        let head = sh_git(&w.tap, &["rev-parse", "HEAD"], &w.genv);
        let rc = with_deps(&w, None, None, None, None, None, None, |d| sync(&w.tap, &names(&["hl-bear"]), None, default_wait(), None, true, d));
        assert_eq!(rc, Ok(0));
        assert_eq!(fs::read_to_string(w.tap.join("Casks/hl-bear.rb")).unwrap(), bear());
        assert_eq!(sh_git(&w.tap, &["rev-parse", "HEAD"], &w.genv), head);
        assert!(w.lines.borrow().iter().any(|l| l.contains(&sha_new()) && l.contains("would update")));
    }

    #[test]
    fn refuses_dirty_tap_off_mac_and_expect_needs_one_cask() {
        let w = world();
        fs::write(w.tap.join("Casks/hl-bear.rb"), bear() + "# edit\n").unwrap();
        let e = with_deps(&w, None, None, None, None, None, None, |d| sync(&w.tap, &[], None, default_wait(), None, false, d)).unwrap_err();
        assert!(e.msg.contains("uncommitted"));
        sh_git(&w.tap, &["checkout", "--", "."], &w.genv);
        let e = with_deps(&w, None, None, None, None, None, None, |d| {
            let off = Deps { mac: false, git_env: d.git_env.clone(), tap: d.tap.clone(), ..*d };
            sync(&w.tap, &[], None, default_wait(), None, false, &off)
        })
        .unwrap_err();
        assert!(e.msg.contains("macOS"));
        assert!(w.downloads.borrow().is_empty());
        for n in [names(&[]), names(&["hl-bear", "hl-termhut"])] {
            let e = with_deps(&w, None, None, None, None, None, None, |d| sync(&w.tap, &n, Some(NEW), default_wait(), None, false, d)).unwrap_err();
            assert!(e.msg.contains("exactly one"));
        }
    }

    #[test]
    fn verify_and_style_failures_leave_the_cask() {
        let w = world();
        let bad = |_: &Path, _: &str| fail("spctl rejected it");
        let rc = with_deps(&w, Some(&bad), None, None, None, None, None, |d| sync(&w.tap, &names(&["hl-bear"]), None, default_wait(), None, false, d));
        assert_eq!(rc, Ok(1));
        assert_eq!(fs::read_to_string(w.tap.join("Casks/hl-bear.rb")).unwrap(), bear());
        assert_eq!(w.lines.borrow().last().unwrap(), "kit brew: hl-bear: spctl rejected it");
        let style = |_: &Path| fail("brew style: offense");
        let rc = with_deps(&w, None, Some(&style), None, None, None, None, |d| sync(&w.tap, &names(&["hl-bear"]), None, default_wait(), None, false, d));
        assert_eq!(rc, Ok(1));
        assert_eq!(fs::read_to_string(w.tap.join("Casks/hl-bear.rb")).unwrap(), bear());
        assert_eq!(sh_git(&w.tap, &["log", "-1", "--format=%s"], &w.genv), "initial");
    }

    #[test]
    fn expect_polls_until_live_and_times_out() {
        let w = world();
        w.live.borrow_mut().insert("https://bear.hutsonlabs.com/download".into(), Ok(loc(OLD)));
        let now = Cell::new(0.0);
        let calls = Cell::new(0);
        let sleep = |s: f64| {
            now.set(now.get() + s);
            calls.set(calls.get() + 1);
            if now.get() >= 30.0 {
                w.live.borrow_mut().insert("https://bear.hutsonlabs.com/download".into(), Ok(loc(NEW)));
            }
        };
        let clock = || now.get();
        let rc = with_deps(&w, None, None, Some(&sleep), Some(&clock), None, None, |d| sync(&w.tap, &names(&["hl-bear"]), Some(NEW), default_wait(), None, false, d));
        assert_eq!(rc, Ok(0));
        assert_eq!(calls.get(), 2);
        assert_eq!(sh_git(&w.tap, &["log", "-1", "--format=%s"], &w.genv), format!("hl-bear {NEW}"));
        now.set(0.0);
        let wait = Wait { secs: 60.0, float: false };
        let rc = with_deps(&w, None, None, Some(&|s| now.set(now.get() + s)), Some(&clock), None, None, |d| {
            sync(&w.tap, &names(&["hl-bear"]), Some("26.12.999.0000000"), wait, None, false, d)
        });
        assert_eq!(rc, Ok(1));
        assert!(w.lines.borrow().iter().any(|l| l.contains("after 60s")), "{:?}", w.lines.borrow());
    }

    // ---- the Spaces remote: a local bare repo standing in for it ----

    fn spaces(w: &World) -> PathBuf {
        let remote = w.root.join("spaces.git");
        sh_git(&w.root, &["init", "-q", "--bare", "-b", "main", &remote.to_string_lossy()], &w.genv);
        sh_git(&w.tap, &["push", "-q", &remote.to_string_lossy(), "main"], &w.genv);
        remote
    }

    fn work(w: &World) -> PathBuf {
        let d = w.root.join("work");
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("README"), "hello\n").unwrap();
        sh_git(&d, &["init", "-q", "-b", "main"], &w.genv);
        sh_git(&d, &["add", "-A"], &w.genv);
        sh_git(&d, &["commit", "-q", "-m", "initial"], &w.genv);
        d
    }

    fn env_of(pairs: &[(&str, &Path)]) -> Env {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string_lossy().into_owned())).collect()
    }

    fn sync_args(casks: &[&str]) -> Args {
        Args { sync: true, casks: names(casks), if_tapped: false, expect: None, wait: default_wait(), dry_run: false }
    }

    #[test]
    fn sync_outside_a_repo_clones_into_the_system_temp_dir() {
        let w = world();
        let remote = spaces(&w);
        let outside = w.root.join("plain");
        fs::create_dir_all(&outside).unwrap();
        let env = env_of(&[("KIT_BREW_REMOTE", &remote)]);
        let rc = with_deps(&w, None, None, None, None, None, None, |d| main(&sync_args(&["hl-bear"]), &env, &outside, d));
        assert_eq!(rc, 0, "{:?}", w.lines.borrow());
        assert_eq!(sh_git(&remote, &["log", "-1", "--format=%s", "main"], &w.genv), format!("hl-bear {NEW}"));
        assert!(!outside.join(".scratch").exists());
        // <temp>/brew-tap-*/.scratch/brew-*/<dmg>: the clone was in the temp dir, and is gone
        let downloads = w.downloads.borrow();
        assert_eq!(downloads.len(), 1);
        let clone = downloads[0].1.ancestors().nth(3).unwrap().to_path_buf();
        assert_eq!(clone.parent(), Some(std::env::temp_dir().as_path()), "{}", clone.display());
        assert!(clone.file_name().unwrap().to_string_lossy().starts_with("brew-tap-"));
        assert!(!clone.exists());
    }

    #[test]
    fn sync_clones_commits_pushes_and_cleans_up() {
        let w = world();
        let remote = spaces(&w);
        let work = work(&w);
        let env = env_of(&[("KIT_BREW_REMOTE", &remote)]);
        let rc = with_deps(&w, None, None, None, None, None, None, |d| main(&sync_args(&["hl-bear"]), &env, &work, d));
        assert_eq!(rc, 0, "{:?}", w.lines.borrow());
        assert_eq!(sh_git(&remote, &["log", "-1", "--format=%s", "main"], &w.genv), format!("hl-bear {NEW}"));
        let scratch = work.join(".scratch");
        assert!(w.downloads.borrow().iter().all(|(_, d)| d.ancestors().nth(4) == Some(scratch.as_path())));
        assert!(!fs::read_dir(&scratch).unwrap().flatten().any(|e| e.file_name().to_string_lossy().starts_with("brew-tap-")));
        assert_eq!(sh_git(&work, &["status", "--porcelain"], &w.genv), "");
        assert_eq!(sh_git(&w.tap, &["log", "-1", "--format=%s"], &w.genv), "initial");
        w.lines.borrow_mut().clear();
        let rc = with_deps(&w, None, None, None, None, None, None, |d| main(&sync_args(&[]), &env, &work, d));
        assert_eq!(rc, 0);
        assert!(w.lines.borrow().contains(&format!("hl-bear: current at {NEW}")));
        // Dry run pushes nothing.
        let head = sh_git(&remote, &["rev-parse", "main"], &w.genv);
        let mut a = sync_args(&[]);
        a.dry_run = true;
        assert_eq!(with_deps(&w, None, None, None, None, None, None, |d| main(&a, &env, &work, d)), 0);
        assert_eq!(sh_git(&remote, &["rev-parse", "main"], &w.genv), head);
    }

    /// A check that lands someone else's commit on "Spaces" the first `times` calls.
    fn race(w: &World, remote: &Path, times: usize) -> (PathBuf, Rc<Cell<usize>>) {
        let other = w.root.join(format!("other-{times}"));
        sh_git(&w.root, &["clone", "-q", &remote.to_string_lossy(), &other.to_string_lossy()], &w.genv);
        (other, Rc::new(Cell::new(0)))
    }

    #[test]
    fn rejected_push_reclones_once_then_fails() {
        for (times, want_rc) in [(1usize, 0), (2, 1)] {
            let w = world();
            let remote = spaces(&w);
            let work = work(&w);
            let env = env_of(&[("KIT_BREW_REMOTE", &remote)]);
            let (other, calls) = race(&w, &remote, times);
            let check = |_: &Path, _: &str| -> Res<()> {
                calls.set(calls.get() + 1);
                if calls.get() <= times {
                    let n = calls.get();
                    fs::write(other.join(format!("note-{n}")), "x\n").unwrap();
                    sh_git(&other, &["add", "-A"], &w.genv);
                    sh_git(&other, &["commit", "-q", "-m", &format!("someone else {n}")], &w.genv);
                    sh_git(&other, &["push", "-q", "origin", "main"], &w.genv);
                }
                Ok(())
            };
            let rc = with_deps(&w, Some(&check), None, None, None, None, None, |d| main(&sync_args(&["hl-bear"]), &env, &work, d));
            assert_eq!(rc, want_rc, "{:?}", w.lines.borrow());
            assert_eq!(calls.get(), 2);
            let log = sh_git(&remote, &["log", "--format=%s", "main"], &w.genv);
            if times == 1 {
                assert_eq!(log.lines().take(2).collect::<Vec<_>>(), vec![format!("hl-bear {NEW}"), "someone else 1".to_string()]);
                assert!(w.lines.borrow().iter().any(|l| l.contains("re-cloning")));
            } else {
                assert_eq!(log.lines().next().unwrap(), "someone else 2");
                assert!(w.lines.borrow().last().unwrap().contains("rejected"));
            }
        }
    }

    #[test]
    fn kit_brew_tap_pushes_to_spaces_only() {
        let w = world();
        let remote = spaces(&w);
        let work = work(&w);
        let origin = w.root.join("origin.git");
        sh_git(&w.root, &["init", "-q", "--bare", "-b", "main", &origin.to_string_lossy()], &w.genv);
        sh_git(&w.tap, &["remote", "add", "origin", &origin.to_string_lossy()], &w.genv);
        sh_git(&w.tap, &["push", "-q", "origin", "main"], &w.genv);
        let env = env_of(&[("KIT_BREW_TAP", &w.tap), ("KIT_BREW_REMOTE", &remote)]);
        assert_eq!(with_deps(&w, None, None, None, None, None, None, |d| main(&sync_args(&["hl-bear"]), &env, &work, d)), 0);
        assert_eq!(sh_git(&w.tap, &["log", "-1", "--format=%s"], &w.genv), format!("hl-bear {NEW}"));
        assert_eq!(sh_git(&remote, &["log", "-1", "--format=%s", "main"], &w.genv), format!("hl-bear {NEW}"));
        assert_eq!(sh_git(&origin, &["log", "-1", "--format=%s", "main"], &w.genv), "initial");
        let env = env_of(&[("KIT_BREW_TAP", &w.root.join("nope"))]);
        assert_eq!(with_deps(&w, None, None, None, None, None, None, |d| main(&sync_args(&[]), &env, &work, d)), 1);
    }

    #[test]
    fn status_reports_the_mirror() {
        let w = world();
        let remote = spaces(&w);
        let work = work(&w);
        let env = env_of(&[("KIT_BREW_REMOTE", &remote)]);
        let spaces_main = sh_git(&remote, &["rev-parse", "main"], &w.genv);
        let a = Args { sync: false, ..sync_args(&["hl-termhut"]) };
        let cases: Vec<(Probe, Option<String>, i32, String)> = vec![
            (Box::new(|| Ok(false)), None, 0, "github mirror: private (unpublished); github.com/HutsonLabs/homebrew-tap goes live when it is made public".into()),
            (Box::new(|| Ok(true)), Some(spaces_main.clone()), 0, format!("github mirror: public, main matches spaces ({})", &spaces_main[..7])),
            (Box::new(|| Ok(true)), Some("f".repeat(40)), 1, format!("github mirror: public, main fffffff lags spaces {}", &spaces_main[..7])),
            (Box::new(|| Ok(true)), None, 1, "github mirror: public, can't compare mains (can't reach)".into()),
            (Box::new(|| fail("timed out")), None, 0, "github mirror: unknown (timed out)".into()),
        ];
        for (probe, gh, rc_want, line) in cases {
            w.lines.borrow_mut().clear();
            let ls = |url: &str| -> Res<String> {
                if url == Tap::default().mirror_url() {
                    return gh.clone().map_or_else(|| fail("can't reach"), Ok);
                }
                ls_remote(url)
            };
            let rc = with_deps(&w, None, None, None, None, Some(&*probe), Some(&ls), |d| main(&a, &env, &work, d));
            assert_eq!(rc, rc_want, "{:?}", w.lines.borrow());
            assert_eq!(w.lines.borrow()[0], "hl-termhut  spaces 26.12.10  live 26.12.10  current");
            assert_eq!(w.lines.borrow()[1], line);
        }
    }

    #[test]
    fn if_tapped_skips_until_public() {
        let w = world();
        let env = env_of(&[("KIT_BREW_REMOTE", &w.root.join("nope.git"))]);
        let cases: Vec<(Probe, &str)> = vec![
            (Box::new(|| Ok(false)), "is not public yet; skipping"),
            (Box::new(|| fail("timed out")), "can't tell whether github.com/HutsonLabs/homebrew-tap is public"),
        ];
        for (probe, says) in &cases {
            for sync in [true, false] {
                w.lines.borrow_mut().clear();
                let a = Args { sync, if_tapped: true, ..sync_args(&[]) };
                assert_eq!(with_deps(&w, None, None, None, None, Some(&**probe), None, |d| main(&a, &env, &w.root, d)), 0);
                assert_eq!(w.lines.borrow().len(), 1);
                assert!(w.lines.borrow()[0].contains(says));
            }
        }
        w.lines.borrow_mut().clear();
        let a = Args { if_tapped: true, ..sync_args(&[]) };
        assert_eq!(with_deps(&w, None, None, None, None, None, None, |d| main(&a, &env, &w.root, d)), 1);
        assert!(w.lines.borrow().last().unwrap().contains("git clone"));
    }

    #[test]
    fn the_tap_is_the_repos_then_the_users_then_the_built_in_one() {
        let toml = |t: &str| config::parse_toml(t).unwrap();
        assert_eq!(Tap::of(&Py::obj(), &Py::obj()), Tap::default());
        let user = toml("tap = \"ssh://git@codeberg.org/me/homebrew-tap.git\"\nmirror = \"https://github.com/me/homebrew-tap.git\"\n");
        let t = Tap::of(&Py::obj(), &user);
        assert_eq!(t.remote, "ssh://git@codeberg.org/me/homebrew-tap.git");
        assert_eq!(t.mirror_url(), "https://github.com/me/homebrew-tap.git");
        assert_eq!(t.mirror_api(), "https://api.github.com/repos/me/homebrew-tap");
        let t = Tap::of(&toml("[brew]\ntap = \"/srv/tap.git\"\n"), &user);
        assert_eq!((t.remote.as_str(), t.mirror.as_str()), ("/srv/tap.git", "github.com/me/homebrew-tap"));
    }

    #[test]
    fn github_public_probe() {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for s in l.incoming().take(4) {
                let mut s = s.unwrap();
                let mut buf = [0u8; 2048];
                let n = s.read(&mut buf).unwrap();
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req.split_whitespace().nth(1).unwrap_or("").to_string();
                let (code, body) = match path.as_str() {
                    "/pub" => ("200 OK", r#"{"private": false}"#),
                    "/priv" => ("200 OK", r#"{"private": true}"#),
                    "/gone" => ("404 Not Found", "{}"),
                    _ => ("403 Forbidden", "{}"),
                };
                let _ = write!(s, "HTTP/1.1 {code}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            }
        });
        let probe = |p: &str| {
            let env: Env = [("KIT_BREW_GITHUB_API".to_string(), format!("http://127.0.0.1:{port}{p}"))].into();
            github_public(&env, "unused", 5)
        };
        assert_eq!(probe("/pub"), Ok(true));
        assert_eq!(probe("/priv"), Ok(false));
        assert_eq!(probe("/gone"), Ok(false));
        assert_eq!(probe("/limited").unwrap_err().msg, format!("http://127.0.0.1:{port}/limited: HTTP 403"));
    }
}
