//! The guard's decision as data, for a program that shows it (Conch's conch-kit-guard mod):
//! `kit hook guard --explain` and `--rules`.
//!
//! `--explain`, the hook's JSON on stdin, prints `{"verdict": "allow"}` or `{"verdict": "deny",
//! "reason": …}`, `reason` the hook's own deny text. Where one command of the line is what was
//! denied, also `sub` (`git commit`, `jj squash`), `segment` (that command) and, for a git write in
//! a jj repo, `advice` (what to do instead) and `jj`: the one command to run in its place, only
//! where the git command says enough to write it, it runs in the caller's directory, and the guard
//! would let it run.
//!
//! `--rules` prints `{"rules": [{"sub", "instead"}], "reads": […]}`.

use super::json::Value;
use super::kit::{Config, R};
use super::{check_command, decide, jj_git_write, open_quote_writes, py, simple_commands, str_or_empty, tool_input, Ctx, GitWrite};
use super::{JJ_BOOKMARK, JJ_GIT, JJ_WORKSPACE};
use crate::core::integration::integration;

fn text(s: &str) -> Value {
    Value::Str(s.to_string())
}

/// `--rules`.
pub fn rules() -> Value {
    let checkout = "`jj new REV` starts a change on top of REV, `jj edit REV` edits REV itself; for files, `jj restore PATHS`";
    let rows = JJ_GIT
        .iter()
        .copied()
        .chain([("checkout", checkout), ("branch", JJ_BOOKMARK), ("worktree", JJ_WORKSPACE)])
        .map(|(sub, why)| Value::Obj(vec![("sub".into(), text(sub)), ("instead".into(), text(why))]))
        .collect();
    let reads = ["status", "diff", "log", "show", "blame", "fetch"].map(text).to_vec();
    Value::Obj(vec![("rules".into(), Value::Arr(rows)), ("reads".into(), Value::Arr(reads))])
}

/// `--explain`.
pub fn explain(data: &Value, ctx: &Ctx) -> R<Value> {
    let Some(denied) = decide(data, ctx)?.0 else {
        return Ok(Value::Obj(vec![("verdict".into(), text("allow"))]));
    };
    let reason = match denied.get("hookSpecificOutput")? {
        Some(o) => o.get("permissionDecisionReason")?.and_then(Value::as_str).unwrap_or(""),
        None => "",
    };
    let mut out = vec![("verdict".to_string(), text("deny")), ("reason".to_string(), text(reason))];
    let tin = tool_input(data)?;
    let cmd = str_or_empty(&tin, "command")?;
    let cwd = match str_or_empty(data, "cwd")? {
        "" => py::cwd(),
        d => d.to_string(),
    };
    let cfg = Config::load()?;
    let mut hit = None;
    for (here, argv) in simple_commands(cmd, &cwd, None) {
        if check_command(&cfg, &here, &argv)?.as_ref() == Some(&denied) {
            let write = jj_git_write(&here, &argv);
            let jj = match &write {
                Some(w) => ready(&cfg, w, &cwd)?,
                None if argv.len() == 3 && argv[0] == "jj" && argv[1] == "git" && argv[2] == "push" => Some("kit push".to_string()),
                None => None,
            };
            hit = Some((argv, write, jj));
            break;
        }
    }
    // Its message closes on a later line: nothing to write the command from.
    let hit = hit.or_else(|| {
        open_quote_writes(cmd, &cwd)
            .into_iter()
            .find(|(_, w)| w.deny() == denied)
            .map(|(argv, w)| (argv, Some(w), None))
    });
    if let Some((argv, write, jj)) = hit {
        let sub = match (&write, argv.get(1)) {
            (Some(w), _) => format!("git {}", w.sub),
            (None, Some(s)) if !s.starts_with('-') => format!("{} {s}", argv[0]),
            _ => argv[0].clone(),
        };
        out.push(("sub".into(), text(&sub)));
        out.push(("segment".into(), text(&argv.iter().map(|a| word(a)).collect::<Vec<_>>().join(" "))));
        if let Some(w) = write {
            out.push(("advice".into(), text(w.why)));
        }
        if let Some(jj) = jj {
            out.push(("jj".into(), text(&jj)));
        }
    }
    Ok(Value::Obj(out))
}

/// A word as a shell takes it; one that needs no quotes has none.
fn word(w: &str) -> String {
    let plain = |c: char| c.is_ascii_alphanumeric() || "_@%+=:,./~^-".contains(c);
    if !w.is_empty() && w.chars().all(plain) {
        w.to_string()
    } else {
        py::quote(w)
    }
}

/// Whether the shell may still have changed `w`: its quotes are gone by now, so `$X` could have
/// been either.
fn unsettled(w: &str) -> bool {
    let expands = |n: char| n.is_ascii_alphabetic() || "_({".contains(n);
    w.contains('`') || w.chars().zip(w.chars().skip(1)).any(|(c, n)| c == '$' && expands(n))
}

/// [`candidate`], unless it would run somewhere else than `w` does, or the guard would deny that
/// too (`jj new REV` in the main checkout).
fn ready(cfg: &Config, w: &GitWrite, cwd: &str) -> R<Option<String>> {
    if py::realpath(&w.dir) != py::realpath(cwd) {
        return Ok(None);
    }
    let Some(line) = candidate(w) else { return Ok(None) };
    for (d, argv) in simple_commands(&line, cwd, None) {
        if check_command(cfg, &d, &argv)?.is_some() {
            return Ok(None);
        }
    }
    Ok(Some(line))
}

/// Arguments as words, unless one is a glob the shell would have expanded.
fn paths(files: &[&str]) -> Option<String> {
    (!files.iter().any(|a| a.contains(['*', '?', '['])))
        .then(|| files.iter().map(|a| word(a)).collect::<Vec<_>>().join(" "))
}

/// The jj (or kit) command that does what `w` asked for, where it says enough.
fn candidate(w: &GitWrite) -> Option<String> {
    let rest: Vec<&str> = w.rest.iter().map(String::as_str).collect();
    if rest.iter().any(|a| unsettled(a)) {
        return None;
    }
    let flags: Vec<&str> = rest.iter().copied().filter(|a| a.starts_with('-')).collect();
    let named: Vec<&str> = rest.iter().copied().filter(|a| !a.starts_with('-')).collect();
    let all_of = |ok: &[&str]| flags.iter().all(|f| ok.contains(f));
    let one = || (flags.is_empty() && named.len() == 1).then(|| word(named[0]));
    match w.sub.as_str() {
        "commit" => commit(&rest),
        "push" => {
            let home = integration(std::path::Path::new(&w.root));
            let plain = all_of(&["-u", "--set-upstream", "-q", "--quiet", "-v", "--verbose"]);
            (plain && named.iter().skip(1).all(|r| *r == home)).then(|| "kit push".into())
        }
        "pull" => (all_of(&["--rebase", "-r"]) && named.is_empty())
            .then(|| "jj git fetch && jj rebase -b @ -o 'trunk()'".into()),
        "stash" => (rest.is_empty() || rest == ["push"]).then(|| "jj new".into()),
        "switch" => one().map(|r| format!("jj new {r}")),
        "checkout" if rest.first() == Some(&"--") && rest.len() > 1 => {
            paths(&rest[1..]).map(|p| format!("jj restore {p}"))
        }
        "checkout" => one().map(|r| format!("jj new {r}")),
        "restore" if flags.is_empty() && !named.is_empty() => paths(&named).map(|p| format!("jj restore {p}")),
        "branch" => one().map(|b| format!("jj bookmark create {b} -r @")),
        "cherry-pick" => one().map(|r| format!("jj duplicate {r} -B @")),
        "revert" => one().map(|r| format!("jj revert -r {r} -B @")),
        _ => None,
    }
}

/// A commit with its message on the line, and the files it names; None for any other kind
/// (`--amend`, `-F FILE`, no message).
fn commit(rest: &[&str]) -> Option<String> {
    let (mut msgs, mut files) = (Vec::new(), Vec::new());
    let mut it = rest.iter().copied();
    while let Some(a) = it.next() {
        if let Some(m) = a.strip_prefix("--message=") {
            msgs.push(m);
        } else if a == "--message" || matches!(a, "-m" | "-am" | "-qm" | "-aqm" | "-qam") {
            msgs.push(it.next()?);
        } else if a == "--" {
            files.extend(it.by_ref());
        } else if !a.starts_with('-') {
            files.push(a);
        } else if !matches!(a, "-a" | "--all" | "-q" | "--quiet" | "-v" | "--verbose") {
            return None;
        }
    }
    let msg = msgs.join("\n\n");
    if msg.trim().is_empty() {
        return None;
    }
    let files = paths(&files)?;
    let gap = if files.is_empty() { "" } else { " " };
    Some(format!("jj commit -m {}{gap}{files}", py::quote(&msg)))
}
