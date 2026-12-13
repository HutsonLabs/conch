//! `kit spaces-migrate`: move a repo's home (and CI) from GitHub to Spaces. Dry run unless --apply.
//!
//! Bash: kit/bin/spaces-migrate (still on PATH; with $KIT_BIN set, or a
//! compiled kit on PATH, it execs `kit spaces-migrate`). This is the script
//! step for step, with its output, exit codes and `set -euo pipefail`
//! behaviour: a command that fails inside `do_` or `api` ends the run with its
//! status (bash never reaches the ERR trap from inside a function, so the
//! script's restore_remotes doesn't run either). The Spaces API goes through
//! curl with the same flags; jq's JSON is built here.
//!
//! The config files (~/.config/claude-tools/config, ~/.config/devkit/config)
//! are shell: when either exists, bash sources them and reports the variables
//! the script reads and the environment its commands would get.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::util2::{self, Json, Ran};
use crate::Outcome;

const SCRIPT: &str = include_str!("../../../../../kit/bin/spaces-migrate");
const VARS: [&str; 6] = ["SPACES_HOST", "SPACES_ORG", "DEVKIT_ROOTS", "SPACES_TOKEN", "SPACES_TOKEN_FILE", "APPLY"];

/// Exit with this status (messages already printed).
type R<T> = Result<T, i32>;

/// The usage: `sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'`.
pub fn usage() -> String {
    SCRIPT
        .split('\n')
        .skip(1)
        .take(18)
        .map(|l| {
            let l = l.strip_prefix('#').map_or(l, |r| r.strip_prefix(' ').unwrap_or(r));
            format!("{l}\n")
        })
        .collect()
}

/// The shell's variables and the environment its commands get.
pub struct Sh {
    vars: HashMap<String, String>,
    env: Vec<(String, String)>,
    apply: bool,
    /// This binary, for `repo-standard adopt` (the script runs $HERE/repo-standard).
    exe: PathBuf,
}

impl Sh {
    fn load() -> Sh {
        let mut env: Vec<(String, String)> = std::env::vars().collect();
        let mut vars: HashMap<String, String> = env.iter().cloned().collect();
        let home = util2::home();
        let configs = [home.join(".config/claude-tools/config"), home.join(".config/devkit/config")];
        if configs.iter().any(|f| f.is_file()) {
            let script = format!(
                r#"for f in "$HOME/.config/claude-tools/config" "$HOME/.config/devkit/config"; do [ -f "$f" ] && . "$f"; done
exec >&3
for v in {}; do if [ -n "${{!v+x}}" ]; then printf 'V%s=%s\0' "$v" "${{!v}}"; fi; done
printf 'ENV\0'; env -0"#,
                VARS.join(" ")
            );
            // The config's own output goes where the script's would (stdout); ours on fd 3.
            let out = Command::new("bash")
                .args(["-c", &format!("{{ {script}; }} 3>&1 1>&2")])
                .stdin(Stdio::null())
                .stderr(Stdio::inherit())
                .output();
            if let Ok(o) = out {
                let text = String::from_utf8_lossy(&o.stdout).into_owned();
                let (shell, envs) = text.split_once("ENV\0").unwrap_or((&text, ""));
                for item in shell.split('\0').filter(|s| !s.is_empty()) {
                    if let Some((k, v)) = item.strip_prefix('V').and_then(|kv| kv.split_once('=')) {
                        vars.insert(k.into(), v.into());
                    }
                }
                let new: Vec<(String, String)> = envs
                    .split('\0')
                    .filter_map(|kv| kv.split_once('=').map(|(k, v)| (k.to_string(), v.to_string())))
                    .collect();
                if !new.is_empty() {
                    for (k, v) in &new {
                        vars.entry(k.clone()).or_insert_with(|| v.clone());
                    }
                    env = new;
                }
            }
        }
        Sh {
            vars,
            env,
            apply: false,
            exe: std::env::current_exe().unwrap_or_else(|_| PathBuf::from("kit")),
        }
    }

    /// `${V:-default}`.
    fn var(&self, k: &str, default: &str) -> String {
        self.vars.get(k).filter(|v| !v.is_empty()).cloned().unwrap_or_else(|| default.into())
    }

    fn host(&self) -> String {
        self.var("SPACES_HOST", "spaces.hutson.cloud")
    }
    fn org(&self) -> String {
        self.var("SPACES_ORG", "HutsonLabs")
    }

    fn command(&self, argv: &[&str]) -> Command {
        let mut c = Command::new(argv[0]);
        c.args(&argv[1..]).env_clear().envs(self.env.iter().map(|(k, v)| (k, v)));
        c
    }

    /// `$(argv)`: stdout, trailing newlines dropped; stderr passed through
    /// unless `quiet` (2>/dev/null).
    fn capture(&self, argv: &[&str], quiet: bool) -> Ran {
        let out = self
            .command(argv)
            .stdin(Stdio::null())
            .stderr(if quiet { Stdio::null() } else { Stdio::inherit() })
            .output();
        match out {
            Ok(o) => Ran {
                code: o.status.code().unwrap_or(1),
                stdout: String::from_utf8_lossy(&o.stdout).trim_end_matches('\n').to_string(),
                stderr: String::new(),
            },
            Err(e) => {
                if !quiet {
                    util2::eprintln(&format!("spaces-migrate: {}: {}", argv[0], util2::strerror(&e)));
                }
                Ran { code: 127, ..Default::default() }
            }
        }
    }

    /// A command with the terminal's stdout and stderr; its exit status.
    fn status(&self, argv: &[&str]) -> i32 {
        match self.command(argv).status() {
            Ok(s) => s.code().unwrap_or(1),
            Err(e) => {
                util2::eprintln(&format!("spaces-migrate: line 0: {}: {}", argv[0], util2::strerror(&e)));
                127
            }
        }
    }

    /// `do_`: run it (and say so) with --apply, else say what would run. A failure ends the run.
    fn do_(&self, argv: &[&str]) -> R<()> {
        if self.apply {
            util2::println(&format!("  run:  {}", argv.join(" ")));
            match self.status(argv) {
                0 => Ok(()),
                c => Err(c),
            }
        } else {
            util2::println(&format!("  would: {}", argv.join(" ")));
            Ok(())
        }
    }

    /// `token`: Some(token or "" for anonymous), or None when it died (message printed).
    fn token(&self) -> Option<String> {
        if let Some(t) = self.vars.get("SPACES_TOKEN").filter(|t| !t.is_empty()) {
            return Some(t.clone());
        }
        let home = util2::home();
        let file_var = self.vars.get("SPACES_TOKEN_FILE").filter(|v| !v.is_empty());
        let mut f = file_var.map_or_else(|| home.join(".config/devkit/spaces-token"), PathBuf::from);
        let old = home.join(".config/claude-tools/spaces-token");
        if file_var.is_none() && !readable(&f) && readable(&old) {
            f = old;
        }
        if readable(&f) {
            let t = std::fs::read(&f).unwrap_or_default();
            return Some(String::from_utf8_lossy(&t).chars().filter(|c| !c.is_ascii_whitespace()).collect());
        }
        if !self.apply {
            return Some(String::new()); // dry run: anonymous API (private repos look missing)
        }
        util2::eprintln(&format!(
            "spaces-migrate: no Spaces token: create one at https://{}/user/settings/applications and save it to {} (chmod 600)",
            self.host(),
            f.display()
        ));
        None
    }

    /// `api METHOD PATH [JSON]`: (body, http code). `top`: called as a command
    /// (errexit on, so a missing token ends the run) rather than inside `$(...)`.
    /// A curl failure ends the run with curl's status.
    fn api(&self, method: &str, path: &str, data: Option<&str>, top: bool) -> R<(String, String)> {
        let token = match self.token() {
            Some(t) => t,
            None if top => return Err(1),
            None => String::new(),
        };
        let url = format!("https://{}/api/v1{path}", self.host());
        let auth = format!("Authorization: token {token}");
        let mut argv = vec!["curl", "-sS", "-m", "60", "-X", method];
        if !token.is_empty() {
            argv.extend(["-H", &auth]);
        }
        argv.extend(["-H", "Content-Type: application/json"]);
        if let Some(d) = data.filter(|d| !d.is_empty()) {
            argv.extend(["--data", d]);
        }
        argv.extend(["-w", "\n%{http_code}", &url]);
        let r = self.capture(&argv, false);
        if r.code != 0 {
            return Err(r.code);
        }
        let (body, code) = r.stdout.rsplit_once('\n').unwrap_or(("", r.stdout.as_str()));
        Ok((body.to_string(), code.to_string()))
    }
}

fn readable(p: &Path) -> bool {
    let Ok(c) = std::ffi::CString::new(p.as_os_str().as_encoded_bytes()) else {
        return false;
    };
    unsafe { libc::access(c.as_ptr(), libc::R_OK) == 0 }
}

fn die(msg: &str) -> i32 {
    util2::eprintln(&format!("spaces-migrate: {msg}"));
    1
}

/// bash's `printf '%-Ns'`: padded to N bytes.
fn pad(s: &str, n: usize) -> String {
    format!("{s}{}", " ".repeat(n.saturating_sub(s.len())))
}

/// strcoll order, as bash sorts a glob.
fn collate(a: &str, b: &str) -> std::cmp::Ordering {
    let (Ok(x), Ok(y)) = (std::ffi::CString::new(a), std::ffi::CString::new(b)) else {
        return a.cmp(b);
    };
    unsafe { libc::strcoll(x.as_ptr(), y.as_ptr()) }.cmp(&0)
}

fn status_all(sh: &Sh) {
    unsafe {
        libc::setlocale(libc::LC_COLLATE, c"".as_ptr());
    }
    let host = sh.host();
    util2::println(&format!("{} {} {} CI", pad("REPO", 26), pad("FORGE", 7), pad("REMOTES", 34)));
    let roots = sh.var("DEVKIT_ROOTS", &format!("{}/code", util2::home().display()));
    for root in roots.split_whitespace() {
        // $ROOTS/*/: the directories (or links to them) not starting with a dot.
        let mut dirs: Vec<String> = std::fs::read_dir(root)
            .map(|rd| {
                rd.flatten()
                    .filter(|e| !e.file_name().to_string_lossy().starts_with('.') && e.path().is_dir())
                    .map(|e| format!("{root}/{}", e.file_name().to_string_lossy()))
                    .collect()
            })
            .unwrap_or_default();
        dirs.sort_by(|a, b| collate(a, b));
        for d in dirs {
            if !Path::new(&d).join(".git").is_dir() {
                continue;
            }
            let o = sh.capture(&["git", "-C", &d, "remote", "get-url", "origin"], true);
            let o = if o.code == 0 { o.stdout } else { String::new() };
            let forge = if o.contains(&host) {
                "spaces"
            } else if o.contains("github.com") {
                "github"
            } else if o.is_empty() {
                "none"
            } else {
                "other"
            };
            let ci = if Path::new(&d).join(".workflows").is_dir() {
                ".workflows"
            } else if Path::new(&d).join(".github/workflows").is_dir() {
                ".github"
            } else {
                "-"
            };
            let remotes = sh.capture(&["git", "-C", &d, "remote"], false).stdout;
            let remotes: String = remotes.split('\n').filter(|r| !r.is_empty()).map(|r| format!("{r} ")).collect();
            let base = Path::new(&d).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            util2::println(&format!("{} {} {} {ci}", pad(&base, 26), pad(forge, 7), pad(&remotes, 34)));
        }
    }
}

/// The line of the script that `cd`s into the repo (bash's error names it).
fn cd_line() -> usize {
    SCRIPT.lines().position(|l| l.starts_with("REPO=\"$(cd")).map_or(0, |i| i + 1)
}

fn migrate(sh: &mut Sh, args: &[String]) -> R<()> {
    let target = &args[0];
    let repo_path = util2::abspath(Path::new(target));
    let enterable = std::fs::metadata(&repo_path);
    let why = match &enterable {
        Ok(m) if !m.is_dir() => Some("Not a directory".to_string()),
        Ok(_) if !util2::access_x(&repo_path) => Some("Permission denied".to_string()),
        Ok(_) => None,
        Err(e) => Some(util2::strerror(e)),
    };
    if let Some(why) = why {
        util2::eprintln(&format!("spaces-migrate: line {}: cd: {target}: {why}", cd_line()));
        return Err(1);
    }
    let repo = repo_path.to_string_lossy().into_owned();
    let (mut mirror, mut disable_gh, mut scaffold) = (false, false, false);
    for a in &args[1..] {
        match a.as_str() {
            "--apply" => sh.apply = true,
            "--mirror-github" => mirror = true,
            "--disable-github-actions" => disable_gh = true,
            "--scaffold-ci" => scaffold = true,
            _ => return Err(die(&format!("unknown option {a}"))),
        }
    }
    let sh = &*sh;
    if !Path::new(&repo).join(".git").is_dir() {
        return Err(die(&format!("{repo} is not a git repo")));
    }
    let name = repo_path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let (host, org) = (sh.host(), sh.org());
    let git = |a: &[&str], quiet: bool| {
        let mut argv = vec!["git", "-C", &repo];
        argv.extend_from_slice(a);
        sh.capture(&argv, quiet)
    };
    let url_of = |r: &str| {
        let o = git(&["remote", "get-url", r], true);
        (o.code == 0).then_some(o.stdout)
    };

    // The GitHub remote (origin or `github`) and its owner/name.
    let gh_remote = ["origin", "github"]
        .into_iter()
        .find(|r| url_of(r).is_some_and(|u| u.contains("github.com")))
        .unwrap_or("");
    let gh_slug = if gh_remote.is_empty() {
        String::new()
    } else {
        let u = url_of(gh_remote).unwrap_or_default();
        let u = regex::Regex::new(r".*github\.com[:/]").unwrap().replace(&u, "").into_owned();
        u.strip_suffix(".git").unwrap_or(&u).to_string()
    };
    let mut private = "true".to_string();
    if !gh_slug.is_empty() {
        let r = sh.capture(&["gh", "repo", "view", &gh_slug, "--json", "isPrivate", "-q", ".isPrivate"], true);
        private = if r.code == 0 {
            r.stdout
        } else if r.stdout.is_empty() {
            "true".into()
        } else {
            format!("{}\ntrue", r.stdout)
        };
    }
    util2::println(&format!(
        "{name}: github={} -> {host}/{org}/{name} (private={private}){}",
        if gh_slug.is_empty() { "none" } else { &gh_slug },
        if sh.apply { "" } else { "  [dry run]" }
    ));

    // 1. Spaces repo
    let (_, code) = sh.api("GET", &format!("/repos/{org}/{name}"), None, false)?;
    if code == "200" {
        util2::println("  ok:   Spaces repo exists");
    } else if code == "404" {
        let Ok(p) = util2::parse_json(&private) else {
            util2::eprintln("jq: invalid JSON text passed to --argjson");
            return Err(2);
        };
        let body = util2::js_stringify(
            &Json::Obj(vec![("name".into(), Json::str(&name)), ("private".into(), p), ("auto_init".into(), Json::Bool(false))]),
            None,
        );
        if sh.apply {
            let (out, code) = sh.api("POST", &format!("/orgs/{org}/repos"), Some(&body), false)?;
            if code != "201" {
                return Err(die(&format!("create failed: {}", out.split('\n').next().unwrap_or(""))));
            }
            util2::println(&format!("  run:  created {org}/{name}"));
        } else {
            util2::println(&format!("  would: create {org}/{name} on Spaces (private={private})"));
        }
    } else {
        return Err(die(&format!("Spaces API returned {code} for /repos/{org}/{name} (token valid?)")));
    }

    // 2 + 3. Remotes and push.
    let sp_url = format!("ssh://git@{host}:2222/{org}/{name}.git");
    if url_of("origin").as_deref() != Some(sp_url.as_str()) {
        if gh_remote == "origin" {
            if url_of("github").is_some() {
                return Err(die("both origin and github remotes point at GitHub; resolve by hand"));
            }
            sh.do_(&["git", "-C", &repo, "remote", "rename", "origin", "github"])?;
        } else if let Some(o) = url_of("origin") {
            return Err(die(&format!("origin is {o}, neither GitHub nor Spaces; resolve by hand")));
        }
        sh.do_(&["git", "-C", &repo, "remote", "add", "origin", &sp_url])?;
    } else {
        util2::println("  ok:   origin is Spaces");
    }
    if !gh_slug.is_empty() {
        sh.do_(&["git", "-C", &repo, "fetch", "-q", "github"])?;
        // Branches that exist only on GitHub get pushed too (local branches win below).
        let refs = git(&["for-each-ref", "--format=%(refname:lstrip=3)", "refs/remotes/github/"], true).stdout;
        for b in refs.split_whitespace() {
            if b == "HEAD" || git(&["show-ref", "-q", "--verify", &format!("refs/heads/{b}")], false).code == 0 {
                continue;
            }
            sh.do_(&["git", "-C", &repo, "push", "-q", "origin", &format!("refs/remotes/github/{b}:refs/heads/{b}")])?;
        }
    }
    sh.do_(&["git", "-C", &repo, "push", "-q", "origin", "--all"])?;
    sh.do_(&["git", "-C", &repo, "push", "-q", "origin", "--tags"])?;
    let def = git(&["symbolic-ref", "-q", "--short", "refs/remotes/github/HEAD"], true).stdout;
    let def = def.strip_prefix("github/").unwrap_or(&def).to_string();
    let def = if def.is_empty() { git(&["branch", "--show-current"], false).stdout } else { def };
    if sh.apply {
        git(&["remote", "set-head", "origin", "--auto"], true);
        let body = util2::js_stringify(&Json::Obj(vec![("default_branch".into(), Json::str(&def))]), None);
        sh.api("PATCH", &format!("/repos/{org}/{name}"), Some(&body), true)?;
        git(&["branch", &format!("--set-upstream-to=origin/{def}"), &def], true);
    }
    util2::println(&format!("  ok:   default branch {def}"));

    // 4. Spaces CI (only with --scaffold-ci: it writes into this checkout's working tree)
    let has_check = util2::access_x(&Path::new(&repo).join("scripts/check.sh"));
    if Path::new(&repo).join(".workflows").is_dir() {
        util2::println("  ok:   .workflows exists");
    } else if !scaffold {
        util2::println("  todo: no .workflows/ yet; add one on a branch (repo-standard adopt <worktree> --only ci), or rerun with --scaffold-ci");
    } else if sh.apply {
        // .workflows/check.yml runs scripts/check.sh, so scaffold the gate too if the repo has none.
        let only = if has_check { "ci" } else { "ci,check.sh,attribution,secrets" };
        let exe = sh.exe.to_string_lossy().into_owned();
        let out = sh
            .command(&[&exe, "repo-standard", "adopt", &repo, "--only", only, "--forge", "spaces"])
            .stdin(Stdio::null())
            .stderr(Stdio::inherit())
            .output()
            .map_err(|_| 127)?;
        let text = String::from_utf8_lossy(&out.stdout);
        let text = text.strip_suffix('\n').unwrap_or(&text);
        if !out.stdout.is_empty() {
            util2::println(&text.split('\n').map(|l| format!("  {l}")).collect::<Vec<_>>().join("\n"));
        }
        let code = out.status.code().unwrap_or(1);
        if code != 0 {
            return Err(code);
        }
    } else {
        util2::println(&format!(
            "  would: repo-standard adopt --forge spaces (scaffold .workflows/check.yml{})",
            if has_check { "" } else { " + scripts/check.sh" }
        ));
    }

    // Optional: GitHub as a push mirror, GitHub Actions off.
    if mirror && !gh_slug.is_empty() && sh.apply {
        // A push mirror force-pushes Spaces' refs over GitHub's. Refuse unless every GitHub
        // branch and tag is already contained in the same ref on Spaces.
        let r = git(&["fetch", "-q", "origin", "--tags"], false);
        if r.code != 0 {
            return Err(r.code);
        }
        let mut lost = String::new();
        let refs = git(&["for-each-ref", "--format=%(refname:lstrip=3)", "refs/remotes/github/"], false).stdout;
        for b in refs.split_whitespace() {
            if b == "HEAD" {
                continue;
            }
            let a = git(&["merge-base", "--is-ancestor", &format!("refs/remotes/github/{b}"), &format!("refs/remotes/origin/{b}")], true);
            if a.code != 0 {
                lost.push_str(&format!(" {b}"));
            }
        }
        let tags = git(&["ls-remote", "--tags", "github"], true).stdout;
        for line in tags.lines() {
            let Some(r) = line.split_whitespace().nth(1) else { continue };
            if r.ends_with("^{}") {
                continue;
            }
            let tg = r.strip_prefix("refs/tags/").unwrap_or(r);
            let first = |remote: &str| {
                let o = git(&["ls-remote", remote, &format!("refs/tags/{tg}")], false).stdout;
                o.split('\t').next().unwrap_or("").to_string()
            };
            if first("github") != first("origin") {
                lost.push_str(&format!(" tag:{tg}"));
            }
        }
        if !lost.is_empty() {
            return Err(die(&format!(
                "not mirroring: GitHub has commits Spaces doesn't for:{lost} (merge them into the Spaces branch first)"
            )));
        }
    }
    if mirror && !gh_slug.is_empty() {
        let (body, _) = sh.api("GET", &format!("/repos/{org}/{name}/push_mirrors"), None, false).unwrap_or_default();
        let have = util2::parse_json(&body)
            .ok()
            .map(|j| {
                let items: Vec<Json> = match j {
                    Json::Arr(a) => a,
                    Json::Obj(o) => o.into_iter().map(|(_, v)| v).collect(),
                    _ => Vec::new(),
                };
                items
                    .iter()
                    .filter(|m| m.get("remote_address").and_then(Json::as_str).is_some_and(|a| a.contains("github.com")))
                    .count()
            })
            .unwrap_or(0);
        if have > 0 {
            util2::println("  ok:   push mirror to GitHub exists");
        } else if sh.apply {
            let login = sh.capture(&["gh", "api", "user", "-q", ".login"], false).stdout;
            let token = sh.capture(&["gh", "auth", "token"], false).stdout;
            let body = util2::js_stringify(
                &Json::Obj(vec![
                    ("remote_address".into(), Json::str(format!("https://github.com/{gh_slug}.git"))),
                    ("remote_username".into(), Json::str(login)),
                    ("remote_password".into(), Json::str(token)),
                    ("interval".into(), Json::str("8h0m0s")),
                    ("sync_on_commit".into(), Json::Bool(true)),
                ]),
                None,
            );
            let (out, code) = sh.api("POST", &format!("/repos/{org}/{name}/push_mirrors"), Some(&body), false)?;
            if code != "200" && code != "201" {
                return Err(die(&format!("push mirror failed: {}", out.split('\n').next().unwrap_or(""))));
            }
            util2::println(&format!("  run:  push mirror -> github.com/{gh_slug}"));
        } else {
            util2::println(&format!("  would: add Spaces push mirror -> github.com/{gh_slug} (uses your gh token)"));
        }
    }
    if disable_gh && !gh_slug.is_empty() {
        sh.do_(&["gh", "api", "-X", "PUT", &format!("repos/{gh_slug}/actions/permissions"), "-F", "enabled=false", "--silent"])?;
    }
    if sh.apply {
        util2::println(&format!(
            "  next: review and commit .workflows/check.yml (and scripts/check.sh if new), push, watch https://{host}/{org}/{name}/actions"
        ));
    }
    Ok(())
}

pub fn run(_cmd: &str, args: &[String]) -> Outcome {
    let mut sh = Sh::load();
    if args.first().is_some_and(|a| a == "--status") {
        status_all(&sh);
        return Outcome::Exit(0);
    }
    if args.is_empty() {
        util2::out(&usage());
        return Outcome::Exit(2);
    }
    Outcome::Exit(match migrate(&mut sh, args) {
        Ok(()) => 0,
        Err(c) => c,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_is_the_scripts_header() {
        let u = usage();
        assert!(u.starts_with("Move a repo's home (and CI) from GitHub to Spaces. Dry run unless --apply.\n\n  spaces-migrate <repo>"), "{u}");
        assert_eq!(u.lines().count(), 18);
        assert!(u.ends_with("set -euo pipefail\n\n"), "{u:?}");
    }

    #[test]
    fn padding_and_line() {
        assert_eq!(pad("ab", 4), "ab  ");
        assert_eq!(pad("abcdef", 4), "abcdef");
        assert!(SCRIPT.lines().nth(cd_line() - 1).unwrap().starts_with("REPO=\"$(cd \"$1\""));
    }
}
