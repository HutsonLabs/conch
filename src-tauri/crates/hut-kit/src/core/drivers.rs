//! kit's merge drivers, the parts kit merge and kit land use: kit-union-sorted's three-way union,
//! kit-regen's deferred regeneration, and resolving an open rebase with them.
//!
//! Python: kit/bin/land.py `pick3`, `set3`, `split_head`, `union_lines`, `toml_sections`,
//! `merge_table`, `union_toml`, `union_sorted`, `regen_command`, `record_regen`, `finish_regen`,
//! `run_regen`, `finish_regen_jj`, `attr_driver`, `unmerged`, `resolve_open`, `rebasing`.
//!
//! The drivers themselves (`kit merge-driver union-sorted|regen|jj-...`, what git and jj run) are
//! sync/merge_driver.rs's; they record regen work in `<git dir>/devkit/regen-pending.json`, which
//! [`finish_regen`] (git) and [`finish_regen_jj`] (jj) run once the rebase is done.

use std::collections::HashSet;
use std::hash::Hash;
use std::io::Write;
use std::path::{Path, PathBuf};

use super::config::{fnmatch, load_or_default, Manifest};
use super::pyjson::{dumps, Py};
use super::run::{git, run_git, run_git_env, shell};

/// kit's drivers, by the name `.gitattributes` gives them.
pub const DRIVERS: [&str; 2] = ["kit-union-sorted", "kit-regen"];

/// Each driver's `kit merge-driver` kind and git's description of it (land.py's DRIVERS), as
/// `kit install` registers them in the global git config.
pub const DRIVER_INFO: [(&str, &str, &str); 2] = [
    ("kit-union-sorted", "union-sorted", "kit: union of both sides' entries, re-sorted"),
    ("kit-regen", "regen", "kit: regenerate with the owning [[merge]]/[[derive]] command"),
];

/// The usual three-way choice for one unit: Some(value) when it settles.
pub fn pick3<T: PartialEq + Clone>(o: &T, a: &T, b: &T) -> Option<T> {
    if a == b || o == b {
        Some(a.clone())
    } else if o == a {
        Some(b.clone())
    } else {
        None
    }
}

/// Entries on either side, minus those either side deleted from the base; order of first sight.
pub fn set3<T: Eq + Hash + Clone>(o: &[T], a: &[T], b: &[T]) -> Vec<T> {
    let so: HashSet<&T> = o.iter().collect();
    let sa: HashSet<&T> = a.iter().collect();
    let sb: HashSet<&T> = b.iter().collect();
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for e in a.iter().chain(b) {
        if !seen.insert(e) {
            continue;
        }
        if so.contains(e) && (!sa.contains(e) || !sb.contains(e)) {
            continue;
        }
        out.push(e.clone());
    }
    out
}

fn lines(text: &str) -> Vec<&str> {
    text.lines().collect()
}

/// (leading comment/blank lines, entry lines) of a line-oriented file; None if a comment comes later.
pub fn split_head(text: &str) -> Option<(Vec<String>, Vec<String>)> {
    let ls = lines(text);
    let mut i = 0;
    while i < ls.len() && (ls[i].trim().is_empty() || ls[i].trim_start().starts_with('#')) {
        i += 1;
    }
    let mut head: Vec<String> = ls[..i].iter().map(|s| s.to_string()).collect();
    while head.last().is_some_and(|h| h.trim().is_empty()) {
        head.pop();
    }
    let body: Vec<String> = ls[i..].iter().filter(|l| !l.trim().is_empty()).map(|l| l.trim_end().to_string()).collect();
    if body.iter().any(|l| l.trim_start().starts_with('#')) {
        return None;
    }
    Some((head, body))
}

/// kit-union-sorted for a line-per-entry file.
pub fn union_lines(o: &str, a: &str, b: &str) -> Option<String> {
    let (ho, bo) = split_head(o)?;
    let (ha, ba) = split_head(a)?;
    let (hb, bb) = split_head(b)?;
    let head = pick3(&ho, &ha, &hb)?;
    let mut body = set3(&bo, &ba, &bb);
    body.sort();
    body.dedup();
    let mut all = head.clone();
    if !head.is_empty() && !body.is_empty() {
        all.push(String::new());
    }
    all.extend(body);
    Some(all.join("\n") + "\n")
}

type Body = Vec<String>;
/// (name, is_array, header line, body lines)
type Section = (String, bool, String, Body);

fn clean(ls: &[&str]) -> Body {
    ls.iter().filter(|l| !l.trim().is_empty()).map(|l| l.trim_end().to_string()).collect()
}

fn header(line: &str) -> Option<(String, bool)> {
    let re = regex::Regex::new(r"^(\[\[?)\s*([^\[\]]+?)\s*\]\]?\s*(?:#.*)?$").expect("header regex");
    let c = re.captures(line)?;
    Some((c[2].replace(' ', ""), &c[1] == "[["))
}

/// (preamble lines, sections); None if it isn't TOML.
pub fn toml_sections(text: &str) -> Option<(Body, Vec<Section>)> {
    toml::from_str::<toml::Table>(text).ok()?;
    let mut pre: Vec<&str> = Vec::new();
    let mut secs: Vec<(String, bool, String, Vec<&str>)> = Vec::new();
    for line in lines(text) {
        if let Some((name, arr)) = header(line) {
            secs.push((name, arr, line.trim().to_string(), Vec::new()));
        } else if let Some(last) = secs.last_mut() {
            last.3.push(line);
        } else {
            pre.push(line);
        }
    }
    Some((clean(&pre), secs.into_iter().map(|(n, a, h, b)| (n, a, h, clean(&b))).collect()))
}

fn first_key(body: &Body) -> String {
    body.iter().find(|l| !l.trim_start().starts_with('#')).cloned().unwrap_or_default()
}

/// Three-way merge of one plain table's body (None when absent). Err: a conflict.
fn merge_table(o: Option<&Body>, a: Option<&Body>, b: Option<&Body>) -> Result<Option<Body>, ()> {
    let (oc, ac, bc) = (o.cloned(), a.cloned(), b.cloned());
    if let Some(v) = pick3(&oc, &ac, &bc) {
        return Ok(v);
    }
    let (Some(a), Some(b)) = (a, b) else { return Err(()) };
    let empty = Vec::new();
    let o = o.unwrap_or(&empty);
    if o.iter().chain(a).chain(b).any(|l| l.trim_start().starts_with('#')) {
        return Err(());
    }
    let mut v = set3(o, a, b);
    v.sort();
    v.dedup();
    Ok(Some(v))
}

/// kit-union-sorted for a TOML file: tables merged key by key, array-of-tables entries unioned,
/// sorted by name and first key.
pub fn union_toml(o: &str, a: &str, b: &str) -> Option<String> {
    let parsed = [toml_sections(o)?, toml_sections(a)?, toml_sections(b)?];
    for (_, secs) in &parsed {
        let arrays: Vec<&String> = secs.iter().filter(|s| s.1).map(|s| &s.0).collect();
        if secs.iter().any(|s| arrays.iter().any(|x| s.0 != **x && s.0.starts_with(&format!("{x}.")))) {
            return None;
        }
    }
    let pre = merge_table(Some(&parsed[0].0), Some(&parsed[1].0), Some(&parsed[2].0)).ok()?.unwrap_or_default();
    // name → (header, body), a later table of the same name winning (a dict).
    let tables: Vec<Vec<(String, (String, Body))>> = parsed
        .iter()
        .map(|(_, secs)| {
            let mut t: Vec<(String, (String, Body))> = Vec::new();
            for (n, arr, h, body) in secs {
                if *arr {
                    continue;
                }
                match t.iter_mut().find(|(k, _)| k == n) {
                    Some(slot) => slot.1 = (h.clone(), body.clone()),
                    None => t.push((n.clone(), (h.clone(), body.clone()))),
                }
            }
            t
        })
        .collect();
    let get = |i: usize, n: &str| tables[i].iter().find(|(k, _)| k == n).map(|(_, v)| v);
    let entries: Vec<Vec<(String, String, Body)>> = parsed
        .iter()
        .map(|(_, secs)| secs.iter().filter(|s| s.1).map(|(n, _, h, b)| (n.clone(), h.clone(), b.clone())).collect())
        .collect();
    let mut out: Vec<(String, String, String, Body)> = Vec::new();
    let mut names: Vec<&String> = Vec::new();
    for (n, _) in tables[1].iter().chain(tables[2].iter()) {
        if !names.contains(&n) {
            names.push(n);
        }
    }
    for name in names {
        let hdr = get(1, name).or_else(|| get(2, name)).map(|v| v.0.clone()).unwrap_or_default();
        let body = merge_table(get(0, name).map(|v| &v.1), get(1, name).map(|v| &v.1), get(2, name).map(|v| &v.1)).ok()?;
        if let Some(body) = body {
            out.push((name.clone(), first_key(&body), hdr, body));
        }
    }
    for (n, h, body) in set3(&entries[0], &entries[1], &entries[2]) {
        out.push((n, first_key(&body), h, body));
    }
    // Two entries both sides changed differently end up side by side: a conflict, not a union.
    let keys: Vec<(String, String)> = out.iter().map(|(n, k, _, _)| (n.clone(), k.clone())).collect();
    let side = |i: usize| -> Vec<(String, String)> { entries[i].iter().map(|(n, _, b)| (n.clone(), first_key(b))).collect() };
    let (s1, s2) = (side(1), side(2));
    let count = |v: &[(String, String)], k: &(String, String)| v.iter().filter(|x| *x == k).count();
    if keys.iter().any(|k| count(&keys, k) > count(&s1, k).max(count(&s2, k)).max(1)) {
        return None;
    }
    out.sort_by(|x, y| (&x.0, &x.1).cmp(&(&y.0, &y.1)));
    let mut blocks: Vec<String> = Vec::new();
    if !pre.is_empty() {
        blocks.push(pre.join("\n"));
    }
    for (_, _, h, body) in &out {
        let mut b = vec![h.clone()];
        b.extend(body.iter().cloned());
        blocks.push(b.join("\n"));
    }
    let text = blocks.join("\n\n") + "\n";
    toml::from_str::<toml::Table>(&text).ok()?;
    Some(text)
}

/// The merged text, or None when the file isn't in a shape this can merge.
pub fn union_sorted(o: &str, a: &str, b: &str, path: &str) -> Option<String> {
    if path.ends_with(".toml") {
        union_toml(o, a, b)
    } else {
        union_lines(o, a, b)
    }
}

/// The command that regenerates `path`: a `[[merge]]` entry, else a `[[derive]]` whose outputs
/// hold it.
pub fn regen_command(cfg: &Manifest, path: &str) -> Option<String> {
    for m in &cfg.merge {
        if m.path.list().iter().any(|g| fnmatch(path, g)) {
            return m.run.clone();
        }
    }
    for d in &cfg.derive {
        if d.outputs.list().iter().any(|g| fnmatch(path, g)) {
            return (!d.run.is_empty()).then(|| d.run.clone());
        }
    }
    None
}

/// `git rev-parse --absolute-git-dir`.
fn abs_git_dir(top: &Path) -> Option<PathBuf> {
    git(top, &["rev-parse", "--absolute-git-dir"]).map(PathBuf::from)
}

/// Whether a git rebase is in progress in `top`.
pub fn rebasing(top: &Path) -> bool {
    abs_git_dir(top).is_some_and(|d| d.join("rebase-merge").is_dir() || d.join("rebase-apply").is_dir())
}

fn pending_path(top: &Path) -> Option<PathBuf> {
    abs_git_dir(top).map(|d| d.join("devkit").join("regen-pending.json"))
}

/// Record that `path` needs `run` once the rebase is done.
pub fn record_regen(top: &Path, path: &str, run: &str) {
    let Some(f) = pending_path(top) else { return };
    if let Some(d) = f.parent() {
        let _ = std::fs::create_dir(d);
    }
    let mut items: Vec<(String, String)> = read_pending(&f);
    if !items.iter().any(|(p, r)| p == path && r == run) {
        items.push((path.into(), run.into()));
    }
    let list = Py::List(items.into_iter().map(|(p, r)| crate::pyobj! { "path" => p, "run" => r }).collect());
    let _ = std::fs::write(&f, dumps(&list));
}

fn read_pending(f: &Path) -> Vec<(String, String)> {
    let text = std::fs::read_to_string(f).unwrap_or_default();
    let v: serde_json::Value = serde_json::from_str(if text.trim().is_empty() { "[]" } else { &text }).unwrap_or_default();
    v.as_array()
        .map(|a| {
            a.iter()
                .filter_map(|i| Some((i.get("path")?.as_str()?.to_string(), i.get("run")?.as_str()?.to_string())))
                .collect()
        })
        .unwrap_or_default()
}

/// Run each command recorded in `f` (once per command) in `top`; the paths regenerated.
pub fn run_regen(top: &Path, f: &Path, log: &mut dyn Write) -> Vec<String> {
    let items = read_pending(f);
    let _ = std::fs::remove_file(f);
    let mut runs: Vec<&String> = Vec::new();
    for (_, r) in &items {
        if !runs.contains(&r) {
            runs.push(r);
        }
    }
    let mut done = Vec::new();
    for run in runs {
        let paths: Vec<String> = items.iter().filter(|(_, r)| r == run).map(|(p, _)| p.clone()).collect();
        let o = shell(run, top).output();
        if !o.ok() {
            let msg = format!(
                "kit-regen: `{run}` failed (exit {}); {} kept as on the target branch, so main's verify will catch it.\n{}{}",
                o.code,
                paths.join(", "),
                o.stdout,
                o.stderr
            );
            let _ = writeln!(log, "{}", msg.trim_end());
            continue;
        }
        done.extend(paths);
    }
    done
}

/// After a rebase kit-regen resolved: run each recorded command, amend what it changed.
pub fn finish_regen(top: &Path, log: &mut dyn Write) -> Vec<String> {
    let Some(f) = pending_path(top) else { return Vec::new() };
    if !f.is_file() || rebasing(top) {
        return Vec::new();
    }
    let done = run_regen(top, &f, log);
    if !done.is_empty() {
        let mut args = vec!["add".to_string(), "--".to_string()];
        args.extend(done.iter().cloned());
        run_git(top, &args);
        if !run_git(top, &["diff", "--cached", "--quiet"]).ok() {
            run_git_env(top, &["commit", "-q", "--amend", "--no-edit"], &[("GIT_EDITOR", "true")]);
            let _ = writeln!(log, "kit-regen: regenerated {}", done.join(", "));
        }
    }
    done
}

/// [`finish_regen`] for a jj workspace: run the recorded commands; the caller squashes what they
/// changed (now in `@`) into the landed change.
pub fn finish_regen_jj(top: &Path, log: &mut dyn Write) -> Vec<String> {
    let Some(f) = pending_path(top) else { return Vec::new() };
    if !f.is_file() {
        return Vec::new();
    }
    let done = run_regen(top, &f, log);
    if !done.is_empty() {
        let _ = writeln!(log, "kit-regen: regenerated {}", done.join(", "));
    }
    done
}

/// The kit driver `.gitattributes` gives `path` (`merge=kit-…`), if any.
pub fn attr_driver(top: &Path, path: &str) -> Option<&'static str> {
    let out = git(top, &["check-attr", "merge", "--", path]).unwrap_or_default();
    let v = out.rsplit(": ").next().unwrap_or("");
    DRIVERS.into_iter().find(|d| *d == v)
}

/// Paths with unmerged entries.
pub fn unmerged(top: &Path) -> Vec<String> {
    git(top, &["diff", "--name-only", "--diff-filter=U", "-z"])
        .unwrap_or_default()
        .split('\0')
        .filter(|p| !p.is_empty())
        .map(str::to_string)
        .collect()
}

/// Resolve the open rebase's conflicts a kit driver owns; the paths left.
pub fn resolve_open(top: &Path) -> Vec<String> {
    let mut left = Vec::new();
    for path in unmerged(top) {
        let Some(name) = attr_driver(top, &path) else {
            left.push(path);
            continue;
        };
        let stage = |n: u8| run_git(top, &["show", &format!(":{n}:{path}")]).stdout;
        let (o, a, b) = (stage(1), stage(2), stage(3));
        let merged = if name == "kit-union-sorted" {
            union_sorted(&o, &a, &b, &path)
        } else {
            match regen_command(&load_or_default(top), &path) {
                Some(run) => {
                    record_regen(top, &path, &run);
                    Some(a)
                }
                None => None,
            }
        };
        let Some(merged) = merged else {
            left.push(path);
            continue;
        };
        let _ = std::fs::write(top.join(&path), merged);
        run_git(top, &["add", "--", &path]);
    }
    left
}

#[cfg(test)]
mod tests {
    // The cases of kit/tests/test_land.py's UnionTest and RegenTest (which load land.py directly).
    use super::*;

    #[test]
    fn lines_union_resorted_and_deletions_kept() {
        let o = "# owners\n\n/a @x\n/b @y\n";
        let a = "# owners\n\n/a @x\n/b @y\n/d @w\n";
        let b = "# owners\n\n/a @x\n/c @z\n"; // deletes /b, adds /c
        assert_eq!(union_sorted(o, a, b, "CODEOWNERS").unwrap(), "# owners\n\n/a @x\n/c @z\n/d @w\n");
    }

    #[test]
    fn lines_with_a_comment_among_entries_is_a_conflict() {
        assert_eq!(union_sorted("/a x\n", "/a x\n# s\n/b y\n", "/a x\n/c z\n", "CODEOWNERS"), None);
    }

    #[test]
    fn toml_array_of_tables() {
        let o = "# allowlist\n\n[[entry]]\npath = \"a\"\nwhy = \"1\"\n";
        let a = format!("{o}\n[[entry]]\npath = \"c\"\nwhy = \"3\"\n");
        let b = format!("{o}\n[[entry]]\npath = \"b\"\nwhy = \"2\"\n");
        assert_eq!(
            union_sorted(o, &a, &b, "x.toml").unwrap(),
            "# allowlist\n\n[[entry]]\npath = \"a\"\nwhy = \"1\"\n\n[[entry]]\npath = \"b\"\nwhy = \"2\"\n\n[[entry]]\npath = \"c\"\nwhy = \"3\"\n"
        );
    }

    #[test]
    fn toml_tables_and_keys_in_one_table() {
        let o = "[crate.a]\nok = true\n\n[allow]\nx = \"1\"\n";
        let a = "[crate.a]\nok = true\n\n[crate.c]\nok = true\n\n[allow]\nx = \"1\"\nz = \"3\"\n";
        let b = "[allow]\nx = \"1\"\ny = \"2\"\n\n[crate.a]\nok = true\n\n[crate.b]\nok = false\n";
        assert_eq!(
            union_sorted(o, a, b, "x.toml").unwrap(),
            "[allow]\nx = \"1\"\ny = \"2\"\nz = \"3\"\n\n[crate.a]\nok = true\n\n[crate.b]\nok = false\n\n[crate.c]\nok = true\n"
        );
    }

    #[test]
    fn toml_same_entry_changed_both_ways_is_a_conflict() {
        let o = "[[entry]]\npath = \"a\"\nwhy = \"1\"\n";
        assert_eq!(union_sorted(o, &o.replace("\"1\"", "\"2\""), &o.replace("\"1\"", "\"3\""), "x.toml"), None);
        let t = "[t]\nk = \"1\"\n";
        assert_eq!(union_sorted(t, &t.replace("\"1\"", "\"2\""), &t.replace("\"1\"", "\"3\""), "x.toml"), None);
    }

    #[test]
    fn unparseable_toml_and_subtables_of_entries() {
        assert_eq!(union_sorted("x = \n", "x = 1\n", "x = 2\n", "x.toml"), None);
        let o = "[[e]]\nn = 1\n[e.sub]\nk = 1\n";
        assert_eq!(union_sorted(o, &format!("{o}[[e]]\nn = 2\n"), &format!("{o}[[e]]\nn = 3\n"), "x.toml"), None);
    }

    #[test]
    fn regen_command_from_merge_then_derive() {
        let m = Manifest::parse(
            "[[merge]]\npath = \"Cargo.lock\"\nrun = \"cargo update\"\n[[derive]]\nname = \"s\"\noutputs = [\"site/*\"]\nrun = \"build\"\n",
        )
        .unwrap();
        assert_eq!(regen_command(&m, "Cargo.lock").as_deref(), Some("cargo update"));
        assert_eq!(regen_command(&m, "site/a/index.html").as_deref(), Some("build"));
        assert_eq!(regen_command(&m, "other"), None);
    }

    #[test]
    fn pick_and_set() {
        assert_eq!(pick3(&1, &1, &2), Some(2));
        assert_eq!(pick3(&1, &2, &1), Some(2));
        assert_eq!(pick3(&1, &2, &3), None);
        assert_eq!(set3(&["a", "b"], &["a", "c"], &["a", "b", "d"]), vec!["a", "c", "d"]);
    }
}
