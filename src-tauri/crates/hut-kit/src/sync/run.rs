//! `kit run [--timeout 20m] [--idle 5m] [--done RE] [--fail RE] [--ready RE] [--tail 40] [--log PATH]
//! [--raw] -- CMD...`: run a command so it ends when its work does, never later.
//!
//! Python: kit/bin/run.py (whose docstring is the reference): the command in its own process
//! group with no stdin, its output in a log (default `<checkout>/.scratch/runs/<time>-<name>.log`),
//! unbuffered (PYTHONUNBUFFERED=1 and `stdbuf -oL -eL` unless `--raw`); it ends at exit, `--done`,
//! `--fail`, `--ready`, `--idle` (no output and no CPU use) or `--timeout`, then prints the log's
//! last `--tail` lines and `kit run: <reason> · exit N · <duration> · log PATH`.
//!
//! Arguments are read as argparse read them (prefixes, `-h`, its error words, exit 2); the
//! `--done/--fail/--ready` patterns are Python `re` patterns (core::pyre).

use std::collections::VecDeque;
use std::fs::File;
use std::io::{Read, Write};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicI32, Ordering};
use std::time::{Duration, Instant};

use fancy_regex::Regex;

use crate::core::jj::which;
use crate::core::jobs::Job;
use crate::core::repo::{cwd, py_str};
use crate::core::run::Cmd;
use crate::Outcome;

/// `kit run -h`'s description (run.py's docstring).
const DOC: &str = r#"
    kit run [--timeout 20m] [--idle 5m] [--done RE] [--fail RE] [--ready RE] [--tail 40] [--log PATH] [--raw]
            -- CMD...

One word after `--` runs as `bash -c WORD`; more run as an argv. The command gets its own process
group, no stdin, and its output goes to a log (default <checkout>/.scratch/runs/<time>-<name>.log),
never to kit run's own stdout, so a leftover child can't keep a background task open. Output is
unbuffered: PYTHONUNBUFFERED=1 (unless set) and, where stdbuf exists, `stdbuf -oL -eL`, whose
LD_PRELOAD reaches every descendant, so `python x.py | grep -v y` logs lines as they come rather
than in 4K blocks (--raw turns both off). kit run prints the log path, waits, then prints the log's last --tail lines and one status line:

    kit run: <reason> · exit N · <duration> · log PATH

It ends at the first of:
  the command exits        leftover group members are stopped at once; exit = the command's
  --done RE in the output  2s to exit on its own, then the group is stopped; exit 0
  --fail RE in the output  the group is stopped; exit 1
  --ready RE in the output the group is left running (a server) and its pid printed; exit 0
  --idle (no new output and no CPU use) or --timeout   the group is stopped; exit 124
When --idle passes without output, kit run checks the group's CPU time since output last came: if
it used more than 2% of that window (at least 1s) the command is working, not hung, so kit run
says so on its own stdout (not the log, so --done/--fail/--ready never see it) and waits another
--idle. --timeout is the hard cap.
Durations: 30s, 5m, 2h, 1d or plain seconds; 0 turns that limit off. SIGTERM/SIGINT to kit run
stop the group too. Stopping is SIGTERM to the group, then SIGKILL after 3s."#;

const POLL: Duration = Duration::from_millis(300);
const GRACE: f64 = 3.0;
const DONE_GRACE: f64 = 2.0;

/// `30s`, `5m`, `2h`, `1d` or plain seconds.
pub fn parse_age(text: &str) -> Option<u64> {
    let t = text.trim();
    let (num, unit) = match t.char_indices().last() {
        Some((i, c)) if "smhd".contains(c) => (&t[..i], c),
        _ => (t, 's'),
    };
    if num.is_empty() || !num.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n: u64 = num.parse().ok()?;
    Some(n * match unit {
        'm' => 60,
        'h' => 3600,
        'd' => 86400,
        _ => 1,
    })
}

/// `45s`, `3m07s`, `1h02m`.
pub fn human(seconds: f64) -> String {
    let s = seconds as i64;
    if s < 60 {
        format!("{s}s")
    } else if s < 3600 {
        format!("{}m{:02}s", s / 60, s % 60)
    } else {
        format!("{}h{:02}m", s / 3600, s % 3600 / 60)
    }
}

/// `<checkout>/.scratch` (or `<cwd>/.scratch` outside git), gitignored by its own .gitignore.
fn scratch(cwd: &Path) -> PathBuf {
    let top = crate::core::run::git(cwd, &["rev-parse", "--show-toplevel"]);
    let d = top.map_or_else(|| cwd.to_path_buf(), PathBuf::from).join(".scratch");
    let _ = std::fs::create_dir_all(&d);
    if !d.join(".gitignore").exists() {
        let _ = std::fs::write(d.join(".gitignore"), "*\n");
    }
    d
}

/// Local time as `%Y%m%d-%H%M%S`.
fn stamp() -> String {
    // SAFETY: localtime_r writes into the tm we own.
    unsafe {
        let t = libc::time(std::ptr::null_mut());
        let mut tm: libc::tm = std::mem::zeroed();
        libc::localtime_r(&t, &mut tm);
        format!(
            "{:04}{:02}{:02}-{:02}{:02}{:02}",
            tm.tm_year + 1900,
            tm.tm_mon + 1,
            tm.tm_mday,
            tm.tm_hour,
            tm.tm_min,
            tm.tm_sec
        )
    }
}

/// The log's name from the command: runs of other than `[A-Za-z0-9]` as `-`, 40 characters,
/// dashes trimmed, else `run`.
pub fn log_name(cmd: &[String]) -> String {
    let mut s = String::new();
    let mut dash = false;
    for c in cmd.join(" ").chars() {
        if c.is_ascii_alphanumeric() {
            s.push(c);
            dash = false;
        } else if !dash {
            s.push('-');
            dash = true;
        }
    }
    let s: String = s.chars().take(40).collect();
    let s = s.trim_matches('-');
    if s.is_empty() { "run" } else { s }.to_string()
}

fn default_log(cwd: &Path, cmd: &[String]) -> PathBuf {
    let d = scratch(cwd).join("runs");
    let _ = std::fs::create_dir(&d);
    d.join(format!("{}-{}.log", stamp(), log_name(cmd)))
}

fn group_alive(pgid: i32) -> bool {
    // SAFETY: signal 0 only checks.
    if unsafe { libc::killpg(pgid, 0) } == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

/// SIGTERM to the command's process group, SIGKILL to whatever is left after `GRACE` seconds.
fn stop_group(proc: &mut Child) {
    let pgid = proc.id() as i32;
    // SAFETY: plain signals to a process group we started.
    if unsafe { libc::killpg(pgid, libc::SIGTERM) } != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH) {
        return;
    }
    let deadline = Instant::now() + Duration::from_secs_f64(GRACE);
    while Instant::now() < deadline {
        let _ = proc.try_wait(); // reap the leader so a zombie doesn't count as alive
        if !group_alive(pgid) {
            return;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    unsafe { libc::killpg(pgid, libc::SIGKILL) };
    let _ = proc.try_wait();
}

/// ps TIME (`[dd-]hh:mm:ss`, `mm:ss.xx`) in seconds.
pub fn parse_cputime(text: &str) -> Option<f64> {
    let t = text.trim();
    let (days, rest) = match t.rsplit_once('-') {
        Some((d, r)) => (d.parse::<f64>().ok()?, r),
        None => (0.0, t),
    };
    let mut secs = 0.0;
    for part in rest.split(':') {
        secs = secs * 60.0 + part.parse::<f64>().ok()?;
    }
    Some(secs + days * 86400.0)
}

/// CPU seconds (user + system, plus reaped children's) used by the live members of group `pgid`.
fn group_cpu(pgid: i32) -> Option<f64> {
    if Path::new("/proc/self/stat").exists() {
        // SAFETY: sysconf has no preconditions.
        let tick = unsafe { libc::sysconf(libc::_SC_CLK_TCK) } as f64;
        let mut total = 0u64;
        for e in std::fs::read_dir("/proc").ok()?.flatten() {
            let name = e.file_name();
            let Some(name) = name.to_str().filter(|n| n.bytes().all(|b| b.is_ascii_digit())) else { continue };
            let Ok(text) = std::fs::read_to_string(format!("/proc/{name}/stat")) else { continue };
            let Some((_, after)) = text.rsplit_once(')') else { continue };
            let f: Vec<&str> = after.split_whitespace().collect();
            if f.len() < 15 || f[2].parse::<i32>().ok() != Some(pgid) {
                continue;
            }
            total += f[11..15].iter().filter_map(|x| x.parse::<u64>().ok()).sum::<u64>();
        }
        return Some(total as f64 / tick);
    }
    let o = Cmd::new("ps").args(["-A", "-o", "pgid=,time="]).timeout(Duration::from_secs(10)).output();
    if o.code == 127 || o.code == 124 {
        return None;
    }
    let mut total = 0.0;
    for line in o.stdout.lines() {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() == 2 && parts[0] == pgid.to_string() {
            total += parse_cputime(parts[1]).unwrap_or(0.0);
        }
    }
    Some(total)
}

/// Whether `used` CPU seconds over a `window` of silence means the command is working.
pub fn busy(used: f64, window: f64) -> bool {
    used > f64::max(1.0, 0.02 * window)
}

/// The log's last `n` lines (bytes decoded lossily, line ends dropped).
pub fn tail(path: &Path, n: i64) -> Vec<String> {
    if n <= 0 {
        return Vec::new();
    }
    let Ok(bytes) = std::fs::read(path) else { return Vec::new() };
    let mut last: VecDeque<&[u8]> = VecDeque::new();
    for line in bytes.split_inclusive(|b| *b == b'\n') {
        if last.len() == n as usize {
            last.pop_front();
        }
        last.push_back(line);
    }
    last.iter().map(|l| String::from_utf8_lossy(l).trim_end_matches('\n').to_string()).collect()
}

static SIGNALLED: AtomicI32 = AtomicI32::new(0);

extern "C" fn interrupted(sig: libc::c_int) {
    SIGNALLED.store(sig, Ordering::SeqCst);
}

/// What `kit run` was asked to do.
#[derive(Debug, Clone, PartialEq)]
pub struct Opts {
    pub timeout: u64,
    pub idle: u64,
    pub done: Option<String>,
    pub fail: Option<String>,
    pub ready: Option<String>,
    pub tail: i64,
    pub log: Option<String>,
    pub raw: bool,
    pub cmd: Vec<String>,
}

/// argparse's reading of the arguments; None where argparse would print its own usage or error.
/// What argparse made of kit run's arguments: the options, a help request, or its error.
#[derive(Debug, PartialEq)]
pub enum Parsed {
    Run(Opts),
    Help,
    Error(String),
}

pub const USAGE: &str = "kit run [-h] [--timeout TIMEOUT] [--idle IDLE] [--done DONE] [--fail FAIL] [--ready READY] \
[--tail TAIL] [--log LOG] [--raw] -- CMD...";

const OPTIONS: [&str; 7] = ["--timeout", "--idle", "--done", "--fail", "--ready", "--tail", "--log"];

/// kit run's arguments as argparse read them (prefixes of an option name included).
pub fn parse_args(args: &[String]) -> Parsed {
    use Parsed::Error;
    let mut o = Opts { timeout: 1200, idle: 300, done: None, fail: None, ready: None, tail: 40, log: None, raw: false, cmd: Vec::new() };
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if a == "--" {
            o.cmd = args[i + 1..].to_vec();
            break;
        }
        if !a.starts_with('-') || a == "-" {
            o.cmd = args[i..].to_vec();
            break;
        }
        if a == "-h" || a == "--help" {
            return Parsed::Help;
        }
        let (given, inline) = match a.split_once('=') {
            Some((n, v)) => (n, Some(v.to_string())),
            None => (a.as_str(), None),
        };
        // argparse takes an unambiguous prefix of a long option.
        let all: Vec<&str> = OPTIONS.iter().copied().chain(["--raw", "--help"]).collect();
        let hits: Vec<&str> = all.iter().copied().filter(|o| *o == given || (given.len() > 2 && o.starts_with(given))).collect();
        let name = match hits.as_slice() {
            [one] => *one,
            [] => return Error(format!("unrecognized arguments: {}", args[i..].join(" "))),
            many if many.contains(&given) => given,
            many => return Error(format!("ambiguous option: {given} could match {}", many.join(", "))),
        };
        if name == "--help" {
            return Parsed::Help;
        }
        if name == "--raw" {
            if inline.is_some() {
                return Error("argument --raw: ignored explicit argument".into());
            }
            o.raw = true;
            i += 1;
            continue;
        }
        let value = match inline {
            Some(v) => v,
            None => match args.get(i + 1).filter(|v| !v.starts_with('-') || v.as_str() == "-") {
                Some(v) => {
                    i += 1;
                    v.clone()
                }
                None => return Error(format!("argument {name}: expected one argument")),
            },
        };
        let age = |v: &str| parse_age(v).ok_or_else(|| format!("argument {name}: bad duration {}: use e.g. 30s, 5m, 2h", crate::core::pyrepr(v)));
        match name {
            "--timeout" => match age(&value) {
                Ok(n) => o.timeout = n,
                Err(e) => return Error(e),
            },
            "--idle" => match age(&value) {
                Ok(n) => o.idle = n,
                Err(e) => return Error(e),
            },
            "--done" => o.done = Some(value),
            "--fail" => o.fail = Some(value),
            "--ready" => o.ready = Some(value),
            "--tail" => match value.trim().parse() {
                Ok(n) => o.tail = n,
                Err(_) => return Error(format!("argument --tail: invalid int value: {}", crate::core::pyrepr(&value))),
            },
            _ => o.log = Some(value),
        }
        i += 1;
    }
    if o.cmd.first().is_some_and(|c| c == "--") {
        o.cmd.remove(0);
    }
    if o.cmd.is_empty() {
        return Error("name a command after --".into());
    }
    Parsed::Run(o)
}

/// [`parse_args`]'s options, or None for help and errors.
pub fn parse(args: &[String]) -> Option<Opts> {
    match parse_args(args) {
        Parsed::Run(o) => Some(o),
        _ => None,
    }
}

fn now_s(start: Instant) -> f64 {
    start.elapsed().as_secs_f64()
}

/// Run the command to its end: (exit code, status, log path). Err: it couldn't start.
fn run_cmd(o: &Opts, pats: &[(&str, Regex)], out: &mut dyn Write, job: &mut Job) -> Result<(i32, String, PathBuf), String> {
    let here = cwd();
    let mut argv: Vec<String> = if o.cmd.len() == 1 { vec!["bash".into(), "-c".into(), o.cmd[0].clone()] } else { o.cmd.clone() };
    let mut command_env: Vec<(&str, &str)> = Vec::new();
    if !o.raw {
        if std::env::var_os("PYTHONUNBUFFERED").is_none() {
            command_env.push(("PYTHONUNBUFFERED", "1"));
        }
        if let Some(sb) = which("stdbuf") {
            let mut v = vec![sb.to_string_lossy().into_owned(), "-oL".into(), "-eL".into()];
            v.extend(argv);
            argv = v;
        }
    }
    let log = match &o.log {
        Some(l) => PathBuf::from(py_str(Path::new(l))),
        None => default_log(&here, &o.cmd),
    };
    if let Some(parent) = log.parent().filter(|p| !p.as_os_str().is_empty()) {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = writeln!(out, "kit run: log {}", py_str(&log));
    let _ = out.flush();
    job.log(&py_str(&here.join(&log)));

    // SAFETY: the handler only stores to an atomic.
    let old: Vec<(libc::c_int, libc::sighandler_t)> = [libc::SIGTERM, libc::SIGINT]
        .into_iter()
        .map(|s| (s, unsafe { libc::signal(s, interrupted as *const () as libc::sighandler_t) }))
        .collect();
    let restore = || {
        for (s, h) in &old {
            unsafe { libc::signal(*s, *h) };
        }
    };
    let start = Instant::now();
    let mut last = 0.0f64;
    let logf = File::create(&log).map_err(|e| format!("{}: {e}", py_str(&log)))?;
    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..]).current_dir(&here).stdin(Stdio::null());
    cmd.stdout(Stdio::from(logf.try_clone().map_err(|e| e.to_string())?)).stderr(Stdio::from(logf));
    for (k, v) in &command_env {
        cmd.env(k, v);
    }
    // SAFETY: setsid in the child before exec; async-signal-safe.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let mut proc = match cmd.spawn() {
        Ok(p) => p,
        Err(e) => {
            restore();
            return Err(format!("{}: {e}", argv[0]));
        }
    };
    let pgid = proc.id() as i32;
    let idle = o.idle as f64;
    let timeout = o.timeout as f64;
    // CPU baseline for --idle: at start, when output comes (at most every idle/4 s), at each idle check.
    let (mut base, mut base_t) = if o.idle > 0 { (group_cpu(pgid), 0.0) } else { (None, 0.0) };
    let mut reader = File::open(&log).map_err(|e| e.to_string())?;
    let mut buf = String::new();
    let mut result: Option<(i32, String)> = None;
    while result.is_none() {
        let sig = SIGNALLED.swap(0, Ordering::SeqCst);
        if sig != 0 {
            stop_group(&mut proc);
            let name = if sig == libc::SIGTERM { "SIGTERM" } else { "SIGINT" };
            result = Some((128 + sig, format!("stopped by {name}")));
            break;
        }
        let mut chunk = Vec::new();
        let _ = reader.read_to_end(&mut chunk);
        let now = now_s(start);
        if !chunk.is_empty() {
            last = now;
            if o.idle > 0 && now - base_t > idle / 4.0 {
                base = group_cpu(pgid);
                base_t = now;
            }
            buf.push_str(&String::from_utf8_lossy(&chunk));
            let lines: Vec<&str> = buf.split('\n').collect();
            let hit = |k: &str| pats.iter().any(|(name, re)| *name == k && lines.iter().any(|l| re.is_match(l).unwrap_or(false)));
            let (fail, done, ready) = (hit("fail"), hit("done"), hit("ready"));
            let tail_part = lines.last().copied().unwrap_or("");
            let keep: String = {
                let n = tail_part.chars().count();
                tail_part.chars().skip(n.saturating_sub(4096)).collect()
            };
            if fail {
                stop_group(&mut proc);
                result = Some((1, "--fail matched".into()));
            } else if done {
                let deadline = Instant::now() + Duration::from_secs_f64(DONE_GRACE);
                while Instant::now() < deadline && matches!(proc.try_wait(), Ok(None)) {
                    std::thread::sleep(Duration::from_millis(20));
                }
                stop_group(&mut proc);
                result = Some((0, "--done matched".into()));
            } else if ready {
                let _ = writeln!(out, "kit run: left running, process group {pgid} (stop: kill -- -{pgid})");
                result = Some((0, "--ready matched".into()));
            }
            buf = keep;
            if result.is_some() {
                break;
            }
        }
        match proc.try_wait() {
            Ok(Some(status)) => {
                if group_alive(pgid) {
                    stop_group(&mut proc);
                }
                use std::os::unix::process::ExitStatusExt;
                let rc = status.code().unwrap_or_else(|| 128 + status.signal().unwrap_or(0));
                result = Some((rc, "exited".into()));
            }
            _ if o.idle > 0 && now - last > idle => {
                let cpu = group_cpu(pgid);
                match (cpu, base) {
                    (Some(cpu), Some(b)) if busy(cpu - b, now - base_t) => {
                        let _ = writeln!(
                            out,
                            "kit run: no output for {} but the command used {:.0}s CPU; still waiting (--timeout still applies)",
                            human(now - last),
                            cpu - b
                        );
                        let _ = out.flush();
                        last = now;
                        base = Some(cpu);
                        base_t = now;
                    }
                    _ => {
                        stop_group(&mut proc);
                        result = Some((124, format!("no output for {}", human(idle))));
                    }
                }
            }
            _ if o.timeout > 0 && now > timeout => {
                stop_group(&mut proc);
                result = Some((124, format!("timed out after {}", human(timeout))));
            }
            _ => std::thread::sleep(POLL),
        }
    }
    restore();
    let (code, reason) = result.unwrap_or((1, "exited".into()));
    Ok((code, format!("{reason} · exit {code} · {}", human(now_s(start))), log))
}

pub fn run(_cmd: &str, args: &[String]) -> Outcome {
    let o = match parse_args(args) {
        Parsed::Run(o) => o,
        Parsed::Help => {
            println!("usage: {USAGE}\n\nRun a command so it ends when its work does.\n\n{}", DOC.trim());
            return Outcome::Exit(0);
        }
        Parsed::Error(e) => return crate::help::usage_error("kit run", USAGE, &e),
    };
    let mut pats: Vec<(&str, Regex)> = Vec::new();
    for (name, p) in [("done", &o.done), ("fail", &o.fail), ("ready", &o.ready)] {
        if let Some(p) = p.as_deref().filter(|p| !p.is_empty()) {
            match crate::core::pyre::compile(p) {
                Ok(re) => pats.push((name, re)),
                Err(e) => {
                    eprintln!("kit run: --{name}: {e}");
                    return Outcome::Exit(2);
                }
            }
        }
    }
    let mut out = std::io::stdout();
    let mut job = Job::start(&cwd(), "run", &log_name(&o.cmd), "");
    match run_cmd(&o, &pats, &mut out, &mut job) {
        Ok((code, status, log)) => {
            job.finish(code == 0, &status);
            for line in tail(&log, o.tail) {
                println!("{line}");
            }
            println!("kit run: {status} · log {}", py_str(&log));
            let _ = std::io::stdout().flush();
            Outcome::Exit(code)
        }
        Err(e) => {
            eprintln!("kit run: {e}");
            Outcome::Exit(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn durations_and_human() {
        assert_eq!(parse_age("30s"), Some(30));
        assert_eq!(parse_age(" 5m "), Some(300));
        assert_eq!(parse_age("2h"), Some(7200));
        assert_eq!(parse_age("1d"), Some(86400));
        assert_eq!(parse_age("12"), Some(12));
        assert_eq!(parse_age("0"), Some(0));
        assert_eq!(parse_age("5x"), None);
        assert_eq!(parse_age("m"), None);
        assert_eq!(human(45.9), "45s");
        assert_eq!(human(187.0), "3m07s");
        assert_eq!(human(3720.0), "1h02m");
    }

    #[test]
    fn cputime_formats() {
        // test_run.py's test_cputime_formats (it imports run.py).
        assert_eq!(parse_cputime("00:01:02"), Some(62.0));
        assert_eq!(parse_cputime("1-00:00:01"), Some(86401.0));
        assert!((parse_cputime("2:03.50").unwrap() - 123.5).abs() < 1e-9);
        assert!(busy(1.5, 10.0));
        assert!(!busy(0.5, 10.0));
        assert!(!busy(2.0, 200.0));
    }

    #[test]
    fn argparse_shapes() {
        let o = parse(&s(&["--tail", "2", "--", "echo hi"])).unwrap();
        assert_eq!((o.tail, o.cmd.clone()), (2, s(&["echo hi"])));
        let o = parse(&s(&["--idle=1", "--raw", "sh", "-c", "x"])).unwrap();
        assert_eq!((o.idle, o.raw, o.cmd.clone()), (1, true, s(&["sh", "-c", "x"])));
        let err = |a: &[&str]| match parse_args(&s(a)) {
            Parsed::Error(e) => e,
            p => panic!("{a:?}: {p:?}"),
        };
        assert_eq!(err(&["--"]), "name a command after --");
        assert_eq!(parse(&s(&["--time", "1", "--", "x"])).unwrap().timeout, 1, "an unambiguous prefix, as argparse");
        assert_eq!(parse_args(&s(&["-h"])), Parsed::Help);
        assert_eq!(parse_args(&s(&["--he"])), Parsed::Help);
        assert!(err(&["--idle", "soon", "--", "x"]).starts_with("argument --idle: bad duration 'soon'"));
        assert_eq!(err(&["--done"]), "argument --done: expected one argument");
        assert_eq!(err(&["--tail", "x", "--", "y"]), "argument --tail: invalid int value: 'x'");
        assert!(err(&["--bogus", "--", "y"]).starts_with("unrecognized arguments: --bogus"));
    }

    #[test]
    fn log_names() {
        assert_eq!(log_name(&s(&["echo one; echo two"])), "echo-one-echo-two");
        assert_eq!(log_name(&s(&["!!!"])), "run");
        assert_eq!(log_name(&s(&[&"a ".repeat(30)])).len(), 39);
    }

    fn opts(cmd: &[&str]) -> Opts {
        Opts { timeout: 20, idle: 0, done: None, fail: None, ready: None, tail: 40, log: None, raw: false, cmd: s(cmd) }
    }

    fn go(o: &Opts, pats: &[(&str, &str)]) -> (i32, String, Vec<String>, String) {
        let dir = std::env::temp_dir().join(format!("kit-run-{}-{}", std::process::id(), rand()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut o = o.clone();
        o.log = Some(dir.join("x.log").to_string_lossy().into_owned());
        let pats: Vec<(&str, Regex)> = pats.iter().map(|(k, p)| (*k, Regex::new(p).unwrap())).collect();
        let mut out = Vec::new();
        let (code, status, log) = run_cmd(&o, &pats, &mut out, &mut Job::none()).unwrap();
        let lines = tail(&log, o.tail);
        let _ = std::fs::remove_dir_all(&dir);
        (code, status, lines, String::from_utf8(out).unwrap())
    }

    fn rand() -> u128 {
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
    }

    // test_run.py runs bin/run.py itself; these are its cases against the port.
    #[test]
    fn exit_code_and_tail() {
        let mut o = opts(&["echo one; echo two; echo three; exit 3"]);
        o.tail = 2;
        let (code, status, lines, out) = go(&o, &[]);
        assert_eq!(code, 3);
        assert_eq!(lines, s(&["two", "three"]));
        assert!(status.starts_with("exited · exit 3 · "), "{status}");
        assert!(out.starts_with("kit run: log "), "{out}");
    }

    #[test]
    fn argv_form_and_unbuffered_env() {
        let (code, _, lines, _) = go(&opts(&["sh", "-c", "echo $0-ok ${PYTHONUNBUFFERED:-unset}", "argv"]), &[]);
        assert_eq!((code, lines), (0, s(&["argv-ok 1"])));
        let mut o = opts(&["sh", "-c", "echo ${PYTHONUNBUFFERED:-unset}"]);
        o.raw = true;
        if std::env::var_os("PYTHONUNBUFFERED").is_none() {
            assert_eq!(go(&o, &[]).2, s(&["unset"]));
        }
    }

    #[test]
    fn a_leftover_child_does_not_keep_it_waiting() {
        let t = Instant::now();
        let (code, _, lines, _) = go(&opts(&["sleep 300 & echo finished"]), &[]);
        assert_eq!((code, lines), (0, s(&["finished"])));
        assert!(t.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn done_fail_and_ready() {
        let (code, status, _, _) = go(&opts(&["echo working; echo all done; sleep 300"]), &[("done", "^all done$")]);
        assert_eq!(code, 0);
        assert!(status.starts_with("--done matched"), "{status}");
        let (code, status, _, _) = go(&opts(&["echo 'tests FAILED'; sleep 300"]), &[("fail", "FAILED")]);
        assert_eq!(code, 1);
        assert!(status.starts_with("--fail matched"), "{status}");
        let (code, _, _, out) = go(&opts(&["echo listening; sleep 300"]), &[("ready", "listening")]);
        assert_eq!(code, 0);
        let pgid: i32 = out.split("process group ").nth(1).unwrap().split_whitespace().next().unwrap().parse().unwrap();
        assert!(out.contains(&format!("(stop: kill -- -{pgid})")));
        assert_eq!(unsafe { libc::killpg(pgid, 0) }, 0, "left running");
        unsafe { libc::killpg(pgid, libc::SIGKILL) };
    }

    #[test]
    fn idle_and_timeout() {
        let mut o = opts(&["echo start; sleep 300"]);
        o.idle = 1;
        let (code, status, _, _) = go(&o, &[]);
        assert_eq!(code, 124);
        assert!(status.starts_with("no output for 1s · exit 124"), "{status}");
        let mut o = opts(&["while true; do echo tick; sleep 0.2; done"]);
        o.timeout = 1;
        let (code, status, _, _) = go(&o, &[]);
        assert_eq!(code, 124);
        assert!(status.starts_with("timed out after 1s"), "{status}");
    }

    #[test]
    fn a_silent_busy_command_is_not_idle() {
        let py = "import time\nt = time.time()\nwhile time.time() - t < 4: pass\nprint('done')";
        let mut o = opts(&["python3", "-c", py]);
        o.idle = 2;
        let (code, status, _, out) = go(&o, &[]);
        assert_eq!(code, 0, "{out}");
        assert!(status.starts_with("exited"), "{status}");
        assert!(out.contains("CPU; still waiting"), "{out}");
    }
}
