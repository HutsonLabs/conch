//! `kit hook guard`: PreToolUse: deny or rewrite tool calls.
//!
//! Python: kit/bin/kit:hook_guard -> kit/bin/hygiene.py:guard_hook, guard (and rewrite.py, here
//! hooks/rewrite.rs). The deny texts are hygiene.py's, byte for byte: agents and tests match on them.
//!
//! Denied: a build/test while the disk is low or too many builds run; git worktrees outside
//! <repo>/.worktrees; a local `git clone` as a second checkout; deleting a branch whose work is
//! nowhere else; the main checkout moved off its home branch; writes outside the repo (Edit/Write/
//! NotebookEdit paths, Bash redirects, tee, mkdir/touch, cp/mv/ln/install/rsync destinations,
//! curl -o / wget -O, mktemp), with a pointer to <checkout>/.scratch/; the parent session (no
//! agent_id) entering a worktree (EnterWorktree, `cd`); with site_from_main, the local site run from
//! a worktree; and in a jj repo, git writes and jj commands that open an editor or TUI or that only
//! kit may run. Otherwise the Bash command may be rewritten (rewrite.rs). A write to /tmp or $TMPDIR
//! is moved to <checkout>/.scratch/tmp/ rather than denied, when the whole call can be (redirect.rs).
//!
//! `kit hook guard --explain` takes the same JSON and says what the hook decides as data, and
//! `--rules` lists the git-in-a-jj-repo rules (explain.rs): Conch's conch-kit-guard mod shows them,
//! so the rules live here alone.
//!
//! Hook I/O: the tool call's JSON on stdin; on stdout nothing (allow), or `json.dumps` of the deny or
//! the rewrite. Errors are hygiene's: unreadable JSON exits 1 (kit reads stdin before its handler);
//! anything after that prints `kit hook guard: ...` to stderr and exits 0.

mod explain;
pub mod json;
pub mod kit;
pub mod py;
mod redirect;

use std::sync::LazyLock;

use regex::Regex;

use self::json::Value;
use self::kit::{Config, R};
use crate::Outcome;

pub fn run(_cmd: &str, args: &[String]) -> Outcome {
    use std::io::{Read, Write};
    if args.iter().any(|a| a == "--rules") {
        crate::core::sys::println(&json::dumps(&explain::rules()));
        return Outcome::Exit(0);
    }
    let mut buf = Vec::new();
    if let Err(e) = std::io::stdin().read_to_end(&mut buf) {
        eprintln!("kit hook guard: {e}");
        return Outcome::Exit(1);
    }
    let Ok(text) = String::from_utf8(buf) else {
        eprintln!("kit hook guard: UnicodeDecodeError: stdin is not UTF-8");
        return Outcome::Exit(1);
    };
    let data = match json::loads(if text.is_empty() { "{}" } else { &text }) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("kit hook guard: {e}");
            return Outcome::Exit(1);
        }
    };
    if args.iter().any(|a| a == "--explain") {
        return match explain::explain(&data, &Ctx::default()) {
            Ok(v) => {
                crate::core::sys::println(&json::dumps(&v));
                Outcome::Exit(0)
            }
            Err(e) => {
                eprintln!("kit hook guard: {e}");
                Outcome::Exit(1)
            }
        };
    }
    match hook(&data, &Ctx::default()) {
        Ok(Some(out)) => {
            let mut stdout = std::io::stdout().lock();
            let _ = writeln!(stdout, "{}", json::dumps(&out));
            let _ = stdout.flush();
        }
        Ok(None) => {}
        Err(e) => eprintln!("kit hook guard: {e}"),
    }
    Outcome::Exit(0)
}

/// What hygiene.py's guard takes from outside besides the hook input: tests pin them.
#[derive(Default)]
pub struct Ctx {
    /// `ps -Ao pid=,ppid=,args=` output (None: run ps).
    pub ps_out: Option<String>,
    /// Free GB at the cwd (None: statvfs).
    pub free: Option<f64>,
    /// Don't start `kit reap --disk` on a low-disk deny.
    pub no_reap: bool,
}

/// The decision, and the call it is about: with its /tmp paths moved into .scratch/tmp
/// (redirect.rs) when the guard allows that, else as it came.
fn decide(data: &Value, ctx: &Ctx) -> R<(Option<Value>, Option<redirect::Moved>)> {
    if let Some(moved) = redirect::redirect(data)? {
        if guard(&moved.data, ctx)?.is_none() {
            return Ok((None, Some(moved)));
        }
    }
    Ok((guard(data, ctx)?, None))
}

/// `guard_hook`: the deny, else the rewrite, else None.
pub fn hook(data: &Value, ctx: &Ctx) -> R<Option<Value>> {
    match decide(data, ctx)? {
        (Some(d), _) => Ok(Some(d)),
        (None, None) => super::rewrite::rewrite(data),
        (None, Some(moved)) => {
            moved.make_dir();
            redirect::output(&moved, super::rewrite::rewrite(&moved.data)?).map(Some)
        }
    }
}

// ---------- patterns ----------

const HEAVY_BODY: &str = r"(?x:
    cargo\s+(?:\+\S+\s+)?(?:build|b|test|t|nextest|check|c|clippy|bench|llvm-cov|xtask|tauri|doc|install)\b
  | xcodebuild\b | swift\s+(?:build|test)\b
  | (?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|e2e|check)\b
  | (?:bunx|npx|pnpx)\s+(?:vitest|playwright|jest)\b | vitest\b | playwright\s+test\b | jest\b
  | docker\s+(?:build|buildx\s+build|compose\s+(?:\S+\s+)*build)\b
  | go\s+(?:build|test)\b | gradlew?\s | mvnw?\s
  | \S*check\.sh\b)";

fn re(cell: &'static LazyLock<Regex>) -> &'static Regex {
    cell
}

/// A command about to run (argv[0] is a basename) that compiles or runs a test suite.
static HEAVY: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("^{HEAVY_BODY}")).unwrap());
/// The same anywhere in a running process's args.
static HEAVY_ANY: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"(?:^|[\s/]){HEAVY_BODY}")).unwrap());
/// Running-process args that look heavy but are long-lived or editor-driven.
static NOT_A_BUILD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"--message-format[= ]json|xcodebuild\s+-(?:runFirstLaunch|checkFirstLaunchStatus|version|showsdks|list)\b|\bcargo[- ]watch\b|--watch\b|\bvitest\s+watch\b|\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve)\b|rust-analyzer",
    )
    .unwrap()
});
/// hygiene.SITE but its `vite(?!\s+(?:build|optimize))` branch (no lookahead here): SITE_VITE.
static SITE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?x)^(?:
    (?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve|preview)(?::\S+)?(?:\s|$)
  | (?:bun|node|deno|tsx)\s+(?:\S+\s+)*?\S*serve\.[cm]?[jt]s(?:\s|$)
  | (?:(?:npx|bunx|pnpx|yarn)\s+)?(?:wrangler\s+(?:pages\s+)?dev
      |next\s+(?:dev|start)|astro\s+(?:dev|preview)|http-server|serve(?:\s|$)|live-server)
  | python3?\s+-m\s+http\.server | php\s+-S\b | (?:bin/)?rails\s+s(?:erver)?(?:\s|$)
  )",
    )
    .unwrap()
});
static SITE_VITE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:(?:npx|bunx|pnpx|yarn)\s+)?vite").unwrap());
static VITE_NOT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s+(?:build|optimize)").unwrap());
static HEREDOC: LazyLock<Regex> = LazyLock::new(|| {
    // <<(-?)\s*(['"]?)([\w.-]+)\2 without the backreference
    Regex::new(r#"<<(-?)\s*(?:'([\w.-]+)'|"([\w.-]+)"|([\w.-]+))"#).unwrap()
});
static BRANCH_D: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^-[a-zA-Z]*D[a-zA-Z]*$").unwrap());

/// `SITE.match(line)`: the local site (a dev or static server).
pub fn is_site(line: &str) -> bool {
    if re(&SITE).is_match(line) {
        return true;
    }
    match re(&SITE_VITE).find(line) {
        Some(m) => {
            let after = &line[m.end()..];
            !re(&VITE_NOT).is_match(after) && (after.is_empty() || after.starts_with(char::is_whitespace))
        }
        None => false,
    }
}

const SHELLS: &[&str] = &["sh", "bash", "zsh", "fish", "dash"];
const WRAPPERS: &[&str] = &["env", "time", "nice", "nohup", "caffeinate", "command", "exec", "sudo", "setsid"];
const EDIT_TOOLS: &[&str] = &["Write", "Edit", "MultiEdit", "NotebookEdit"];

// ---------- commands ----------

/// `re.match(r"^\w+=", w)`: a VAR=x prefix.
fn is_assignment(w: &str) -> bool {
    let n = w.chars().take_while(|c| c.is_alphanumeric() || *c == '_').count();
    n > 0 && w.chars().nth(n) == Some('=')
}

/// A word as the shell reads it (quotes removed); the word itself if it doesn't parse.
pub fn unquote(word: &str) -> String {
    py::split(word).map(|w| w.concat()).unwrap_or_else(|_| word.to_string())
}

/// hygiene.commands: (directory, argv) for each simple command. Follows `cd`, peels VAR=x prefixes,
/// wrappers (env, nohup, timeout N, ...) and `sh -c '...'`; heredoc bodies are data. Each
/// `cd`/`pushd` target goes to cds. punct ";&|()<>" also splits unquoted redirects into their own
/// tokens; posix=false keeps quotes on the words.
pub fn commands(
    text: &str,
    here: &str,
    depth: u32,
    mut cds: Option<&mut Vec<String>>,
    punct: &str,
    posix: bool,
) -> Vec<(String, Vec<String>)> {
    let mut here = here.to_string();
    let mut out = Vec::new();
    let mut ends: Vec<(bool, String)> = Vec::new();
    for line in py::splitlines(text) {
        if let Some((dash, end)) = ends.first() {
            let done = if *dash { line.trim_start_matches('\t') == end } else { line == end };
            if done {
                ends.remove(0);
            }
            continue;
        }
        ends = re(&HEREDOC)
            .captures_iter(line)
            .map(|c| {
                let word = c.get(2).or(c.get(3)).or(c.get(4)).unwrap().as_str();
                (&c[1] == "-", word.to_string())
            })
            .collect();
        let Ok(toks) = py::shlex(line, posix, punct, true) else { continue };
        let mut segs: Vec<Vec<String>> = Vec::new();
        let mut cur: Vec<String> = Vec::new();
        for t in toks {
            if !t.is_empty() && t.chars().all(|c| ";&|()".contains(c)) {
                if !cur.is_empty() {
                    segs.push(std::mem::take(&mut cur));
                }
            } else {
                cur.push(t);
            }
        }
        if !cur.is_empty() {
            segs.push(cur);
        }
        for seg in segs {
            let mut seg: &[String] = &seg;
            while let Some(w) = seg.first() {
                if is_assignment(w) {
                    seg = &seg[1..];
                } else if WRAPPERS.contains(&w.as_str()) || py::basename(w) == "timeout" {
                    let timed = py::basename(w) == "timeout";
                    seg = &seg[1..];
                    while seg.first().is_some_and(|a| a.starts_with('-')) {
                        seg = &seg[1..];
                    }
                    if timed && !seg.is_empty() {
                        seg = &seg[1..]; // the duration
                    }
                } else {
                    break;
                }
            }
            let Some(first) = seg.first() else { continue };
            if first == "cd" || first == "pushd" {
                if let Some(target) = seg.get(1) {
                    let t = if posix { target.clone() } else { unquote(target) };
                    here = py::normpath(&py::join(&here, &py::expanduser(&t)));
                    if let Some(c) = cds.as_deref_mut() {
                        c.push(here.clone());
                    }
                }
                continue;
            }
            if ["bash", "sh", "zsh"].contains(&py::basename(first)) && seg[1..].iter().any(|a| a == "-c") && depth < 3 {
                let i = seg.iter().position(|a| a == "-c").unwrap();
                if let Some(body) = seg.get(i + 1) {
                    let body = if posix { body.clone() } else { unquote(body) };
                    out.extend(commands(&body, &here, depth + 1, cds.as_deref_mut(), punct, posix));
                }
                continue;
            }
            let mut argv = vec![py::basename(first).to_string()];
            argv.extend(seg[1..].iter().cloned());
            out.push((here.clone(), argv));
        }
    }
    out
}

/// `commands(text, here)` with hygiene's defaults (POSIX words, `;&|()` separators).
pub fn simple_commands(text: &str, here: &str, cds: Option<&mut Vec<String>>) -> Vec<(String, Vec<String>)> {
    commands(text, here, 0, cds, ";&|()", true)
}

/// Where a quote opened on `line` is still open at its end, and which.
fn open_quote(line: &str) -> Option<(usize, char)> {
    let mut open: Option<(usize, char)> = None;
    let mut escaped = false;
    for (i, c) in line.char_indices() {
        if escaped {
            escaped = false;
        } else if c == '\\' && !matches!(open, Some((_, '\''))) {
            escaped = true;
        } else if let Some((_, q)) = open {
            if c == q {
                open = None;
            }
        } else if c == '\'' || c == '"' {
            open = Some((i, c));
        }
    }
    open
}

/// `text` with each line whose quote closes on a later one cut at that quote, and the lines up to
/// the one that closes it dropped; None when no line is like that. [`commands`] reads line by line
/// and skips such a line, so a commit whose message is a `"$(cat <<'EOF'` would go unseen.
fn cut_open_quotes(text: &str) -> Option<String> {
    let mut out: Vec<&str> = Vec::new();
    let mut ends: Vec<(bool, String)> = Vec::new();
    let mut inside: Option<char> = None;
    let mut found = false;
    for line in py::splitlines(text) {
        if let Some((dash, end)) = ends.first() {
            if (if *dash { line.trim_start_matches('\t') } else { line }) == end {
                ends.remove(0);
            }
            continue;
        }
        if let Some(q) = inside {
            if open_quote(&format!("{q}{line}")).is_none_or(|(at, _)| at > 0) {
                inside = None;
            }
            continue;
        }
        ends = re(&HEREDOC)
            .captures_iter(line)
            .map(|c| (&c[1] == "-", c.get(2).or(c.get(3)).or(c.get(4)).unwrap().as_str().to_string()))
            .collect();
        match open_quote(line).filter(|_| py::shlex(line, true, ";&|()", true).is_err()) {
            Some((at, q)) => {
                out.push(&line[..at]);
                inside = Some(q);
                found = true;
            }
            None => out.push(line),
        }
    }
    found.then(|| out.join("\n"))
}

/// `line` up to a comment (a `#` that starts a word outside quotes), whose apostrophes open nothing.
fn before_comment(line: &str) -> &str {
    line.match_indices('#')
        .find(|(i, _)| (*i == 0 || line[..*i].ends_with([' ', '\t', ';'])) && open_quote(&line[..*i]).is_none())
        .map_or(line, |(i, _)| &line[..i])
}

/// `text` with the lines of a quote that closes on a later one joined by spaces, so [`commands`],
/// which reads line by line, sees one word and not commands in it. Heredoc bodies stay as they are.
fn join_quoted_lines(text: &str) -> String {
    let lines = py::splitlines(text);
    let mut out: Vec<String> = Vec::new();
    let mut ends: Vec<(bool, String)> = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        i += 1;
        if let Some((dash, end)) = ends.first() {
            if (if *dash { line.trim_start_matches('\t') } else { line }) == end {
                ends.remove(0);
            }
            out.push(line.to_string());
            continue;
        }
        ends = re(&HEREDOC)
            .captures_iter(line)
            .map(|c| (&c[1] == "-", c.get(2).or(c.get(3)).or(c.get(4)).unwrap().as_str().to_string()))
            .collect();
        let mut whole = line.to_string();
        if ends.is_empty() && open_quote(before_comment(line)).is_some() {
            let mut j = i;
            while j < lines.len() && open_quote(&whole).is_some() {
                whole.push(' ');
                whole.push_str(lines[j]);
                j += 1;
            }
            if open_quote(&whole).is_none() {
                i = j;
            } else {
                whole = line.to_string(); // never closes: nothing to join
            }
        }
        out.push(whole);
    }
    out.join("\n")
}

// ---------- writes ----------

/// (argv without redirects, [redirect targets]).
fn split_redirects(argv: &[String]) -> (Vec<String>, Vec<String>) {
    let (mut args, mut targets) = (Vec::<String>::new(), Vec::new());
    let mut i = 0;
    while i < argv.len() {
        let t = &argv[i];
        if !t.is_empty() && t.chars().all(|c| "<>&|".contains(c)) && (t.contains('<') || t.contains('>')) {
            if ["&>", "&>>", ">", ">>", ">|", ">>|"].contains(&t.as_str()) && i + 1 < argv.len() {
                targets.push(argv[i + 1].clone());
            }
            if args.last().is_some_and(|a| py::isdigit(a)) {
                args.pop();
            }
            i += 2;
            continue;
        }
        args.push(t.clone());
        i += 1;
    }
    (args, targets)
}

/// Values of `-o X`, `--output X` and `--output=X` style flags.
fn flag_value(args: &[String], names: &[&str]) -> Vec<String> {
    let mut out = Vec::new();
    for (i, a) in args.iter().enumerate() {
        for n in names {
            if a == n && i + 1 < args.len() {
                out.push(args[i + 1].clone());
            } else if n.starts_with("--") && a.starts_with(&format!("{n}=")) {
                out.push(a[n.len() + 1..].to_string());
            }
        }
    }
    out
}

/// (directory, path) for each place a Bash command writes a file.
fn write_targets(cmd: &str, cwd: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for (here, argv) in commands(&join_quoted_lines(cmd), cwd, 0, None, ";&|()<>", false) {
        let (args, targets) = split_redirects(&argv);
        let args: Vec<String> = args.iter().map(|a| unquote(a)).collect();
        out.extend(targets.iter().map(|t| (here.clone(), unquote(t))));
        let Some((name, rest)) = args.split_first() else { continue };
        let mut plain: Vec<String> = rest.iter().filter(|a| !a.starts_with('-')).cloned().collect();
        match name.as_str() {
            "tee" | "mkdir" | "touch" => {
                if name == "mkdir" {
                    let modes = flag_value(rest, &["-m", "--mode"]);
                    plain.retain(|a| !modes.contains(a));
                }
                out.extend(plain.into_iter().map(|a| (here.clone(), a)));
            }
            "cp" | "mv" | "ln" | "install" | "rsync" => {
                let t = flag_value(rest, &["-t", "--target-directory"]);
                if !t.is_empty() {
                    out.extend(t.into_iter().map(|a| (here.clone(), a)));
                } else if plain.len() >= 2 {
                    out.push((here.clone(), plain.last().unwrap().clone()));
                }
            }
            "curl" | "wget" => {
                let names: &[&str] = if name == "curl" {
                    &["-o", "--output"]
                } else {
                    &["-O", "--output-document", "-P", "--directory-prefix"]
                };
                out.extend(flag_value(rest, names).into_iter().map(|a| (here.clone(), a)));
            }
            "mktemp" => {
                let d = flag_value(rest, &["-p", "--tmpdir"]);
                let template = plain.iter().find(|a| a.contains('/') && d.is_empty());
                if let Some(t) = template {
                    out.push((here.clone(), t.clone()));
                } else if d.is_empty() {
                    out.push((here.clone(), "$TMPDIR".into()));
                } else {
                    out.extend(d.into_iter().map(|a| (here.clone(), a)));
                }
            }
            _ => {}
        }
    }
    out
}

/// hygiene.home(): $HOME, else the user's home.
fn hygiene_home() -> String {
    match std::env::var("HOME") {
        Ok(h) if !h.is_empty() => h,
        _ => py::expanduser("~"),
    }
}

/// hygiene.expand(p), as a path string.
fn expand(p: &str) -> String {
    if p == "~" {
        return hygiene_home();
    }
    match p.strip_prefix("~/") {
        Some(rest) => py::join(&hygiene_home(), rest),
        None if p.is_empty() => ".".into(),
        None => p.to_string(),
    }
}

/// `$CLAUDE_JOB_DIR/…` or `${CLAUDE_JOB_DIR}/…` with the variable filled in from the environment:
/// Some(the path), None when the path doesn't start with the variable, or Some(the path as written)
/// when the variable is unset or empty (nothing to resolve it to, so it stays outside).
fn with_job_dir(path: &str) -> Option<String> {
    for v in ["${CLAUDE_JOB_DIR}", "$CLAUDE_JOB_DIR"] {
        let Some(rest) = path.strip_prefix(v) else { continue };
        if !(rest.is_empty() || rest.starts_with('/')) {
            continue;
        }
        return Some(match std::env::var("CLAUDE_JOB_DIR").ok().filter(|d| !d.is_empty()) {
            Some(dir) => format!("{}{rest}", dir.trim_end_matches('/')),
            None => path.to_string(),
        });
    }
    None
}

/// The resolved path when writing it would land outside the repo (and the allowed places).
/// `$TMPDIR` and `/tmp` are always outside; `$CLAUDE_JOB_DIR` is the job's own dir (under
/// ~/.claude, an allowed place) once the variable is filled in, and outside while it isn't set.
fn outside_repo(path: &str, here: &str, repo: &str, cfg: &Config) -> R<Option<String>> {
    if ["$TMPDIR", "${TMPDIR}"].iter().any(|v| path.starts_with(v)) {
        return Ok(Some(path.to_string()));
    }
    let job = with_job_dir(path);
    let path = job.as_deref().unwrap_or(path);
    if path.starts_with("$CLAUDE_JOB_DIR") || path.starts_with("${CLAUDE_JOB_DIR}") {
        return Ok(Some(path.to_string()));
    }
    if path.is_empty() || path == "-" || path.contains('$') || path.contains('`') {
        return Ok(None);
    }
    let p = py::realpath(&py::join(here, &py::expanduser(path)));
    let mut ok = vec![repo.to_string(), "/dev".into(), expand("~/.claude"), expand("~/.config/devkit")];
    ok.extend(cfg.outside_ok()?.iter().map(|x| expand(x)));
    for a in ok {
        let a = py::realpath(&a);
        if p == a || p.starts_with(&format!("{}/", a.trim_end_matches('/'))) {
            return Ok(None);
        }
    }
    Ok(Some(p))
}

/// <top>/.scratch, gitignored by its own .gitignore.
fn scratch_dir(top: &str) -> String {
    let d = format!("{top}/.scratch");
    if std::fs::create_dir(&d).is_ok() || py::isdir(&d) {
        let gi = format!("{d}/.gitignore");
        if !std::path::Path::new(&gi).exists() {
            let _ = std::fs::write(&gi, "*\n");
        }
    }
    d
}

/// A string field of a dict (`d.get(key) or ""`); Err when it is something else.
fn str_or_empty<'a>(d: &'a Value, key: &str) -> R<&'a str> {
    match d.get(key)? {
        Some(v) if v.truthy() => v.as_str().ok_or_else(|| format!("TypeError: {key} is a {}", v.type_name())),
        _ => Ok(""),
    }
}

/// `data.get("tool_input") or {}`.
fn tool_input(data: &Value) -> R<Value> {
    Ok(match data.get("tool_input")? {
        Some(v) if v.truthy() => v.clone(),
        _ => Value::Obj(Vec::new()),
    })
}

fn tool_name(data: &Value) -> R<Option<&str>> {
    Ok(data.get("tool_name")?.and_then(Value::as_str))
}

fn writes_check(data: &Value, cwd: &str, cfg: &Config) -> R<Option<Value>> {
    let Some(top) = (if py::isdir(cwd) { kit::toplevel(cwd) } else { None }) else { return Ok(None) };
    let repo = py::realpath(&kit::root_of(&top)?);
    let tin = tool_input(data)?;
    let cands = if tool_name(data)?.is_some_and(|t| EDIT_TOOLS.contains(&t)) {
        let p = match str_or_empty(&tin, "file_path")? {
            "" => str_or_empty(&tin, "notebook_path")?,
            p => p,
        };
        vec![(cwd.to_string(), p.to_string())]
    } else {
        write_targets(str_or_empty(&tin, "command")?, cwd)
    };
    for (here, path) in cands {
        if let Some(bad) = outside_repo(&path, &here, &repo, cfg)? {
            return Ok(Some(deny(&format!(
                "Keep files in the repo: {bad} is outside {repo}. Put scratch files, logs and temp \
                 output in {}/ (gitignored), not /tmp or $TMPDIR (a $CLAUDE_JOB_DIR under ~/.claude is fine); \
                 `mktemp -p {top}/.scratch`. Other allowed places: ~/.claude, ~/.config/devkit, \
                 and outside_ok in ~/.config/devkit/hygiene.toml.",
                scratch_dir(&top)
            ))));
        }
    }
    Ok(None)
}

pub fn deny(msg: &str) -> Value {
    Value::Obj(vec![(
        "hookSpecificOutput".into(),
        Value::Obj(vec![
            ("hookEventName".into(), Value::Str("PreToolUse".into())),
            ("permissionDecision".into(), Value::Str("deny".into())),
            ("permissionDecisionReason".into(), Value::Str(msg.into())),
        ]),
    )])
}

// ---------- build gate ----------

fn free_gb(path: &str) -> f64 {
    let mut p = if path.is_empty() { ".".to_string() } else { path.to_string() };
    while !py::exists(&p) {
        let up = py::dirname(&p);
        if up == p || up.is_empty() {
            p = ".".into();
            break;
        }
        p = up;
    }
    let Ok(c) = std::ffi::CString::new(p) else { return f64::INFINITY };
    // SAFETY: statvfs writes into the zeroed struct we own.
    unsafe {
        let mut st: libc::statvfs = std::mem::zeroed();
        if libc::statvfs(c.as_ptr(), &mut st) != 0 {
            return f64::INFINITY;
        }
        (st.f_bavail as f64) * (st.f_frsize as f64) / (1u64 << 30) as f64
    }
}

/// Top-level heavy commands running now (a build's own child builds don't count twice), not ours.
pub fn running_builds(ps_out: Option<&str>) -> Vec<(u32, String)> {
    let owned;
    let ps_out = match ps_out {
        Some(s) => s,
        None => {
            let Ok(o) = std::process::Command::new("ps")
                .args(["-Ao", "pid=,ppid=,args="])
                .stdin(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .output()
            else {
                return Vec::new();
            };
            owned = String::from_utf8_lossy(&o.stdout).into_owned();
            &owned
        }
    };
    let mut order: Vec<u32> = Vec::new();
    let mut procs: std::collections::HashMap<u32, (u32, String)> = std::collections::HashMap::new();
    for line in ps_out.lines() {
        let mut it = line.split_whitespace();
        let (Some(pid), Some(ppid)) = (it.next(), it.next()) else { continue };
        let rest = line.trim_start();
        let rest = rest[rest.find(pid).unwrap() + pid.len()..].trim_start();
        let rest = rest[ppid.len()..].trim_start();
        if rest.is_empty() || !py::isdigit(pid) || !py::isdigit(ppid) {
            continue;
        }
        let (Ok(pid), Ok(ppid)) = (pid.parse::<u32>(), ppid.parse::<u32>()) else { continue };
        if procs.insert(pid, (ppid, rest.to_string())).is_none() {
            order.push(pid);
        }
    }
    let mut mine = std::collections::HashSet::new();
    let mut p = std::process::id();
    while procs.contains_key(&p) && !mine.contains(&p) {
        mine.insert(p);
        p = procs[&p].0;
    }
    let heavy = |pid: u32| -> bool {
        let a = &procs[&pid].1;
        if mine.contains(&pid) || re(&NOT_A_BUILD).is_match(a) {
            return false;
        }
        let (argv0, rest) = a.split_once(' ').unwrap_or((a, ""));
        let name = py::basename(argv0);
        if SHELLS.contains(&name) {
            return false;
        }
        if re(&HEAVY).is_match(&format!("{name} {rest}")) {
            return true;
        }
        ["node", "bun", "deno"].contains(&name)
            && re(&HEAVY_ANY).is_match(&rest.split_whitespace().take(2).collect::<Vec<_>>().join(" "))
    };
    let mut roots = Vec::new();
    for &pid in &order {
        if !heavy(pid) {
            continue;
        }
        let mut q = procs[&pid].0;
        let mut seen = std::collections::HashSet::new();
        let mut nested = false;
        while procs.contains_key(&q) && !seen.contains(&q) {
            seen.insert(q);
            if heavy(q) {
                nested = true;
                break;
            }
            q = procs[&q].0;
        }
        if !nested {
            roots.push(pid);
        }
    }
    roots.into_iter().map(|pid| (pid, procs[&pid].1.clone())).collect()
}

/// `kit reap --disk`, detached, as hygiene starts it.
fn start_reap() {
    use std::os::unix::process::CommandExt;
    let Ok(exe) = std::env::current_exe() else { return };
    let mut cmd = std::process::Command::new(exe);
    cmd.args(["reap", "--disk"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    // SAFETY: setsid is async-signal-safe.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let _ = cmd.spawn();
}

fn build_gate(cmds: &[(String, Vec<String>)], cwd: &str, cfg: &Config, ctx: &Ctx) -> R<Option<Value>> {
    let heavy: Vec<String> = cmds
        .iter()
        .map(|(_, a)| a.join(" "))
        .filter(|l| re(&HEAVY).is_match(l))
        .collect();
    if heavy.is_empty() {
        return Ok(None);
    }
    let need = cfg.build_min_free_gb()?;
    let free = ctx.free.unwrap_or_else(|| free_gb(cwd));
    if free < need {
        if !ctx.no_reap {
            start_reap();
        }
        return Ok(Some(deny(&format!(
            "Only {free:.0} GB free; build/test commands need {need:.0} GB on this machine. A cleanup \
             (`kit reap --disk`) has started. Wait a few minutes (`sleep 300`) and retry; if space doesn't \
             come back, stop and tell the user. Don't delete files outside this repo to make room."
        ))));
    }
    if heavy.iter().all(|c| re(&NOT_A_BUILD).is_match(c)) {
        return Ok(None);
    }
    let limit = cfg.max_heavy_builds()?;
    let runs = running_builds(ctx.ps_out.as_deref());
    if runs.len() as i64 >= limit {
        let show: Vec<String> = runs
            .iter()
            .take(5)
            .map(|(pid, a)| format!("{pid}: {}", a.chars().take(90).collect::<String>()))
            .collect();
        return Ok(Some(deny(&format!(
            "{} build/test runs are already going on this machine (limit {limit}): {}. \
             Running more at once is what fills the disk. Wait for them (`sleep 120`) and retry, or run \
             a narrower test.",
            runs.len(),
            show.join("; ")
        ))));
    }
    Ok(None)
}

// ---------- git ----------

/// (directory, subcommand, rest) for a git argv, following -C.
fn git_args(argv: &[String], here: &str) -> (String, Option<String>, Vec<String>) {
    let mut a = &argv[1..];
    let mut d = here.to_string();
    while a.first().is_some_and(|x| x.starts_with('-')) {
        if a[0] == "-C" && a.len() > 1 {
            d = py::normpath(&py::join(&d, &py::expanduser(&a[1])));
            a = &a[2..];
        } else if ["-c", "--git-dir", "--work-tree"].contains(&a[0].as_str()) {
            a = &a[2.min(a.len())..];
        } else {
            a = &a[1..];
        }
    }
    match a.split_first() {
        Some((s, rest)) => (d, Some(s.clone()), rest.to_vec()),
        None => (d, None, Vec::new()),
    }
}

fn subagent_hint(root: &str, target: &str) -> String {
    format!(
        "Stay in the main checkout ({root}) on {target}. Work that needs a worktree goes to a subagent \
         with worktree isolation (Agent tool, isolation: \"worktree\"); it commits and lands it with \
         `kit merge`."
    )
}

/// The parent session (hook input without agent_id) never moves into a git worktree. It may
/// EnterWorktree a jj repo's workspace (see below), but it never cds into any worktree.
fn parent_hop(data: &Value, cwd: &str, cds: &[String]) -> R<Option<Value>> {
    if data.get("agent_id")?.is_some_and(Value::truthy) {
        return Ok(None);
    }
    let start = if py::isdir(cwd) { kit::toplevel(cwd) } else { None };
    if tool_name(data)? == Some("EnterWorktree") {
        let Some(start) = start else { return Ok(None) };
        let root = kit::root_of(&start)?;
        // A jj repo's worktree is a jj workspace (the WorktreeCreate hook makes it): its @ is
        // isolated and the trunk is checked out nowhere, so the parent may enter it.
        if py::isdir(&py::join(&root, ".jj")) {
            return Ok(None);
        }
        return Ok(Some(deny(&format!(
            "Don't EnterWorktree from the main session. {}",
            subagent_hint(&root, &kit::home_branch(&root)?)
        ))));
    }
    for t in cds {
        let Some(top) = (if py::isdir(t) { kit::toplevel(t) } else { None }) else { continue };
        if Some(&top) != start.as_ref() && top != kit::root_of(&top)? {
            let root = kit::root_of(&top)?;
            return Ok(Some(deny(&format!(
                "Don't cd into the worktree {top}; the main session stays put. Inspect it with \
                 `git -C {top} ...` or absolute paths. {}",
                subagent_hint(&root, &kit::home_branch(&root)?)
            ))));
        }
    }
    Ok(None)
}

/// hygiene.guard: the hook's decision (a deny) or None.
pub fn guard(data: &Value, ctx: &Ctx) -> R<Option<Value>> {
    let tin = tool_input(data)?;
    let cmd = tin.get("command")?.filter(|v| v.truthy());
    let cwd = match data.get("cwd")? {
        Some(v) if v.truthy() => v.as_str().ok_or("TypeError: cwd is not a string")?.to_string(),
        _ => py::cwd(),
    };
    let tool = tool_name(data)?;
    if tool == Some("EnterWorktree") {
        return parent_hop(data, &cwd, &[]);
    }
    if tool.is_some_and(|t| EDIT_TOOLS.contains(&t)) {
        return writes_check(data, &cwd, &Config::load()?);
    }
    let cmd = match cmd {
        None => "",
        Some(v) => v.as_str().ok_or_else(|| format!("AttributeError: '{}' object has no attribute 'strip'", v.type_name()))?,
    };
    if cmd.trim_matches(py::is_space).is_empty() {
        return Ok(None);
    }
    let cfg = Config::load()?;
    let mut cds = Vec::new();
    let cmds = simple_commands(cmd, &cwd, Some(&mut cds));
    if let Some(d) = build_gate(&cmds, &cwd, &cfg, ctx)? {
        return Ok(Some(d));
    }
    if let Some(d) = parent_hop(data, &cwd, &cds)? {
        return Ok(Some(d));
    }
    if let Some(d) = writes_check(data, &cwd, &cfg)? {
        return Ok(Some(d));
    }
    for (here, argv) in &cmds {
        if let Some(d) = check_command(&cfg, here, argv)? {
            return Ok(Some(d));
        }
    }
    Ok(open_quote_writes(cmd, &cwd).first().map(|(_, w)| w.deny()))
}

/// The git writes in a jj repo on lines whose quote closes on a later one, with their argv up to
/// that quote.
fn open_quote_writes(cmd: &str, cwd: &str) -> Vec<(Vec<String>, GitWrite)> {
    let Some(text) = cut_open_quotes(cmd) else { return Vec::new() };
    simple_commands(&text, cwd, None)
        .into_iter()
        .filter_map(|(here, argv)| jj_git_write(&here, &argv).map(|w| (argv, w)))
        .collect()
}

fn check_command(cfg: &Config, here: &str, argv: &[String]) -> R<Option<Value>> {
    let line = argv.join(" ");
    if cfg.site_from_main() && is_site(&line) && py::isdir(here) {
        if let Some(top) = kit::toplevel(here) {
            let root = kit::root_of(&top)?;
            let target = kit::home_branch(&root)?;
            if top != root {
                return Ok(Some(deny(&format!(
                    "The local site runs only from the main checkout ({root}) on {target}, never \
                     from a worktree ({top}). Land this work (`kit merge`), then run it there: \
                     cd {root} && {line}"
                ))));
            }
            let cur = kit::git(&root, &["branch", "--show-current"])
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "(detached)".into());
            if cur != target {
                return Ok(Some(deny(&format!(
                    "The local site runs only from {target}; the main checkout {root} is on {cur}. \
                     Move that work to a worktree and land it, then `git -C {root} switch {target}`."
                ))));
            }
        }
    }
    if argv[0] == "gh" && argv.get(1).map(String::as_str) == Some("pr") && argv.get(2).map(String::as_str) == Some("checkout") {
        let top = if py::isdir(here) { kit::toplevel(here) } else { None };
        if let Some(top) = top {
            if top == kit::root_of(&top)? {
                return Ok(Some(deny(&format!(
                    "Don't check out a PR in the main checkout. {} Its worktree: git -C {top} worktree add .worktrees/<name> <branch>",
                    subagent_hint(&top, &kit::home_branch(&top)?)
                ))));
            }
        }
    }
    if argv[0] == "jj" {
        return jj_check(here, argv);
    }
    if argv[0] != "git" {
        return Ok(None);
    }
    let (d, sub, rest) = git_args(argv, here);
    let Some(sub) = sub.filter(|s| !s.is_empty()) else { return Ok(None) };
    if !py::isdir(&d) {
        return Ok(None);
    }
    if let Some(w) = jj_git_write(here, argv) {
        return Ok(Some(w.deny()));
    }
    let Some(top) = kit::toplevel(&d) else {
        if sub == "clone" {
            return Ok(clone_check(&rest, &d));
        }
        return Ok(None);
    };
    let root = kit::root_of(&top)?;
    if sub == "worktree" && rest.first().map(String::as_str) == Some("add") {
        if let Some(path) = worktree_add_path(&rest[1..]) {
            let p = py::realpath(&py::join(&d, &py::expanduser(&path)));
            let want = py::realpath(&format!("{root}/.worktrees")) + "/";
            if !p.starts_with(&want) {
                return Ok(Some(deny(&format!(
                    "Worktrees live inside the repo at {root}/.worktrees/<name> (got {p}). Use \
                     a subagent with worktree isolation, or: git -C {root} worktree add .worktrees/<name> -b worktree-<name>"
                ))));
            }
        }
    } else if sub == "branch"
        && rest.iter().any(|x| ["-D", "--delete", "-d"].contains(&x.as_str()) || re(&BRANCH_D).is_match(x))
    {
        let target = kit::integration(&root)?;
        for b in rest.iter().filter(|x| !x.starts_with('-')) {
            if kit::rev(&root, &format!("refs/heads/{b}")).is_none() || kit::integrated(&root, b, &target) {
                continue;
            }
            let ahead = kit::git(&root, &["rev-list", "-n1", &format!("refs/heads/{b}"), "--not", "--remotes", &target]);
            if ahead.is_some_and(|s| !s.is_empty()) {
                return Ok(Some(deny(&format!(
                    "Branch {b} has commits that are in neither {target} nor any remote. Land it \
                     (`kit merge {b}`) or push it before deleting it; if it really is throwaway, tell \
                     the user and let them delete it."
                ))));
            }
        }
    } else if (sub == "commit" || sub == "push") && kit::flow(&root)? == "epic" {
        return epic_check(&root, &top, &sub, &rest);
    } else if (sub == "switch" || sub == "checkout") && top == root {
        return switch_check(&root, &sub, &rest);
    } else if sub == "clone" {
        return Ok(clone_check(&rest, &d));
    }
    Ok(None)
}

fn commit_message(rest: &[String]) -> Option<String> {
    for (i, x) in rest.iter().enumerate() {
        if (x == "-m" || x == "--message") && i + 1 < rest.len() {
            return Some(rest[i + 1].clone());
        }
        if let Some(m) = x.strip_prefix("--message=") {
            return Some(m.to_string());
        }
        if x.starts_with("-m") && x.chars().count() > 2 && !x.starts_with("--") {
            return Some(x[2..].to_string());
        }
    }
    None
}

/// The epic flow: main moves only by PR, and each commit on an epic names its Jira child issue.
fn epic_check(root: &str, top: &str, sub: &str, rest: &[String]) -> R<Option<Value>> {
    let home = kit::home_branch(root)?;
    let branch = kit::git(top, &["branch", "--show-current"]);
    let name = py::basename(root);
    let start = "`kit epic start KEY` (an existing epic) or `kit epic start --new \"Summary\"`";
    if sub == "push" {
        let pos: Vec<&String> = rest.iter().filter(|x| !x.starts_with('-')).collect();
        let refs = pos.get(1..).unwrap_or(&[]);
        let dests: Vec<&str> = refs
            .iter()
            .map(|r| {
                let d = r.rsplit(':').next().unwrap_or(r);
                let d = d.strip_prefix('+').unwrap_or(d);
                d.strip_prefix("refs/heads/").unwrap_or(d)
            })
            .collect();
        if dests.contains(&home.as_str()) || (refs.is_empty() && branch.as_deref() == Some(home.as_str())) {
            return Ok(Some(deny(&format!(
                "{name}'s {home} moves only by pull request; nothing is pushed to it. Land work on \
                 the active epic and `kit push` (it pushes the epic's branch and opens its draft PR); \
                 no epic yet: {start}."
            ))));
        }
        return Ok(None);
    }
    if branch.as_deref() == Some(home.as_str()) {
        return Ok(Some(deny(&format!(
            "Don't commit on {home} in {name}: it moves only by pull request. Work goes on an \
             epic's branch: {start}; then hand the work to a subagent with worktree isolation (it \
             lands on the epic with `kit merge`)."
        ))));
    }
    let epic = kit::active_epic(root)?;
    let msg = commit_message(rest);
    if let (Some(epic), Some(msg)) = (epic, msg) {
        if branch.as_deref() == Some(epic.as_str()) && kit::has_tracker() {
            let m = msg.trim_matches(py::is_space).trim_start_matches('[').to_string();
            let key = kit::epic_key_match(&m);
            if key.is_none() || key == Some(epic.as_str()) {
                return Ok(Some(deny(&format!(
                    "Commits on {epic} start with the key of their Jira child issue of {epic} \
                     (\"QF-124: what changed\"). `kit epic task \"Summary\"` files one and prints its key."
                ))));
            }
        }
    }
    Ok(None)
}

fn worktree_add_path(args: &[String]) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        let x = &args[i];
        if x == "--" {
            return args.get(i + 1).cloned();
        }
        if ["-b", "-B", "--reason", "--orphan"].contains(&x.as_str()) {
            i += 2;
            continue;
        }
        if x.starts_with('-') {
            i += 1;
            continue;
        }
        return Some(x.clone());
    }
    None
}

fn clone_check(rest: &[String], d: &str) -> Option<Value> {
    let src = rest.iter().find(|x| !x.starts_with('-'))?;
    if src.starts_with("file://") || py::isdir(&py::join(&py::join(d, &py::expanduser(src)), ".git")) {
        return Some(deny(
            "Don't clone a local repo to get a second checkout; use a worktree at \
             <repo>/.worktrees/<name> (a subagent with worktree isolation) instead.",
        ));
    }
    None
}

/// The main checkout stays on its home branch: feature work goes in worktrees.
fn switch_check(root: &str, sub: &str, rest: &[String]) -> R<Option<Value>> {
    let target = kit::home_branch(root)?;
    let hint = format!(
        "The main checkout ({root}) stays on {target}. Hand work that needs a branch to a subagent with \
         worktree isolation (Agent tool, isolation: \"worktree\"); it lands it with `kit merge`."
    );
    if sub == "checkout" && rest.iter().any(|x| x == "--") {
        return Ok(None); // restoring paths
    }
    let create = ["-b", "-B", "-c", "-C", "--orphan", "--create", "--force-create", "--detach"];
    if rest.iter().any(|x| create.contains(&x.split('=').next().unwrap_or(x))) || (sub == "switch" && rest.iter().any(|x| x == "-d")) {
        return Ok(Some(deny(&hint)));
    }
    let pos: Vec<&String> = rest.iter().filter(|x| !x.starts_with('-') || *x == "-").collect();
    if pos.is_empty() || (sub == "checkout" && pos.len() > 1) {
        return Ok(None);
    }
    let mut t = pos[0].clone();
    if t == "-" {
        t = kit::git(root, &["rev-parse", "--abbrev-ref", "@{-1}"])
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "-".into());
    }
    if t == target {
        return Ok(None);
    }
    if sub == "checkout" && kit::rev(root, &format!("refs/heads/{t}")).is_none() && py::exists(&py::join(root, &t)) {
        return Ok(None); // git checkout <file>
    }
    if sub == "switch" || kit::rev(root, &t).is_some() || kit::rev(root, &format!("refs/remotes/origin/{t}")).is_some() {
        return Ok(Some(deny(&hint)));
    }
    Ok(None)
}

// ---------- jj repos ----------

/// (workspace, repo root) when path is inside a jj workspace (the nearest checkout on the way up
/// has a .jj directory), else None. Filesystem only.
pub fn jj_workspace(path: &str) -> Option<(String, String)> {
    let mut p = py::abspath(path);
    loop {
        let jj = py::join(&p, ".jj");
        if py::isdir(&jj) {
            let repo = py::join(&jj, "repo");
            if py::isfile(&repo) {
                let target = std::fs::read_to_string(&repo).ok()?;
                let target = target.trim_matches(py::is_space);
                let r = py::dirname(&py::dirname(&py::realpath(&py::join(&jj, target))));
                return Some((p, r));
            }
            return Some((p.clone(), p));
        }
        if py::exists(&py::join(&p, ".git")) {
            return None;
        }
        let up = py::dirname(&p);
        if up == p {
            return None;
        }
        p = up;
    }
}

const JJ_GLOBAL_VALUES: &[&str] =
    &["-R", "--repository", "--at-operation", "--at-op", "--color", "--config", "--config-file", "--config-toml"];
const JJ_GROUPS: &[&str] = &["bookmark", "operation", "workspace", "git", "config", "sparse", "file", "tag", "util"];
const JJ_VALUES: &[&str] = &[
    "-m", "--message", "-r", "--revision", "--revisions", "-f", "--from", "-t", "--to", "--into", "-o", "--onto",
    "-d", "--destination", "-A", "--insert-after", "-B", "--insert-before", "-b", "--branch", "--source", "--tool",
    "-T", "--template", "--remote", "-c", "--change", "--named", "--what", "--name", "--sparse-patterns", "--author",
    "--author-timestamp", "--context", "--limit",
];

fn jj_alias(x: &str) -> &str {
    match x {
        "desc" => "describe",
        "ci" => "commit",
        "b" => "bookmark",
        "st" => "status",
        "op" => "operation",
        "evolution-log" => "evolog",
        _ => x,
    }
}

fn jj_bookmark_alias(x: &str) -> &str {
    match x {
        "a" => "advance",
        "c" => "create",
        "d" => "delete",
        "f" => "forget",
        "l" => "list",
        "m" => "move",
        "r" => "rename",
        "s" => "set",
        "t" => "track",
        _ => x,
    }
}

/// argv without its redirects: [`simple_commands`] leaves `2>/dev/null`, `> FILE` and the `2>` of a
/// `2>&1` among the words.
fn without_redirects(argv: &[String]) -> Vec<String> {
    static REDIRECT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d*(?:>>|>\||>|<)(\S*)$").unwrap());
    let mut out = Vec::new();
    let mut words = argv.iter();
    while let Some(w) = words.next() {
        match REDIRECT.captures(w) {
            Some(c) if c[1].is_empty() => {
                words.next(); // the file
            }
            Some(_) => {}
            None => out.push(w.clone()),
        }
    }
    out
}

/// (directory, [subcommand words], rest) for a jj argv.
fn jj_args(argv: &[String], here: &str) -> (String, Vec<String>, Vec<String>) {
    let mut d = here.to_string();
    let mut words: Vec<&String> = Vec::new();
    let a = &argv[1..];
    let mut i = 0;
    while i < a.len() {
        let x = &a[i];
        let (name, val) = match x.split_once('=') {
            Some((n, v)) => (n, Some(v)),
            None => (x.as_str(), None),
        };
        if JJ_GLOBAL_VALUES.contains(&name) {
            let v = val.map(str::to_string).unwrap_or_else(|| a.get(i + 1).cloned().unwrap_or_default());
            if (name == "-R" || name == "--repository") && !v.is_empty() {
                d = py::normpath(&py::join(&d, &py::expanduser(&v)));
            }
            i += if val.is_some() { 1 } else { 2 };
            continue;
        }
        if x.starts_with("-R") && x.chars().count() > 2 {
            d = py::normpath(&py::join(&d, &py::expanduser(&x[2..])));
        } else {
            words.push(x);
        }
        i += 1;
    }
    let (mut sub, mut rest) = (Vec::<String>::new(), Vec::new());
    for x in words {
        let limit = if sub.first().is_some_and(|s| JJ_GROUPS.contains(&s.as_str())) { 2 } else { 1 };
        if sub.len() < limit && !x.starts_with('-') {
            let w = if sub.is_empty() {
                jj_alias(x)
            } else if sub[0] == "bookmark" {
                jj_bookmark_alias(x)
            } else {
                x
            };
            sub.push(w.to_string());
        } else {
            rest.push(x.clone());
        }
    }
    (d, sub, rest)
}

/// Any of the flags, as `--name`, `--name=X`, `-x` or `-xVALUE` (short ones that take a value).
fn has_flag(rest: &[String], names: &[&str]) -> bool {
    for x in rest {
        if x == "--" {
            return false;
        }
        for n in names {
            if x == n
                || (n.starts_with("--") && x.starts_with(&format!("{n}=")))
                || (n.chars().count() == 2
                    && !x.starts_with("--")
                    && x.starts_with(n)
                    && x.chars().count() > 2
                    && JJ_VALUES.contains(n))
            {
                return true;
            }
        }
    }
    false
}

fn positionals(rest: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < rest.len() {
        let x = &rest[i];
        if x == "--" {
            out.extend(rest[i + 1..].iter().cloned());
            return out;
        }
        if x.starts_with('-') && x.chars().count() > 1 {
            i += if JJ_VALUES.contains(&x.as_str()) { 2 } else { 1 };
            continue;
        }
        out.push(x.clone());
        i += 1;
    }
    out
}

/// Why this jj command would open an editor or a TUI, with its non-interactive form; else None.
fn jj_interactive(sub: &[String], rest: &[String]) -> Option<String> {
    let s = sub.first().map(String::as_str);
    let msg = has_flag(rest, &["-m", "--message"]);
    let interactive = has_flag(rest, &["-i", "--interactive", "--tool"]);
    if has_flag(rest, &["--editor"]) {
        return Some("`--editor` opens an editor; pass the description with `-m \"what changed\"`.".into());
    }
    if s == Some("describe") && !(msg || has_flag(rest, &["--stdin"])) {
        return Some("`jj describe` without -m opens an editor. Use `jj describe -m \"what changed\"` (add a REV to describe another change).".into());
    }
    if s == Some("commit") {
        if interactive {
            return Some("`jj commit -i` opens a diff editor. Name the paths instead: `jj commit -m MSG PATHS...` (or `jj split -m MSG PATHS...`).".into());
        }
        if !msg {
            return Some("`jj commit` without -m opens an editor. Use `jj commit -m \"what changed\"`.".into());
        }
    }
    if s == Some("squash") {
        if interactive {
            return Some("`jj squash -i` opens a diff editor. Name the paths instead: `jj squash -u PATHS...`.".into());
        }
        if !(msg || has_flag(rest, &["-u", "--use-destination-message"])) {
            return Some("`jj squash` opens an editor when both changes have descriptions. Pass `-u` to keep the destination's description (what you want when folding in a fix or a conflict resolution) or `-m MSG` to replace it: `jj squash -u`.".into());
        }
    }
    if s == Some("split") && (interactive || !msg || positionals(rest).is_empty()) {
        return Some("`jj split` without -m and paths opens an editor or a diff editor. Use `jj split -m MSG PATHS...`: the named paths become a change described MSG; the rest stay in the original change.".into());
    }
    if let Some(s @ ("restore" | "absorb")) = s {
        if interactive {
            return Some(format!("`jj {s} -i` opens a diff editor. Name the paths instead: `jj {s} PATHS...`."));
        }
    }
    if s == Some("diffedit") {
        return Some("`jj diffedit` opens a diff editor. Edit the files in a change on top and fold them in (`jj new REV`, edit, `jj squash -u`), or take files from elsewhere with `jj restore --from REV PATHS`.".into());
    }
    if s == Some("resolve") && !has_flag(rest, &["-l", "--list"]) {
        let tools = flag_value(rest, &["--tool"]);
        if tools.is_empty() || !tools.iter().all(|t| t == ":ours" || t == ":theirs" || t.starts_with("kit-")) {
            return Some("`jj resolve` opens a merge tool. Edit the conflict markers in the files yourself, then `jj squash -u` into the conflicted change; or take one side with `jj resolve --tool :ours PATHS` (:theirs for the other); `jj resolve --list` lists them.".into());
        }
    }
    if s == Some("arrange") {
        return Some("`jj arrange` is a TUI. Move changes with `jj rebase -r REV -A AFTER` (or -B BEFORE, -o ONTO).".into());
    }
    let two: Vec<&str> = sub.iter().take(2).map(String::as_str).collect();
    if two == ["sparse", "edit"] {
        return Some("`jj sparse edit` opens an editor. Use `jj sparse set --add PATH` / `--remove PATH`.".into());
    }
    if two == ["config", "edit"] {
        return Some("`jj config edit` opens an editor. Use `jj config set --repo NAME VALUE` (or --user).".into());
    }
    None
}

/// A bookmark-name argument (a glob by default, or exact:/glob:/substring:/regex:) matches name.
fn fnmatch_name(pattern: &str, name: &str) -> bool {
    static KIND: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(exact|glob|substring|regex)(-i)?:").unwrap());
    let (kind, pat) = if KIND.is_match(pattern) {
        pattern.split_once(':').unwrap()
    } else {
        ("glob", pattern)
    };
    match kind.strip_suffix("-i").unwrap_or(kind) {
        "exact" => pat == name,
        "substring" => name.contains(pat),
        "regex" => Regex::new(pat).map(|r| r.is_match(name)).unwrap_or(true),
        _ => py::fnmatchcase(name, pat),
    }
}

/// jj in a jj repo: nothing interactive, the integration bookmark moves only by `kit merge`, pushes
/// go through `kit push`, workspaces come from kit, and the main checkout stays on main.
fn jj_check(here: &str, argv: &[String]) -> R<Option<Value>> {
    let (d, sub, rest) = jj_args(&without_redirects(argv), here);
    if let Some(why) = jj_interactive(&sub, &rest) {
        return Ok(Some(deny(&format!("{why} Interactive jj commands hang an agent session; see the jj skill."))));
    }
    if has_flag(&rest, &["--ignore-immutable"]) {
        return Ok(Some(deny("Don't rewrite immutable changes (main and what's pushed). Fix forward in a new change: `jj new`.")));
    }
    let s = sub.first().map(String::as_str);
    let s1 = sub.get(1).map(String::as_str);
    if s == Some("git") && s1 == Some("push") {
        return Ok(Some(deny("Don't push with jj. `kit push` pushes the integration branch once work has landed (`kit merge`).")));
    }
    if s == Some("git") && s1 == Some("colocation") && positionals(&rest).first().map(String::as_str) != Some("status") {
        return Ok(Some(deny("Leave colocation alone: devkit repos keep .git next to .jj (`kit jj adopt`), and kit and every git tool rely on it.")));
    }
    let ws = if py::isdir(&d) { jj_workspace(&d) } else { None };
    if s == Some("workspace") && s1 == Some("add") {
        return Ok(Some(deny("Don't add jj workspaces yourself. Work that needs one goes to a subagent with worktree isolation (Agent tool, isolation: \"worktree\"); kit makes it a jj workspace under .worktrees/<name> and `kit merge` lands it.")));
    }
    if s == Some("workspace") && matches!(s1, Some("forget" | "remove" | "rename")) {
        return Ok(Some(deny("Leave workspaces to kit: `kit merge` lands and removes yours, `kit tidy` cleans up the rest. Other agents' workspaces are their live work.")));
    }
    if s == Some("operation") {
        if let Some(op @ ("restore" | "revert" | "abandon")) = s1 {
            return Ok(Some(deny(&format!(
                "`jj op {op}` acts on the whole repo, other agents' workspaces included. Undo your own last operation with `jj undo` (repeat to go further back)."
            ))));
        }
    }
    if let Some(s @ ("undo" | "redo")) = s {
        if has_flag(&rest, &["--allow-cross-workspace"]) {
            return Ok(Some(deny(&format!(
                "Don't {s} another workspace's operation; that is another agent's work. `jj {s}` alone acts on your own."
            ))));
        }
    }
    let Some((work, root)) = ws else { return Ok(None) };
    if s == Some("bookmark") && matches!(s1, Some("set" | "move" | "create" | "delete" | "rename" | "forget" | "advance")) {
        let names = positionals(&rest);
        let mut keep = vec![kit::integration(&root)?, kit::home_branch(&root)?];
        keep.sort();
        keep.dedup();
        let hit = names.iter().any(|n| keep.iter().any(|k| fnmatch_name(n, k)));
        if hit || (matches!(s1, Some("move" | "advance")) && names.is_empty()) {
            let b = keep.join(" / ");
            return Ok(Some(deny(&format!(
                "{b} moves only by `kit merge` (it rebases your changes onto it, resolves what it can and moves the bookmark). Don't set, move or delete it yourself; name other bookmarks explicitly."
            ))));
        }
    }
    if work == root && matches!(s, Some("new" | "edit" | "next" | "prev")) {
        let home = kit::home_branch(&root)?;
        let mut revs = positionals(&rest);
        revs.extend(flag_value(&rest, &["-r", "-o", "--revision", "--onto"]));
        if s == Some("new")
            && (has_flag(&rest, &["--no-edit"]) || revs.iter().all(|r| *r == home || r == "trunk()" || r == "@"))
        {
            return Ok(None);
        }
        return Ok(Some(deny(&format!(
            "The main checkout ({root}) stays on {home}: its working copy is a change on top of {home}. `jj new {home}` puts it back. Work on other changes goes to a subagent with worktree isolation (Agent tool, isolation: \"worktree\"); it lands with `kit merge`."
        ))));
    }
    Ok(None)
}

/// Each git write kit denies in a jj repo by its name alone, with what to do instead.
const JJ_GIT: &[(&str, &str)] = &[
    ("commit", "describe your change with `jj describe -m MSG` (or `jj commit -m MSG` to describe it and start the next)"),
    ("add", "there's nothing to stage: jj records every file in the working copy"),
    ("rm", "there's nothing to stage: delete with plain `rm`; jj records it"),
    ("mv", "there's nothing to stage: rename with plain `mv`; jj records it"),
    ("restore", "`jj restore PATHS` (from the parent; `--from REV` for another change)"),
    ("reset", "`jj restore` drops edits, `jj abandon REV` drops a change, `jj undo` undoes the last jj operation"),
    ("rebase", "`jj rebase -s|-b|-r REV -o DEST`"),
    ("merge", "`jj new A B` makes a merge change; landing in the integration branch is `kit merge`"),
    ("cherry-pick", "`jj duplicate REV -B @`"),
    ("revert", "`jj revert -r REV -B @`"),
    ("stash", "`jj new` (your edits are already a change, @; come back with `jj edit REV`)"),
    ("switch", "`jj new REV` starts a change on top of REV; `jj edit REV` edits REV itself"),
    ("am", "`jj new`, then `git apply PATCH` (plain apply only writes files) and `jj describe -m MSG`"),
    ("pull", "`jj git fetch`, then `jj rebase -b @ -o 'trunk()'`"),
    ("push", "`kit push` (after `kit merge` lands the work)"),
    ("clean", "delete files with plain `rm` (jj tracks new files: git clean can delete your work)"),
    ("update-ref", "`jj bookmark ...`; the integration bookmark moves only by `kit merge`"),
    ("filter-branch", "`jj` rewrites changes directly (`jj describe`, `jj squash`, `jj rebase`); main is immutable"),
    ("filter-repo", "`jj` rewrites changes directly (`jj describe`, `jj squash`, `jj rebase`); main is immutable"),
    ("mergetool", "edit the conflict markers in the files, then `jj squash -u` into the conflicted change"),
];

const JJ_BOOKMARK: &str = "`jj bookmark create|set|delete|rename NAME` (you rarely need one: changes have ids, and `kit merge` lands them)";
const JJ_WORKSPACE: &str = "agent workspaces are jj workspaces kit makes: a subagent with worktree isolation (Agent tool, isolation: \"worktree\"); `kit merge` lands and removes it, `kit tidy` cleans up";

fn jj_git_advice(sub: &str) -> Option<&'static str> {
    JJ_GIT.iter().find(|(s, _)| *s == sub).map(|(_, why)| *why)
}

const GIT_BRANCH_READ: &[&str] = &[
    "-l", "--list", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--show-current", "--contains",
    "--no-contains", "--merged", "--no-merged", "--points-at", "--format", "--sort", "--color", "--no-color",
    "--column", "--no-column", "-i", "--ignore-case", "--abbrev", "--no-abbrev",
];

/// Why a git command (`sub` and its arguments) is a write in a jj workspace: history, refs, the
/// index or the working copy. None: it only reads.
fn jj_git_why(sub: &str, rest: &[String]) -> Option<&'static str> {
    let mut why = jj_git_advice(sub);
    let first = rest.first().map(String::as_str);
    if sub == "checkout" {
        let pos = rest.iter().filter(|x| !x.starts_with('-')).count();
        why = jj_git_advice(if rest.iter().any(|x| x == "--") || pos > 1 { "restore" } else { "switch" });
    } else if sub == "stash" && matches!(first, Some("list" | "show")) {
        why = None;
    } else if sub == "branch" {
        let head = |x: &String| x.split('=').next().unwrap_or("").to_string();
        let writes = rest.iter().any(|x| x.starts_with('-') && !GIT_BRANCH_READ.contains(&head(x).as_str()));
        let listing = rest.iter().any(|x| x == "-l" || x == "--list");
        let named = rest.iter().any(|x| !x.starts_with('-'))
            && !listing
            && !rest.iter().any(|x| ["--contains", "--no-contains", "--merged", "--no-merged", "--points-at"].contains(&head(x).as_str()));
        if writes || named {
            why = Some(JJ_BOOKMARK);
        }
    } else if sub == "worktree" && first.is_some_and(|f| f != "list") {
        why = Some(JJ_WORKSPACE);
    } else if sub == "symbolic-ref"
        && (rest.iter().filter(|x| !x.starts_with('-')).count() > 1 || rest.iter().any(|x| x == "-d" || x == "--delete"))
    {
        why = jj_git_advice("update-ref");
    }
    why
}

/// A git write in a jj repo.
struct GitWrite {
    /// The repo's main checkout.
    root: String,
    /// Where git would run.
    dir: String,
    sub: String,
    rest: Vec<String>,
    why: &'static str,
}

impl GitWrite {
    fn deny(&self) -> Value {
        deny(&format!(
            "{} is a jj repo: git only reads here (status, diff, log, show, blame, fetch). Instead of `git {}`: {}. See the jj skill.",
            py::basename(&self.root),
            self.sub,
            self.why
        ))
    }
}

/// The git write `argv` would make from `here`, when that is in a jj workspace.
fn jj_git_write(here: &str, argv: &[String]) -> Option<GitWrite> {
    if argv.first().map(String::as_str) != Some("git") {
        return None;
    }
    let (dir, sub, rest) = git_args(argv, here);
    let sub = sub.filter(|s| !s.is_empty())?;
    if !py::isdir(&dir) {
        return None;
    }
    let (_, root) = jj_workspace(&dir)?;
    let why = jj_git_why(&sub, &rest)?;
    Some(GitWrite { root, dir, sub, rest, why })
}

#[cfg(test)]
pub(crate) mod tests;
