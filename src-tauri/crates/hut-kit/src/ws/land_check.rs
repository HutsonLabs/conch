//! `[land] check` in .devkit.toml: commands that must pass on the exact tree about to become the
//! integration branch, before `kit merge` (the stop hooks' and `kit land`'s too) or `kit push` lets
//! it move. Off unless a repo sets it.
//!
//! - **Whose setting.** The integration branch's committed manifest, never only the landing's: a
//!   change that drops or edits the setting is still judged by the one it would replace. Checks the
//!   landing adds run too. An uncommitted edit in the main checkout counts for nothing.
//! - **What it runs on.** The worktree after the rebase, squash and regeneration: its files are the
//!   commit that lands, before the check and after it.
//! - **Fail closed.** A non-zero exit, a missing command, a timeout, tracked files that changed under the
//!   check, or a setting that can't be read refuses; the branch doesn't move and the worktree keeps its
//!   work. A manifest on the integration branch that doesn't parse is judged as it last parsed, together
//!   with what can be read of it; only a landing that repairs it gets through.
//!
//! Each command runs under `sh -c` in that tree, with `KIT_LAND_TREE` (that directory) and
//! `KIT_LAND_ROOT` (the main checkout, so a repo can judge a landing with main's copy of its tool; for
//! a check only the landing has, the tree itself). Output goes to a log of its own in
//! `<common git dir>/devkit/land-check/`. The commits that passed lately are kept in
//! `land-check/passed`, so `kit push` doesn't check them again.

use std::fs::File;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use crate::core::config::{Manifest, OneOrMany};
use crate::core::kit::tool_path;
use crate::core::repo::{common_state, py_str, rev, MANIFEST};
use crate::core::run::{git, run_git};
use crate::core::state::short_hash;

/// `check_timeout`'s default: all the checks together. The stop hooks have 120 s, waiting for other
/// landings included.
const TIMEOUT: u64 = 60;
/// How much of a failed check's output the refusal quotes.
const TAIL: usize = 20;
/// How many logs, and passed commits, are kept.
const KEEP: usize = 50;
/// How far back a manifest that doesn't parse is looked up as it last did.
const HISTORY: usize = 50;

/// The checks a landing must pass.
#[derive(Debug)]
struct Checks {
    /// (command, whether the integration branch has it).
    list: Vec<(String, bool)>,
    timeout: Duration,
}

impl Checks {
    fn key(&self) -> String {
        short_hash(&self.list.iter().map(|(c, _)| c.as_str()).collect::<Vec<_>>().join("\0"))
    }
}

/// What a manifest says about `[land] check`.
#[derive(Debug, Default)]
struct Setting {
    check: Vec<String>,
    timeout: Option<u64>,
    /// It doesn't parse: why.
    error: Option<String>,
    /// It doesn't parse, and there is or may be a check in it.
    lost: bool,
}

fn setting(m: &Manifest) -> Setting {
    let land = m.land.clone().unwrap_or_default();
    Setting { check: land.check.list(), timeout: land.check_timeout, ..Default::default() }
}

/// The text of the manifest committed at `at`: None when that commit has none.
fn text_at(root: &Path, at: &str) -> Result<Option<String>, String> {
    let o = run_git(root, &["ls-tree", "--name-only", at, "--", MANIFEST]);
    if !o.ok() {
        return Err(format!("reading {MANIFEST} at {at}: {}", o.stderr.trim()));
    }
    if o.stdout.trim().is_empty() {
        return Ok(None);
    }
    let o = run_git(root, &["show", &format!("{at}:{MANIFEST}")]);
    if o.ok() {
        Ok(Some(o.stdout))
    } else {
        Err(format!("reading {MANIFEST} at {at}: {}", o.stderr.trim()))
    }
}

/// Whether a manifest that doesn't parse may have been meant to set a check.
fn mentions_check(text: &str) -> bool {
    let re = regex::Regex::new(r#"(?m)^[^#\n]*\bcheck(_timeout)?["']?\s*="#).expect("check regex");
    re.is_match(text)
}

/// The setting at the commit `at`. One that doesn't parse gives what can still be read of it, and the
/// checks its last version that parsed had.
fn setting_at(root: &Path, at: &str) -> Result<Setting, String> {
    let Some(text) = text_at(root, at)? else { return Ok(Setting::default()) };
    let why = match Manifest::parse(&text) {
        Ok(m) => return Ok(setting(&m)),
        Err(e) => e,
    };
    let mut s = Setting::default();
    let log = git(root, &["log", "--format=%H", &format!("--max-count={HISTORY}"), at, "--", MANIFEST]).unwrap_or_default();
    for commit in log.split_whitespace() {
        // None: it was added since.
        let Some(t) = text_at(root, commit)? else { break };
        if let Ok(m) = Manifest::parse(&t) {
            s = setting(&m);
            break;
        }
    }
    // TOML with a value of the wrong type still says what the check is.
    let raw = toml::from_str::<toml::Table>(&text).ok();
    if let Some(land) = raw.as_ref().and_then(|t| t.get("land")).and_then(|l| l.as_table()) {
        let here = land.get("check").cloned().and_then(|c| c.try_into::<OneOrMany>().ok()).map(|c| c.list()).unwrap_or_default();
        for c in here {
            if !s.check.contains(&c) {
                s.check.push(c);
            }
        }
    }
    s.lost = !s.check.is_empty() || mentions_check(&text);
    s.error = Some(why.lines().map(str::trim).filter(|l| !l.is_empty()).collect::<Vec<_>>().join(" "));
    Ok(s)
}

/// The checks of `base` (what the landing replaces) and those `new` adds. None: no check is set.
fn checks(root: &Path, base: Option<&str>, new: &str) -> Result<Option<Checks>, String> {
    let old = base.map_or_else(|| Ok(Setting::default()), |b| setting_at(root, b))?;
    let land = setting_at(root, new)?;
    if let Some(e) = land.error.as_ref().filter(|_| land.lost || old.lost || !old.check.is_empty()) {
        return Err(match old.lost {
            true => format!(
                "the integration branch's {MANIFEST} doesn't parse, so its `[land] check` can't be read and nothing \
                 lands until it is repaired. Repair it here and land that: {e}"
            ),
            false => format!("{MANIFEST} doesn't parse, which would switch `[land] check` off: {e}"),
        });
    }
    let mut list: Vec<(String, bool)> = old.check.into_iter().map(|c| (c, true)).collect();
    for c in land.check {
        if !list.iter().any(|(have, _)| *have == c) {
            list.push((c, false));
        }
    }
    list.retain(|(c, _)| !c.trim().is_empty());
    if list.is_empty() && old.lost {
        return Err(format!(
            "the integration branch's {MANIFEST} set a `[land] check` that can't be read, and this landing drops it. \
             Keep a `check` in it, or have the user commit the repair on the integration branch"
        ));
    }
    let timeout = Duration::from_secs(old.timeout.or(land.timeout).unwrap_or(TIMEOUT));
    Ok((!list.is_empty()).then_some(Checks { list, timeout }))
}

/// How long the checks of a landing on `target` may take: nothing when it has none.
pub fn may_take(root: &Path, target: &str) -> Duration {
    match setting_at(root, &format!("refs/heads/{target}")) {
        Ok(s) if s.check.is_empty() => Duration::ZERO,
        Ok(s) => Duration::from_secs(s.timeout.unwrap_or(TIMEOUT)),
        Err(_) => Duration::ZERO,
    }
}

/// `[land] check` for one landing, which may start over: its time runs from the first command, not from
/// each try.
pub struct Checker {
    root: PathBuf,
    /// Whose work it is, for the log's name.
    name: String,
    until: Option<Instant>,
    end: Option<Instant>,
}

impl Checker {
    /// `until`: when it must be over, whatever `check_timeout` allows.
    pub fn new(root: &Path, name: &str, until: Option<Instant>) -> Checker {
        Checker { root: root.to_path_buf(), name: name.to_string(), until, end: None }
    }

    /// Run what `[land] check` asks of `new`, whose tree `tree` holds, before it replaces `base`.
    /// `ready` is asked first, and only when there is a check, whether `tree` really holds `new`.
    /// Err: why it may not land.
    pub fn run(&mut self, tree: &Path, base: &str, new: &str, ready: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
        match checks(&self.root, Some(base), new)? {
            Some(c) => self.run_all(&c, tree, new, ready),
            None => Ok(()),
        }
    }

    fn run_all(&mut self, checks: &Checks, tree: &Path, new: &str, ready: impl FnOnce() -> Result<(), String>) -> Result<(), String> {
        ready()?;
        let short = &new[..new.len().min(8)];
        let dir = common_state(&self.root).join("land-check");
        let _ = std::fs::create_dir_all(&dir);
        prune(&dir);
        let slug: String = self.name.chars().map(|c| if c.is_ascii_alphanumeric() || "-_.".contains(c) { c } else { '-' }).collect();
        let started = Instant::now();
        let own = *self.end.get_or_insert(started + checks.timeout);
        let end = self.until.map_or(own, |u| u.min(own));
        for (i, (cmd, on_base)) in checks.list.iter().enumerate() {
            let log = dir.join(format!("{slug}-{short}-{}-{i}.log", std::process::id()));
            let from = if *on_base { &self.root } else { tree };
            let why = match run_one(cmd, tree, from, &log, end) {
                Ok(Some(0)) => {
                    let _ = std::fs::remove_file(&log);
                    continue;
                }
                Ok(Some(code)) => format!("failed, exit {code}"),
                Ok(None) => format!("timed out after {}s", end.saturating_duration_since(started).as_secs()),
                Err(e) => return Err(format!("`[land] check` refused: `{cmd}` didn't start: {e}")),
            };
            let text = std::fs::read(&log).map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default();
            let lines: Vec<&str> = text.lines().collect();
            let tail = lines[lines.len().saturating_sub(TAIL)..].join("\n");
            return Err(format!("`[land] check` refused {short}: `{cmd}` {why} (log: {})\n{tail}", py_str(&log)));
        }
        // What passed must be what lands: the tracked files still are `new`.
        if !run_git(tree, &["diff", "--quiet", "--no-ext-diff", new, "--"]).ok() {
            return Err(format!("`[land] check` refused {short}: {}'s files changed while they were being checked", py_str(tree)));
        }
        remember(&self.root, new, &checks.key());
        Ok(())
    }
}

fn passed_file(root: &Path) -> PathBuf {
    common_state(root).join("land-check").join("passed")
}

fn has_passed(root: &Path, new: &str, key: &str) -> bool {
    std::fs::read_to_string(passed_file(root)).unwrap_or_default().lines().any(|l| l == format!("{new} {key}"))
}

fn remember(root: &Path, new: &str, key: &str) {
    let f = passed_file(root);
    let line = format!("{new} {key}");
    let before = std::fs::read_to_string(&f).unwrap_or_default();
    let mut all: Vec<&str> = before.lines().filter(|l| *l != line).collect();
    all.push(&line);
    let tmp = f.with_extension(format!("{}.tmp", std::process::id()));
    if std::fs::write(&tmp, all[all.len().saturating_sub(KEEP)..].join("\n") + "\n").is_ok() {
        let _ = std::fs::rename(&tmp, &f);
    }
}

/// Drop the oldest logs past [`KEEP`].
fn prune(dir: &Path) {
    let mut logs: Vec<(std::time::SystemTime, PathBuf)> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "log"))
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .collect();
    logs.sort();
    for (_, f) in logs.iter().take(logs.len().saturating_sub(KEEP)) {
        let _ = std::fs::remove_file(f);
    }
}

/// One command in its own process group, output to `log`: its exit code, or None when `end` came first
/// (the whole group is killed).
fn run_one(cmd: &str, tree: &Path, from: &Path, log: &Path, end: Instant) -> std::io::Result<Option<i32>> {
    let out = File::create(log)?;
    let mut child = Command::new("/bin/sh")
        .arg("-c")
        .arg(cmd)
        .current_dir(tree)
        .env("KIT_LAND_TREE", tree)
        .env("KIT_LAND_ROOT", from)
        .env("PATH", tool_path())
        .stdin(Stdio::null())
        .stdout(out.try_clone()?)
        .stderr(out)
        .process_group(0)
        .spawn()?;
    loop {
        if let Some(s) = child.try_wait()? {
            return Ok(Some(s.code().unwrap_or(1)));
        }
        if Instant::now() >= end {
            // SAFETY: a plain signal to the group this child leads.
            unsafe { libc::killpg(child.id() as i32, libc::SIGKILL) };
            let _ = child.wait();
            return Ok(None);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// `kit push`'s side: `tip`, the commit about to be published over `theirs`, must have passed. What
/// `kit merge` checked isn't run again; a main that moved another way is checked in the main checkout,
/// which must hold exactly that commit, with other landings kept out meanwhile.
pub fn push_check(root: &Path, target: &str, tip: &str, theirs: &str) -> Result<(), String> {
    let base = rev(root, theirs);
    let Some(checks) = checks(root, base.as_deref(), tip)? else { return Ok(()) };
    if has_passed(root, tip, &checks.key()) {
        return Ok(());
    }
    let _lock = crate::ws::tidy::landing_lock(root, target)?;
    Checker::new(root, target, None).run_all(&checks, root, tip, || {
        let why = if rev(root, "HEAD").as_deref() != Some(tip) {
            "is not on it"
        } else if git(root, &["status", "--porcelain", "--untracked-files=no"]).is_none_or(|s| !s.is_empty()) {
            "has uncommitted changes over it; set them aside, then rerun"
        } else {
            return Ok(());
        };
        Err(format!("`[land] check` has not passed on {target}'s tip, and {} {why}", py_str(root)))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::repo::testrepo;

    #[test]
    fn the_replaced_manifest_rules_and_the_new_one_adds() {
        let (_t, root) = testrepo::repo("kit-land-check");
        let none = testrepo::commit(&root, "a", "1", "none");
        let old = testrepo::commit(&root, MANIFEST, "[land]\ncheck = \"one\"\ncheck_timeout = 7\n", "old");
        let new = testrepo::commit(&root, MANIFEST, "[land]\ncheck = [\"one\", \"two\"]\ncheck_timeout = 900\n", "new");
        let gone = testrepo::commit(&root, MANIFEST, "", "gone");
        let broken = testrepo::commit(&root, MANIFEST, "[", "broken");
        let of = |a: &str, b: &str| checks(&root, (!a.is_empty()).then_some(a), b).map(|c| c.map(|c| (c.list, c.timeout.as_secs())));
        let one = || ("one".to_string(), true);
        assert_eq!(of(&none, &none), Ok(None));
        assert_eq!(of(&none, &broken), Ok(None), "a repo that never set it isn't held to its manifest");
        assert_eq!(of("", &old), Ok(Some((vec![("one".to_string(), false)], 7))));
        assert_eq!(of(&old, &new), Ok(Some((vec![one(), ("two".to_string(), false)], 7))), "a landing can't stretch the timeout");
        assert_eq!(of(&old, &gone), Ok(Some((vec![one()], 7))));
        assert!(of(&old, &broken).unwrap_err().contains("doesn't parse"));
        assert!(of("no-such-rev", &old).is_err(), "a base git can't read is not a base without a check");
    }

    #[test]
    fn a_broken_setting_is_not_an_unset_one() {
        let (_t, root) = testrepo::repo("kit-land-check-broken");
        let of = |a: &str, b: &str| checks(&root, Some(a), b).map(|c| c.map(|c| c.list));
        let old = testrepo::commit(&root, MANIFEST, "[land]\ncheck = \"one\"\n", "old");
        let broken = testrepo::commit(&root, MANIFEST, "[land]\ncheck = \"two\"\ncheck_timeout = \"9\"\n", "broken");
        let still = testrepo::commit(&root, "f", "1", "still broken");
        let gone = testrepo::commit(&root, MANIFEST, "", "repaired, without it");
        assert!(of(&old, &broken).is_err());
        assert!(of(&broken, &still).unwrap_err().contains("Repair it here"));
        let both = vec![("one".to_string(), true), ("two".to_string(), true)];
        assert_eq!(of(&broken, &gone), Ok(Some(both)), "as it last parsed, and what can be read of it now");
        // Never parsed, and nothing to read: only that a check was meant.
        let (_t, root) = testrepo::repo("kit-land-check-never");
        let of = |a: &str, b: &str| checks(&root, Some(a), b).map(|c| c.map(|c| c.list));
        let never = testrepo::commit(&root, MANIFEST, "[land]\ncheck = \"on", "never");
        let gone = testrepo::commit(&root, MANIFEST, "", "gone");
        let kept = testrepo::commit(&root, MANIFEST, "land.check = \"one\"", "kept");
        assert!(of(&never, &gone).unwrap_err().contains("this landing drops it"));
        assert_eq!(of(&never, &kept), Ok(Some(vec![("one".to_string(), false)])));
        assert!(!mentions_check("[[check]]\nname = 'x'\n# check = 1\n"));
    }

    #[test]
    fn passes_are_remembered_for_several_commits() {
        let (_t, root) = testrepo::repo("kit-land-passed");
        std::fs::create_dir_all(common_state(&root).join("land-check")).unwrap();
        for i in 0..KEEP + 5 {
            remember(&root, &format!("c{i}"), "k");
        }
        assert!(has_passed(&root, "c54", "k") && has_passed(&root, "c5", "k"));
        assert!(!has_passed(&root, "c4", "k") && !has_passed(&root, "c54", "other"));
    }
}
