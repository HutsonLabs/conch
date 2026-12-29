//! `kit issues land`: pack a milestone's open issues for /land-issues.
//!
//! Python: kit/bin/issues.py:main. The Python reads the milestone through
//! `spaces.py ... --json` subprocesses; here the same calls go through
//! ops/spaces.rs in-process (same requests, same errors: `kit spaces: ...`).

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use crate::Outcome;
use crate::core::config::load_toml;
use crate::core::pyjson::{dumps_indent, Py};
use crate::core::run::git;
use crate::core::sys::{eprintln as err, py_int, splitlines};
use super::spaces;

const HELP: &str = include_str!("help/issues.txt");

fn key_re() -> regex::Regex {
    regex::Regex::new(r"^\s*\[([^\]\s]+)\]").unwrap()
}

/// REF.findall: `#N` not preceded by a word character or `/` (Python's
/// `(?<![\w/])`, checked by hand: Rust's regex has no lookbehind).
fn refs(text: &str) -> Vec<i64> {
    let re = regex::Regex::new(r"#(\d+)\b").unwrap();
    let word = regex::Regex::new(r"^[\w/]$").unwrap();
    re.captures_iter(text)
        .filter(|c| {
            let at = c.get(0).unwrap().start();
            text[..at]
                .chars()
                .next_back()
                .is_none_or(|p| !word.is_match(&p.to_string()))
        })
        .filter_map(|c| c[1].parse().ok())
        .collect()
}

pub fn key_of(issue: &Py) -> String {
    let title = issue.at("title").as_str().unwrap_or("");
    match key_re().captures(title) {
        Some(c) => c[1].to_string(),
        None => format!("#{}", issue.at("number").py_str()),
    }
}

/// Issue numbers under the body's "Depends on" heading, or on a "Depends on: ..." line.
pub fn deps_of(body: &str) -> Vec<i64> {
    let heading =
        regex::Regex::new(r"(?i)^\s*(#{1,6}\s+|\*\*)?\s*depends on\b\s*(\*\*)?\s*:?\s*(.*)$")
            .unwrap();
    let next = regex::Regex::new(r"^\s*(#{1,6}\s+\S|\*\*[^*]+\*\*\s*$)").unwrap();
    let mut nums = Vec::new();
    let mut inside = false;
    for line in splitlines(body) {
        if let Some(h) = heading.captures(line) {
            let same = refs(h.get(3).map_or("", |m| m.as_str()));
            inside = same.is_empty();
            nums.extend(same);
            continue;
        }
        if inside && next.is_match(line) {
            inside = false;
        }
        if inside {
            nums.extend(refs(line));
        }
    }
    nums.into_iter()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

/// The first of the issue's labels that keeps it out of the batch.
pub fn skip_label(issue: &Py, skip: &[Py]) -> Option<Py> {
    issue
        .at("labels")
        .arr()
        .iter()
        .map(|l| {
            if matches!(l, Py::Obj(_)) {
                l.at("name").clone()
            } else {
                l.clone()
            }
        })
        .find(|n| skip.contains(n))
}

/// (ready in launch order, blocked [(issue, why)]).
pub type Plan = (Vec<Ready>, Vec<(Py, String)>);

#[derive(Debug, Clone, PartialEq)]
pub struct Ready {
    pub key: String,
    pub num: i64,
    pub wave: usize,
    pub deps: Vec<String>,
}

/// (ready in launch order, blocked [(issue, why)]); state_of(n) gives an
/// outside issue's state.
pub fn plan<F, Err>(issues: &[Py], mut state_of: F) -> Result<Plan, Err>
where
    F: FnMut(i64) -> Result<Option<String>, Err>,
{
    let num = |i: &Py| i.at("number").int().unwrap_or(0);
    let mut by_num: BTreeMap<i64, &Py> = BTreeMap::new();
    let mut order: Vec<i64> = Vec::new(); // dict insertion order
    for i in issues {
        if by_num.insert(num(i), i).is_none() {
            order.push(num(i));
        }
    }
    let deps: BTreeMap<i64, Vec<i64>> = order
        .iter()
        .map(|n| {
            let body = by_num[n].at("body");
            let body = if body.truthy() {
                body.py_str()
            } else {
                String::new()
            };
            (*n, deps_of(&body).into_iter().filter(|d| d != n).collect())
        })
        .collect();
    let outside: BTreeSet<i64> = deps
        .values()
        .flatten()
        .filter(|d| !by_num.contains_key(d))
        .copied()
        .collect();
    let mut states: BTreeMap<i64, Option<String>> = BTreeMap::new();
    for d in outside {
        states.insert(d, state_of(d)?);
    }
    let mut blocked: BTreeMap<i64, String> = BTreeMap::new();
    for n in &order {
        let open_out: Vec<String> = deps[n]
            .iter()
            .filter(|d| {
                !by_num.contains_key(d)
                    && states.get(d).cloned().flatten().as_deref() != Some("closed")
            })
            .map(|d| format!("#{d}"))
            .collect();
        if !open_out.is_empty() {
            blocked.insert(
                *n,
                format!(
                    "waits on {} (outside the batch, not closed)",
                    open_out.join(", ")
                ),
            );
        }
    }
    let mut placed: BTreeSet<i64> = BTreeSet::new();
    let mut waves: Vec<Vec<i64>> = Vec::new();
    let mut pending: Vec<i64> = by_num
        .keys()
        .filter(|n| !blocked.contains_key(n))
        .copied()
        .collect();
    while !pending.is_empty() {
        let wave: Vec<i64> = pending
            .iter()
            .filter(|n| {
                deps[n]
                    .iter()
                    .all(|d| placed.contains(d) || !by_num.contains_key(d))
            })
            .copied()
            .collect();
        if wave.is_empty() {
            break;
        }
        placed.extend(&wave);
        waves.push(wave);
        pending.retain(|n| !placed.contains(n));
    }
    for n in &pending {
        let bad: Vec<i64> = deps[n]
            .iter()
            .filter(|d| by_num.contains_key(d) && !placed.contains(d))
            .copied()
            .collect();
        // blocked grows as this loop runs, as in the Python: a later member of a cycle reads "(blocked)"
        let why = if bad.iter().any(|d| blocked.contains_key(d)) {
            " (blocked)"
        } else {
            " (a cycle)"
        };
        let list = bad
            .iter()
            .map(|d| format!("#{d}"))
            .collect::<Vec<_>>()
            .join(", ");
        blocked.insert(*n, format!("waits on {list}{why}"));
    }
    let mut ready = Vec::new();
    for (w, wave) in waves.iter().enumerate() {
        for n in wave {
            ready.push(Ready {
                key: key_of(by_num[n]),
                num: *n,
                wave: w,
                deps: deps[n]
                    .iter()
                    .filter(|d| by_num.contains_key(d))
                    .map(|d| key_of(by_num[d]))
                    .collect(),
            });
        }
    }
    Ok((
        ready,
        blocked
            .into_iter()
            .map(|(n, why)| (by_num[&n].clone(), why))
            .collect(),
    ))
}

pub fn pack(ready: &[Ready]) -> String {
    ready
        .iter()
        .map(|r| format!("{}|{}|{}", r.key, r.num, r.deps.join(",")))
        .collect::<Vec<_>>()
        .join("\n")
}

fn common_dir(top: &Path) -> PathBuf {
    PathBuf::from(
        git(
            top,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )
        .unwrap_or_default(),
    )
}

/// The [land] table of the repo's .devkit.toml (worktree first, then the main checkout).
fn land_config(top: &Path) -> Py {
    let common = common_dir(top);
    let main = common
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    for base in [top.to_path_buf(), main] {
        let f = base.join(".devkit.toml");
        if f.is_file() {
            return match load_toml(&f) {
                Ok(Some(t)) if t.at("land").truthy() => t.at("land").clone(),
                _ => Py::obj(),
            };
        }
    }
    Py::obj()
}

/// The milestone's issues and outside issues' states, through the Spaces API.
pub trait Source {
    fn issues(&mut self, milestone: &str) -> Result<Vec<Py>, String>;
    fn state(&mut self, n: i64) -> Result<Option<String>, String>;
}

struct Live(Option<spaces::Spaces>);

impl Live {
    fn client(&mut self) -> Result<&spaces::Spaces, String> {
        if self.0.is_none() {
            self.0 = Some(spaces::client(None, None).map_err(|e| format!("kit spaces: {e}"))?);
        }
        Ok(self.0.as_ref().unwrap())
    }
}

impl Source for Live {
    fn issues(&mut self, milestone: &str) -> Result<Vec<Py>, String> {
        let s = self.client()?;
        let id = s
            .milestone_id(milestone)
            .map_err(|e| format!("kit spaces: {e}"))?;
        s.paged(
            &s.r(&format!("/issues?state=open&type=issues&{}={id}", if s.is_github() { "milestone" } else { "milestones" })),
            2000,
        )
        .map_err(|e| format!("kit spaces: {e}"))
    }

    fn state(&mut self, n: i64) -> Result<Option<String>, String> {
        let s = self.client()?;
        let i = s
            .get(&s.r(&format!("/issues/{n}")), false)
            .map_err(|e| format!("kit spaces: {e}"))?
            .unwrap_or(Py::Null);
        Ok(i.at("state").as_str().map(str::to_string))
    }
}

pub fn run(_cmd: &str, args: &[String]) -> Outcome {
    Outcome::Exit(main(args, &mut Live(None), None))
}

/// issues.py:main; `land` overrides the [land] table (tests).
pub fn main(argv: &[String], src: &mut dyn Source, land: Option<Py>) -> i32 {
    main_to(argv, src, land, &mut std::io::stdout().lock())
}

/// [`main`], its stdout written to `w`.
pub fn main_to(argv: &[String], src: &mut dyn Source, land: Option<Py>, w: &mut dyn std::io::Write) -> i32 {
    let mut out = |text: &str| {
        let _ = writeln!(w, "{text}");
        let _ = w.flush();
    };
    let help = argv.is_empty() || argv[0] == "-h" || argv[0] == "--help";
    if help || argv[0] != "land" {
        out(HELP);
        return if help { 0 } else { 2 };
    }
    let rest = &argv[1..];
    let has = |f: &str| rest.iter().any(|a| a == f);
    let after = |f: &str| rest.iter().position(|a| a == f).map(|i| rest.get(i + 1));
    let mut milestone = None;
    let mut max_land = None;
    let bad = || {
        err("kit issues land: --milestone M and --max-land N take a value");
        2
    };
    if let Some(v) = after("--milestone") {
        match v {
            Some(v) => milestone = Some(v.clone()),
            None => return bad(),
        }
    }
    if let Some(v) = after("--max-land") {
        match v.and_then(|v| py_int(v)) {
            Some(v) => max_land = Some(v),
            None => return bad(),
        }
    }
    let Some(milestone) = milestone.filter(|m| !m.is_empty()) else {
        err("kit issues land: --milestone M is required");
        return 2;
    };
    let cwd = std::env::current_dir().unwrap_or_default();
    let top = git(&cwd, &["rev-parse", "--show-toplevel"])
        .filter(|t| !t.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| cwd.clone());
    let land = land.unwrap_or_else(|| land_config(&top));
    let skip: Vec<Py> = match land.get("skip_labels") {
        Some(Py::List(v)) => v.clone(),
        Some(other) => vec![other.clone()],
        None => vec![Py::from("deferred:human")],
    };
    let all = match src.issues(&milestone) {
        Ok(v) => v,
        Err(e) => {
            err(&e);
            return 1;
        }
    };
    let mut issues = Vec::new();
    let mut skipped: Vec<(Py, Py)> = Vec::new();
    for i in all {
        if i.at("pull_request").truthy() {
            continue;
        }
        match skip_label(&i, &skip) {
            Some(l) => skipped.push((i, l)),
            None => issues.push(i),
        }
    }
    let skipped_nums: Vec<i64> = skipped
        .iter()
        .filter_map(|(i, _)| i.at("number").int())
        .collect();
    let planned = plan(&issues, |n| {
        if skipped_nums.contains(&n) {
            return Ok(Some("open".into())); // open, not in the batch
        }
        src.state(n)
    });
    let (ready, blocked) = match planned {
        Ok(x) => x,
        Err(e) => {
            err(&e);
            return 1;
        }
    };
    let mut args = Py::obj().with("packed", pack(&ready));
    if let Some(m) = max_land.filter(|m| *m != 0) {
        args.set("maxLand", m);
    }
    let rules = land.at("rules");
    if rules.truthy() {
        args.set("extraRules", rules.py_str().trim());
    }
    if has("--json") {
        out(&dumps_indent(&args, None, true));
        return 0;
    }
    out(&format!(
        "milestone {milestone}: {} open, {} to land, {} blocked, {} skipped",
        issues.len() + skipped.len(),
        ready.len(),
        blocked.len(),
        skipped.len()
    ));
    for (i, label) in &skipped {
        out(&format!(
            "  skipped #{} {}: labelled {}, needs a person",
            i.at("number").py_str(),
            key_of(i),
            label.py_str()
        ));
    }
    for (i, why) in &blocked {
        out(&format!(
            "  blocked #{} {}: {why}",
            i.at("number").py_str(),
            key_of(i)
        ));
    }
    if has("--dry-run") {
        let mut waves: Vec<(usize, Vec<&str>)> = Vec::new();
        for r in &ready {
            match waves.iter_mut().find(|(w, _)| *w == r.wave) {
                Some((_, keys)) => keys.push(&r.key),
                None => waves.push((r.wave, vec![&r.key])),
            }
        }
        for (w, keys) in &waves {
            out(&format!("  wave {}: {}", w + 1, keys.join(" ")));
        }
        out(&format!(
            "\nargs (dry run, not written):\n{}",
            dumps_indent(&args, None, true)
        ));
        return 0;
    }
    if ready.is_empty() {
        return 1;
    }
    let name: String = milestone
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "._-".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let file = common_dir(&top)
        .join("devkit")
        .join("land-issues")
        .join(format!("{name}.json"));
    if let Some(d) = file.parent() {
        let _ = std::fs::create_dir_all(d);
    }
    if let Err(e) = std::fs::write(&file, dumps_indent(&args, Some(1), true) + "\n") {
        err(&format!("kit issues land: {}: {e}", file.display()));
        return 1;
    }
    out(&format!(
        "\nargs: {}\n{}\n",
        file.display(),
        dumps_indent(&args, None, true)
    ));
    out(&format!(
        "Start it in Claude Code, in {}:\n  /land-issues with the args in {}\n\
         It halts when an agent dies (usage limit, API error); rerun this command later and pass its\n\
         `resume` map as args.resume to continue partial branches.",
        top.display(),
        file.display()
    ));
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn issue(n: i64, title: &str, body: &str) -> Py {
        Py::obj()
            .with("number", n)
            .with("title", title)
            .with("body", body)
            .with("state", "open")
    }

    #[test]
    fn deps_from_heading_or_line() {
        let body = "Why.\n\n### Depends on\n- #12 (M01-002)\n- #13\n\n### Notes\nsee #99\n";
        assert_eq!(deps_of(body), vec![12, 13]);
        assert_eq!(deps_of("**Depends on:** #4, #5\n\nlater #6"), vec![4, 5]);
        assert_eq!(deps_of("no deps, mentions #7"), Vec::<i64>::new());
        assert_eq!(deps_of("Depends on: a#4 x/#5 #6"), vec![6]);
    }

    #[test]
    fn keys_order_and_blocking() {
        let batch = vec![
            issue(10, "[M01-001] base", ""),
            issue(11, "[M01-002] on base", "### Depends on\n- #10\n- #3\n"),
            issue(12, "plain title", "Depends on: #11"),
            issue(13, "[M01-004] blocked", "### Depends on\n- #4\n"),
            issue(14, "[M01-005] on blocked", "### Depends on\n- #13\n"),
            issue(15, "[M01-006] cycle a", "Depends on: #16"),
            issue(16, "[M01-007] cycle b", "Depends on: #15"),
        ];
        let (ready, blocked) = plan::<_, ()>(&batch, |n| {
            Ok(Some(if n == 3 { "closed" } else { "open" }.into()))
        })
        .unwrap();
        assert_eq!(
            pack(&ready),
            "M01-001|10|\nM01-002|11|M01-001\n#12|12|M01-002"
        );
        assert_eq!(
            ready.iter().map(|r| r.wave).collect::<Vec<_>>(),
            vec![0, 1, 2]
        );
        let why: BTreeMap<i64, String> = blocked
            .iter()
            .map(|(i, w)| (i.at("number").int().unwrap(), w.clone()))
            .collect();
        assert_eq!(
            why.keys().copied().collect::<Vec<_>>(),
            vec![13, 14, 15, 16]
        );
        assert!(why[&13].contains("#4 (outside the batch"));
        assert!(why[&14].contains("(blocked)"));
        assert!(why[&15].contains("(a cycle)"));
        assert!(why[&16].contains("(blocked)")); // as the Python: #15 is blocked by then
    }

    struct Fake(Vec<Py>);
    impl Source for Fake {
        fn issues(&mut self, _: &str) -> Result<Vec<Py>, String> {
            Ok(self.0.clone())
        }
        fn state(&mut self, _: i64) -> Result<Option<String>, String> {
            Ok(Some("open".into()))
        }
    }

    #[test]
    fn skip_labels() {
        let human = Py::obj().with("name", "deferred:human").with("id", 1);
        let batch = vec![
            issue(20, "[M04-001] agent work", ""),
            issue(21, "[M04-002] needs a person", "").with("labels", Py::List(vec![human])),
            issue(22, "[M04-003] waits on the person", "Depends on: #21")
                .with("labels", Py::List(vec![])),
            issue(23, "[M04-004] custom skip", "").with(
                "labels",
                Py::List(vec![Py::obj().with("name", "blocked:legal")]),
            ),
        ];
        let dh = [Py::from("deferred:human")];
        assert_eq!(
            skip_label(&batch[1], &dh),
            Some(Py::from("deferred:human"))
        );
        assert_eq!(skip_label(&batch[0], &dh), None);
        let land = |cfg: Py| {
            let args: Vec<String> = ["land", "--milestone", "M04", "--dry-run"].iter().map(|s| s.to_string()).collect();
            let mut w = Vec::new();
            assert_eq!(main_to(&args, &mut Fake(batch.clone()), Some(cfg), &mut w), 0);
            String::from_utf8(w).unwrap()
        };
        // default: deferred:human only
        let text = land(Py::obj());
        assert!(text.contains("skipped #21 M04-002: labelled deferred:human"), "{text}");
        assert!(text.contains("blocked #22 M04-003: waits on #21"), "{text}");
        let args = text.split("not written):\n").nth(1).unwrap();
        assert_eq!(crate::core::pyjson::loads(args.trim()).unwrap().at("packed").as_str(), Some("M04-001|20|\nM04-004|23|"));
        assert_eq!(
            text.lines().next(),
            Some("milestone M04: 4 open, 2 to land, 1 blocked, 1 skipped"),
            "{text}"
        );
        assert!(text.contains("  wave 1: M04-001 M04-004\n"), "{text}");
        // skip_labels in [land] replaces the default
        let text = land(Py::obj().with("skip_labels", Py::List(vec![Py::from("blocked:legal")])));
        assert!(text.contains("skipped #23 M04-004: labelled blocked:legal"), "{text}");
        assert!(!text.contains("skipped #21"), "{text}");
        let (ready, blocked) = plan::<_, ()>(
            &[batch[0].clone(), batch[2].clone(), batch[3].clone()],
            |_| Ok(Some("open".into())),
        )
        .unwrap();
        assert_eq!(pack(&ready), "M04-001|20|\nM04-004|23|");
        assert!(blocked[0].1.starts_with("waits on #21"));
        assert_eq!(main(&["land".to_string()], &mut Fake(vec![]), None), 2);
        assert_eq!(main(&["nope".to_string()], &mut Fake(vec![]), None), 2);
    }
}
