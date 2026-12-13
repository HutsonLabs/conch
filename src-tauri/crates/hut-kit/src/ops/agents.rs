//! `kit agents audit`: where a repo's Claude Code agents spend their time,
//! from the transcripts under ~/.claude/projects.
//!
//! Python: kit/bin/agents.py:main. The categories, CATEGORIES_VERSION and the
//! report's shape (text and `--json`) are the Python's, so reports from either
//! compare.

use std::path::{Component, Path, PathBuf};

use crate::Outcome;
use crate::core::pyrepr as py_repr;
use crate::core::pyjson::{dumps_indent, loads, Py};
use crate::core::run::git;
use crate::core::state::home;
use crate::core::sys::{eprintln as err, println as out, take};
use crate::core::time::iso;

const HELP: &str = include_str!("help/agents.txt");

pub const CATEGORIES_VERSION: i64 = 1;

/// (name, regex), first match wins; keep the names stable.
pub const CATEGORIES: &[(&str, &str)] = &[
    ("scripts/gate", r"(^|/)scripts/gate\b"),
    ("scripts/context", r"(^|/)scripts/context\b"),
    ("scripts/check", r"(^|/)scripts/check(\.sh)?\b"),
    ("slot-fresh", r"slot-fresh"),
    ("kit land", r"\bkit land\b"),
    ("kit merge", r"\bkit merge\b"),
    ("spaces close", r"\bkit spaces issue close"),
    ("spaces show", r"\bkit spaces issue show"),
    ("spaces other", r"\bkit spaces\b"),
    ("kit other", r"^kit\b"),
    ("clippy", r"cargo (\+\S+ )?clippy"),
    ("fmt", r"cargo (\+\S+ )?fmt"),
    ("nextest", r"cargo (\+\S+ )?nextest"),
    ("cargo test --doc", r"cargo (\+\S+ )?test .*--doc"),
    ("cargo test", r"cargo (\+\S+ )?test"),
    ("cargo build", r"cargo (\+\S+ )?build"),
    ("cargo check", r"cargo (\+\S+ )?check"),
    ("cargo tree", r"cargo (\+\S+ )?tree"),
    ("cargo metadata", r"cargo (\+\S+ )?metadata"),
    ("xtask", r"cargo (\+\S+ )?(xtask|run -p xtask)"),
    ("cargo fuzz", r"cargo (\+\S+ )?fuzz"),
    ("cargo miri", r"miri"),
    ("cargo run", r"cargo (\+\S+ )?run"),
    ("cargo bench", r"cargo (\+\S+ )?bench"),
    (
        "install",
        r"cargo install|brew install|pip3? install|(npm|pnpm|bun) (i|install|add)\b",
    ),
    ("cargo other", r"^cargo\b"),
    (
        "js test",
        r"^(npx |bunx )?(bun|npm|pnpm|yarn) (run )?test|^(npx |bunx )?(vitest|jest|playwright)\b",
    ),
    (
        "js build",
        r"^(bun|npm|pnpm|yarn) (run )?(build|lint|typecheck|check)|^(npx |bunx )?(tsc|eslint)\b",
    ),
    ("swift", r"^(swift|xcodebuild|xcrun)\b"),
    ("go", r"^go (test|build|vet|run)\b"),
    ("pytest", r"pytest|python3? -m unittest"),
    (
        "git log/show/diff",
        r"^git (log|show|diff|status|branch|rev-parse)",
    ),
    ("git commit", r"^git (add|commit)"),
    (
        "git rebase",
        r"^git (rebase|merge|stash|checkout|switch|reset|cherry)",
    ),
    ("git other", r"^git\b"),
    ("sleep/wait", r"^(sleep|wait|until|while)\b|\bsleep \d"),
    ("grep/rg", r"^(grep|rg|ag) "),
    ("find/ls", r"^(find|ls|tree|fd) "),
    ("cat/sed/head", r"^(cat|sed|head|tail|wc|awk) "),
    ("python", r"^python"),
    ("jq", r"\bjq\b"),
    ("du/df", r"^(du|df) "),
    ("kill/ps", r"(pkill|kill |ps |pgrep)"),
    ("rustup", r"rustup"),
];

/// Categories that are a pass/fail check: running one again in the same agent is a rerun.
const CHECKS: &[&str] = &[
    "scripts/gate",
    "scripts/check",
    "clippy",
    "fmt",
    "nextest",
    "cargo test --doc",
    "cargo test",
    "cargo build",
    "cargo check",
    "xtask",
    "js test",
    "js build",
    "swift",
    "go",
    "pytest",
];
const REFUSAL: &str = "Refusing to run";
const POLL_TOOLS: &[&str] = &["Monitor", "ScheduleWakeup"];

struct Rx {
    cats: Vec<(&'static str, regex::Regex)>,
    export: regex::Regex,
    cd: regex::Regex,
    assign: regex::Regex,
    sleep: regex::Regex,
    loop_sleep: regex::Regex,
    conflict: regex::Regex,
}

fn rx() -> &'static Rx {
    static RX: std::sync::OnceLock<Rx> = std::sync::OnceLock::new();
    RX.get_or_init(|| Rx {
        cats: CATEGORIES
            .iter()
            .map(|(n, p)| (*n, regex::Regex::new(p).unwrap()))
            .collect(),
        export: regex::Regex::new(r"^(export [^;&]+(;|&&)\s*)+").unwrap(),
        cd: regex::Regex::new(r"^(cd [^;&]+(;|&&)\s*)").unwrap(),
        assign: regex::Regex::new(r"^([A-Z_][A-Z0-9_]*=\S+\s+)+").unwrap(),
        sleep: regex::Regex::new(r"^\s*sleep\b").unwrap(),
        loop_sleep: regex::Regex::new(r"\b(while|until)\b[^\n]*\bsleep\b").unwrap(),
        conflict: regex::Regex::new(r"CONFLICT \([^)]*\): (?:Merge conflict in |.*?: )?(\S+)")
            .unwrap(),
    })
}

pub fn category(cmd: &str) -> String {
    let r = rx();
    let c = cmd.trim();
    let c = r.export.replace(c, "");
    let c = r.cd.replace(&c, "");
    let c = r.assign.replace(&c, "").into_owned();
    for (name, re) in &r.cats {
        if re.is_match(&c) {
            return name.to_string();
        }
    }
    match c.split_whitespace().next() {
        Some(first) => format!("other:{}", first.rsplit('/').next().unwrap_or(first)),
        None => "other".into(),
    }
}

pub fn is_poll(cmd: &str) -> bool {
    rx().sleep.is_match(cmd) || rx().loop_sleep.is_match(cmd)
}

pub fn project_dir_name(path: &str) -> String {
    path.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect()
}

fn ts(s: &Py) -> Option<f64> {
    iso(s.as_str()?).map(|t| t.0)
}

/// parse_date: YYYY-MM-DD or an ISO timestamp (UTC when naive); Err is ValueError's text.
pub fn parse_date(s: &str) -> Result<f64, String> {
    iso(s).map(|t| t.0).ok_or_else(|| {
        format!(
            "Invalid isoformat string: {}",
            py_repr(&s.replace('Z', "+00:00"))
        )
    })
}

fn result_text(c: &Py) -> String {
    match c {
        Py::List(items) => items
            .iter()
            .filter(|x| matches!(x, Py::Obj(_)))
            .map(|x| x.get("text").map_or(String::new(), Py::py_str))
            .collect::<Vec<_>>()
            .join(" "),
        c if !c.truthy() => String::new(),
        c => c.py_str(),
    }
}

#[derive(Debug, Clone)]
struct Call {
    tool: Py,
    input: Py,
    t: Option<f64>,
    dt: f64,
    err: bool,
    out: String,
}

#[derive(Debug, Clone)]
struct Unit {
    start: Option<f64>,
    end: Option<f64>,
    calls: Vec<Call>,
    has_final: bool,
    died: bool,
    kind: &'static str,
}

/// Python's universal-newline line split, keeping each line's text only.
fn lines(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let b = text.as_bytes();
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\n' || b[i] == b'\r' {
            out.push(&text[start..i]);
            if b[i] == b'\r' && b.get(i + 1) == Some(&b'\n') {
                i += 1;
            }
            start = i + 1;
        }
        i += 1;
    }
    if start < text.len() {
        out.push(&text[start..]);
    }
    out
}

/// One transcript: its tool calls, span and final result.
fn mine(path: &Path) -> Option<Unit> {
    let bytes = std::fs::read(path).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let (mut t0, mut t1): (Option<f64>, Option<f64>) = (None, None);
    let mut calls: Vec<Call> = Vec::new();
    let mut uses: Vec<(String, usize)> = Vec::new();
    let mut has_final = false;
    let mut last_asst: Option<Py> = None;
    let mut died: Option<Py> = None;
    for line in lines(&text) {
        let Ok(r) = loads(line) else { continue };
        if !matches!(r, Py::Obj(_)) {
            continue;
        }
        let t = ts(r.at("timestamp"));
        if let Some(t) = t {
            t0 = Some(t0.map_or(t, |x| x.min(t)));
            t1 = Some(t1.map_or(t, |x| x.max(t)));
        }
        let m = if matches!(r.at("message"), Py::Obj(_)) {
            r.at("message").clone()
        } else {
            Py::obj()
        };
        if r.at("type").as_str() == Some("assistant") {
            died = if r.at("isApiErrorMessage").truthy() || r.at("apiError").truthy() {
                Some(if r.at("apiError").truthy() {
                    r.at("apiError").clone()
                } else {
                    Py::from("api_error")
                })
            } else {
                None
            };
            last_asst = Some(r.clone());
        }
        let Py::List(content) = m.at("content") else {
            continue;
        };
        for b in content {
            if !matches!(b, Py::Obj(_)) {
                continue;
            }
            match b.at("type").as_str() {
                Some("tool_use") => {
                    let input = if b.at("input").truthy() {
                        b.at("input").clone()
                    } else {
                        Py::obj()
                    };
                    let key = dumps_indent(b.at("id"), None, true);
                    calls.push(Call {
                        tool: b.at("name").clone(),
                        input: input.clone(),
                        t,
                        dt: 0.0,
                        err: false,
                        out: String::new(),
                    });
                    uses.retain(|(k, _)| *k != key);
                    uses.push((key, calls.len() - 1));
                    if b.at("name").as_str() == Some("StructuredOutput") {
                        has_final = true;
                    }
                }
                Some("tool_result") => {
                    let key = dumps_indent(b.at("tool_use_id"), None, true);
                    if let Some((_, i)) = uses.iter().find(|(k, _)| *k == key) {
                        let d = &mut calls[*i];
                        d.dt = match (t, d.t) {
                            (Some(t), Some(dt)) if t != 0.0 && dt != 0.0 => t - dt,
                            _ => 0.0,
                        };
                        d.err = b.at("is_error").truthy();
                        d.out = result_text(b.at("content"));
                    }
                }
                _ => {}
            }
        }
    }
    if !has_final && died.is_none() {
        if let Some(a) = &last_asst {
            let msg = a.at("message");
            if msg.at("stop_reason").as_str() == Some("end_turn")
                && msg
                    .at("content")
                    .arr()
                    .iter()
                    .any(|b| matches!(b, Py::Obj(_)) && b.at("type").as_str() == Some("text"))
            {
                has_final = true;
            }
        }
    }
    Some(Unit {
        start: t0,
        end: t1,
        calls,
        has_final,
        died: died.is_some(),
        kind: "",
    })
}

/// Components as Python's Path sorts them.
fn parts(p: &Path) -> Vec<String> {
    p.components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect()
}

fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for e in rd.flatten() {
        let p = e.path();
        let Ok(ft) = e.file_type() else { continue };
        if p.file_name()
            .is_some_and(|n| n.to_string_lossy().ends_with(".jsonl"))
        {
            out.push(p.clone());
        }
        if ft.is_dir() {
            walk(&p, out);
        }
    }
}

/// (kind, session id, path) for every transcript of repo.
fn transcripts(
    projects: &Path,
    repo: &str,
    session: Option<&str>,
) -> Vec<(&'static str, String, PathBuf)> {
    let enc = project_dir_name(repo);
    let mut dirs: Vec<PathBuf> = std::fs::read_dir(projects)
        .map(|rd| rd.flatten().map(|e| e.path()).collect())
        .unwrap_or_default();
    dirs.retain(|d| {
        let n = d
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        !n.starts_with('.')
            && d.is_dir()
            && (n == enc
                || n.starts_with(&format!("{enc}--worktrees-"))
                || n.starts_with(&format!("{enc}--claude-worktrees-")))
    });
    dirs.sort_by_key(|d| parts(d));
    let mut out = Vec::new();
    for d in dirs {
        let mut files = Vec::new();
        walk(&d, &mut files);
        files.sort_by_key(|f| parts(f));
        for f in files {
            let rel = parts(f.strip_prefix(&d).unwrap_or(&f));
            let sid = if rel.len() == 1 {
                let n = &rel[0];
                take(n, n.chars().count().saturating_sub(6))
            } else {
                rel[0].clone()
            };
            if session.is_some_and(|s| !sid.starts_with(s)) {
                continue;
            }
            out.push((if rel.len() == 1 { "session" } else { "agent" }, sid, f));
        }
    }
    out
}

/// round(x, n) as Python rounds: half to even on the exact value.
fn py_round(x: f64, n: usize) -> f64 {
    format!("{x:.n$}").parse().unwrap_or(x)
}

fn median(xs: &[f64]) -> f64 {
    let mut v = xs.to_vec();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = v.len();
    if n % 2 == 1 {
        v[n / 2]
    } else {
        (v[n / 2 - 1] + v[n / 2]) / 2.0
    }
}

/// A Counter: insertion-ordered counts.
#[derive(Default)]
struct Counter<V>(Vec<(String, V)>);

impl<V: Default + Copy + std::ops::AddAssign> Counter<V> {
    fn add(&mut self, k: &str, v: V) {
        match self.0.iter_mut().find(|(x, _)| x == k) {
            Some(e) => e.1 += v,
            None => self.0.push((k.to_string(), v)),
        }
    }
    fn get(&self, k: &str) -> V {
        self.0
            .iter()
            .find(|(x, _)| x == k)
            .map(|e| e.1)
            .unwrap_or_default()
    }
}

impl Counter<i64> {
    /// dict(most_common()): count descending, ties in insertion order.
    fn most_common(&self) -> Py {
        let mut v = self.0.clone();
        v.sort_by_key(|e| -e.1);
        Py::Obj(v.into_iter().map(|(k, n)| (k, Py::Int(n))).collect())
    }
}

fn iso_z(t: Option<f64>) -> Py {
    match t.filter(|t| *t != 0.0) {
        None => Py::Null,
        Some(t) => {
            let us = (t * 1e6).round_ties_even() as i64;
            let (y, m, d, hh, mm, ss) = crate::core::time::civil(us.div_euclid(1_000_000));
            Py::Str(format!("{y:04}-{m:02}-{d:02}T{hh:02}:{mm:02}:{ss:02}Z"))
        }
    }
}

pub fn audit(
    projects: &Path,
    repo: &str,
    session: Option<&str>,
    since: Option<f64>,
    until: Option<f64>,
) -> Py {
    let mut units: Vec<Unit> = Vec::new();
    for (kind, _, f) in transcripts(projects, repo, session) {
        let Some(mut u) = mine(&f) else { continue };
        let Some(start) = u.start else { continue };
        if since.is_some_and(|s| start < s) || until.is_some_and(|x| start >= x) {
            continue;
        }
        u.kind = kind;
        units.push(u);
    }
    let any_agent = units.iter().any(|u| u.kind == "agent");
    let is_agent = |u: &Unit| !any_agent || u.kind == "agent";
    let (mut bash_n, mut bash_s, mut bash_err) = (
        Counter::<i64>::default(),
        Counter::<f64>::default(),
        Counter::<i64>::default(),
    );
    let (mut refusals, mut refusal_cats) = (0i64, Counter::<i64>::default());
    let (mut conflict_events, mut conflict_files) = (0i64, Counter::<i64>::default());
    let mut poll_s = 0.0f64;
    let mut reruns: Vec<(String, Vec<i64>)> = Vec::new();
    for u in &units {
        let mut per_check = Counter::<i64>::default();
        for c in &u.calls {
            let tool = c.tool.as_str();
            if tool.is_some_and(|t| POLL_TOOLS.contains(&t)) {
                poll_s += c.dt;
            }
            let refused = c.err && c.out.contains(REFUSAL);
            if tool != Some("Bash") {
                if refused {
                    refusals += 1;
                    refusal_cats.add(&format!("({})", c.tool.py_str()), 1);
                }
                continue;
            }
            let cmd = match &c.input {
                Py::Obj(_) => c.input.get("command").map_or(String::new(), Py::py_str),
                _ => String::new(),
            };
            let k = category(&cmd);
            bash_n.add(&k, 1);
            bash_s.add(&k, c.dt);
            bash_err.add(&k, c.err as i64);
            if is_poll(&cmd) {
                poll_s += c.dt;
            }
            if refused {
                refusals += 1;
                refusal_cats.add(&k, 1);
            }
            let mut files: Vec<String> = Vec::new();
            for m in rx().conflict.captures_iter(&c.out) {
                if !files.contains(&m[1].to_string()) {
                    files.push(m[1].to_string());
                }
            }
            if !files.is_empty() {
                conflict_events += 1;
                for f in files {
                    conflict_files.add(&f, 1);
                }
            }
            if CHECKS.contains(&k.as_str()) {
                per_check.add(&k, 1);
            }
        }
        if is_agent(u) {
            for (k, n) in per_check.0 {
                match reruns.iter_mut().find(|(x, _)| *x == k) {
                    Some(e) => e.1.push(n - 1),
                    None => reruns.push((k, vec![n - 1])),
                }
            }
        }
    }
    let agents: Vec<&Unit> = units.iter().filter(|u| is_agent(u)).collect();
    let durs: Vec<f64> = agents
        .iter()
        .map(|u| u.end.unwrap_or(0.0) - u.start.unwrap_or(0.0))
        .collect();
    let ncalls: Vec<i64> = agents.iter().map(|u| u.calls.len() as i64).collect();
    let no_final = agents.iter().filter(|u| !u.has_final).count() as i64;
    let first = units
        .iter()
        .filter_map(|u| u.start)
        .fold(None, |a: Option<f64>, t| Some(a.map_or(t, |a| a.min(t))));
    let last = units
        .iter()
        .filter_map(|u| u.end)
        .fold(None, |a: Option<f64>, t| Some(a.map_or(t, |a| a.max(t))));
    let mut keys: Vec<String> = bash_n.0.iter().map(|(k, _)| k.clone()).collect();
    keys.sort_by(|a, b| {
        (-bash_s.get(a))
            .partial_cmp(&-bash_s.get(b))
            .unwrap()
            .then((-bash_n.get(a)).cmp(&-bash_n.get(b)))
            .then(a.cmp(b))
    });
    let bash = Py::Obj(
        keys.iter()
            .map(|k| {
                (
                    k.clone(),
                    Py::obj()
                        .with("count", bash_n.get(k))
                        .with("hours", py_round(bash_s.get(k) / 3600.0, 2))
                        .with("errors", bash_err.get(k)),
                )
            })
            .collect(),
    );
    reruns.sort_by_key(|(_, v)| -v.iter().sum::<i64>());
    let check_reruns = Py::Obj(
        reruns
            .iter()
            .map(|(k, v)| {
                let s: i64 = v.iter().sum();
                (
                    k.clone(),
                    Py::obj()
                        .with("agents", v.len())
                        .with("reruns", s)
                        .with("per_agent", py_round(s as f64 / v.len() as f64, 2)),
                )
            })
            .collect(),
    );
    let median_calls = if ncalls.is_empty() {
        Py::Int(0)
    } else {
        let mut v = ncalls.clone();
        v.sort();
        let n = v.len();
        if n % 2 == 1 {
            Py::Int(v[n / 2])
        } else {
            Py::Float((v[n / 2 - 1] + v[n / 2]) as f64 / 2.0)
        }
    };
    Py::obj()
        .with("categories_version", CATEGORIES_VERSION)
        .with("repo", repo)
        .with("session", session)
        .with(
            "range",
            Py::obj()
                .with("first", iso_z(first))
                .with("last", iso_z(last)),
        )
        .with(
            "sessions",
            units.iter().filter(|u| u.kind == "session").count(),
        )
        .with("agents", agents.len())
        .with(
            "agent_wall_hours",
            py_round(durs.iter().fold(0.0, |a, b| a + b) / 3600.0, 2),
        )
        .with(
            "median_agent_minutes",
            if durs.is_empty() {
                Py::Int(0)
            } else {
                Py::Float(py_round(median(&durs) / 60.0, 1))
            },
        )
        .with("median_calls_per_agent", median_calls)
        .with(
            "tool_calls",
            units.iter().map(|u| u.calls.len()).sum::<usize>(),
        )
        .with("bash", bash)
        .with("check_reruns", check_reruns)
        .with(
            "guard_refusals",
            Py::obj()
                .with("count", refusals)
                .with("by_category", refusal_cats.most_common()),
        )
        .with(
            "merge_conflicts",
            Py::obj()
                .with("count", conflict_events)
                .with("files", conflict_files.most_common()),
        )
        .with("polling_hours", py_round(poll_s / 3600.0, 2))
        .with("died", agents.iter().filter(|u| u.died).count())
        .with(
            "no_final_result",
            Py::obj().with("count", no_final).with(
                "share",
                if agents.is_empty() {
                    Py::Int(0)
                } else {
                    Py::Float(py_round(no_final as f64 / agents.len() as f64, 3))
                },
            ),
        )
}

fn num(j: &Py) -> f64 {
    j.float().unwrap_or(0.0)
}

pub fn render(r: &Py) -> String {
    let top = 20;
    let session = r.at("session");
    let nf = r.at("no_final_result");
    let mut lines = vec![
        format!(
            "kit agents audit  {}{}  (categories v{})",
            r.at("repo").py_str(),
            if session.truthy() { format!("  session {}", session.py_str()) } else { String::new() },
            r.at("categories_version").py_str()
        ),
        format!("range {} .. {}", r.at("range").at("first").py_str(), r.at("range").at("last").py_str()),
        format!(
            "sessions {}  agents {}  agent wall {}h  median {} min / {} calls per agent",
            r.at("sessions").py_str(),
            r.at("agents").py_str(),
            r.at("agent_wall_hours").py_str(),
            r.at("median_agent_minutes").py_str(),
            r.at("median_calls_per_agent").py_str()
        ),
        format!(
            "no final result {} ({:.0}%)  died {}  polling {}h  guard refusals {}  merge conflicts {}",
            nf.at("count").py_str(),
            num(nf.at("share")) * 100.0,
            r.at("died").py_str(),
            r.at("polling_hours").py_str(),
            r.at("guard_refusals").at("count").py_str(),
            r.at("merge_conflicts").at("count").py_str()
        ),
        String::new(),
        format!("{:24}{:>7}{:>8}{:>8}", "bash category", "count", "hours", "errors"),
    ];
    let bash: &[(String, Py)] = match r.at("bash") {
        Py::Obj(v) => v,
        _ => &[],
    };
    for (k, v) in bash.iter().take(top) {
        lines.push(format!(
            "{:24}{:>7}{:>8.2}{:>8}",
            take(k, 23),
            v.at("count").py_str(),
            num(v.at("hours")),
            v.at("errors").py_str()
        ));
    }
    if bash.len() > top {
        let rest = &bash[top..];
        lines.push(format!(
            "{:24}{:>7}{:>8.2}{:>8}",
            format!("({} more)", rest.len()),
            rest.iter()
                .map(|(_, v)| v.at("count").int().unwrap_or(0))
                .sum::<i64>(),
            rest.iter()
                .map(|(_, v)| num(v.at("hours")))
                .fold(0.0, |a, b| a + b),
            rest.iter()
                .map(|(_, v)| v.at("errors").int().unwrap_or(0))
                .sum::<i64>()
        ));
    }
    if let Py::Obj(cr) = r.at("check_reruns") {
        if !cr.is_empty() {
            lines.push(String::new());
            lines.push(format!(
                "{:24}{:>7}{:>8}{:>8}",
                "check reruns", "agents", "reruns", "/agent"
            ));
            for (k, v) in cr {
                lines.push(format!(
                    "{:24}{:>7}{:>8}{:>8.2}",
                    take(k, 23),
                    v.at("agents").py_str(),
                    v.at("reruns").py_str(),
                    num(v.at("per_agent"))
                ));
            }
        }
    }
    if let Py::Obj(g) = r.at("guard_refusals").at("by_category") {
        if !g.is_empty() {
            lines.push(String::new());
            lines.push(format!(
                "guard refusals: {}",
                g.iter()
                    .map(|(k, v)| format!("{k} {}", v.py_str()))
                    .collect::<Vec<_>>()
                    .join(", ")
            ));
        }
    }
    if let Py::Obj(files) = r.at("merge_conflicts").at("files") {
        if !files.is_empty() {
            lines.push(String::new());
            lines.push(format!(
                "conflicted files: {}{}",
                files
                    .iter()
                    .take(10)
                    .map(|(k, v)| format!("{k} {}", v.py_str()))
                    .collect::<Vec<_>>()
                    .join(", "),
                if files.len() > 10 {
                    format!(", +{} more", files.len() - 10)
                } else {
                    String::new()
                }
            ));
        }
    }
    lines.join("\n")
}

/// Path(s).expanduser().resolve() (non-strict: the missing tail is kept).
fn resolve(s: &str) -> PathBuf {
    let s = if s == "~" {
        home().to_string_lossy().into_owned()
    } else if let Some(rest) = s.strip_prefix("~/") {
        format!("{}/{rest}", home().display())
    } else {
        s.to_string()
    };
    let p = Path::new(&s);
    let abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(p)
    };
    let mut out = PathBuf::from("/");
    for c in abs.components() {
        match c {
            Component::Normal(n) => {
                out.push(n);
                if let Ok(real) = std::fs::canonicalize(&out) {
                    out = real;
                }
            }
            Component::ParentDir => {
                out.pop();
            }
            _ => {}
        }
    }
    out
}

/// str(Path(s)): no trailing slash, no `.` parts, no doubled slashes.
fn py_path(s: &str) -> String {
    if s.is_empty() {
        return ".".into();
    }
    let lead = if s.starts_with("//") && !s.starts_with("///") {
        "//"
    } else if s.starts_with('/') {
        "/"
    } else {
        ""
    };
    let parts: Vec<&str> = s
        .split('/')
        .filter(|p| !p.is_empty() && *p != ".")
        .collect();
    let joined = format!("{lead}{}", parts.join("/"));
    if joined.is_empty() {
        ".".into()
    } else {
        joined
    }
}

/// REPO as given, else the main checkout of the cwd's repo.
fn repo_root(arg: Option<&str>) -> PathBuf {
    let cwd = std::env::current_dir().unwrap_or_default();
    let p = resolve(
        arg.filter(|a| !a.is_empty())
            .unwrap_or(&cwd.to_string_lossy()),
    );
    match git(
        &p,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    ) {
        Some(common) if common.ends_with("/.git") => {
            Path::new(&common).parent().unwrap().to_path_buf()
        }
        _ => p,
    }
}

pub fn run(_cmd: &str, args: &[String]) -> Outcome {
    let help = args.is_empty() || args[0] == "-h" || args[0] == "--help";
    if help || args[0] != "audit" {
        out(HELP);
        return Outcome::Exit(if help { 0 } else { 2 });
    }
    let rest = &args[1..];
    let (mut session, mut since, mut until, mut projects, mut json) =
        (None, None, None, None, false);
    let mut pos: Vec<&String> = Vec::new();
    let mut i = 0;
    while i < rest.len() {
        let a = rest[i].as_str();
        if ["--session", "--since", "--until", "--projects"].contains(&a) {
            let Some(v) = rest.get(i + 1) else {
                err(&format!("kit agents audit: {a} needs a value"));
                return Outcome::Exit(2);
            };
            let v = Some(v.clone());
            match a {
                "--session" => session = v,
                "--since" => since = v,
                "--until" => until = v,
                _ => projects = v,
            }
            i += 2;
            continue;
        }
        if a == "--json" {
            json = true;
        } else if a.starts_with('-') {
            err(&format!("kit agents audit: unknown option {a}"));
            return Outcome::Exit(2);
        } else {
            pos.push(&rest[i]);
        }
        i += 1;
    }
    let dates = (|| -> Result<(Option<f64>, Option<f64>), String> {
        Ok((
            since.as_deref().map(parse_date).transpose()?,
            until.as_deref().map(parse_date).transpose()?,
        ))
    })();
    let (since, until) = match dates {
        Ok(d) => d,
        Err(e) => {
            err(&format!("kit agents audit: bad date: {e}"));
            return Outcome::Exit(2);
        }
    };
    let projects = py_path(
        &projects
            .filter(|p| !p.is_empty())
            .or_else(|| {
                std::env::var("KIT_CLAUDE_PROJECTS")
                    .ok()
                    .filter(|p| !p.is_empty())
            })
            .unwrap_or_else(|| {
                home()
                    .join(".claude")
                    .join("projects")
                    .to_string_lossy()
                    .into_owned()
            }),
    );
    let repo = repo_root(pos.first().map(|s| s.as_str()))
        .to_string_lossy()
        .into_owned();
    let r = audit(
        Path::new(&projects),
        &repo,
        session.as_deref(),
        since,
        until,
    );
    if !r.at("agents").truthy() {
        err(&format!(
            "kit agents audit: no transcripts for {repo} under {projects}/{}",
            project_dir_name(&repo)
        ));
    }
    out(&if json {
        dumps_indent(&r, Some(1), true)
    } else {
        render(&r)
    });
    Outcome::Exit(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fix() -> PathBuf {
        PathBuf::from(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../kit/tests/fixtures/agents"
        ))
    }

    #[test]
    fn prefixes_are_stripped_before_matching() {
        assert_eq!(
            category("export CARGO_TARGET_DIR=/x; cargo clippy -- -D warnings"),
            "clippy"
        );
        assert_eq!(category("cd /r && scripts/gate --affected"), "scripts/gate");
        assert_eq!(category("RUST_LOG=1 cargo nextest run -p a"), "nextest");
        assert_eq!(category("cargo test --doc -p a"), "cargo test --doc");
        assert_eq!(category("kit land 3 --summary x"), "kit land");
        assert_eq!(category("frobnicate --x"), "other:frobnicate");
        assert_eq!(category("/usr/bin/frob"), "other:frob");
        assert_eq!(category("  "), "other");
    }

    #[test]
    fn polls_and_dirs() {
        assert!(is_poll("sleep 30"));
        assert!(is_poll("until test -f x; do sleep 5; done"));
        assert!(!is_poll("cargo test"));
        assert_eq!(
            project_dir_name("/Users/me/code/kodiak"),
            "-Users-me-code-kodiak"
        );
        assert_eq!(project_dir_name("/r/.worktrees/x"), "-r--worktrees-x");
    }

    #[test]
    fn counts_subagents_and_worktree_sessions() {
        let r = audit(&fix(), "/fixture/repo", None, None, None);
        assert_eq!(r.at("categories_version"), &Py::Int(CATEGORIES_VERSION));
        assert_eq!(r.at("sessions"), &Py::Int(2));
        assert_eq!(r.at("agents"), &Py::Int(2));
        assert_eq!(r.at("median_calls_per_agent").float(), Some(6.0));
        assert!(r.at("bash").get("cargo build").is_none());
        let gate = r.at("bash").at("scripts/gate");
        assert_eq!(
            dumps_indent(gate, None, false),
            r#"{"count": 2, "hours": 0.14, "errors": 1}"#
        );
        assert_eq!(
            dumps_indent(r.at("check_reruns").at("clippy"), None, false),
            r#"{"agents": 1, "reruns": 2, "per_agent": 2.0}"#
        );
        assert_eq!(
            r.at("check_reruns").at("scripts/gate").at("reruns"),
            &Py::Int(1)
        );
        assert_eq!(
            r.at("check_reruns").at("cargo test").at("reruns"),
            &Py::Int(0)
        );
        assert_eq!(r.at("guard_refusals").at("count"), &Py::Int(1));
        assert_eq!(
            dumps_indent(r.at("merge_conflicts"), None, false),
            r#"{"count": 1, "files": {"src/lib.rs": 1, "Cargo.lock": 1}}"#
        );
        assert_eq!(
            r.at("polling_hours"),
            &Py::Float(py_round((600.0 + 600.0 + 120.0) / 3600.0, 2))
        );
        assert_eq!(r.at("died"), &Py::Int(1));
        assert_eq!(
            dumps_indent(r.at("no_final_result"), None, false),
            r#"{"count": 1, "share": 0.5}"#
        );
        let text = render(&r);
        assert!(
            text.contains("categories v1") && text.contains("conflicted files: "),
            "{text}"
        );
    }

    #[test]
    fn session_and_date_filters() {
        let r = audit(&fix(), "/fixture/repo", Some("s2"), None, None);
        assert_eq!(
            (r.at("sessions"), r.at("agents")),
            (&Py::Int(1), &Py::Int(1))
        );
        let r = audit(
            &fix(),
            "/fixture/repo",
            None,
            Some(parse_date("2026-11-20T10:30:00Z").unwrap()),
            None,
        );
        assert_eq!(r.at("sessions"), &Py::Int(1));
        assert_eq!(
            dumps_indent(r.at("bash"), None, false),
            r#"{"sleep/wait": {"count": 1, "hours": 0.03, "errors": 0}}"#
        );
        assert_eq!(
            parse_date("nope").unwrap_err(),
            "Invalid isoformat string: 'nope'"
        );
    }

    #[test]
    fn paths() {
        assert_eq!(py_path("a/b/"), "a/b");
        assert_eq!(py_path("./a//b/."), "a/b");
        assert_eq!(py_path("/x/./y"), "/x/y");
        assert_eq!(resolve("/fixture/repo"), PathBuf::from("/fixture/repo"));
        assert_eq!(py_round(0.125, 2), 0.12);
    }
}
