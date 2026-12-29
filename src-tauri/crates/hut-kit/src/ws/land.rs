//! `kit land N --summary TEXT`: close an issue the same way every time.
//!
//! Python: kit/bin/land.py `land`, `land_steps`, `load_deferred`, `issue_key`, `ledger_add`,
//! `ensure_labels`, `file_issue`, `agent_numbers`, `agent_issue`, `enqueue`, `handle_deferred`,
//! `comment`, `run_gate`, `acceptance`, `run_items`, `tick`.
//!
//! From an agent's worktree: the gate ([land].gate, unless --no-gate), kit merge (in-process,
//! retried through rebase conflicts a kit driver owns), the gate again, the issue's runnable
//! acceptance items, the deferrals, then the issue closed with `Landed in <sha>: <summary>`. The
//! last stdout line is JSON: {sha, closed, deferred_counts, landed_partial[, error, conflicts]}.
//!
//! Spaces is reached in-process through ops/spaces.rs's client, so the token, host and transport
//! stay in one place. In the epic flow the work lands on the active epic (ws/merge.rs's rules).
//! `kit spaces issue verify` (the acceptance check) is [`spaces_verify`].

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::core::config::load_or_default;
use crate::core::drivers::{rebasing, resolve_open, unmerged};
use crate::core::integration::integration;
use crate::core::jj;
use crate::core::pyjson::{self, dumps, loads, repr, Py};
use crate::core::repo::{self, resolve, rev, root_of};
use crate::core::run::{run_git, run_git_env, shell};
use crate::ops::spaces::{client as spaces_client, Spaces as SpacesClient, E as SpacesError};
use crate::pyobj;
use crate::ws::merge::{merge, MergeOpts};
use crate::Outcome;


/// The deferral kinds, in the order deferred_counts lists them.
pub const KINDS: [&str; 4] = ["machine", "after-engine", "agent", "human"];
/// Kinds that go in the ledger.
pub const LATER: [&str; 3] = ["after-engine", "agent", "human"];
/// How long one acceptance item may run.
pub const VERIFY_TIMEOUT: Duration = Duration::from_secs(600);

/// kit land's (and kit merge-driver's) help: land.py's docstring.
pub fn usage() -> &'static str {
    include_str!("land.txt")
}

/// argparse's usage line for kit land.
pub const USAGE: &str =
    "usage: kit land [-h] --summary SUMMARY [--deferred FILE.json] [--no-gate] [-m MESSAGE] [--repo REPO] [--host HOST] issue";

/// kit land's arguments.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Args {
    pub issue: i64,
    pub summary: String,
    pub deferred: Option<String>,
    pub no_gate: bool,
    pub message: Option<String>,
    pub repo: Option<String>,
    pub host: Option<String>,
}

/// The arguments, or argparse's complaint (`kit land: error: ...`, exit 2).
pub fn parse(argv: &[String]) -> Result<Args, String> {
    let mut a = Args::default();
    let (mut issue, mut summary) = (None, None);
    let mut extra: Vec<&str> = Vec::new();
    let mut i = 0;
    let value = |i: usize| -> Option<String> { argv.get(i + 1).filter(|v| *v == "-" || !v.starts_with('-')).cloned() };
    while i < argv.len() {
        let arg = argv[i].as_str();
        let (flag, inline) = match arg.split_once('=') {
            Some((f, v)) if f.starts_with("--") => (f, Some(v.to_string())),
            _ => (arg, None),
        };
        let take = |i: &mut usize| -> Result<String, String> {
            match &inline {
                Some(v) => Ok(v.clone()),
                None => {
                    let v = value(*i).ok_or_else(|| format!("argument {flag}: expected one argument"))?;
                    *i += 1;
                    Ok(v)
                }
            }
        };
        match flag {
            "--summary" => summary = Some(take(&mut i)?),
            "--deferred" => a.deferred = Some(take(&mut i)?),
            "-m" | "--message" => a.message = Some(take(&mut i)?),
            "--repo" => a.repo = Some(take(&mut i)?),
            "--host" => a.host = Some(take(&mut i)?),
            "--no-gate" if inline.is_none() => a.no_gate = true,
            _ if !arg.starts_with('-') && issue.is_none() => {
                issue = Some(arg.parse::<i64>().map_err(|_| format!("argument issue: invalid int value: {}", crate::core::pyrepr(arg)))?);
            }
            _ => extra.push(arg),
        }
        i += 1;
    }
    let mut missing = Vec::new();
    if issue.is_none() {
        missing.push("issue");
    }
    if summary.is_none() {
        missing.push("--summary");
    }
    if !missing.is_empty() {
        return Err(format!("the following arguments are required: {}", missing.join(", ")));
    }
    if !extra.is_empty() {
        return Err(format!("unrecognized arguments: {}", extra.join(" ")));
    }
    a.issue = issue.unwrap_or_default();
    a.summary = summary.unwrap_or_default();
    Ok(a)
}

pub fn run(_cmd: &str, rest: &[String]) -> Outcome {
    if rest.is_empty() || rest.iter().any(|a| a == "-h" || a == "--help") {
        println!("{}", usage());
        return Outcome::Exit(0);
    }
    let a = match parse(rest) {
        Ok(a) => a,
        Err(e) => return crate::help::usage_error("kit land", USAGE, &e),
    };
    let top = crate::core::run::git(&repo::cwd(), &["rev-parse", "--show-toplevel"]).map(PathBuf::from);
    Outcome::Exit(land(&a, top))
}

/// What kit land reports on its last line.
struct Report {
    sha: Option<String>,
    closed: bool,
    counts: [i64; 4],
    partial: bool,
}

impl Report {
    fn done(&self, code: i32, extra: Vec<(&str, Py)>) -> i32 {
        let counts = Py::Obj(KINDS.iter().zip(self.counts).map(|(k, n)| (k.to_string(), Py::Int(n))).collect());
        let mut obj = pyobj! { "sha" => self.sha.clone(), "closed" => self.closed, "deferred_counts" => counts, "landed_partial" => self.partial };
        for (k, v) in extra {
            obj.set(k, v);
        }
        println!("{}", dumps(&obj));
        let _ = std::io::stdout().flush();
        code
    }
}

/// Why a step stopped: an exception the Python would have caught and reported.
enum Failure {
    /// `kit land: <repr>` on stderr, `error: <message>`.
    Error { repr: String, message: String },
    /// The Spaces client died (no repo, no token): its words are on stderr; `error: see stderr`.
    Exit(i32),
}

fn land(a: &Args, top: Option<PathBuf>) -> i32 {
    let mut r = Report { sha: None, closed: false, counts: [0; 4], partial: false };
    match steps(a, top, &mut r) {
        Ok(code) => code,
        Err(Failure::Error { repr, message }) => {
            eprintln!("kit land: {repr}");
            r.done(1, vec![("error", Py::Str(message))])
        }
        Err(Failure::Exit(code)) => r.done(code, vec![("error", "see stderr".into())]),
    }
}

fn err(line: &str) {
    eprintln!("{line}");
}

fn steps(a: &Args, top: Option<PathBuf>, r: &mut Report) -> Result<i32, Failure> {
    let Some(top) = top else { return Ok(r.done(2, vec![("error", "not in a git checkout".into())])) };
    let mut items = match load_deferred(a.deferred.as_deref()) {
        Ok(items) => items,
        Err(e) => return Ok(r.done(2, vec![("error", Py::Str(format!("--deferred: {e}")))])),
    };
    if let Some(d) = a.deferred.as_deref().filter(|d| *d != "-") {
        // Consumed: an untracked file in the checkout isn't committed with the work.
        let f = resolve(Path::new(d));
        if f.starts_with(resolve(&top)) && !run_git(&top, &["ls-files", "--error-unmatch", "--", &f.to_string_lossy()]).ok() {
            let _ = std::fs::remove_file(&f);
        }
    }
    let cfg = load_or_default(&top);
    let land_cfg = cfg.land.clone().unwrap_or_default();
    let gate = if a.no_gate { None } else { land_cfg.gate.clone().filter(|g| !g.is_empty()) };
    let ledger = cfg.ledger();
    let s = Spaces::new(a.repo.as_deref(), a.host.as_deref())?;
    let issue = s.get(&s.r(&format!("/issues/{}", a.issue)))?;
    let key = issue_key(&issue, a.issue);

    if rebasing(&top) {
        // A rerun after resolving a conflict by hand.
        let left = resolve_open(&top);
        if !left.is_empty() {
            err(&format!("kit land: the rebase still has conflicts:\n{}", indent(&left)));
            return Ok(r.done(1, vec![("error", "conflict".into()), ("conflicts", left.into())]));
        }
        let c = run_git_env(&top, &["rebase", "--continue"], &[("GIT_EDITOR", "true")]);
        if !c.ok() && unmerged(&top).is_empty() {
            let msg = format!("git rebase --continue: {}", format!("{}{}", c.stdout, c.stderr).trim());
            return Ok(r.done(1, vec![("error", Py::Str(msg))]));
        }
    } else if let Some(g) = &gate {
        if !run_gate(&top, g, "before merge") {
            return Ok(r.done(1, vec![("error", "gate failed before merge".into())]));
        }
    }

    let later: Vec<Item> = items.iter().filter(|i| LATER.contains(&i.kind.as_str())).cloned().collect();
    if !later.is_empty() && !rebasing(&top) {
        ledger_add(&top, &ledger, &key, a.issue, &later);
    }

    let mut landed = false;
    for _ in 0..6 {
        // A conflict a kit driver owns, or main moving under us, is retried.
        if rebasing(&top) {
            let left = resolve_open(&top);
            if !left.is_empty() {
                let onto = integration(&root_of(&top).unwrap_or_else(|| top.clone()));
                err(&format!(
                    "kit land: real conflicts rebasing onto {onto}; resolve them, `git add` them, then rerun kit land (it continues the rebase):\n{}",
                    indent(&left)
                ));
                return Ok(r.done(1, vec![("error", "conflict".into()), ("conflicts", left.into())]));
            }
            run_git_env(&top, &["rebase", "--continue"], &[("GIT_EDITOR", "true")]);
            continue;
        }
        let opts = MergeOpts { message: a.message.clone(), keep: true, cwd: Some(top.clone()), ..Default::default() };
        let rc = merge(&top, &opts, &mut std::io::stderr(), &mut std::io::stderr());
        if rc == 0 {
            landed = true;
            break;
        }
        if rc != 1 {
            return Ok(r.done(rc, vec![("error", "kit merge failed".into())]));
        }
        if top.join(".jj").is_dir() {
            // jj: conflicts stay recorded in the changes; retrying can't help.
            let onto = integration(&root_of(&top).unwrap_or_else(|| top.clone()));
            let mut paths: Vec<String> = jj::conflicts(&top, &onto).into_iter().flat_map(|c| c.paths).collect();
            paths.sort();
            paths.dedup();
            if paths.is_empty() {
                return Ok(r.done(1, vec![("error", "kit merge failed".into())]));
            }
            return Ok(r.done(1, vec![("error", "conflict".into()), ("conflicts", paths.into())]));
        }
    }
    if !landed {
        return Ok(r.done(1, vec![("error", "kit merge kept failing".into())]));
    }
    let root = root_of(&top).unwrap_or_else(|| top.clone());
    let sha = rev(&root, &integration(&root)).unwrap_or_default();
    r.sha = Some(sha.clone());
    let sha10 = sha[..sha.len().min(10)].to_string();

    if let Some(g) = &gate {
        if !run_gate(&top, g, "after merge") {
            err(&format!("kit land: main is red at {sha10}: fix it forward, then rerun kit land {}", a.issue));
            return Ok(r.done(1, vec![("error", "gate failed after merge".into())]));
        }
    }

    let body = issue.get("body").and_then(as_str).unwrap_or_default();
    let items_in_body = acceptance(&body);
    if items_in_body.iter().any(|i| i.command.is_some()) {
        err(&format!("kit land: verifying #{}'s acceptance items", a.issue));
        let runnable = run_items(&items_in_body, &top, VERIFY_TIMEOUT, &mut |l| err(l));
        for i in &runnable {
            if !i.ok {
                items.push(Item { kind: "machine".into(), what: format!("acceptance: {}", i.text), command: i.command.clone() });
            }
        }
        let ticked = tick(&body, &runnable);
        if ticked != body {
            s.call("PATCH", &s.r(&format!("/issues/{}", a.issue)), Some(&pyobj! { "body" => ticked }))?;
        }
    }

    let lines = handle_deferred(&s, &top, &land_cfg, &issue, &key, &sha10, &items, &ledger)?;
    for i in &items {
        if let Some(k) = KINDS.iter().position(|k| *k == i.kind) {
            r.counts[k] += 1;
        }
    }
    r.partial = !items.is_empty();
    let n = a.issue;
    s.call("POST", &s.r(&format!("/issues/{n}/comments")), Some(&pyobj! { "body" => comment(&sha10, &a.summary, &lines) }))?;
    s.call("PATCH", &s.r(&format!("/issues/{n}")), Some(&pyobj! { "state" => "closed" }))?;
    r.closed = true;
    err(&format!("kit land: closed #{n} ({key}), landed in {sha10}"));
    Ok(r.done(0, vec![]))
}

fn indent(paths: &[String]) -> String {
    paths.iter().map(|p| format!("  {p}")).collect::<Vec<_>>().join("\n")
}

fn as_str(v: &Py) -> Option<String> {
    match v {
        Py::Str(s) => Some(s.clone()),
        _ => None,
    }
}

// --- gate and acceptance items ------------------------------------------------------------

fn run_gate(top: &Path, cmd: &str, when: &str) -> bool {
    err(&format!("kit land: gate ({when}): {cmd}"));
    shell(cmd, top).status(true) == 0
}

/// One acceptance checkbox.
#[derive(Debug, Clone, PartialEq)]
pub struct AcceptItem {
    pub line: usize,
    pub checked: bool,
    pub text: String,
    /// The last backticked span on the line; None when there is none (not runnable).
    pub command: Option<String>,
    pub ok: bool,
    pub exit: Option<i32>,
}

fn box_re() -> regex::Regex {
    regex::Regex::new(r"^(\s*[-*+]\s+\[)([ xX])(\]\s+)(.*)$").expect("box regex")
}

/// Checkboxes under the `### Acceptance` heading (until a heading at its level or above).
pub fn acceptance(body: &str) -> Vec<AcceptItem> {
    let heading = regex::Regex::new(r"^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$").expect("heading regex");
    let bx = box_re();
    let span = regex::Regex::new(r"`([^`]+)`").expect("span regex");
    let (mut items, mut inside, mut level) = (Vec::new(), false, 0);
    for (n, line) in py_lines(body).iter().enumerate() {
        if let Some(h) = heading.captures(line) {
            let l = h[1].len();
            if inside && l <= level {
                break;
            }
            if !inside && h[2].to_lowercase().starts_with("acceptance") {
                inside = true;
                level = l;
            }
            continue;
        }
        if !inside {
            continue;
        }
        if let Some(m) = bx.captures(line) {
            let spans: Vec<String> = span.captures_iter(&m[4]).map(|c| c[1].to_string()).collect();
            items.push(AcceptItem {
                line: n,
                checked: &m[2] != " ",
                text: m[4].trim().to_string(),
                command: spans.last().map(|s| s.trim().to_string()),
                ok: false,
                exit: None,
            });
        }
    }
    items
}

/// Python's `str.splitlines()` for the separators issue bodies hold (\n, \r\n, \r).
fn py_lines(text: &str) -> Vec<&str> {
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
    if start < b.len() {
        out.push(&text[start..]);
    }
    out
}

/// Run each runnable item; the runnable ones, with `ok` and `exit` set.
pub fn run_items(items: &[AcceptItem], cwd: &Path, timeout: Duration, log: &mut dyn FnMut(&str)) -> Vec<AcceptItem> {
    let mut out = Vec::new();
    for i in items.iter().filter(|i| i.command.is_some()) {
        let mut i = i.clone();
        let o = shell(i.command.as_deref().unwrap_or(""), cwd).timeout(timeout).output();
        let timed_out = o.code == 124 && o.stderr.contains("timed out after");
        i.exit = (!timed_out).then_some(o.code);
        i.ok = o.code == 0;
        let tail = if i.ok {
            String::new()
        } else {
            match i.exit {
                None => "  (timeout)".into(),
                Some(c) => format!("  (exit {c})"),
            }
        };
        log(&format!("{}  {}{tail}", if i.ok { "pass" } else { "FAIL" }, i.text));
        out.push(i);
    }
    out
}

/// The body with each passing item's box ticked.
pub fn tick(body: &str, items: &[AcceptItem]) -> String {
    // splitlines(keepends=True)
    let mut lines: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut chars = body.chars().peekable();
    while let Some(c) = chars.next() {
        cur.push(c);
        if c == '\n' || (c == '\r' && chars.peek() != Some(&'\n')) {
            lines.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        lines.push(cur);
    }
    let bx = box_re();
    for i in items.iter().filter(|i| i.ok) {
        let Some(line) = lines.get(i.line).cloned() else { continue };
        let bare = line.trim_end_matches(['\r', '\n']);
        let end = &line[bare.len()..];
        if let Some(m) = bx.captures(bare) {
            if &m[2] == " " {
                lines[i.line] = format!("{}x{}{}{end}", &m[1], &m[3], &m[4]);
            }
        }
    }
    lines.concat()
}

// --- deferrals ----------------------------------------------------------------------------

/// One deferral: {kind, what, command?}.
#[derive(Debug, Clone, PartialEq)]
pub struct Item {
    pub kind: String,
    pub what: String,
    pub command: Option<String>,
}

impl Item {
    fn json(&self) -> Py {
        let mut o = pyobj! { "kind" => self.kind.as_str(), "what" => self.what.as_str() };
        if let Some(c) = &self.command {
            o.set("command", c.as_str());
        }
        o
    }
}

/// The `--deferred` file (or `-`: stdin): a JSON list (or {"deferred": [...]}) of items.
pub fn load_deferred(src: Option<&str>) -> Result<Vec<Item>, String> {
    let Some(src) = src.filter(|s| !s.is_empty()) else { return Ok(Vec::new()) };
    let text = if src == "-" {
        let mut t = String::new();
        let _ = std::io::Read::read_to_string(&mut std::io::stdin(), &mut t);
        t
    } else {
        std::fs::read_to_string(src).map_err(|e| format!("[Errno {}] {}: {}", e.raw_os_error().unwrap_or(0), os_words(&e), crate::core::pyrepr(src)))?
    };
    let v = if text.trim().is_empty() { Py::List(Vec::new()) } else { loads(&text)? };
    let v = match v {
        Py::Obj(_) => v.get("deferred").cloned().unwrap_or(Py::List(Vec::new())),
        other => other,
    };
    let Py::List(list) = v else {
        return Err("the deferred file must be a JSON list of {kind, what, command?}".into());
    };
    let mut items = Vec::new();
    for i in &list {
        let kind = i.get("kind").and_then(as_str);
        let what = i.get("what").map(py_str).unwrap_or_default();
        let ok = matches!(i, Py::Obj(_)) && kind.as_deref().is_some_and(|k| KINDS.contains(&k)) && !what.trim().is_empty();
        if !ok {
            return Err(format!("bad deferred item {}: needs kind ({}) and what", repr(i), KINDS.join("|")));
        }
        let command = i.get("command").filter(|c| c.truthy()).map(py_str);
        items.push(Item { kind: kind.unwrap_or_default(), what: what.trim().to_string(), command });
    }
    Ok(items)
}

/// The OS error's words without Rust's " (os error N)".
fn os_words(e: &std::io::Error) -> String {
    let s = e.to_string();
    s.split(" (os error").next().unwrap_or(&s).to_string()
}

/// Python's `str(v)` for a JSON value (strings bare).
fn py_str(v: &Py) -> String {
    match v {
        Py::Str(s) => s.clone(),
        other => repr(other),
    }
}

/// The issue's key: an `ABC-123` in its title, else `#N`.
pub fn issue_key(issue: &Py, number: i64) -> String {
    let title = issue.get("title").and_then(as_str).unwrap_or_default();
    let re = regex::Regex::new(r"\b([A-Z][A-Z0-9]*-\d+)\b").expect("key regex");
    match re.captures(&title) {
        Some(c) => c[1].to_string(),
        None => format!("#{}", issue.get("number").map(py_str).unwrap_or_else(|| number.to_string())),
    }
}

fn toml_str(s: &str) -> String {
    pyjson::string_unicode(s)
}

fn toml_key(k: &str) -> String {
    if !k.is_empty() && k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
        k.to_string()
    } else {
        toml_str(k)
    }
}

/// Today's local date, `YYYY-MM-DD`.
fn today() -> String {
    // SAFETY: localtime_r writes into the tm we own.
    unsafe {
        let t = libc::time(std::ptr::null_mut());
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&t, &mut tm);
        format!("{:04}-{:02}-{:02}", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday)
    }
}

/// The ledger's `[[key]]` entries, parsed; None when the file doesn't parse (Err: its words).
fn ledger_entries(text: &str, key: &str) -> Result<Vec<toml::Table>, String> {
    let t: toml::Table = toml::from_str(text).map_err(|e| e.message().to_string())?;
    Ok(t.get(key).and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|x| x.as_table().cloned()).collect()).unwrap_or_default())
}

/// Append items under `[[KEY]]` in the ledger, skipping ones already there; the new ones.
pub fn ledger_add(top: &Path, ledger: &str, key: &str, number: i64, items: &[Item]) -> Vec<Item> {
    let path = top.join(ledger);
    let mut text = std::fs::read_to_string(&path).unwrap_or_default();
    let have = if text.is_empty() {
        Vec::new()
    } else {
        ledger_entries(&text, key).unwrap_or_else(|e| {
            err(&format!("kit land: {ledger} doesn't parse ({e}); appending anyway"));
            Vec::new()
        })
    };
    let field = |h: &toml::Table, k: &str| h.get(k).and_then(|v| v.as_str()).map(str::to_string);
    let seen: Vec<(Option<String>, Option<String>)> = have.iter().map(|h| (field(h, "kind"), field(h, "what"))).collect();
    let new: Vec<Item> =
        items.iter().filter(|i| !seen.contains(&(Some(i.kind.clone()), Some(i.what.clone())))).cloned().collect();
    if new.is_empty() {
        return new;
    }
    if text.is_empty() {
        text = "# Deferred work, written by `kit land`: one [[ISSUE-KEY]] entry per item. None of it blocks.\n".into();
    }
    let blocks: Vec<String> = new
        .iter()
        .map(|i| {
            let mut lines = vec![
                format!("[[{}]]", toml_key(key)),
                format!("what = {}", toml_str(&i.what)),
                format!("kind = {}", toml_str(&i.kind)),
                "blocking = false".to_string(),
                format!("issue = {number}"),
                format!("deferred = {}", toml_str(&today())),
            ];
            if let Some(c) = &i.command {
                lines.push(format!("command = {}", toml_str(c)));
            }
            lines.join("\n")
        })
        .collect();
    if let Some(d) = path.parent() {
        let _ = std::fs::create_dir_all(d);
    }
    let _ = std::fs::write(&path, format!("{}\n\n{}\n", text.trim_end_matches('\n'), blocks.join("\n\n")));
    new
}

/// {what: N} for the plan keys KEY-fN of agent follow-ups: N is the item's place among the
/// issue's agent entries in the ledger, so a rerun keeps its numbers.
pub fn agent_numbers(top: &Path, ledger: &str, key: &str, items: &[Item]) -> Vec<(String, usize)> {
    let have = std::fs::read_to_string(top.join(ledger)).ok().and_then(|t| ledger_entries(&t, key).ok()).unwrap_or_default();
    let mut whats: Vec<String> = have
        .iter()
        .filter(|h| h.get("kind").and_then(|v| v.as_str()) == Some("agent"))
        .filter_map(|h| h.get("what").and_then(|v| v.as_str()).map(str::to_string))
        .collect();
    for i in items {
        if !whats.contains(&i.what) {
            whats.push(i.what.clone());
        }
    }
    let mut out: Vec<(String, usize)> = Vec::new();
    for (n, w) in whats.into_iter().enumerate() {
        match out.iter_mut().find(|(x, _)| *x == w) {
            Some(slot) => slot.1 = n + 1,
            None => out.push((w, n + 1)),
        }
    }
    out
}

/// The body of an agent follow-up, in the repo's issue shape.
pub fn agent_issue(n: i64, key: &str, sha: &str, plan_key: &str, i: &Item) -> String {
    let check = format!("- [ ] {}{}", i.what, i.command.as_ref().map(|c| format!(" `{c}`")).unwrap_or_default());
    format!(
        "### Why\n\nDeferred from #{n} ({key}) when it landed in {sha}: repo work an agent can do, left for a follow-up so the land didn't wait on it.\n\n### What\n\n{}\n\n### Acceptance\n\n{check}\n- [ ] the gate passes\n\n### Depends on\n\n#{n}\n\nPlan key: `{plan_key}`\n",
        i.what
    )
}

fn enqueue(top: &Path, cmd: &str, item: &Py) -> bool {
    let o = shell(cmd, top).input(format!("{}\n", dumps(item))).output();
    if !o.ok() {
        let both = format!("{}{}", o.stdout, o.stderr);
        let both = both.trim();
        let tail: String = {
            let chars: Vec<char> = both.chars().collect();
            chars[chars.len().saturating_sub(500)..].iter().collect()
        };
        err(&format!("kit land: [land].enqueue failed (exit {}): {tail}", o.code));
    }
    o.ok()
}

fn trunc(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// Route each deferral; one line per item for the closing comment.
#[allow(clippy::too_many_arguments)]
fn handle_deferred(
    s: &Spaces,
    top: &Path,
    land_cfg: &crate::core::config::Land,
    issue: &Py,
    key: &str,
    sha: &str,
    items: &[Item],
    ledger: &str,
) -> Result<Vec<String>, Failure> {
    let n = issue.get("number").and_then(|v| if let Py::Int(n) = v { Some(*n) } else { None }).unwrap_or(0);
    let milestone = issue.get("milestone").filter(|m| m.truthy()).and_then(|m| m.get("id")).cloned();
    let agents: Vec<Item> = items.iter().filter(|i| i.kind == "agent").cloned().collect();
    let numbers = agent_numbers(top, ledger, key, &agents);
    let mut lines: Vec<String> = Vec::new();
    for i in items {
        let cmd = i.command.as_ref().map(|c| format!(" (`{c}`)")).unwrap_or_default();
        if i.kind == "machine" {
            let mut item = i.json();
            item.set("issue", n);
            item.set("key", key);
            item.set("sha", sha);
            let queued = land_cfg.enqueue.as_deref().filter(|e| !e.is_empty()).is_some_and(|e| enqueue(top, e, &item));
            if queued {
                lines.push(format!("- [machine] {}{cmd}: queued", i.what));
            } else {
                let body = format!(
                    "Deferred from #{n} ({key}), landed in {sha}.\n\n{}\n{}\nA machine can run this (`kind: machine`); it doesn't block anything.\n",
                    i.what,
                    i.command.as_ref().map(|c| format!("\n```\n{c}\n```\n")).unwrap_or_default()
                );
                let num = file_issue(s, &trunc(&format!("{key} deferred: {}", i.what), 200), &body, "deferred:machine", None)?;
                lines.push(format!("- [machine] {}{cmd}: #{num}", i.what));
            }
        } else if i.kind == "agent" {
            let k = numbers.iter().find(|(w, _)| *w == i.what).map_or(0, |(_, k)| *k);
            let plan_key = format!("{key}-f{k}");
            let title = trunc(&format!("[{plan_key}] {}", i.what), 200);
            let num = file_issue(s, &title, &agent_issue(n, key, sha, &plan_key, i), "deferred:agent", milestone.clone())?;
            lines.push(format!("- [agent] {}{cmd}: {ledger}, #{num}", i.what));
        } else {
            lines.push(format!("- [{}] {}{cmd}: {ledger}", i.kind, i.what));
        }
    }
    let humans: Vec<&Item> = items.iter().filter(|i| i.kind == "human").collect();
    if !humans.is_empty() {
        let list: Vec<String> = humans.iter().map(|i| format!("- [ ] {}", i.what)).collect();
        let body = format!(
            "Left for a person when #{n} ({key}) landed in {sha}. None of it blocks development; each is also in `{ledger}`.\n\n{}\n",
            list.join("\n")
        );
        let num = file_issue(s, &format!("{key} deferred: human follow-up"), &body, "deferred:human", None)?;
        for l in lines.iter_mut() {
            if l.starts_with("- [human]") {
                l.push_str(&format!(", #{num}"));
            }
        }
    }
    Ok(lines)
}

/// The closing comment.
pub fn comment(sha: &str, summary: &str, lines: &[String]) -> String {
    let deferred = if lines.is_empty() { " none".to_string() } else { format!("\n{}", lines.join("\n")) };
    format!("Landed in {sha}: {}\n\nDeferred:{deferred}\n", summary.trim())
}

// --- Spaces, in-process through ops/spaces.rs -----------------------------------------------

/// The Spaces client (ops/spaces.rs's: its token, host and transport), speaking core's JSON.
struct Spaces {
    s: SpacesClient,
    repo: Option<String>,
}

impl Spaces {
    /// spaces.py's `client`; no repo or no token is its `die` (`kit spaces: ...` on stderr, exit 1).
    fn new(repo: Option<&str>, host: Option<&str>) -> Result<Spaces, Failure> {
        match spaces_client(repo, host) {
            Ok(s) => Ok(Spaces { repo: Some(s.repo.clone()), s }),
            Err(e) => {
                eprintln!("kit spaces: {e}");
                Err(Failure::Exit(1))
            }
        }
    }

    /// `/repos/<owner/repo><path>`.
    fn r(&self, path: &str) -> String {
        self.s.r(path)
    }

    fn failure(e: SpacesError) -> Failure {
        let (kind, message) = match e {
            SpacesError::Api { msg, .. } => ("ApiError", msg),
            SpacesError::Conn(m) => ("ConnectionError", m),
            SpacesError::Other(m) => ("RuntimeError", m),
        };
        Failure::Error { repr: format!("{kind}({})", crate::core::pyrepr(&message)), message }
    }

    fn body(bytes: &[u8]) -> Result<Py, Failure> {
        let text = String::from_utf8_lossy(bytes);
        if text.trim().is_empty() {
            return Ok(Py::Null);
        }
        loads(&text).map_err(|e| Failure::Error { repr: format!("JSONDecodeError({})", crate::core::pyrepr(&e)), message: e })
    }

    /// spaces.py's `get`: anything but 200 is an ApiError naming the path.
    fn get(&self, path: &str) -> Result<Py, Failure> {
        let r = self.s.raw("GET", path, None, None).map_err(Self::failure)?;
        if r.status != 200 {
            let mut t = String::from_utf8_lossy(&r.body).trim().to_string();
            if let Ok(j) = loads(&t) {
                if let Some(m) = j.get("message").filter(|m| m.truthy()) {
                    t = py_str(m);
                }
            }
            let msg = format!("GET {path}: HTTP {} {}", r.status, trunc(&t, 300));
            return Err(Self::failure(SpacesError::Api { status: r.status, msg }));
        }
        Self::body(&r.body)
    }

    /// spaces.py's `call`: 200, 201, 202 or 204, else an ApiError.
    fn call(&self, method: &str, path: &str, data: Option<&Py>) -> Result<Py, Failure> {
        let body = data.map(|d| dumps(d).into_bytes());
        let r = self.s.raw(method, path, body, Some(&[200, 201, 202, 204])).map_err(Self::failure)?;
        Self::body(&r.body)
    }

    /// Every item of a list endpoint, page by page (50 a page, at most 2000).
    fn paged(&self, path: &str) -> Result<Vec<Py>, Failure> {
        let sep = if path.contains('?') { '&' } else { '?' };
        let (mut items, mut page) = (Vec::new(), 1);
        while items.len() < 2000 {
            let batch = match self.get(&format!("{path}{sep}limit=50&page={page}"))? {
                Py::List(l) => l,
                Py::Obj(o) => o.into_iter().find_map(|(_, v)| if let Py::List(l) = v { Some(l) } else { None }).unwrap_or_default(),
                _ => Vec::new(),
            };
            let n = batch.len();
            items.extend(batch.into_iter().filter(|i| !(self.s.is_github() && i.get("pull_request").is_some_and(Py::truthy))));
            if n < 50 {
                break;
            }
            page += 1;
        }
        Ok(items)
    }
}

// --- kit spaces issue verify -------------------------------------------------------------------

/// `kit spaces issue verify`'s usage line.
pub const VERIFY_USAGE: &str = "usage: kit spaces issue verify [-h] [--repo REPO] [--host HOST] [--json] [--tick] [--timeout SECONDS] number";

/// `kit spaces issue verify N [--tick] [--timeout S] [--json]`: runs, in the current directory,
/// each runnable checkbox under issue N's `### Acceptance` heading; `--tick` ticks the passing
/// ones. Exit 1 when an item fails. `args` are those after `kit spaces`; None when they aren't
/// `issue verify ...` (kit spaces' other commands).
pub fn spaces_verify(args: &[String]) -> Option<i32> {
    let words: Vec<&str> = args.iter().map(String::as_str).filter(|a| !a.starts_with('-')).take(2).collect();
    if words != ["issue", "verify"] {
        return None;
    }
    let (mut repo, mut host, mut json, mut do_tick) = (None, None, false, false);
    let (mut number, mut timeout, mut words_seen) = (None::<i64>, 600u64, 0);
    let mut i = 0;
    let fail = |e: String| -> Option<i32> {
        let Outcome::Exit(code) = crate::help::usage_error("kit spaces issue verify", VERIFY_USAGE, &e);
        Some(code)
    };
    while i < args.len() {
        let arg = args[i].as_str();
        let (flag, inline) = match arg.split_once('=') {
            Some((f, v)) if f.starts_with("--") => (f, Some(v.to_string())),
            _ => (arg, None),
        };
        let take = |i: &mut usize| -> Result<String, String> {
            if let Some(v) = &inline {
                return Ok(v.clone());
            }
            let v = args.get(*i + 1).filter(|v| !v.starts_with('-')).cloned().ok_or_else(|| format!("argument {flag}: expected one argument"))?;
            *i += 1;
            Ok(v)
        };
        let r: Result<(), String> = (|| {
            match flag {
                "-h" | "--help" => return Err(String::new()),
                "--repo" => repo = Some(take(&mut i)?),
                "--host" => host = Some(take(&mut i)?),
                "--json" if inline.is_none() => json = true,
                "--tick" if inline.is_none() => do_tick = true,
                "--timeout" => {
                    let v = take(&mut i)?;
                    timeout = v.parse().map_err(|_| format!("argument --timeout: invalid int value: {}", crate::core::pyrepr(&v)))?;
                }
                _ if !arg.starts_with('-') && words_seen < 2 => words_seen += 1,
                _ if !arg.starts_with('-') && number.is_none() => {
                    number = Some(arg.parse().map_err(|_| format!("argument number: invalid int value: {}", crate::core::pyrepr(arg)))?);
                }
                _ => return Err(format!("unrecognized arguments: {arg}")),
            }
            Ok(())
        })();
        match r {
            Err(e) if e.is_empty() => {
                println!("{VERIFY_USAGE}\n\npositional arguments:\n  number\n\noptions:\n  -h, --help           show this help message and exit\n  --repo REPO          OWNER/NAME (default: from origin)\n  --host HOST          host or base URL (default: from origin)\n  --json               raw JSON output\n  --tick               tick the boxes whose command passed\n  --timeout SECONDS    per command (default 600)");
                return Some(0);
            }
            Err(e) => return fail(e),
            Ok(()) => {}
        }
        i += 1;
    }
    let Some(number) = number else { return fail("the following arguments are required: number".into()) };
    let s = match Spaces::new(repo.as_deref(), host.as_deref()) {
        Ok(s) => s,
        Err(_) => return Some(1),
    };
    let result = (|| -> Result<i32, Failure> {
        let issue = s.get(&s.r(&format!("/issues/{number}")))?;
        let body = issue.get("body").and_then(as_str).unwrap_or_default();
        let cwd = repo::cwd();
        let mut log = |l: &str| {
            if !json {
                println!("{l}");
            }
        };
        let runnable = run_items(&acceptance(&body), &cwd, Duration::from_secs(timeout), &mut log);
        let ticked = tick(&body, &runnable);
        if do_tick && ticked != body {
            s.call("PATCH", &s.r(&format!("/issues/{number}")), Some(&pyobj! { "body" => ticked }))?;
        }
        if json {
            let rows: Vec<Py> = runnable
                .iter()
                .map(|i| pyobj! { "text" => i.text.clone(), "command" => i.command.clone(), "ok" => i.ok, "exit" => i.exit.map(i64::from) })
                .collect();
            println!("{}", crate::core::pyjson::dumps_with(&Py::List(rows), Some(2), false));
        } else if runnable.is_empty() {
            println!("#{number}: no runnable acceptance items (a checkbox under ### Acceptance with a `command`)");
        } else {
            let n = runnable.iter().filter(|i| i.ok).count();
            println!("{n}/{} passed{}", runnable.len(), if do_tick && n > 0 { "; passing boxes ticked" } else { "" });
        }
        Ok(i32::from(!runnable.iter().all(|i| i.ok)))
    })();
    Some(match result {
        Ok(code) => code,
        Err(Failure::Error { message, .. }) => {
            eprintln!("kit spaces: {message}");
            1
        }
        Err(Failure::Exit(code)) => code,
    })
}

/// Label ids, creating repo labels that don't exist yet.
fn ensure_labels(s: &Spaces, names: &[&str]) -> Result<Vec<Py>, Failure> {
    let mut have: Vec<(String, Py)> = Vec::new();
    for l in s.paged(&s.r("/labels"))? {
        if let (Some(n), id) = (l.get("name").and_then(as_str), &s.s.label_ref(&l)) {
            match have.iter_mut().find(|(x, _)| *x == n) {
                Some(slot) => slot.1 = id.clone(),
                None => have.push((n, id.clone())),
            }
        }
    }
    let owner = s.repo.as_deref().unwrap_or("").split('/').next().unwrap_or("").to_string();
    if let Ok(org) = s.paged(&format!("/orgs/{owner}/labels")) {
        for l in org {
            if let (Some(n), id) = (l.get("name").and_then(as_str), &s.s.label_ref(&l)) {
                if !have.iter().any(|(x, _)| *x == n) {
                    have.push((n, id.clone()));
                }
            }
        }
    }
    let mut ids = Vec::new();
    for n in names {
        if let Some((_, id)) = have.iter().find(|(x, _)| x == n) {
            ids.push(id.clone());
            continue;
        }
        let made = s.call(
            "POST",
            &s.r("/labels"),
            Some(&pyobj! { "name" => *n, "color" => if s.s.is_github() { "8a8a8a" } else { "#8a8a8a" }, "description" => "kit land: deferred, never blocking" }),
        )?;
        let id = s.s.label_ref(&made);
        have.push((n.to_string(), id.clone()));
        ids.push(id);
    }
    Ok(ids)
}

/// Get-or-create an open issue by title; its number.
fn file_issue(s: &Spaces, title: &str, body: &str, label: &str, milestone: Option<Py>) -> Result<String, Failure> {
    for i in s.paged(&s.r("/issues?state=open&type=issues"))? {
        if i.get("title").and_then(as_str).as_deref() == Some(title) {
            return Ok(i.get("number").map(py_str).unwrap_or_default());
        }
    }
    let mut data = pyobj! { "title" => title, "body" => body, "labels" => Py::List(ensure_labels(s, &[label])?) };
    if let Some(m) = milestone.filter(|m| m.truthy()) {
        data.set("milestone", m);
    }
    let made = s.call("POST", &s.r("/issues"), Some(&data))?;
    Ok(made.get("number").map(py_str).unwrap_or_default())
}


#[cfg(test)]
mod tests {
    // The cases of kit/tests/test_land.py that load land.py directly (AcceptanceTest,
    // DeferredTest, AgentNumbersTest), plus argument parsing.
    use super::*;

    const BODY: &str = "## Why\n- [ ] not this `false`\n\n### Acceptance\n- [ ] 25 cases pass `cargo nextest run -p x`\n- [x] reviewed by hand\n* [ ] files `a.rs` and `b.rs` build with `true`\n\n### Verification\n- [ ] `nope`\n";

    #[test]
    fn acceptance_items_parse() {
        let items = acceptance(BODY);
        let got: Vec<(bool, Option<&str>)> = items.iter().map(|i| (i.checked, i.command.as_deref())).collect();
        assert_eq!(got, vec![(false, Some("cargo nextest run -p x")), (true, None), (false, Some("true"))]);
        assert_eq!(items[0].text, "25 cases pass `cargo nextest run -p x`");
    }

    #[test]
    fn tick_passing_only() {
        let mut items = acceptance(BODY);
        items[0].ok = false;
        items[2].ok = true;
        let ticked = tick(BODY, &items);
        assert!(ticked.contains("* [x] files `a.rs`"));
        assert!(ticked.contains("- [ ] 25 cases"));
        assert!(ticked.contains("- [ ] `nope`"));
    }

    #[test]
    fn run_items_reports_pass_and_fail() {
        let body = "### Acceptance\n- [ ] ok `true`\n- [ ] bad `exit 3`\n- [ ] slow `sleep 5`\n- [ ] by eye\n";
        let mut log = Vec::new();
        let r = run_items(&acceptance(body), Path::new("/"), Duration::from_millis(300), &mut |l| log.push(l.to_string()));
        assert_eq!(r.iter().map(|i| (i.ok, i.exit)).collect::<Vec<_>>(), vec![(true, Some(0)), (false, Some(3)), (false, None)]);
        assert_eq!(log, vec!["pass  ok `true`", "FAIL  bad `exit 3`  (exit 3)", "FAIL  slow `sleep 5`  (timeout)"]);
    }

    #[test]
    fn deferred_and_issue_key() {
        let dir = std::env::temp_dir().join(format!("kit-deferred-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("d.json");
        std::fs::write(&f, r#"{"deferred": [{"kind": "agent", "what": " x ", "command": "make"}, {"kind": "human", "what": "y", "command": ""}]}"#).unwrap();
        let items = load_deferred(Some(f.to_str().unwrap())).unwrap();
        assert_eq!(items[0], Item { kind: "agent".into(), what: "x".into(), command: Some("make".into()) });
        assert_eq!(items[1].command, None);
        std::fs::write(&f, r#"[{"kind": "later", "what": "x"}]"#).unwrap();
        assert_eq!(
            load_deferred(Some(f.to_str().unwrap())).unwrap_err(),
            "bad deferred item {'kind': 'later', 'what': 'x'}: needs kind (machine|after-engine|agent|human) and what"
        );
        std::fs::write(&f, "").unwrap();
        assert_eq!(load_deferred(Some(f.to_str().unwrap())).unwrap(), vec![]);
        std::fs::write(&f, "3").unwrap();
        assert!(load_deferred(Some(f.to_str().unwrap())).unwrap_err().starts_with("the deferred file must be"));
        let _ = std::fs::remove_dir_all(&dir);
        let issue = pyobj! { "number" => 5, "title" => "M05-027: route it" };
        assert_eq!(issue_key(&issue, 5), "M05-027");
        assert_eq!(issue_key(&pyobj! { "number" => 7, "title" => "no key here" }, 7), "#7");
    }

    #[test]
    fn plan_keys_follow_the_ledger_so_reruns_keep_them() {
        let dir = std::env::temp_dir().join(format!("kit-ledger-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let item = |w: &str| Item { kind: "agent".into(), what: w.into(), command: None };
        let first = ledger_add(&dir, "plan/d.toml", "K-1", 3, &[item("a"), item("b")]);
        assert_eq!(first.len(), 2);
        assert_eq!(ledger_add(&dir, "plan/d.toml", "K-1", 3, &[item("a")]), vec![], "already there");
        let nums = agent_numbers(&dir, "plan/d.toml", "K-1", &[item("c"), item("b")]);
        assert_eq!(nums, vec![("a".into(), 1), ("b".into(), 2), ("c".into(), 3)]);
        let text = std::fs::read_to_string(dir.join("plan/d.toml")).unwrap();
        assert!(text.starts_with("# Deferred work, written by `kit land`"));
        assert!(text.contains("[[K-1]]\nwhat = \"a\"\nkind = \"agent\"\nblocking = false\nissue = 3\ndeferred = \""));
        ledger_add(&dir, "plan/d.toml", "#6", 6, &[Item { kind: "human".into(), what: "sign".into(), command: Some("x".into()) }]);
        let text = std::fs::read_to_string(dir.join("plan/d.toml")).unwrap();
        assert!(text.contains("[[\"#6\"]]\nwhat = \"sign\""));
        assert!(text.trim_end().ends_with("command = \"x\""));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn comments_and_agent_issues() {
        assert_eq!(comment("abc", " s ", &[]), "Landed in abc: s\n\nDeferred: none\n");
        assert_eq!(comment("abc", "s", &["- x".into()]), "Landed in abc: s\n\nDeferred:\n- x\n");
        let i = Item { kind: "agent".into(), what: "w".into(), command: Some("c".into()) };
        assert!(agent_issue(5, "K-1", "abc", "K-1-f1", &i).contains("### Acceptance\n\n- [ ] w `c`\n- [ ] the gate passes"));
    }

    #[test]
    fn arguments() {
        let v = |s: &[&str]| s.iter().map(|x| x.to_string()).collect::<Vec<_>>();
        let a = parse(&v(&["5", "--summary", "done", "--deferred", "-", "--no-gate", "-m", "msg", "--repo=O/R"])).unwrap();
        assert_eq!((a.issue, a.summary.as_str(), a.deferred.as_deref(), a.no_gate), (5, "done", Some("-"), true));
        assert_eq!((a.message.as_deref(), a.repo.as_deref()), (Some("msg"), Some("O/R")));
        assert_eq!(parse(&v(&["5"])).unwrap_err(), "the following arguments are required: --summary");
        assert_eq!(parse(&v(&[])).unwrap_err(), "the following arguments are required: issue, --summary");
        assert_eq!(parse(&v(&["x", "--summary", "s"])).unwrap_err(), "argument issue: invalid int value: 'x'");
        assert_eq!(parse(&v(&["5", "--summary", "s", "--sum", "t"])).unwrap_err(), "unrecognized arguments: --sum t");
        assert_eq!(parse(&v(&["5", "--summary"])).unwrap_err(), "argument --summary: expected one argument");
    }

}
