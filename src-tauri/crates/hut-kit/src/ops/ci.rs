//! `kit ci`: where a repo's GitHub Actions time goes, and what usually fixes it.
//!
//! Python: kit/bin/ci.py:main. Reads runs and jobs through `gh api` (a
//! subprocess, as the Python). `-h` and arguments argparse would reject fall
//! through to the Python for argparse's messages.

use std::process::Command;

use super::pyjson::{dumps, loads_bytes, Json};
use super::util::{err, iso, out, py_int, run_capture, take, text};
use crate::help::ArgError;
use crate::Outcome;

/// GitHub's timestamps; None for steps and jobs that never ran (null or year 1).
fn ts(s: &Json) -> Option<f64> {
    let s = s
        .str()
        .filter(|s| !s.is_empty() && !s.starts_with("0001"))?;
    iso(s).map(|t| t.0)
}

/// `ts(x)` as a truth value (0.0 is falsy in Python).
fn ts_set(s: &Json) -> bool {
    ts(s).is_some_and(|t| t != 0.0)
}

fn span(a: &Json, b: &Json) -> Option<f64> {
    match (ts(a), ts(b)) {
        (Some(a), Some(b)) if b >= a => Some(b - a),
        _ => None,
    }
}

pub fn fmt(sec: Option<f64>) -> String {
    let Some(sec) = sec else { return "-".into() };
    let sec = sec.round_ties_even() as i64; // int(round(sec)): banker's rounding
    if sec >= 60 {
        format!("{}m{:02}s", sec.div_euclid(60), sec.rem_euclid(60))
    } else {
        format!("{sec}s")
    }
}

/// statistics.median over the values that aren't None.
fn median(xs: &[Option<f64>]) -> Option<f64> {
    let mut v: Vec<f64> = xs.iter().flatten().copied().collect();
    if v.is_empty() {
        return None;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = v.len();
    Some(if n % 2 == 1 {
        v[n / 2]
    } else {
        (v[n / 2 - 1] + v[n / 2]) / 2.0
    })
}

fn truthy(x: Option<f64>) -> bool {
    x.is_some_and(|x| x != 0.0)
}

/// An insertion-ordered map (Python's dict / defaultdict).
struct Ordered<K, V>(Vec<(K, V)>);

impl<K: PartialEq + Clone, V: Default> Ordered<K, V> {
    fn new() -> Self {
        Ordered(Vec::new())
    }
    fn entry(&mut self, k: &K) -> &mut V {
        let i = match self.0.iter().position(|(x, _)| x == k) {
            Some(i) => i,
            None => {
                self.0.push((k.clone(), V::default()));
                self.0.len() - 1
            }
        };
        &mut self.0[i].1
    }
    fn get(&self, k: &K) -> Option<&V> {
        self.0.iter().find(|(x, _)| x == k).map(|(_, v)| v)
    }
}

fn f(x: Option<f64>) -> Json {
    x.map_or(Json::Null, Json::Float)
}

/// Per-workflow summary and findings from [(run, [job])]: ci.py's analyze().
pub fn analyze(data: &[(Json, Vec<Json>)]) -> Json {
    let (chain_gap, queue_warn, disk_warn) = (30.0, 300.0, 60.0);
    let mut by_wf: Ordered<String, Vec<&(Json, Vec<Json>)>> = Ordered::new();
    for d in data {
        by_wf.entry(&d.0.at("name").py_str()).push(d);
    }
    let shard_re = regex::Regex::new(r"\((\d+)/(\d+)\)").unwrap();
    let shard_strip = regex::Regex::new(r"\s*\(\d+/\d+\)").unwrap();
    let mut out = Json::obj();
    for (wf, runs) in &by_wf.0 {
        let (mut walls, mut queues): (Vec<f64>, Vec<f64>) = (Vec::new(), Vec::new());
        let mut findings: Vec<Json> = Vec::new();
        let mut job_time: Ordered<String, Vec<Option<f64>>> = Ordered::new();
        let mut job_wait: Ordered<String, Vec<Option<f64>>> = Ordered::new();
        let mut step_time: Ordered<(String, String), Vec<Option<f64>>> = Ordered::new();
        let mut chains: Ordered<(String, String), i64> = Ordered::new();
        let mut critical: Ordered<String, i64> = Ordered::new();
        for (run, jobs) in runs.iter().map(|d| (&d.0, &d.1)) {
            let ran: Vec<&Json> = jobs
                .iter()
                .filter(|j| {
                    ts_set(j.at("started_at"))
                        && ts_set(j.at("completed_at"))
                        && j.at("conclusion").str() != Some("skipped")
                })
                .collect();
            if ran.is_empty() {
                continue;
            }
            let start_of = |j: &Json| ts(j.at("started_at")).unwrap();
            let end_of = |j: &Json| ts(j.at("completed_at")).unwrap();
            let first = ran
                .iter()
                .map(|j| start_of(j))
                .fold(f64::INFINITY, f64::min);
            let last = ran
                .iter()
                .map(|j| end_of(j))
                .fold(f64::NEG_INFINITY, f64::max);
            let created = ts(run.at("created_at")).unwrap_or(0.0);
            walls.push(last - created);
            queues.push(first - created);
            for (ji, j) in ran.iter().enumerate() {
                let name = j.at("name").py_str();
                job_time
                    .entry(&name)
                    .push(span(j.at("started_at"), j.at("completed_at")));
                job_wait
                    .entry(&name)
                    .push(span(j.at("created_at"), j.at("started_at")));
                for s in j.at("steps").arr() {
                    step_time
                        .entry(&(name.clone(), s.at("name").py_str()))
                        .push(span(s.at("started_at"), s.at("completed_at")));
                }
                // A job that started within chain_gap of another's end, well after the run began, waited for it.
                let start = start_of(j);
                if start - first > 120.0 {
                    for (ki, k) in ran.iter().enumerate() {
                        let gap = start - end_of(k);
                        if ki != ji && (0.0..=chain_gap).contains(&gap) {
                            *chains.entry(&(k.at("name").py_str(), name.clone())) += 1;
                        }
                    }
                }
            }
            // max(): the first of equals
            let mut crit = ran[0];
            for j in &ran[1..] {
                if end_of(j) > end_of(crit) {
                    crit = j;
                }
            }
            *critical.entry(&crit.at("name").py_str()) += 1;
        }
        if walls.is_empty() {
            continue;
        }
        let mut jobs: Vec<(String, Option<f64>, Option<f64>, usize)> = job_time
            .0
            .iter()
            .map(|(n, t)| {
                (
                    n.clone(),
                    median(t),
                    median(job_wait.get(n).unwrap()),
                    t.len(),
                )
            })
            .collect();
        jobs.sort_by(|a, b| {
            (-a.1.unwrap_or(0.0))
                .partial_cmp(&-b.1.unwrap_or(0.0))
                .unwrap()
        });
        let mut steps: Vec<(String, String, f64)> = step_time
            .0
            .iter()
            .filter(|(_, t)| truthy(median(t)))
            .map(|((j, s), t)| (j.clone(), s.clone(), median(t).unwrap()))
            .collect();
        steps.sort_by(|a, b| (-a.2).partial_cmp(&-b.2).unwrap());
        let some = |x: &[f64]| median(&x.iter().map(|v| Some(*v)).collect::<Vec<_>>());
        let finding = |kind: &str, t: String| Json::obj().with("kind", kind).with("text", t);

        // Findings, most expensive first.
        let mut shas: Ordered<String, Vec<String>> = Ordered::new();
        for (run, _) in runs.iter().map(|d| (&d.0, &d.1)) {
            let ev = run.at("event").py_str();
            let e = shas.entry(&run.at("head_sha").py_str());
            if !e.contains(&ev) {
                e.push(ev);
            }
        }
        let dup = shas
            .0
            .iter()
            .filter(|(_, ev)| {
                ev.iter().any(|e| e == "push") && ev.iter().any(|e| e == "pull_request")
            })
            .count();
        if dup > 0 {
            findings.push(finding(
                "duplicate",
                format!(
                    "{dup} commit(s) ran both on push and on pull_request: one concurrency group for both, \
                     group: ${{{{ github.workflow }}}}-${{{{ github.head_ref || github.ref_name }}}}"
                ),
            ));
        }
        if some(&queues).unwrap_or(0.0) > queue_warn {
            findings.push(finding(
                "queue",
                format!(
                    "runs waited {} (median) before their first job started: \
                     a capped runner pool or a concurrency group that queues",
                    fmt(some(&queues))
                ),
            ));
        }
        for (n, _, wait, _) in &jobs {
            if wait.unwrap_or(0.0) > queue_warn && !chains.0.iter().any(|((_, b), _)| b == n) {
                findings.push(finding(
                    "queue",
                    format!("{n}: waited {} (median) for a runner", fmt(*wait)),
                ));
            }
        }
        let mut ordered_chains: Vec<&((String, String), i64)> = chains.0.iter().collect();
        ordered_chains.sort_by_key(|x| -x.1);
        for ((a, b), count) in ordered_chains {
            if count * 2 >= walls.len() as i64 {
                findings.push(finding(
                    "chain",
                    format!(
                        "{b} starts when {a} ends ({count} of {} runs): if it builds what it \
                         runs itself, drop the needs and save {}",
                        walls.len(),
                        fmt(median(job_time.get(a).unwrap()))
                    ),
                ));
            }
        }
        for (j, s, t) in &steps {
            if s.to_lowercase().contains("disk") && *t > disk_warn {
                findings.push(finding(
                    "disk",
                    format!(
                        "{j} › {s}: {}; start the delete in the background \
                         (sudo sh -c 'nohup rm -rf ... > /dev/null 2>&1 &')",
                        fmt(Some(*t))
                    ),
                ));
            }
        }
        let mut shards: Ordered<(String, String), Vec<(f64, String)>> = Ordered::new();
        for (n, t, _, _) in &jobs {
            if let (Some(m), Some(t)) = (shard_re.captures(n), t.filter(|t| *t != 0.0)) {
                shards
                    .entry(&(
                        shard_strip.replace_all(n, "").into_owned(),
                        m[2].to_string(),
                    ))
                    .push((t, n.clone()));
            }
        }
        for ((base, _), ts_) in &shards.0 {
            let cmp = |a: &&(f64, String), b: &&(f64, String)| {
                a.0.partial_cmp(&b.0).unwrap().then_with(|| a.1.cmp(&b.1))
            };
            let hi = ts_.iter().max_by(cmp).unwrap();
            let lo = ts_.iter().min_by(cmp).unwrap();
            if ts_.len() > 1 && hi.0 > 1.3 * lo.0 && hi.0 - lo.0 > 120.0 {
                findings.push(finding(
                    "shards",
                    format!(
                        "{base}: shards are uneven, {} {} vs {} {}; \
                         split by duration, not by count, and the slowest shard sets the time",
                        hi.1,
                        fmt(Some(hi.0)),
                        lo.1,
                        fmt(Some(lo.0))
                    ),
                ));
            }
        }
        // The job that ends last; when it only waits on another (needs:), the path runs through that one.
        let mut crit = &critical.0[0];
        for c in &critical.0[1..] {
            if c.1 > crit.1 {
                crit = c;
            }
        }
        let mut path = vec![crit.0.clone()];
        loop {
            let ups: Vec<(i64, &String)> = chains
                .0
                .iter()
                .filter(|((a, b), _)| *b == path[0] && !path.contains(a))
                .map(|((a, _), c)| (*c, a))
                .collect();
            let Some(best) = ups.iter().max() else { break };
            path.insert(0, best.1.clone());
        }
        let slow = steps.iter().find(|x| path.contains(&x.0));
        findings.push(finding(
            "critical",
            format!(
                "{} sets the wall time in {} of {} runs{}",
                path.join(" → "),
                crit.1,
                walls.len(),
                slow.map_or(String::new(), |s| format!(
                    "; the slowest step on it is {} › {} ({})",
                    s.0,
                    s.1,
                    fmt(Some(s.2))
                ))
            ),
        ));
        let jobs_json = jobs
            .iter()
            .map(|(n, t, w, c)| {
                Json::obj()
                    .with("name", n.as_str())
                    .with("median", f(*t))
                    .with("wait", f(*w))
                    .with("runs", *c)
            })
            .collect();
        let steps_json = steps
            .iter()
            .take(10)
            .map(|(j, s, t)| {
                Json::obj()
                    .with("job", j.as_str())
                    .with("step", s.as_str())
                    .with("median", *t)
            })
            .collect();
        out.set(
            wf,
            Json::obj()
                .with("runs", walls.len())
                .with("wall", f(some(&walls)))
                .with("queue", f(some(&queues)))
                .with("jobs", Json::Arr(jobs_json))
                .with("steps", Json::Arr(steps_json))
                .with("findings", Json::Arr(findings)),
        );
    }
    out
}

fn fl(x: &Json) -> Option<f64> {
    x.float()
}

pub fn render(report: &Json) -> String {
    let mut lines: Vec<String> = Vec::new();
    let Json::Obj(items) = report else {
        return "no completed runs".into();
    };
    for (wf, r) in items {
        lines.push(format!(
            "{wf}: {} runs, wall {} (median), of it {} queued",
            r.at("runs").py_str(),
            fmt(fl(r.at("wall"))),
            fmt(fl(r.at("queue")))
        ));
        lines.push(format!("  {:<48} {:>8} {:>8}", "job", "median", "waited"));
        for j in r.at("jobs").arr() {
            lines.push(format!(
                "  {:<48} {:>8} {:>8}",
                take(&j.at("name").py_str(), 48),
                fmt(fl(j.at("median"))),
                fmt(fl(j.at("wait")))
            ));
        }
        lines.push("  slowest steps:".into());
        for s in r.at("steps").arr() {
            lines.push(format!(
                "    {:>7}  {} › {}",
                fmt(fl(s.at("median"))),
                take(&s.at("job").py_str(), 30),
                take(&s.at("step").py_str(), 70)
            ));
        }
        lines.push("  findings:".into());
        for f in r.at("findings").arr() {
            lines.push(format!(
                "    [{}] {}",
                f.at("kind").py_str(),
                f.at("text").py_str()
            ));
        }
        lines.push(String::new());
    }
    let s = lines.join("\n");
    if s.is_empty() {
        "no completed runs".into()
    } else {
        s
    }
}

/// `gh api PATH`, parsed; Err is the message sys.exit prints.
fn gh(path: &str) -> Result<Json, String> {
    let mut c = Command::new("gh");
    c.args(["api", path]);
    let o = run_capture(c, None, None)
        .map_err(|e| format!("kit ci: gh api {path} failed: {e}"))?
        .unwrap();
    if !o.status.success() {
        let e = text(&o.stderr).trim().to_string();
        let e = if e.is_empty() {
            text(&o.stdout).trim().to_string()
        } else {
            e
        };
        return Err(format!("kit ci: gh api {path} failed: {e}"));
    }
    loads_bytes(&o.stdout).map_err(|e| format!("kit ci: gh api {path}: {e}"))
}

/// `xs[:n]` with Python's negative ends.
fn head<T: Clone>(xs: &[T], n: i64) -> Vec<T> {
    let end = if n < 0 {
        (xs.len() as i64 + n).max(0) as usize
    } else {
        (n as usize).min(xs.len())
    };
    xs[..end].to_vec()
}

fn fetch(
    repo: &str,
    runs: i64,
    branch: Option<&str>,
    workflow: Option<&str>,
) -> Result<Vec<(Json, Vec<Json>)>, String> {
    let mut q = format!(
        "repos/{repo}/actions/runs?status=completed&per_page={}",
        (runs * 3).min(100)
    );
    if let Some(b) = branch.filter(|b| !b.is_empty()) {
        q += &format!("&branch={b}");
    }
    let all = gh(&q)?;
    let found: Vec<Json> = all
        .at("workflow_runs")
        .arr()
        .iter()
        .filter(|r| workflow.is_none_or(|w| w.is_empty() || r.at("name").str() == Some(w)))
        .cloned()
        .collect();
    let mut out = Vec::new();
    for r in head(&found, runs) {
        let jobs = gh(&format!(
            "repos/{repo}/actions/runs/{}/jobs?per_page=100",
            r.at("id").py_str()
        ))?;
        out.push((r, jobs.at("jobs").arr().to_vec()));
    }
    Ok(out)
}

struct Args {
    runs: i64,
    branch: Option<String>,
    workflow: Option<String>,
    repo: Option<String>,
    json: bool,
}

/// `kit ci -h`.
const HELP: &str = include_str!("help/ci.txt");
const USAGE: &str = "kit ci [-h] [--runs RUNS] [--branch BRANCH] [--workflow WORKFLOW]\n              [--repo REPO] [--json]";
const OPTS: &[&str] = &["--runs", "--branch", "--workflow", "--repo", "--json"];

/// The command line as argparse read it (unique abbreviations too); Ok(None) is `-h`; Err is
/// argparse's message.
fn parse(argv: &[String]) -> Result<Option<Args>, ArgError> {
    let mut a = Args {
        runs: 10,
        branch: None,
        workflow: None,
        repo: None,
        json: false,
    };
    let err = |msg: String| ArgError::new("kit ci", USAGE, msg);
    let negative = regex::Regex::new(r"^-\d+$|^-\d*\.\d+$").unwrap();
    let mut extra = Vec::new();
    let mut i = 0;
    while i < argv.len() {
        let t = &argv[i];
        if t == "-h" || t == "--help" {
            return Ok(None);
        }
        let (name, inline) = match t.split_once('=') {
            Some((n, v)) if n.starts_with("--") => (n, Some(v.to_string())),
            _ => (t.as_str(), None),
        };
        let name = match OPTS.iter().filter(|o| name.starts_with("--") && o.starts_with(name)).collect::<Vec<_>>().as_slice() {
            _ if OPTS.contains(&name) => name,
            [one] => **one,
            _ => {
                extra.push(t.clone());
                i += 1;
                continue;
            }
        };
        if name == "--json" {
            if let Some(v) = inline {
                return Err(err(format!("argument --json: ignored explicit argument '{v}'")));
            }
            a.json = true;
            i += 1;
            continue;
        }
        let v = match inline {
            Some(v) => v,
            None => match argv.get(i + 1) {
                Some(v) if !v.starts_with('-') || v == "-" || negative.is_match(v) => {
                    i += 1;
                    v.clone()
                }
                _ => return Err(err(format!("argument {name}: expected one argument"))),
            },
        };
        match name {
            "--runs" => match py_int(&v) {
                Some(n) => a.runs = n,
                None => return Err(err(format!("argument --runs: invalid int value: '{v}'"))),
            },
            "--branch" => a.branch = Some(v),
            "--workflow" => a.workflow = Some(v),
            _ => a.repo = Some(v),
        }
        i += 1;
    }
    if !extra.is_empty() {
        return Err(ArgError::unrecognized("kit ci", USAGE, &extra));
    }
    Ok(Some(a))
}

pub fn run(_cmd: &str, args: &[String]) -> Outcome {
    let a = match parse(args) {
        Ok(Some(a)) => a,
        Ok(None) => {
            out(HELP.trim_end());
            return Outcome::Exit(0);
        }
        Err(e) => return e.report(),
    };
    let repo = match a.repo.clone().filter(|r| !r.is_empty()) {
        Some(r) => r,
        None => {
            let mut c = Command::new("gh");
            c.args([
                "repo",
                "view",
                "--json",
                "nameWithOwner",
                "-q",
                ".nameWithOwner",
            ]);
            match run_capture(c, None, None) {
                Ok(Some(o)) if o.status.success() => text(&o.stdout).trim().to_string(),
                _ => {
                    err("kit ci: not a GitHub checkout (or gh is not signed in); pass --repo OWNER/NAME");
                    return Outcome::Exit(1);
                }
            }
        }
    };
    let data = match fetch(&repo, a.runs, a.branch.as_deref(), a.workflow.as_deref()) {
        Ok(d) => d,
        Err(e) => {
            err(&e);
            return Outcome::Exit(1);
        }
    };
    let report = analyze(&data);
    out(&if a.json {
        dumps(&report, Some(1), true)
    } else {
        render(&report)
    });
    Outcome::Exit(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A timestamp `minutes` after 2026-11-12T01:00:00Z.
    fn t(minutes: f64) -> String {
        let s = (3600.0 + minutes * 60.0) as i64;
        format!(
            "2026-11-12T{:02}:{:02}:{:02}Z",
            s / 3600,
            s / 60 % 60,
            s % 60
        )
    }

    fn job(name: &str, created: f64, start: f64, end: f64, steps: &[(&str, f64, f64)]) -> Json {
        Json::obj()
            .with("name", name)
            .with("created_at", t(created))
            .with("started_at", t(start))
            .with("completed_at", t(end))
            .with("conclusion", "success")
            .with(
                "steps",
                Json::Arr(
                    steps
                        .iter()
                        .map(|(n, a, b)| {
                            Json::obj()
                                .with("name", *n)
                                .with("started_at", t(*a))
                                .with("completed_at", t(*b))
                        })
                        .collect(),
                ),
            )
    }

    fn run(i: i64, event: &str, sha: Option<&str>, created: f64) -> Json {
        Json::obj()
            .with("id", i)
            .with("name", "ci")
            .with("event", event)
            .with("head_sha", sha.map_or(format!("sha{i}"), str::to_string))
            .with("created_at", t(created))
    }

    fn chained(i: i64) -> (Json, Vec<Json>) {
        (
            run(i, "pull_request", None, -20.0),
            vec![
                job(
                    "rust",
                    -20.0,
                    0.0,
                    30.0,
                    &[("Free disk space", 0.0, 2.0), ("cargo test", 5.0, 29.0)],
                ),
                job(
                    "e2e",
                    -20.0,
                    30.2,
                    65.0,
                    &[("build", 31.0, 42.0), ("dom", 42.0, 52.0)],
                ),
                job("web", -20.0, 0.0, 17.0, &[("test", 2.0, 16.0)]),
            ],
        )
    }

    fn kinds(r: &Json) -> Vec<(String, String)> {
        r.at("findings")
            .arr()
            .iter()
            .map(|f| (f.at("kind").py_str(), f.at("text").py_str()))
            .collect()
    }

    fn kind<'a>(k: &'a [(String, String)], name: &str) -> Option<&'a str> {
        k.iter().find(|(x, _)| x == name).map(|(_, t)| t.as_str())
    }

    #[test]
    fn chain_queue_disk_critical() {
        let report = analyze(&[chained(1), chained(2)]);
        let r = report.at("ci");
        assert_eq!(r.at("runs"), &Json::Int(2));
        assert_eq!(r.at("wall"), &Json::Float(85.0 * 60.0));
        assert_eq!(r.at("queue"), &Json::Float(20.0 * 60.0));
        let k = kinds(r);
        assert!(kind(&k, "chain")
            .unwrap()
            .contains("e2e starts when rust ends (2 of 2 runs)"));
        assert!(kind(&k, "disk").unwrap().contains("Free disk space"));
        assert!(kind(&k, "critical")
            .unwrap()
            .contains("rust → e2e sets the wall time"));
        assert!(kind(&k, "critical").unwrap().contains("cargo test"));
        assert!(kind(&k, "duplicate").is_none());
        assert_eq!(r.at("jobs").arr()[0].at("name").str(), Some("e2e"));
    }

    #[test]
    fn parallel_jobs_are_no_chain() {
        let r = analyze(&[(
            run(1, "pull_request", None, 0.0),
            vec![job("a", 0.0, 0.0, 10.0, &[]), job("b", 0.0, 0.0, 12.0, &[])],
        )]);
        assert_eq!(
            kinds(r.at("ci"))
                .iter()
                .map(|k| k.0.as_str())
                .collect::<Vec<_>>(),
            ["critical"]
        );
    }

    #[test]
    fn duplicate_push_and_pull_request() {
        let r = analyze(&[
            (
                run(1, "push", Some("abc"), 0.0),
                vec![job("verify", 0.0, 0.0, 5.0, &[])],
            ),
            (
                run(2, "pull_request", Some("abc"), 0.0),
                vec![job("verify", 0.0, 0.0, 5.0, &[])],
            ),
        ]);
        let k = kinds(r.at("ci"));
        assert_eq!(k[0].0, "duplicate");
        assert!(
            k[0].1
                .contains("${{ github.workflow }}-${{ github.head_ref || github.ref_name }}"),
            "{}",
            k[0].1
        );
    }

    #[test]
    fn job_waiting_for_a_runner() {
        let r = analyze(&[(
            run(1, "pull_request", None, 0.0),
            vec![
                job("verify", 0.0, 37.0, 50.0, &[]),
                job("shard", 0.0, 1.0, 20.0, &[]),
            ],
        )]);
        assert!(kinds(r.at("ci"))
            .iter()
            .any(|(k, t)| k == "queue" && t.starts_with("verify: waited 37m00s")));
    }

    #[test]
    fn uneven_shards() {
        let r = analyze(&[(
            run(1, "pull_request", None, 0.0),
            vec![
                job("a11y (1/2)", 0.0, 0.0, 24.0, &[]),
                job("a11y (2/2)", 0.0, 0.0, 14.0, &[]),
            ],
        )]);
        assert!(kind(&kinds(r.at("ci")), "shards")
            .unwrap()
            .contains("a11y (1/2) 24m00s vs a11y (2/2) 14m00s"));
    }

    #[test]
    fn skipped_and_unstarted_jobs_are_ignored() {
        let skipped = Json::obj()
            .with("name", "deploy")
            .with("created_at", t(0.0))
            .with("started_at", Json::Null)
            .with("completed_at", Json::Null)
            .with("conclusion", "skipped")
            .with("steps", Json::Arr(vec![]));
        let never = skipped
            .clone()
            .with("started_at", "0001-01-01T00:00:00Z")
            .with("conclusion", Json::Null);
        let r = analyze(&[(
            run(1, "pull_request", None, 0.0),
            vec![job("a", 0.0, 0.0, 3.0, &[]), skipped, never],
        )]);
        assert_eq!(
            r.at("ci")
                .at("jobs")
                .arr()
                .iter()
                .map(|j| j.at("name").py_str())
                .collect::<Vec<_>>(),
            ["a"]
        );
    }

    #[test]
    fn render_and_json() {
        let report = analyze(&[chained(1)]);
        let text = render(&report);
        assert!(
            text.contains("ci: 1 runs, wall 85m00s (median), of it 20m00s queued"),
            "{text}"
        );
        assert!(text.contains("[chain]"));
        assert_eq!(render(&Json::obj()), "no completed runs");
        let j = dumps(&report, Some(1), true);
        assert!(
            j.contains("\"wall\": 5100.0") && j.contains("\\u2192"),
            "{j}"
        );
        assert_eq!(fmt(Some(2.5)), "2s");
        assert_eq!(fmt(Some(3.5)), "4s");
    }
}
