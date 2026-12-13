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
//! Spaces is reached through `kit spaces api` (ops/spaces.rs's, the Python kit's until ported),
//! so the token, host and transport stay in one place. The epic flow runs in the Python kit.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::core::config::load_or_default;
use crate::core::drivers::{rebasing, resolve_open, unmerged};
use crate::core::integration::{integration, is_epic_flow};
use crate::core::jj;
use crate::core::kit::exe;
use crate::core::pyjson::{self, dumps, loads, repr, Py};
use crate::core::repo::{self, resolve, rev, root_of};
use crate::core::run::{git, run_git, run_git_env, shell, Cmd};
use crate::pyobj;
use crate::ws::merge::{merge, MergeOpts};
use crate::Outcome;

const LAND_PY: &str = include_str!("../../../../../kit/bin/land.py");

/// The deferral kinds, in the order deferred_counts lists them.
pub const KINDS: [&str; 4] = ["machine", "after-engine", "agent", "human"];
/// Kinds that go in the ledger.
pub const LATER: [&str; 3] = ["after-engine", "agent", "human"];
/// How long one acceptance item may run.
pub const VERIFY_TIMEOUT: Duration = Duration::from_secs(600);

/// land.py's docstring.
pub fn usage() -> &'static str {
    let start = LAND_PY.find("\"\"\"").map_or(0, |i| i + 3);
    let len = LAND_PY[start..].find("\"\"\"").unwrap_or(0);
    &LAND_PY[start..start + len]
}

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

/// The arguments argparse would accept, or None for anything it would treat specially (errors,
/// abbreviations, `--`, `-h`): the Python kit runs those, to print argparse's own words.
pub fn parse(argv: &[String]) -> Option<Args> {
    let mut a = Args::default();
    let (mut issue, mut summary) = (None, None);
    let mut i = 0;
    let value = |i: usize| -> Option<String> { argv.get(i + 1).filter(|v| *v == "-" || !v.starts_with('-')).cloned() };
    while i < argv.len() {
        let arg = argv[i].as_str();
        let (flag, inline) = match arg.split_once('=') {
            Some((f, v)) if f.starts_with("--") => (f, Some(v.to_string())),
            _ => (arg, None),
        };
        let take = |i: &mut usize| -> Option<String> {
            match &inline {
                Some(v) => Some(v.clone()),
                None => {
                    let v = value(*i)?;
                    *i += 1;
                    Some(v)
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
            _ if !arg.starts_with('-') && issue.is_none() && !arg.is_empty() && arg.bytes().all(|b| b.is_ascii_digit()) => {
                issue = Some(arg.parse().ok()?);
            }
            _ => return None,
        }
        i += 1;
    }
    a.issue = issue?;
    a.summary = summary?;
    Some(a)
}

pub fn run(_cmd: &str, rest: &[String]) -> Outcome {
    if rest.is_empty() || rest[0] == "-h" || rest[0] == "--help" {
        println!("{}", usage());
        return Outcome::Exit(0);
    }
    let Some(a) = parse(rest) else { return Outcome::Unported };
    let top = git(&repo::cwd(), &["rev-parse", "--show-toplevel"]).map(PathBuf::from);
    if top.as_deref().and_then(root_of).is_some_and(|r| is_epic_flow(&r)) {
        return Outcome::Unported; // kit merge's epic rules are bin/epic.py's
    }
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
    let s = Spaces::new(a.repo.clone(), a.host.clone());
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
        let rc = merge(&top, &opts, &mut std::io::stderr(), &mut std::io::stderr()).unwrap_or(1);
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

// --- Spaces, through `kit spaces api` -----------------------------------------------------

/// The Spaces client: each request is `kit spaces api METHOD PATH [-]` (body on stdin), so the
/// token, host and transport are spaces.py's (ops/spaces.rs's once ported).
struct Spaces {
    repo: Option<String>,
    host: Option<String>,
}

/// What a request gave back.
enum Reply {
    Ok(Option<Py>),
    Status(u16, String),
}

impl Spaces {
    fn new(repo: Option<String>, host: Option<String>) -> Spaces {
        let repo = repo
            .or_else(|| std::env::var("SPACES_REPO").ok().filter(|r| !r.is_empty()))
            .or_else(|| git(&repo::cwd(), &["remote", "get-url", "origin"]).and_then(|u| parse_remote(&u).1));
        Spaces { repo, host }
    }

    /// `/repos/<owner/repo><path>`.
    fn r(&self, path: &str) -> String {
        format!("/repos/{}{path}", self.repo.as_deref().unwrap_or(""))
    }

    fn raw(&self, method: &str, path: &str, data: Option<&Py>) -> Result<Reply, Failure> {
        let mut cmd = Cmd::new(exe()).args(["spaces", "api", method, path]);
        if let Some(r) = &self.repo {
            cmd = cmd.args(["--repo", r]);
        }
        if let Some(h) = &self.host {
            cmd = cmd.args(["--host", h]);
        }
        if let Some(d) = data {
            cmd = cmd.arg("-").input(dumps(d));
        }
        let o = cmd.output();
        if o.ok() {
            let text = o.stdout.trim();
            return Ok(Reply::Ok(if text.is_empty() { None } else { loads(text).ok() }));
        }
        let status = regex::Regex::new(r"kit spaces: \S+ \S+: HTTP (\d+)\s*$").expect("status regex");
        if let Some(c) = status.captures(&o.stderr) {
            let body = loads(o.stdout.trim()).map(|v| dumps(&v)).unwrap_or_else(|_| o.stdout.trim().to_string());
            return Ok(Reply::Status(c[1].parse().unwrap_or(0), body));
        }
        eprint!("{}", o.stderr);
        let words = o.stderr.trim().strip_prefix("kit spaces: ").unwrap_or(o.stderr.trim()).to_string();
        if words.starts_with("no repo") || words.contains("kit secret") {
            return Err(Failure::Exit(o.code));
        }
        Err(Failure::Error { repr: format!("ConnectionError({})", crate::core::pyrepr(&words)), message: words })
    }

    fn api_error(method: &str, path: &str, status: u16, body: &str) -> Failure {
        let message = format!("{method} /api/v1{path}: HTTP {status} {}", trunc(body, 300));
        Failure::Error { repr: format!("ApiError({})", crate::core::pyrepr(&message)), message }
    }

    fn get(&self, path: &str) -> Result<Py, Failure> {
        match self.raw("GET", path, None)? {
            Reply::Ok(v) => Ok(v.unwrap_or(Py::Null)),
            Reply::Status(st, body) => Err(Self::api_error("GET", path, st, &body)),
        }
    }

    fn call(&self, method: &str, path: &str, data: Option<&Py>) -> Result<Py, Failure> {
        match self.raw(method, path, data)? {
            Reply::Ok(v) => Ok(v.unwrap_or(Py::Null)),
            Reply::Status(st, body) => Err(Self::api_error(method, path, st, &body)),
        }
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
            items.extend(batch);
            if n < 50 {
                break;
            }
            page += 1;
        }
        Ok(items)
    }
}

/// Label ids, creating repo labels that don't exist yet.
fn ensure_labels(s: &Spaces, names: &[&str]) -> Result<Vec<Py>, Failure> {
    let mut have: Vec<(String, Py)> = Vec::new();
    for l in s.paged(&s.r("/labels"))? {
        if let (Some(n), Some(id)) = (l.get("name").and_then(as_str), l.get("id")) {
            match have.iter_mut().find(|(x, _)| *x == n) {
                Some(slot) => slot.1 = id.clone(),
                None => have.push((n, id.clone())),
            }
        }
    }
    let owner = s.repo.as_deref().unwrap_or("").split('/').next().unwrap_or("").to_string();
    if let Ok(org) = s.paged(&format!("/orgs/{owner}/labels")) {
        for l in org {
            if let (Some(n), Some(id)) = (l.get("name").and_then(as_str), l.get("id")) {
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
            Some(&pyobj! { "name" => *n, "color" => "#8a8a8a", "description" => "kit land: deferred, never blocking" }),
        )?;
        let id = made.get("id").cloned().unwrap_or(Py::Null);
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

/// (host, "Owner/repo") from a git remote URL (spaces.py's `parse_remote`).
pub fn parse_remote(url: &str) -> (Option<String>, Option<String>) {
    let url = url.trim();
    let tries: [(&str, bool); 3] = [
        (r"^(?:ssh://)?(?:[^@/]+@)?([^/:]+)(?::\d+)?/(.+?)(?:\.git)?/?$", url.starts_with("ssh://")),
        (r"^https?://(?:[^@/]+@)?([^/]+)/(.+?)(?:\.git)?/?$", true),
        // scp-like; the Python's (?!\d+/) lookahead is checked by hand.
        (r"^(?:[^@/]+@)?([^/:]+):(.+?)(?:\.git)?/?$", true),
    ];
    for (k, (pat, on)) in tries.iter().enumerate() {
        if !on {
            continue;
        }
        let Some(c) = regex::Regex::new(pat).ok().and_then(|re| re.captures(url)) else { continue };
        if k == 2 {
            let rest = &c[2];
            let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
            if digits > 0 && rest.as_bytes().get(digits) == Some(&b'/') {
                continue;
            }
        }
        let path = c[2].trim_matches('/').to_string();
        let parts: Vec<&str> = path.split('/').collect();
        let repo = (parts.len() >= 2).then(|| parts[parts.len() - 2..].join("/"));
        return (Some(c[1].to_string()), repo);
    }
    (None, None)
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
        assert!(parse(&v(&["5"])).is_none(), "--summary is required");
        assert!(parse(&v(&["x", "--summary", "s"])).is_none(), "issue is an int");
        assert!(parse(&v(&["5", "--summary", "s", "--sum", "t"])).is_none(), "abbreviations: argparse's");
        assert!(parse(&v(&["5", "--summary"])).is_none());
    }

    #[test]
    fn remotes() {
        assert_eq!(parse_remote("git@spaces.example:Owner/repo.git"), (Some("spaces.example".into()), Some("Owner/repo".into())));
        assert_eq!(parse_remote("https://h.example/O/R"), (Some("h.example".into()), Some("O/R".into())));
        assert_eq!(parse_remote("ssh://git@h:2222/O/R.git"), (Some("h".into()), Some("O/R".into())));
        assert_eq!(parse_remote("/local/path"), (None, None));
    }
}
